# dsh-read-image

**[English](#english)** · **[中文](#chinese)**

<a id="english"></a>

Image reading for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`): a plugin + a skill that let a **text-only** main model "see" images through a separate vision model, plus an OpenAI-compatible LLM adapter that lets a vision model receive uploaded images directly.

## What's inside

| Component | What it does |
|---|---|
| `tool-read-image/` | `read_image_vl` tool: base64-encode an image (local path or URL) → POST to a configurable OpenAI-compatible vision endpoint → text back to the main model. |
| `llm-glm/` | `glm-official` LLM adapter (Zhipu GLM, `open.bigmodel.cn`): declares `image` input so the Web GUI accepts uploaded images, serialized as base64 `image_url`. |
| `skills/read-image/` | A DSH skill that routes image tasks: `read_image_vl` on a text-only model, or direct image reading on a vision model. |

## Why two plugins?

DeepSeek Harness gates image upload on the current model's `inputModalities`; a text-only main model (e.g. `deepseek-v4-pro`) rejects image uploads at the host layer. This repo ships both ways around that gate:

1. **`tool-read-image`** — keep the text main model; call `read_image_vl(path|url)` and the image goes through a separate vision model over HTTP.
2. **`llm-glm`** — register a vision-capable route; switch the session model to it and upload images directly.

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

Copy into the profile's `node_modules` as `@deepseek-ai/dsh-llm-glm`, then add to the profile's `cordis.patch.yml`:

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

Copy `skills/read-image/` to the user skill root (`~/.dsh/skills/`). The agent then auto-routes image tasks to the right tool.

## Notes

- Package names use the `@deepseek-ai/` scope to match the harness they extend; **rename to your own scope before publishing to npm**.
- `llm-glm` is adapted from `@deepseek-ai/dsh-llm-deepseek` (MIT); `tool-read-image` follows `@deepseek-ai/dsh-tool-web` conventions (MIT).

## License

MIT. See [LICENSE](LICENSE).

---

<a id="chinese"></a>

适配 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）的识图插件。可以让纯文本的DeepSeek主模型通过单独的视觉模型实现识图功能，再加上一个与OpenAI兼容的LLM适配器，可以让视觉模型直接接收上传的图像。

## 包含内容

| 组件 | 作用 |
|---|---|
| `tool-read-image/` | `read_image_vl` 工具：图片（本地路径或 URL）base64 编码 → POST 到可配置的 OpenAI 兼容视觉端点 → 文本返回给主模型。 |
| `llm-glm/` | `glm-official` LLM 适配器（智谱 GLM，`open.bigmodel.cn`）：声明 `image` 输入，使 Web GUI 接受上传图片，按 base64 `image_url` 上送。 |
| `skills/read-image/` | DSH skill，把图片任务自动路由到正确的工具：纯文本模型用 `read_image_vl`，视觉模型直接读上传图。 |

## 为什么有两个插件？

DeepSeek Harness 会根据当前模型的 `inputModalities` 决定是否放行图片上传；纯文本主模型（如 `deepseek-v4-pro`）会在主机层拒绝图片上传。本仓库提供了绕过这一闸门的两种方式：

1. **`tool-read-image`** —— 保留纯文本主模型；调用 `read_image_vl(path|url)`，图片经独立视觉模型走 HTTP。
2. **`llm-glm`** —— 注册一个支持视觉的路由；把会话模型切过去后直接上传图片。

## 安装

### `tool-read-image`

```sh
# 构建（或直接使用仓库里已提交的 lib/index.js）
cd tool-read-image && pnpm install && pnpm build

# 让 dsh 能解析到（装进 profile 的 node_modules）
dsh plugin --profile web add @deepseek-ai/dsh-tool-read-image
```

然后在 agent 预设的 `agent.cordis.yml` 里挂载：

```yaml
- id: tool-read-image
  name: '@deepseek-ai/dsh-tool-read-image'
  config:
    toolName: read_image_vl          # 避免与 tool-fs 的 read_image 重名
    baseURL: https://open.bigmodel.cn/api/paas/v4
    model: glm-5v-turbo
    # apiKey: …                      # 或导出环境变量 DSH_READ_IMAGE_API_KEY
```

### `llm-glm`

把该目录复制为 profile `node_modules` 下的 `@deepseek-ai/dsh-llm-glm`，然后在 profile 的 `cordis.patch.yml` 里注册：

```yaml
- insert:
    - id: llm-glm
      name: '@deepseek-ai/dsh-llm-glm'
      config:
        baseURL: https://open.bigmodel.cn/api/paas/v4
        apiKey: …                       # 或导出环境变量 GLM_API_KEY
        models:
          - id: glm-5v-turbo
            name: GLM-5V-Turbo
```

重启 dsh，然后在模型选择器里选 **GLM-5V-Turbo**，即可直接上传图片。

## Skill

把 `skills/read-image/` 复制到用户技能根目录（`~/.dsh/skills/`）。此后 agent 会自动把图片任务路由到正确的工具。

## 说明

- 包名使用了 `@deepseek-ai/` 作用域以匹配它所扩展的 harness；**发布到 npm 前请改成你自己的作用域**。
- `llm-glm` 改编自 `@deepseek-ai/dsh-llm-deepseek`（MIT）；`tool-read-image` 遵循 `@deepseek-ai/dsh-tool-web` 惯例（MIT）。

## 许可证

MIT。见 [LICENSE](LICENSE)。
