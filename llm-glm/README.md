# @deepseek-ai/dsh-llm-glm

OpenAI-compatible LLM adapter for Zhipu GLM (`open.bigmodel.cn`) for the
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Registers the `glm-official` provider route. Models declare
`inputModalities: ["text", "image"]` so the Web GUI accepts uploaded images;
images are read from the durable attachment store and serialized as base64
`image_url` parts on the wire. `reasoning_content` and usage are passed through
as harness reasoning/usage blocks.

## Config

| field | default | description |
|---|---|---|
| `apiKey` | `""` | Bearer key; empty falls back to `apiKeyEnv`. |
| `apiKeyEnv` | `GLM_API_KEY` | Env var read for the key when `apiKey` is empty. |
| `baseURL` | `https://open.bigmodel.cn/api/paas/v4` | OpenAI-compatible endpoint root. |
| `models` | `[{ id: "glm-5v-turbo", name: "GLM-5V-Turbo" }]` | Catalog of models. |
| `defaultContextWindow` | `128000` | Context window for unlisted models. |
| `maxTokens` | `8192` | Default per-request output cap. |

## Install

Copy this directory into the profile's `node_modules` as
`@deepseek-ai/dsh-llm-glm`, then register it in the profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: llm-glm
      name: '@deepseek-ai/dsh-llm-glm'
      config:
        baseURL: https://open.bigmodel.cn/api/paas/v4
        apiKey: …            # or export GLM_API_KEY
```

Restart dsh, then select **GLM-5V-Turbo** in the model picker and upload images
directly.

## License

MIT. Adapted from `@deepseek-ai/dsh-llm-deepseek` (MIT).
