import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";

/**
 * Model-facing `read_image` tool that routes an image through a SEPARATE vision
 * model instead of handing the image to the main model.
 *
 *   1. read the image bytes (a local path via `ctx.fs`, or an HTTP(S) URL);
 *   2. base64-encode them into a `data:` URL;
 *   3. POST that data URL to a configurable OpenAI-compatible vision endpoint;
 *   4. return the vision model's text so a possibly text-only main model can
 *      consume it.
 *
 * @module @deepseek-ai/dsh-tool-read-image
 */

/** Cordis plugin name used by loader diagnostics. */
const name = "tool-read-image";

/** Services required by the read-image tool. */
const inject = ["tools", "fs", "systemPrompt"];

/** Default vision prompt used when the caller asks no specific question. */
const DEFAULT_PROMPT =
  "Describe this image in detail, including all visible text, objects, people, layout, and any other information that would help someone who cannot see the image.";

/** Default cooperative tool-call timeout budget (ms). */
const DEFAULT_TIMEOUT_MS = 60_000;

/** Default maximum image size accepted (bytes). 10 MiB. */
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

/** Default cap on the returned description text (characters). */
const DEFAULT_MAX_OUTPUT_CHARS = 16_000;

/** Plugin configuration, validated by the Cordis loader before `apply`. */
const Config = z.object({
  enabled: z.boolean().default(true),
  toolName: z.string().default("read_image"),
  baseURL: z.string().default(""),
  apiKey: z.string().default(""),
  model: z.string().default(""),
  prompt: z.string().default(DEFAULT_PROMPT),
  timeoutMs: z.number().default(DEFAULT_TIMEOUT_MS),
  maxBytes: z.number().default(DEFAULT_MAX_BYTES),
  maxOutputChars: z.number().default(DEFAULT_MAX_OUTPUT_CHARS),
});

/** Config caps must be positive integers; otherwise windowing arithmetic misbehaves. */
function assertPositiveInteger(field, value) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`tool-read-image: ${field} must be a positive integer`);
  }
}

/**
 * Resolve endpoint fields once. An explicit config value wins; an empty value
 * falls back to `DSH_READ_IMAGE_BASE_URL`, `DSH_READ_IMAGE_API_KEY`, and
 * `DSH_READ_IMAGE_MODEL` so the secret never has to live in a composition file.
 */
function resolveEndpoint(config) {
  return {
    baseURL: (config.baseURL || process.env.DSH_READ_IMAGE_BASE_URL || "")
      .trim()
      .replace(/\/+$/, ""),
    apiKey: (config.apiKey || process.env.DSH_READ_IMAGE_API_KEY || "").trim(),
    model: (config.model || process.env.DSH_READ_IMAGE_MODEL || "").trim(),
  };
}

/** Detect an image media type from its magic bytes, or `undefined` when unknown. */
function sniffMediaType(bytes) {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return "image/webp";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  return undefined;
}

/** Guess an image media type from a path/URL extension, or `undefined`. */
function mediaTypeFromLabel(label) {
  const dot = label.lastIndexOf(".");
  if (dot === -1) return undefined;
  switch (label.slice(dot).toLowerCase()) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".gif": return "image/gif";
    case ".webp": return "image/webp";
    case ".bmp": return "image/bmp";
    default: return undefined;
  }
}

/** Base64-encode raw bytes into a `data:` URL for the vision endpoint. */
function toDataUrl(bytes, mediaType) {
  return `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}`;
}

/**
 * Read a local image through the filesystem seam, recording the observation so
 * the fs policy sees the read.
 */
async function readImageFromPath(fs, ctx, exec, path, maxBytes) {
  const target = await fs.resolve(path, { signal: exec.signal });
  const info = await fs.stat(target, exec.signal);
  if (info === undefined) {
    ctx.emit("fs/observed", target, { kind: "absent" }, exec);
    throw new Error(`cannot read "${target.displayPath}": not found`);
  }
  if (info.type !== "file") {
    throw new Error(`cannot read "${target.displayPath}": not a regular file`);
  }
  const bytes = await fs.readBytes(target, exec.signal, maxBytes);
  ctx.emit("fs/observed", target, { kind: "present", version: info.version }, exec);
  return { bytes, label: target.displayPath };
}

/** Download a remote image into memory, bounded by `maxBytes`. */
async function downloadImage(url, signal, maxBytes) {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`failed to download image (HTTP ${response.status} ${response.statusText})`);
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new Error(`image at ${url} exceeds the ${maxBytes}-byte limit`);
  }
  return { bytes: new Uint8Array(buffer), label: url };
}

/** Narrow a parsed OpenAI-compatible response body to the assistant's text. */
function extractContent(payload) {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("vision model returned a non-object response");
  }
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("vision model returned no choices");
  }
  const message = choices[0].message;
  const content = message && message.content;
  if (typeof content !== "string" || content.length === 0) {
    throw new Error("vision model returned no text content");
  }
  return content;
}

/**
 * POST one base64 image to the OpenAI-compatible chat-completions endpoint and
 * return the assistant's text. Honors `signal` for cooperative cancellation.
 */
async function callVisionModel(endpoint, dataUrl, prompt, signal) {
  const headers = { "Content-Type": "application/json" };
  if (endpoint.apiKey !== "") headers.Authorization = `Bearer ${endpoint.apiKey}`;

  const response = await fetch(`${endpoint.baseURL}/chat/completions`, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      model: endpoint.model,
      stream: false,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ],
    }),
  });

  const body = await response.text();
  if (!response.ok) {
    throw new Error(`vision model request failed (HTTP ${response.status}): ${body.slice(0, 500)}`);
  }

  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("vision model returned a non-JSON response");
  }
  return extractContent(payload);
}

/** Enforce "exactly one of path/url" — a constraint the schema DSL can't express. */
function parseArgs(args) {
  const path = typeof args.path === "string" ? args.path.trim() : "";
  const url = typeof args.url === "string" ? args.url.trim() : "";
  if (path === "" && url === "") {
    throw new Error("provide either `path` (a local image file) or `url` (an HTTP(S) image)");
  }
  if (path !== "" && url !== "") {
    throw new Error("provide exactly one of `path` or `url`, not both");
  }
  const prompt =
    typeof args.prompt === "string" && args.prompt.trim() !== "" ? args.prompt.trim() : undefined;
  return { path: path !== "" ? path : undefined, url: url !== "" ? url : undefined, prompt };
}

/** Register the tool's system-prompt guidance under a stable, order-112 section. */
function registerGuidance(systemPrompt, toolName) {
  systemPrompt.section({
    name: "tool:read_image",
    order: 112,
    text: `Use the ${toolName} tool to extract visual information from an image (a local file path or an HTTP(S) URL). It base64-encodes the image, sends it to a dedicated vision model, and returns a text description you can use in your answer.`,
  });
}

/** Register the `read_image` tool. */
function apply(ctx, config) {
  if (!config.enabled) return;
  assertPositiveInteger("maxBytes", config.maxBytes);
  assertPositiveInteger("maxOutputChars", config.maxOutputChars);
  assertPositiveInteger("timeoutMs", config.timeoutMs);

  const endpoint = resolveEndpoint(config);
  const toolName = config.toolName.trim() !== "" ? config.toolName.trim() : "read_image";
  registerGuidance(ctx.systemPrompt, toolName);

  ctx.tools.register(defineTool({
    name: toolName,
    description:
      "Read an image (a local file path or an HTTP(S) URL) by sending it to a dedicated vision model, and return a text description of its visual content. Use this to see images, transcribe text (OCR), or answer questions about visual content.",
    parameters: {
      path: {
        type: "string",
        description: "Local path to the image file (PNG/JPEG/WebP/GIF/BMP). Provide either `path` or `url`.",
      },
      url: {
        type: "string",
        description: "HTTP(S) URL of the image. Provide either `path` or `url`.",
      },
      prompt: {
        type: "string",
        description: "Optional question or instruction for the vision model (e.g. 'transcribe the text', 'describe the UI'). Defaults to a general description.",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          text: { type: "string", required: true },
          truncated: { type: "boolean", required: true },
        },
      },
      render: (_args, value) => [{
        type: "text",
        text: value.truncated
          ? `${value.text}\n\n(Output truncated to ${config.maxOutputChars} characters.)`
          : value.text,
      }],
    },
    timeoutMs: config.timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = parseArgs(args);
      if (endpoint.baseURL === "" || endpoint.model === "") {
        throw new Error(
          "tool-read-image is not configured: set `baseURL` and `model` (config fields, or the DSH_READ_IMAGE_BASE_URL / DSH_READ_IMAGE_MODEL environment variables)",
        );
      }
      const source = input.path !== undefined
        ? await readImageFromPath(ctx.fs, ctx, exec, input.path, config.maxBytes)
        : await downloadImage(input.url, exec.signal, config.maxBytes);
      const mediaType = sniffMediaType(source.bytes) ?? mediaTypeFromLabel(source.label);
      if (mediaType === undefined) {
        throw new Error(
          `unsupported image format for "${source.label}": only PNG/JPEG/WebP/GIF/BMP are accepted`,
        );
      }
      const dataUrl = toDataUrl(source.bytes, mediaType);
      const prompt = input.prompt ?? config.prompt;
      const text = await callVisionModel(endpoint, dataUrl, prompt, exec.signal);
      const truncated = text.length > config.maxOutputChars;
      return {
        text: truncated ? text.slice(0, config.maxOutputChars) : text,
        truncated,
      };
    },
    presentCall(args) {
      const source = args.path ?? args.url ?? "";
      return {
        card: "generic",
        title: `Read image ${source}`,
        kind: "read",
        ...(args.path !== undefined ? { locations: [{ path: args.path }] } : {}),
      };
    },
  }));
}

export { Config, apply, inject, name };
