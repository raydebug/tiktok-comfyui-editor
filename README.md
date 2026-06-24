# TikTok ComfyUI Editor

Local editor for generating TikTok-style product effect images and videos while preserving the real product image.

## Preservation Strategy

- Use the product image as both `first_frame` and `last_frame`.
- Use `Wan2ImageToVideoApi` by default because it supports negative prompts.
- Disable `prompt_extend` so the model does not rewrite the preservation instructions.
- Keep creative changes limited to camera motion, light, background, rain, smoke, sparks, and atmosphere.
- Explicitly forbid changing hoodie text, Chinese characters, garment artwork, colour, cut, and printed pattern.

## Flow

1. Pick one processed product image from the thumbnail grid.
2. Enter effect-image positive/negative prompts.
3. Generate 5 TikTok 9:16 effect images.
4. Pick one effect image, or regenerate another set of 5.
5. Enter video positive/negative prompts, seed, duration, clarity, and an output prefix.
6. Generate a TikTok 9:16 video from the selected effect image.

During development, image and video clarity default to low.

Prompt history is saved locally and keeps the most recent 20 entries for:

- effect-image positive prompts
- effect-image negative prompts
- video positive prompts
- video negative prompts

## Run

```bash
node tools/tiktok_comfyui_editor/server.js
```

Open:

```text
http://127.0.0.1:4321
```

Generated effect images, videos, and workflow JSON files are saved under each product's `tiktok_comfyui/` folder when possible, for example:

```text
taobao_product_695163020326_export/tiktok_comfyui/
```

## Default Workflow

Standalone template:

```text
tools/tiktok_comfyui_editor/workflows/tiktok_product_preserve_wan2_i2v.json
```

The UI builds dynamic workflows after you select a product image and settings.
