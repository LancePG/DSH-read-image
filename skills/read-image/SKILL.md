---
name: read-image
description: Use whenever the task needs the visual content of an image — screenshots, photos, diagrams, UI, charts, scanned text/OCR — from a local file path or an HTTP(S) URL. Loads the read_image_vl tool guidance (base64 -> GLM-5V-Turbo vision model -> text description) so a text-only main model can "see" the image.
whenToUse: When you need to see or extract information from an image (its text, objects, layout, UI, or chart data) rather than just read its raw bytes or file metadata.
---

# Read image via a vision model (read_image_vl)

## Rule

If the current session's main model is vision-capable (e.g. `glm-official` /
`GLM-5V-Turbo`), images the user uploads are already visible to you directly — just
read them; do NOT call `read_image_vl` for those.

Otherwise (a text-only main model), whenever the task needs the visual content of
an image, call the `read_image_vl` tool FIRST — before trying to interpret raw
bytes yourself and before using the built-in `read_image` tool. `read_image_vl`
base64-encodes the image, sends it to a dedicated GLM-5V-Turbo vision model, and
returns a text description, so it works even when the main model is text-only.

## How to call

- Local file: `read_image_vl(path="screenshot.png")`
- Remote URL: `read_image_vl(url="https://example.com/photo.jpg")`
- Specific question: add `prompt`, e.g.
  `read_image_vl(path="form.png", prompt="逐行转写图中全部文字")`

Exactly one of `path` or `url` is required; `prompt` is optional and defaults to a
general description. The tool returns a text description — use that text in your
answer and, when useful, mention which image source it came from.

## Supported formats and limits

PNG, JPEG, WebP, GIF, BMP. Up to 10 MiB per image; returned text is capped at
16000 characters (the result says when it was truncated).

## If `read_image_vl` is not in your tool list

The current session is not on the preset that mounts this plugin. Two ways to get
image support: switch to the **"标准模式 + 读图"** (id `standard-vision`) preset,
or switch the session's model to a vision-capable route (e.g. `glm-official` /
`GLM-5V-Turbo`) and have the user upload the image directly. The built-in
`read_image` tool is different: it returns the image itself to the main model and
only works when the main model declares image input.
