import z from "@deepseek-ai/schemastery";
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  CallId,
  EMPTY_RESPONSE_CODE,
  LlmAdapter,
  LlmError,
  ProviderRequestId,
  QUOTA_EXCEEDED_CODE,
  ReasoningEffortId,
  RetryPolicySchema,
  assertUsableApiKey,
  attributionHeaders,
  isContextWindowExceededError,
  isQuotaExceededError,
  resolveRetryPolicy,
} from "@deepseek-ai/dsh-llm";
import { EventSourceParserStream } from "eventsource-parser/stream";

/**
 * OpenAI-compatible LLM adapter for Zhipu GLM (open.bigmodel.cn). Registers a
 * `glm-official` provider route whose models declare `image` input, so uploaded
 * images pass the host image-admission gate and are serialized as base64
 * `image_url` parts on the wire.
 *
 * @module @deepseek-ai/dsh-llm-glm
 */

/** Cordis plugin name used by loader diagnostics. */
const name = "llm-glm";

/** Services required by this adapter plugin. */
const inject = ["llm"];

/** The single provider route this plugin owns. */
const PROVIDER = "glm-official";

/** Default OpenAI-compatible endpoint root for Zhipu GLM. */
const DEFAULT_BASE_URL = "https://open.bigmodel.cn/api/paas/v4";

/** Environment variable naming the bearer key when config.apiKey is empty. */
const DEFAULT_API_KEY_ENV = "GLM_API_KEY";

/** Environment variable naming the endpoint, honored as a fallback. */
const BASE_URL_ENV = "GLM_BASE_URL";

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 8_192;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

const OFF = ReasoningEffortId("off");
const HIGH = ReasoningEffortId("high");
const MAX = ReasoningEffortId("max");
const REASONING_EFFORTS = [
  { id: OFF, name: "Off" },
  { id: HIGH, name: "High" },
  { id: MAX, name: "Max" },
];

const catalogModel = z.object({
  id: z.string().required(),
  name: z.string(),
});

const Config = z.object({
  /** Bearer key used directly; empty falls back to `apiKeyEnv`. */
  apiKey: z.string().default(""),
  /** Environment variable read for the key when `apiKey` is empty. */
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_ENV),
  /** OpenAI-compatible endpoint root, e.g. `https://open.bigmodel.cn/api/paas/v4`. */
  baseURL: z.string().default(DEFAULT_BASE_URL),
  defaultContextWindow: z.number().default(DEFAULT_CONTEXT_WINDOW),
  maxTokens: z.number().default(DEFAULT_MAX_TOKENS),
  streamIdleTimeoutMs: z.number().default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  retryPolicy: RetryPolicySchema,
  models: z.array(catalogModel).default([{ id: "glm-5v-turbo", name: "GLM-5V-Turbo" }]),
});

/** Join the text blocks of a message. */
function flattenText(blocks) {
  return blocks.filter((block) => block.type === "text").map((block) => block.text).join("");
}

/** Serialize one assistant message (text + reasoning + tool calls). */
function serializeAssistant(message) {
  const text = flattenText(message.content);
  const reasoning = message.content.filter((block) => block.type === "reasoning").map((block) => block.text).join("");
  const toolCalls = message.content.filter((block) => block.type === "tool-call").map((block) => ({
    id: block.id,
    type: "function",
    function: { name: block.name, arguments: block.arguments },
  }));
  return {
    role: "assistant",
    content: text,
    ...(toolCalls.length > 0 && reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}

/**
 * Convert one user message's content into OpenAI wire content: a plain string
 * when text-only, or an ordered array of `text`/`image_url` parts when images
 * are present. Images are read from the durable attachment store and encoded as
 * base64 data URLs.
 */
async function userWireContent(blocks, attachments) {
  const parts = [];
  for (const block of blocks) {
    if (block.type === "text") {
      if (block.text.length > 0) parts.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      if (attachments === undefined) {
        throw new LlmError("GLM image input requires the durable attachment service", "UNSUPPORTED_CONTENT");
      }
      const stored = await attachments.readImage(block.attachment);
      parts.push({
        type: "image_url",
        image_url: { url: `data:${stored.ref.mediaType};base64,${Buffer.from(stored.data).toString("base64")}` },
      });
    }
    // tool-result blocks become standalone tool messages; reasoning lives only in assistant messages.
  }
  if (parts.every((part) => part.type === "text")) return parts.map((part) => part.text).join("");
  return parts;
}

async function serializeMessages(messages, attachments) {
  const wire = [];
  for (const message of messages) {
    if (message.role === "system") {
      wire.push({ role: "system", content: flattenText(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      wire.push(serializeAssistant(message));
      continue;
    }
    const content = await userWireContent(message.content, attachments);
    const toolResults = message.content.filter((block) => block.type === "tool-result");
    if (content.length > 0) wire.push({ role: "user", content });
    for (const result of toolResults) {
      wire.push({
        role: "tool",
        tool_call_id: result.toolCallId,
        content: flattenText(result.content) || "(no output)",
      });
    }
  }
  return wire;
}

function toolsOf(options) {
  return options.tools?.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

async function buildRequest(options, attachments) {
  const messages = [];
  if (options.system !== undefined) messages.push({ role: "system", content: options.system });
  messages.push(...await serializeMessages(options.messages, attachments));
  const tools = toolsOf(options);
  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(tools !== undefined && tools.length > 0 ? { tools } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
    ...(options.stop !== undefined ? { stop: options.stop } : {}),
  };
}

async function* parseSse(stream) {
  const events = stream.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream());
  for await (const { data } of events) {
    yield data;
    if (data === "[DONE]") return;
  }
  throw new LlmError("SSE stream ended without [DONE]", "STREAM_CLOSED");
}

function mapFinishReason(reason) {
  switch (reason) {
    case "stop": return { kind: "stop" };
    case "tool_calls": return { kind: "tool-calls" };
    case "length": return { kind: "max-tokens" };
    default: return { kind: "error", failure: { message: `model stopped: ${reason}`, code: reason.toUpperCase() } };
  }
}

function mapUsage(usage) {
  const cacheRead = usage.prompt_tokens_details?.cached_tokens;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  return {
    inputTokens: usage.prompt_tokens - (cacheRead ?? 0),
    outputTokens: usage.completion_tokens,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

function closeBlock(block) {
  switch (block.kind) {
    case "text": return { type: "text", text: block.text };
    case "reasoning": return { type: "reasoning", text: block.text };
    case "tool-call": return { type: "tool-call", id: CallId(block.callId ?? ""), name: block.name ?? "", arguments: block.text };
  }
}

async function* translate(payloads) {
  let nextIndex = 0;
  let textBlock;
  let reasoningBlock;
  const toolBlocks = new Map();
  const order = [];
  let pendingFinish;
  let pendingUsage;
  function open(kind) {
    const block = { index: nextIndex++, kind, text: "" };
    order.push(block);
    return block;
  }
  for await (const payload of payloads) {
    if (payload === "[DONE]") {
      for (const block of order) yield { type: "block-end", index: block.index, block: closeBlock(block) };
      if (pendingUsage) yield { type: "usage", usage: pendingUsage };
      const reason = pendingFinish ?? { kind: "stop" };
      yield {
        type: "finish",
        reason: reason.kind === "stop" && order.length === 0
          ? { kind: "error", failure: { message: "model returned a completed response with no content", code: EMPTY_RESPONSE_CODE } }
          : reason,
      };
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      throw new LlmError(`malformed SSE payload: ${payload.slice(0, 120)}`, "MALFORMED_RESPONSE");
    }
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta;
      const reasoning = delta?.reasoning_content;
      if (typeof reasoning === "string" && reasoning.length > 0) {
        if (!reasoningBlock) {
          reasoningBlock = open("reasoning");
          yield { type: "block-start", index: reasoningBlock.index, blockType: "reasoning" };
        }
        reasoningBlock.text += reasoning;
        yield { type: "reasoning-delta", index: reasoningBlock.index, text: reasoning };
      }
      const content = delta?.content;
      if (typeof content === "string" && content.length > 0) {
        if (!textBlock) {
          textBlock = open("text");
          yield { type: "block-start", index: textBlock.index, blockType: "text" };
        }
        textBlock.text += content;
        yield { type: "text-delta", index: textBlock.index, text: content };
      }
      for (const call of delta?.tool_calls ?? []) {
        let block = toolBlocks.get(call.index);
        if (!block) {
          block = open("tool-call");
          toolBlocks.set(call.index, block);
          yield { type: "block-start", index: block.index, blockType: "tool-call" };
        }
        if (call.id !== undefined) block.callId = call.id;
        if (call.function?.name !== undefined) block.name = call.function.name;
        const fragment = call.function?.arguments ?? "";
        block.text += fragment;
        yield {
          type: "tool-call-delta",
          index: block.index,
          id: CallId(block.callId ?? ""),
          ...(block.name !== undefined ? { name: block.name } : {}),
          argumentsDelta: fragment,
        };
      }
      if (typeof choice.finish_reason === "string") pendingFinish = mapFinishReason(choice.finish_reason);
    }
    if (chunk.usage) pendingUsage = mapUsage(chunk.usage);
  }
  throw new LlmError("SSE payload stream ended without [DONE]", "STREAM_CLOSED");
}

function httpErrorCode(status, error) {
  if (status === 401 || status === 403) return "AUTH";
  const detail = [error?.code, error?.type, error?.message].filter(Boolean).join(" ");
  if (isQuotaExceededError(detail)) return QUOTA_EXCEEDED_CODE;
  if (status === 429) return "RATE_LIMIT";
  if (status === 400) {
    if (isContextWindowExceededError(detail)) return CONTEXT_WINDOW_EXCEEDED_CODE;
    return "INVALID_REQUEST";
  }
  if (status >= 500) return "SERVER";
  return `HTTP_${status}`;
}

function providerRetryAfterMs(value) {
  if (value === null) return undefined;
  if (/^\d+$/.test(value)) {
    const delay = Number(value) * 1e3;
    return Number.isFinite(delay) && delay > 0 ? delay : undefined;
  }
  const delay = Date.parse(value) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? delay : undefined;
}

function requestId(headers) {
  const value = headers.get("x-request-id") ?? headers.get("request-id");
  return value === null || value.length === 0 ? undefined : ProviderRequestId(value);
}

var GlmAdapter = class extends LlmAdapter {
  constructor(config) {
    super();
    this.config = config;
  }
  providerInfo(provider) {
    return { id: provider, name: "GLM (智谱)" };
  }
  providerRetryPolicy(_provider) {
    return this.config.options().retryPolicy;
  }
  listModels(provider) {
    return Promise.resolve(this.config.options().models.map((model) => ({
      provider,
      id: model.id,
      name: model.name ?? model.id,
      inputModalities: ["text", "image"],
    })));
  }
  resolveModel(provider, model, _signal) {
    const opts = this.config.options();
    const found = opts.models.find((entry) => entry.id === model);
    return Promise.resolve({
      provider,
      id: model,
      name: found?.name ?? model,
      inputModalities: ["text", "image"],
      context: { contextWindow: opts.defaultContextWindow },
      defaultMaxTokens: opts.maxTokens,
      reasoning: { efforts: REASONING_EFFORTS, defaultEffort: HIGH },
    });
  }
  async *stream(options) {
    const opts = this.config.options();
    const apiKey = await this.config.resolveApiKey(opts);
    const body = await buildRequest(options, this.config.attachments());
    let response;
    try {
      response = await fetch(`${opts.baseURL}/chat/completions`, {
        method: "POST",
        headers: {
          "authorization": `Bearer ${apiKey}`,
          "content-type": "application/json",
          "accept": "text/event-stream",
          ...attributionHeaders(),
        },
        body: JSON.stringify(body),
        signal: options.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new LlmError(`GLM API request to ${opts.baseURL} failed`, "TRANSPORT", { cause: error });
    }
    if (!response.ok) {
      let message = `GLM API error (HTTP ${response.status})`;
      let providerError;
      try {
        providerError = (await response.json()).error;
        if (providerError?.message) message = providerError.message;
      } catch {}
      const delay = providerRetryAfterMs(response.headers.get("retry-after"));
      const id = requestId(response.headers);
      throw new LlmError(message, httpErrorCode(response.status, providerError), {
        status: response.status,
        ...(delay === undefined ? {} : { providerRetryAfterMs: delay }),
        ...(id === undefined ? {} : { requestId: id }),
      });
    }
    if (!response.body) throw new LlmError("GLM API returned no response body", "EMPTY_RESPONSE");
    yield* translate(parseSse(response.body));
  }
};

function resolveApiKey(opts) {
  const direct = (opts.apiKey ?? "").trim();
  if (direct !== "") return Promise.resolve(assertUsableApiKey(direct, "llm-glm", "config.apiKey"));
  const ambient = process.env[opts.apiKeyEnv] ?? "";
  if (ambient.trim() !== "") return Promise.resolve(assertUsableApiKey(ambient, "llm-glm", opts.apiKeyEnv));
  throw new LlmError(`llm-glm: no API key for provider route "${PROVIDER}"; set config.apiKey or export ${opts.apiKeyEnv}`, "MISSING_CREDENTIAL");
}

function resolveOptions(config) {
  const apiKeyEnv = config.apiKeyEnv ?? DEFAULT_API_KEY_ENV;
  const baseURL = (config.baseURL || process.env[BASE_URL_ENV] || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  const models = (config.models ?? [{ id: "glm-5v-turbo", name: "GLM-5V-Turbo" }]).map((model) => ({
    id: model.id,
    name: model.name ?? model.id,
  }));
  return {
    apiKey: config.apiKey ?? "",
    apiKeyEnv,
    baseURL,
    defaultContextWindow: config.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
    streamIdleTimeoutMs: config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    models,
    retryPolicy: resolveRetryPolicy(config.retryPolicy, "llm-glm: retryPolicy"),
  };
}

function apply(ctx, config) {
  const opts = resolveOptions(config);
  const adapter = new GlmAdapter({
    options: () => opts,
    resolveApiKey,
    attachments: () => ctx.get("attachments"),
  });
  ctx.llm.registerAdapter([PROVIDER], adapter);
}

export { Config, GlmAdapter, apply, inject, name, resolveOptions };
