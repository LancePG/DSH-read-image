# `@deepseek-ai/dsh-tool-read-image`

一个 DSH 模型工具插件：给主模型加一个 `read_image` 工具，让**纯文本主模型**也能“看图”。

## 原理

与内置 `@deepseek-ai/dsh-tool-fs` 的 `read_image` 不同（它把图片做成 attachment 直接回给主模型，要求主模型本身支持图像输入），本插件走的是：

1. **读图片字节** —— 本地路径走 `ctx.fs.readBytes`（受文件沙箱/观察策略约束），HTTP(S) URL 走 `fetch`。
2. **base64 编码** —— 按 magic bytes 识别 PNG/JPEG/WebP/GIF/BMP，编码成 `data:<mime>;base64,...`。
3. **调用纯视觉模型** —— POST 到 OpenAI 兼容的 `/chat/completions`，用 `image_url` 携带 data URL。
4. **结果发回主模型** —— 返回视觉模型的文本描述，主模型直接引用。

## 目录结构

```
tool-read-image/
├── package.json
├── tsconfig.json
├── README.md
└── src/
    └── index.ts        # 插件源码，导出 { Config, apply, inject, name }
```

对应 monorepo 中的位置应为 `packages/vision/tool-read-image/`（`package.json` 的 `repository.directory` 已按此填写）。

## 配置

插件导出 `Config`（schemastery schema），在 preset 行里按需覆盖：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否注册该工具 |
| `toolName` | `"read_image"` | 模型可见的工具名；与内置 `read_image` 冲突时改这个 |
| `baseURL` | `""` | OpenAI 兼容端点根，如 `https://api.openai.com/v1` |
| `apiKey` | `""` | Bearer token；留空则不带 Authorization 头 |
| `model` | `""` | 视觉模型 id，如 `gpt-4o-mini`、`qwen-vl-max`、`deepseek-vl` |
| `prompt` | 通用描述指令 | 调用方不传 `prompt` 时用的默认指令 |
| `timeoutMs` | `60000` | 工具协作超时预算（ms） |
| `maxBytes` | `10485760` | 图片字节上限（10 MiB） |
| `maxOutputChars` | `16000` | 返回文本字符上限 |

`baseURL`/`apiKey`/`model` 的显式配置为空时，会回退到环境变量
`DSH_READ_IMAGE_BASE_URL` / `DSH_READ_IMAGE_API_KEY` / `DSH_READ_IMAGE_MODEL`，
这样密钥不必写进组合文件。

`baseURL` 和 `model` 未配置时不会让 preset 挂载失败，而是在工具执行时报错（与
`tool-web` 的“provider 未配置时执行期报错”策略一致）。

## 挂载到 preset

在你要用的 agent preset 的 `agent.cordis.yml` 里加一行（放在 loose 位置，因为它只
消费 `tools`/`fs`/`systemPrompt`，不发布服务）：

```yaml
- id: tool-read-image
  name: '@deepseek-ai/dsh-tool-read-image'
  config:
    baseURL: https://api.openai.com/v1
    model: gpt-4o-mini
    # apiKey 建议用环境变量 DSH_READ_IMAGE_API_KEY，而不是写在这里
```

## 命名冲突

`standard` 等内置 preset 已通过 `tool-fs` 注册了一个 `read_image`（它在 `attachments`
挂载时生效）。把本插件与它放进同一个 preset 会因工具名重复而挂载失败。二选一：

- 把本插件的工具改名为别的，例如：

  ```yaml
  - id: tool-read-image
    name: '@deepseek-ai/dsh-tool-read-image'
    config:
      toolName: read_image_vl
      baseURL: https://api.openai.com/v1
      model: gpt-4o-mini
  ```

- 或者干脆让本插件的 `read_image` 取代内置语义：主模型是纯文本时，内置 `read_image`
  本来就不可用（它会因当前模型不声明 `image` 输入而拒绝），此时用本插件即可。

## 工具入参

模型调用时传（`path` 与 `url` 二选一，`prompt` 可选）：

```json
{ "path": "screenshot.png" }
{ "url": "https://example.com/photo.jpg", "prompt": "把图里的文字逐行转写出来" }
```

## 构建

在 deepseek-harness monorepo 内按仓库自身构建流程即可（`tsconfig.json` 是独立示例，
正式构建以仓库根配置为准）。产物为 `lib/index.js` + `lib/types/index.d.ts`。
