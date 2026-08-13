# dsh-read-image

Image reading for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`):
a plugin + a skill that let a **text-only** main model "see" images through a separate vision
model, plus an OpenAI-compatible LLM adapter that lets a vision model receive uploaded images
directly.

> 中文：给 DeepSeek Harness 加“看图”能力 —— 插件 + skill + 视觉模型适配器。

## What's inside

| Component | What it does |
|---|---|
| `tool-read-image/` | `read_image_vl` tool: base64-encode an image (local path or URL) → POST to a configurable OpenAI-compatible vision endpoint → text back to the main model. |
| `llm-glm/` | `glm-official` LLM adapter (Zhipu GLM, `open.bigmodel.cn`): declares `image` input so the Web GUI accepts uploaded images, serialized as base64 `image_url`. |
| `skills/read-image/` | A DSH skill that routes image tasks: `read_image_vl` on a text-only model, or direct image reading on a vision model. |

## Why two plugins?

DeepSeek Harness gates image upload on the current model's `inputModalities`; a text-only main
model (e.g. `deepseek-v4-pro`) rejects image uploads at the host layer. This repo ships both
ways around that gate:

1. **`tool-read-image`** — keep the text main model; call `read_image_vl(path|url)` and the
   image goes through a separate vision model over HTTP.
2. **`llm-glm`** — register a vision-capable route; switch the session model to it and upload
   images directly.

## Install

### `tool-read-image`

```sh
# build (or use the committed lib/index.js directly)
cd tool-read-image && pnpm install && pnpm build

# make it resolvable by dsh (into the profile's node_modules)
dsh plugin --profile web add @deepseek-ai/dsh-tool-read-image
```

Then mount it in an agent preset's `agent.cordis.yml`:

```yaml
- id: tool-read-image
  name: '@deepseek-ai/dsh-tool-read-image'
  config:
    toolName: read_image_vl          # avoid clashing with tool-fs's read_image
    baseURL: https://open.bigmodel.cn/api/paas/v4
    model: glm-5v-turbo
    # apiKey: …                      # or export DSH_READ_IMAGE_API_KEY
```

### `llm-glm`

Copy into the profile's `node_modules` as `@deepseek-ai/dsh-llm-glm`, then add to the profile's
`cordis.patch.yml`:

```yaml
- insert:
    - id: llm-glm
      name: '@deepseek-ai/dsh-llm-glm'
      config:
        baseURL: https://open.bigmodel.cn/api/paas/v4
        apiKey: …                       # or export GLM_API_KEY
        models:
          - id: glm-5v-turbo
            name: GLM-5V-Turbo
```

Restart dsh, then select **GLM-5V-Turbo** in the model picker and upload images directly.

## Skill

Copy `skills/read-image/` to the user skill root (`~/.dsh/skills/`). The agent then auto-routes
image tasks to the right tool.

## Notes

- Package names use the `@deepseek-ai/` scope to match the harness they extend; **rename to your
  own scope before publishing to npm**.
- `llm-glm` is adapted from `@deepseek-ai/dsh-llm-deepseek` (MIT); `tool-read-image` follows
  `@deepseek-ai/dsh-tool-web` conventions (MIT).

## License

MIT. See [LICENSE](LICENSE).
