import z from "@deepseek-ai/schemastery";
import { defineTool, type ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { Context } from "@deepseek-ai/cordis";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
import type { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";

/**
 * Model-facing `read_image` tool that routes an image through a SEPARATE vision
 * model instead of handing the image to the main model.
 *
 * Unlike `@deepseek-ai/dsh-tool-fs`'s built-in `read_image` — which commits the
 * image as an attachment and returns an image block so the MAIN model sees it
 * (and therefore requires the main model to declare `image` input) — this
 * plugin follows a different principle:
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

/** Media types this plugin can hand to a vision endpoint. */
const SUPPORTED_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
] as const;
type MediaType = (typeof SUPPORTED_MEDIA_TYPES)[number];

/** Plugin configuration, validated by the Cordis loader before `apply`. */
const Config = z.object({
  /** Whether to register the tool at all. */
  enabled: z.boolean().default(true),
  /** Model-facing tool name; rename it to avoid clashing with tool-fs's `read_image`. */
  toolName: z.string().default("read_image"),
  /** OpenAI-compatible endpoint root, e.g. `https://api.openai.com/v1`. */
  baseURL: z.string().default(""),
  /** Bearer token; empty means no Authorization header (see env fallback below). */
  apiKey: z.string().default(""),
  /** Vision model id, e.g. `gpt-4o-mini`, `qwen-vl-max`, `deepseek-vl`. */
  model: z.string().default(""),
  /** Default instruction sent to the vision model when the caller omits `prompt`. */
  prompt: z.string().default(DEFAULT_PROMPT),
  /** Cooperative tool-call timeout budget (ms). */
  timeoutMs: z.number().default(DEFAULT_TIMEOUT_MS),
  /** Maximum image size accepted (bytes). */
  maxBytes: z.number().default(DEFAULT_MAX_BYTES),
  /** Cap on the returned description text (characters). */
  maxOutputChars: z.number().default(DEFAULT_MAX_OUTPUT_CHARS),
});

/** The validated config shape the loader hands to {@link apply}. */
export interface ReadImageConfig {
  enabled: boolean;
  toolName: string;
  baseURL: string;
  apiKey: string;
  model: string;
  prompt: string;
  timeoutMs: number;
  maxBytes: number;
  maxOutputChars: number;
}

/** Endpoint fields resolved once at apply time (config value, then env fallback). */
interface VisionEndpoint {
  baseURL: string;
  apiKey: string;
  model: string;
}

/** A raw image payload plus the label used in errors and card titles. */
interface ImageSource {
  bytes: Uint8Array;
  label: string;
}

/** Config caps must be positive integers; otherwise windowing arithmetic misbehaves. */
function assertPositiveInteger(field: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`tool-read-image: ${field} must be a positive integer`);
  }
}

/**
 * Resolve endpoint fields once. An explicit config value wins; an empty value
 * falls back to `DSH_READ_IMAGE_BASE_URL`, `DSH_READ_IMAGE_API_KEY`, and
 * `DSH_READ_IMAGE_MODEL` so the secret never has to live in a composition file.
 */
export function resolveEndpoint(config: ReadImageConfig): VisionEndpoint {
  return {
    baseURL: (config.baseURL || process.env.DSH_READ_IMAGE_BASE_URL || "")
      .trim()
      .replace(/\/+$/, ""),
    apiKey: (config.apiKey || process.env.DSH_READ_IMAGE_API_KEY || "").trim(),
    model: (config.model || process.env.DSH_READ_IMAGE_MODEL || "").trim(),
  };
}

/** Detect an image media type from its magic bytes, or `undefined` when unknown. */
export function sniffMediaType(bytes: Uint8Array): MediaType | undefined {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return "image/png";
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: "GIF87a" / "GIF89a"
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) return "image/gif";
  // WebP: "RIFF" .... "WEBP"
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return "image/webp";
  // BMP: "BM"
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  return undefined;
}

/** Guess an image media type from a path/URL extension, or `undefined`. */
export function mediaTypeFromLabel(label: string): MediaType | undefined {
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
export function toDataUrl(bytes: Uint8Array, mediaType: MediaType): string {
  return `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}`;
}

/**
 * Read a local image through the filesystem seam, recording the observation so
 * the fs policy sees the read. Mirrors tool-fs's read path.
 */
async function readImageFromPath(
  fs: FileSystem,
  ctx: Context,
  exec: ToolRunContext,
  path: string,
  maxBytes: number,
): Promise<ImageSource> {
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
async function downloadImage(
  url: string,
  signal: AbortSignal,
  maxBytes: number,
): Promise<ImageSource> {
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
function extractContent(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("vision model returned a non-object response");
  }
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("vision model returned no choices");
  }
  const message = (choices[0] as { message?: unknown }).message;
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content !== "string" || content.length === 0) {
    throw new Error("vision model returned no text content");
  }
  return content;
}

/**
 * POST one base64 image to the OpenAI-compatible chat-completions endpoint and
 * return the assistant's text. Honors `signal` so the tool-call timeout policy
 * can abort cooperatively.
 */
export async function callVisionModel(
  endpoint: VisionEndpoint,
  dataUrl: string,
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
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

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("vision model returned a non-JSON response");
  }
  return extractContent(payload);
}

interface ParsedArgs {
  path?: string;
  url?: string;
  prompt?: string;
}

/** Enforce "exactly one of path/url" — a constraint the schema DSL can't express. */
function parseArgs(args: { path?: string; url?: string; prompt?: string }): ParsedArgs {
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
function registerGuidance(systemPrompt: SystemPrompt, toolName: string): void {
  systemPrompt.section({
    name: "tool:read_image",
    order: 112,
    text: `Use the ${toolName} tool to extract visual information from an image (a local file path or an HTTP(S) URL). It base64-encodes the image, sends it to a dedicated vision model, and returns a text description you can use in your answer.`,
  });
}

/** Register the `read_image` tool. */
function apply(ctx: Context, config: ReadImageConfig): void {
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
        : await downloadImage(input.url!, exec.signal, config.maxBytes);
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
