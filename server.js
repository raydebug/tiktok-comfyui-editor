const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const root = path.resolve(__dirname, "../..");
const publicDir = path.join(__dirname, "public");
const comfyBase = process.env.COMFYUI_URL || "http://gamebox.local:8188";
const port = Number(process.env.PORT || 4321);
const historyPath = path.join(__dirname, "prompt_history.json");
const fallbackOutDir = path.join(root, "tiktok_comfyui");
const magickBin = process.env.MAGICK_BIN || "magick";

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
};

const imageExt = /\.(jpe?g|png|webp)$/i;

function send(res, status, body, contentType = "application/json; charset=utf-8") {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function fail(res, status, message, detail) {
  send(res, status, { ok: false, error: message, detail });
}

function isInside(base, target) {
  const rel = path.relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function encodeId(file) {
  return Buffer.from(path.resolve(file)).toString("base64url");
}

function decodeId(id) {
  const file = path.resolve(Buffer.from(String(id || ""), "base64url").toString("utf8"));
  if (!isInside(root, file)) throw new Error("File is outside workspace");
  return file;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

async function comfyJson(route, options = {}) {
  const { timeoutMs = 8000, ...fetchOptions } = options;
  let response;
  try {
    response = await fetch(comfyBase + route, { ...fetchOptions, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new Error(`ComfyUI is unreachable at ${comfyBase}: ${err.message}`);
  }
  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (!response.ok) {
    throw new Error(`${route} ${response.status}: ${JSON.stringify(data).slice(0, 1200)}`);
  }
  return data;
}

function walk(dir, files = []) {
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "excluded") continue;
      walk(full, files);
    } else {
      files.push(full);
    }
  }
  return files;
}

function productNameFor(file) {
  const parts = path.relative(root, file).split(path.sep);
  const cleanedIndex = parts.lastIndexOf("cleaned");
  if (cleanedIndex > 0) return parts[cleanedIndex - 1];
  const imageIndex = parts.lastIndexOf("images");
  if (imageIndex > 0) return parts[imageIndex - 1];
  return parts[0] || "workspace";
}

function isProcessedProductImage(file) {
  if (!imageExt.test(file)) return false;
  if (/^contact_sheet/i.test(path.basename(file))) return false;
  const parts = path.relative(root, file).split(path.sep);
  if (parts.includes("excluded")) return false;
  if (parts.includes("cleaned")) return true;
  if (parts.includes("ebay_draft_assets") && parts.includes("images")) return true;
  return false;
}

function listAssets() {
  return walk(root)
    .filter(isProcessedProductImage)
    .map((file) => ({ file, stat: fs.statSync(file) }))
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.file.localeCompare(b.file))
    .slice(0, 20)
    .map((file) => {
      const stat = file.stat;
      file = file.file;
      const id = encodeId(file);
      return {
        id,
        name: path.basename(file),
        product: productNameFor(file),
        relPath: path.relative(root, file),
        path: file,
        url: `/file/${id}`,
        size: stat.size,
        mtime: stat.mtime.toISOString(),
      };
    });
}

function resolveImageInput(body) {
  if (body.imageId) return decodeId(body.imageId);
  if (body.selectedEffectId) return decodeId(body.selectedEffectId);
  throw new Error("Missing imageId or selectedEffectId");
}

function outDirForSource(sourcePath) {
  const rel = path.relative(root, sourcePath).split(path.sep);
  const cleanedIndex = rel.lastIndexOf("cleaned");
  if (cleanedIndex > 0) return path.join(root, ...rel.slice(0, cleanedIndex), "tiktok_comfyui");
  const product = productNameFor(sourcePath);
  if (product && product !== ".") return path.join(root, product, "tiktok_comfyui");
  return fallbackOutDir;
}

async function uploadToComfy(imagePath) {
  const form = new FormData();
  const bytes = fs.readFileSync(imagePath);
  const blob = new Blob([bytes], { type: mimeTypes[path.extname(imagePath).toLowerCase()] || "application/octet-stream" });
  form.append("image", blob, path.basename(imagePath));
  form.append("type", "input");
  form.append("overwrite", "true");
  let response;
  try {
    response = await fetch(comfyBase + "/upload/image", { method: "POST", body: form, signal: AbortSignal.timeout(15000) });
  } catch (err) {
    throw new Error(`ComfyUI is unreachable at ${comfyBase}; AI modes need the remote ComfyUI server to be running. ${err.message}`);
  }
  const data = await response.json();
  if (!response.ok) {
    throw new Error(`/upload/image ${response.status}: ${JSON.stringify(data).slice(0, 1200)}`);
  }
  return data.name || path.basename(imagePath);
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function qualitySize(quality) {
  if (quality === "high") return { width: 1088, height: 1920, resolution: "1080P" };
  if (quality === "medium") return { width: 768, height: 1344, resolution: "720P" };
  return { width: 576, height: 1024, resolution: "720P" };
}

function qwenImageSize(quality) {
  if (quality === "high") return { width: 768, height: 1344, resolution: "1080P" };
  if (quality === "medium") return { width: 576, height: 1024, resolution: "720P" };
  return { width: 432, height: 768, resolution: "720P" };
}

function posterSize(quality) {
  if (quality === "high") return { width: 1080, height: 1920, resolution: "1080P" };
  if (quality === "medium") return { width: 720, height: 1280, resolution: "720P" };
  return { width: 576, height: 1024, resolution: "720P" };
}

function basePreservePrompt() {
  return [
    "Use the reference product image as the truthful source.",
    "Preserve the product features: do not alter garment colour, silhouette, printed text, Chinese characters, artwork, line art, logo-like marks, fabric pattern, seams, pockets, drawstrings, or visible product details.",
    "The product must remain recognizable and faithful to the input image.",
    "Creative changes should affect only background, lighting, mood, camera composition, rain, smoke, sparks, particles, and scene atmosphere.",
    "No seller branding, no marketplace UI, no watermarks.",
  ].join(" ");
}

function defaultNegativePrompt(extra = "") {
  return [
    "changed product text",
    "altered Chinese characters",
    "modified garment artwork",
    "different print",
    "different product",
    "new logo on garment",
    "translated garment text",
    "garbled lettering",
    "misspelled typography",
    "warped graphic",
    "deformed hoodie",
    "extra sleeves",
    "wrong color",
    "marketplace screenshot",
    "seller watermark",
    "Taobao",
    "eBay",
    "Amazon",
    extra,
  ].filter(Boolean).join(", ");
}

function effectPrompt(settings) {
  const custom = (settings.imagePrompt || "").trim();
  return [
    basePreservePrompt(),
    "Create a single TikTok-ready vertical effect image / key visual.",
    "Make it eye-catching and stylish, but keep the product itself visually faithful.",
    custom || "Cinematic streetwear campaign, dramatic light, premium fashion poster energy.",
  ].join(" ");
}

function videoPrompt(settings) {
  const motion = settings.motion || "slow push-in, subtle parallax";
  const custom = (settings.videoPrompt || "").trim();
  return [
    basePreservePrompt(),
    "Create a short vertical TikTok video from the selected image.",
    `Camera motion: ${motion}.`,
    "Only animate camera movement, background atmosphere, light sweep, rain, smoke, sparks, and subtle parallax.",
    custom || "Keep the product centered and readable, with a premium streetwear mood.",
  ].join(" ");
}

function buildEffectWorkflow(uploadedName, settings) {
  const engine = settings.imageEngine || "poster_composite";
  const size = engine === "qwen_image" ? qwenImageSize(settings.imageQuality || "low") : qualitySize(settings.imageQuality || "low");
  const baseSeed = clampNumber(settings.seed, 0, 2147483647, Math.floor(Math.random() * 2147483647));
  const prefixBase = settings.filenamePrefix || `tiktok_effect_${Date.now()}`;
  const imageCount = Math.round(clampNumber(settings.imageCount, 1, 5, 5));
  if (engine === "local_filter") {
    return buildLocalEffectWorkflow(uploadedName, settings, size, baseSeed, prefixBase, imageCount);
  }
  if (engine === "qwen_image") {
    return buildQwenImageEffectWorkflow(uploadedName, settings, size, baseSeed, prefixBase, imageCount);
  }
  const prompt = {
    "1": { class_type: "LoadImage", inputs: { image: uploadedName } },
  };
  for (let i = 0; i < imageCount; i += 1) {
    const nodeId = String(2 + i * 2);
    const saveId = String(3 + i * 2);
    prompt[nodeId] = {
      class_type: "Flux2ProImageNode",
      inputs: {
        prompt: effectPrompt(settings),
        width: size.width,
        height: size.height,
        seed: baseSeed + i,
        prompt_upsampling: false,
        images: ["1", 0],
      },
    };
    prompt[saveId] = {
      class_type: "SaveImage",
      inputs: {
        images: [nodeId, 0],
        filename_prefix: `${prefixBase}_${i + 1}`,
      },
    };
  }
  return { prompt, seed: baseSeed, size };
}

function runMagick(args) {
  try {
    execFileSync(magickBin, args, { stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const detail = String(err.stderr || err.message || err).trim();
    throw new Error(`ImageMagick failed: ${detail}`);
  }
}

function drawArgs(items) {
  return items.flatMap((item) => ["-draw", item]);
}

function generatePosterComposites(sourcePath, settings, outDir) {
  const size = posterSize(settings.imageQuality || "low");
  const seed = clampNumber(settings.seed, 0, 2147483647, Math.floor(Math.random() * 2147483647));
  const imageCount = Math.round(clampNumber(settings.imageCount, 1, 5, 5));
  const prefixBase = settings.filenamePrefix || `tiktok_poster_${Date.now()}`;
  const tempDir = path.join(outDir, `.poster_tmp_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`);
  fs.mkdirSync(tempDir, { recursive: true });

  const variants = [
    {
      name: "neon-rain",
      bg: ["#06070d", "#4a0822"],
      accent: "#ff315e",
      accent2: "#f9c84a",
      card: "#fff5f0",
      angle: -5,
      scale: 0.78,
      x: -12,
      y: -18,
      draws: [
        "fill rgba(255,49,94,0.28) circle 92,160 92,40",
        "fill rgba(249,200,74,0.20) circle 520,780 520,570",
        "stroke rgba(255,255,255,0.28) stroke-width 3 line 90,60 510,970",
      ],
    },
    {
      name: "stage-blast",
      bg: ["#020202", "#32105c"],
      accent: "#7cf6ff",
      accent2: "#ff3cf7",
      card: "#f3fbff",
      angle: 4,
      scale: 0.74,
      x: 16,
      y: 20,
      draws: [
        "fill rgba(124,246,255,0.22) polygon 0,1024 576,710 576,1024",
        "fill rgba(255,60,247,0.18) circle 490,180 490,20",
        "stroke rgba(124,246,255,0.36) stroke-width 4 line 40,870 540,210",
      ],
    },
    {
      name: "red-carpet",
      bg: ["#140300", "#650b11"],
      accent: "#ff5a1f",
      accent2: "#ffd37a",
      card: "#fff9f2",
      angle: 0,
      scale: 0.82,
      x: 0,
      y: -8,
      draws: [
        "fill rgba(255,90,31,0.26) rectangle 0,760 576,1024",
        "fill rgba(255,211,122,0.18) circle 288,96 288,10",
        "stroke rgba(255,211,122,0.42) stroke-width 2 line 30,130 546,130",
      ],
    },
    {
      name: "cyber-billboard",
      bg: ["#07121a", "#003b40"],
      accent: "#00f0b5",
      accent2: "#f23cff",
      card: "#edf7f4",
      angle: -8,
      scale: 0.72,
      x: -18,
      y: 34,
      draws: [
        "fill rgba(0,240,181,0.22) rectangle 0,0 576,185",
        "fill rgba(242,60,255,0.20) circle 96,830 96,650",
        "stroke rgba(0,240,181,0.36) stroke-width 5 line 0,250 576,470",
      ],
    },
    {
      name: "storm-flash",
      bg: ["#0b0c13", "#1d2548"],
      accent: "#ffffff",
      accent2: "#5d8cff",
      card: "#f6f7ff",
      angle: 6,
      scale: 0.76,
      x: 10,
      y: -28,
      draws: [
        "fill rgba(93,140,255,0.24) circle 520,96 520,0",
        "fill rgba(255,255,255,0.14) polygon 330,0 386,0 230,410 320,410 176,1024 120,1024 246,508 164,508",
        "stroke rgba(255,255,255,0.32) stroke-width 3 line 64,940 512,120",
      ],
    },
  ];

  const saved = [];
  const manifest = {
    engine: "poster_composite",
    source: sourcePath,
    seed,
    size,
    prompt: settings.imagePrompt || "",
    note: "Fast local poster composite. Product pixels are not AI-redrawn; backgrounds, framing, lighting and layout vary.",
  };
  const manifestPath = path.join(outDir, `${prefixBase}_workflow.json`);

  try {
    for (let i = 0; i < Math.min(imageCount, variants.length); i += 1) {
      const v = variants[(seed + i) % variants.length];
      const bgPath = path.join(tempDir, `bg_${i}.png`);
      const cardPath = path.join(tempDir, `card_${i}.png`);
      const rotatedPath = path.join(tempDir, `rotated_${i}.png`);
      const shadowPath = path.join(tempDir, `shadow_${i}.png`);
      const outPath = path.join(outDir, `${prefixBase}_${i + 1}_${v.name}.png`);
      const cardW = Math.round(size.width * v.scale);
      const cardH = Math.round(cardW * 1.12);
      const border = Math.max(8, Math.round(size.width * 0.018));

      runMagick([
        "-size", `${size.width}x${size.height}`,
        `gradient:${v.bg[0]}-${v.bg[1]}`,
        ...drawArgs(v.draws),
        "-attenuate", "0.18",
        "+noise", "Gaussian",
        "-blur", "0x0.45",
        bgPath,
      ]);
      runMagick([
        sourcePath,
        "-auto-orient",
        "-fuzz", "5%",
        "-trim",
        "+repage",
        "-resize", `${cardW}x${cardH}`,
        "-gravity", "center",
        "-background", "white",
        "-extent", `${cardW}x${cardH}`,
        "-bordercolor", v.card,
        "-border", `${border}x${border}`,
        "-unsharp", "0x0.8+0.8+0.02",
        cardPath,
      ]);
      runMagick([
        cardPath,
        "-background", "none",
        "-virtual-pixel", "transparent",
        "+distort", "SRT", String(v.angle),
        rotatedPath,
      ]);
      runMagick([
        rotatedPath,
        "(",
        "+clone",
        "-background", "black",
        "-shadow", "70x18+0+26",
        ")",
        "+swap",
        "-background", "none",
        "-layers", "merge",
        "+repage",
        shadowPath,
      ]);
      runMagick([
        bgPath,
        shadowPath,
        "-gravity", "center",
        "-geometry", `${v.x >= 0 ? "+" : ""}${v.x}${v.y >= 0 ? "+" : ""}${v.y}`,
        "-composite",
        "-fill", "rgba(0,0,0,0.22)",
        "-draw", `rectangle 0,0 ${size.width},${Math.round(size.height * 0.055)}`,
        "-draw", `rectangle 0,${Math.round(size.height * 0.945)} ${size.width},${size.height}`,
        "-fill", v.accent,
        "-draw", `rectangle 0,0 ${Math.round(size.width * 0.028)},${size.height}`,
        "-fill", v.accent2,
        "-draw", `rectangle ${Math.round(size.width * 0.972)},0 ${size.width},${size.height}`,
        outPath,
      ]);
      saved.push(outPath);
    }
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, outputs: saved }, null, 2));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  return { seed, size, workflowPath: manifestPath, outputs: saved.map((file) => ({ filename: path.basename(file), subfolder: "", type: "local" })), saved };
}

function buildQwenImageEffectWorkflow(uploadedName, settings, size, baseSeed, prefixBase, imageCount) {
  const promptText = [
    effectPrompt(settings),
    "Use the input product image as a strict visual reference.",
    "Generate a new campaign-style scene around the product without changing the product itself.",
  ].join(" ");
  const negativeText = defaultNegativePrompt(settings.imageNegativePrompt || settings.negativePrompt || "");
  const prompt = {
    "1": { class_type: "LoadImage", inputs: { image: uploadedName } },
    "2": {
      class_type: "ImageScale",
      inputs: { image: ["1", 0], upscale_method: "lanczos", width: size.width, height: size.height, crop: "center" },
    },
    "3": {
      class_type: "UNETLoader",
      inputs: { unet_name: "qwen_image_2512_fp8_e4m3fn.safetensors", weight_dtype: "default" },
    },
    "4": {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: ["3", 0],
        lora_name: "Qwen-Image-2512-Lightning-4steps-V1.0-fp32.safetensors",
        strength_model: 1,
      },
    },
    "5": {
      class_type: "CLIPLoader",
      inputs: { clip_name: "qwen_2.5_vl_7b_fp8_scaled.safetensors", type: "qwen_image", device: "default" },
    },
    "6": { class_type: "VAELoader", inputs: { vae_name: "qwen_image_vae.safetensors" } },
    "7": {
      class_type: "TextEncodeQwenImageEdit",
      inputs: { clip: ["5", 0], vae: ["6", 0], image: ["2", 0], prompt: promptText },
    },
    "8": { class_type: "TextEncodeQwenImageEdit", inputs: { clip: ["5", 0], prompt: negativeText } },
  };
  const variants = [
    "neon rain, red and gold rim light, wet asphalt, premium streetwear poster",
    "dark cinematic alley, smoke plumes, hard backlight, high contrast fashion editorial",
    "concert-stage light beams, sparks, atmospheric haze, dramatic low-angle product hero shot",
    "urban night billboard glow, reflective floor, intense fashion campaign energy",
    "stormy cyberpunk street, controlled lightning glow, bold social-media thumbnail composition",
  ];
  for (let i = 0; i < imageCount; i += 1) {
    const positiveId = String(9 + i * 5);
    const latentId = String(10 + i * 5);
    const sampleId = String(11 + i * 5);
    const decodeId = String(12 + i * 5);
    const saveId = String(13 + i * 5);
    prompt[positiveId] = {
      class_type: "TextEncodeQwenImageEdit",
      inputs: {
        clip: ["5", 0],
        vae: ["6", 0],
        image: ["2", 0],
        prompt: `${promptText} Variation style: ${variants[i]}.`,
      },
    };
    prompt[latentId] = {
      class_type: "EmptyQwenImageLayeredLatentImage",
      inputs: { width: size.width, height: size.height, layers: 1, batch_size: 1 },
    };
    prompt[sampleId] = {
      class_type: "KSampler",
      inputs: {
        model: ["4", 0],
        seed: baseSeed + i,
        steps: 4,
        cfg: 1,
        sampler_name: "euler",
        scheduler: "simple",
        positive: [positiveId, 0],
        negative: ["8", 0],
        latent_image: [latentId, 0],
        denoise: 1,
      },
    };
    prompt[decodeId] = { class_type: "VAEDecode", inputs: { samples: [sampleId, 0], vae: ["6", 0] } };
    prompt[saveId] = {
      class_type: "SaveImage",
      inputs: { images: [decodeId, 0], filename_prefix: `${prefixBase}_${i + 1}` },
    };
  }
  return { prompt, seed: baseSeed, size };
}

function buildLocalEffectWorkflow(uploadedName, settings, size, baseSeed, prefixBase, imageCount) {
  const prompt = {
    "1": { class_type: "LoadImage", inputs: { image: uploadedName } },
    "2": {
      class_type: "ImageScale",
      inputs: { image: ["1", 0], upscale_method: "lanczos", width: size.width, height: size.height, crop: "center" },
    },
  };
  const variants = [
    { bg: 0x190807, blend: "screen", blendFactor: 0.12, brightness: 1.03, contrast: 1.16, noise: 0.015, sharpen: 0.65 },
    { bg: 0x07111f, blend: "soft_light", blendFactor: 0.16, brightness: 0.96, contrast: 1.22, noise: 0.02, sharpen: 0.8 },
    { bg: 0x211403, blend: "overlay", blendFactor: 0.13, brightness: 1.08, contrast: 1.18, noise: 0.012, sharpen: 0.7 },
    { bg: 0x120016, blend: "screen", blendFactor: 0.10, brightness: 1.0, contrast: 1.28, noise: 0.018, sharpen: 0.9 },
    { bg: 0x050505, blend: "soft_light", blendFactor: 0.2, brightness: 0.92, contrast: 1.35, noise: 0.01, sharpen: 1.05 },
  ];
  for (let i = 0; i < Math.min(imageCount, variants.length); i += 1) {
    const v = variants[i];
    const bgId = String(3 + i * 7);
    const blendId = String(4 + i * 7);
    const brightId = String(5 + i * 7);
    const contrastId = String(6 + i * 7);
    const noiseId = String(7 + i * 7);
    const sharpId = String(8 + i * 7);
    const saveId = String(9 + i * 7);
    prompt[bgId] = {
      class_type: "EmptyImage",
      inputs: { width: size.width, height: size.height, batch_size: 1, color: v.bg },
    };
    prompt[blendId] = {
      class_type: "ImageBlend",
      inputs: { image1: ["2", 0], image2: [bgId, 0], blend_factor: v.blendFactor, blend_mode: v.blend },
    };
    prompt[brightId] = {
      class_type: "AdjustBrightness",
      inputs: { images: [blendId, 0], factor: v.brightness },
    };
    prompt[contrastId] = {
      class_type: "AdjustContrast",
      inputs: { images: [brightId, 0], factor: v.contrast },
    };
    prompt[noiseId] = {
      class_type: "ImageAddNoise",
      inputs: { image: [contrastId, 0], seed: baseSeed + i, strength: v.noise },
    };
    prompt[sharpId] = {
      class_type: "ImageSharpen",
      inputs: { image: [noiseId, 0], sharpen_radius: 1, sigma: 0.8, alpha: v.sharpen },
    };
    prompt[saveId] = {
      class_type: "SaveImage",
      inputs: { images: [sharpId, 0], filename_prefix: `${prefixBase}_${i + 1}` },
    };
  }
  return { prompt, seed: baseSeed, size };
}

function buildVideoWorkflow(uploadedName, settings) {
  const quality = settings.videoQuality || "low";
  const size = qualitySize(quality);
  const duration = clampNumber(settings.duration, 2, 15, 5);
  const seed = clampNumber(settings.seed, 0, 2147483647, Math.floor(Math.random() * 2147483647));
  const prefix = (settings.filenamePrefix || `tiktok_${Date.now()}`).startsWith("tiktok_")
    ? (settings.filenamePrefix || `tiktok_${Date.now()}`)
    : `tiktok_${settings.filenamePrefix || Date.now()}`;
  return {
    seed,
    size,
    prompt: {
      "1": { class_type: "LoadImage", inputs: { image: uploadedName } },
      "2": {
        class_type: "Wan2ImageToVideoApi",
        inputs: {
          model: {
            key: "wan2.7-i2v",
            inputs: {
              prompt: videoPrompt(settings),
              negative_prompt: defaultNegativePrompt(settings.videoNegativePrompt || settings.negativePrompt || ""),
              resolution: size.resolution,
              duration,
            },
          },
          first_frame: ["1", 0],
          last_frame: ["1", 0],
          seed,
          prompt_extend: false,
          watermark: false,
        },
      },
      "3": { class_type: "SaveVideo", inputs: { video: ["2", 0], filename_prefix: prefix, format: "mp4", codec: "h264" } },
    },
  };
}

async function waitForPrompt(promptId, timeoutMs = 25 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const history = await comfyJson(`/history/${encodeURIComponent(promptId)}`);
    if (history[promptId]) return history[promptId];
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  throw new Error(`Timed out waiting for ComfyUI prompt ${promptId}`);
}

function collectOutputs(history) {
  const files = [];
  for (const node of Object.values(history.outputs || {})) {
    for (const key of ["videos", "images", "gifs", "animated"]) {
      for (const item of node[key] || []) {
        if (item.filename) {
          files.push({
            filename: item.filename,
            subfolder: item.subfolder || "",
            type: item.type || "output",
          });
        }
      }
    }
  }
  return files;
}

async function downloadComfyFile(file, outDir) {
  const query = new URLSearchParams(file).toString();
  const response = await fetch(`${comfyBase}/view?${query}`);
  if (!response.ok) throw new Error(`/view ${response.status}: ${file.filename}`);
  fs.mkdirSync(outDir, { recursive: true });
  const target = path.join(outDir, file.filename);
  fs.writeFileSync(target, Buffer.from(await response.arrayBuffer()));
  return target;
}

async function runPrompt(prompt, outDir, workflowPrefix) {
  fs.mkdirSync(outDir, { recursive: true });
  const workflowPath = path.join(outDir, `${workflowPrefix}_workflow.json`);
  fs.writeFileSync(workflowPath, JSON.stringify(prompt, null, 2));
  const clientId = "codex-tiktok-" + crypto.randomBytes(6).toString("hex");
  const queued = await comfyJson("/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, client_id: clientId }),
  });
  const promptId = queued.prompt_id;
  const history = await waitForPrompt(promptId);
  const status = history.status || {};
  if (status.status_str === "error") {
    const err = new Error("ComfyUI generation failed");
    const last = [...(status.messages || [])].reverse().find((msg) => msg[0] === "execution_error" || msg[0] === "execution_interrupted");
    err.detail = last ? last[1] : status.messages;
    if (last?.[1]?.exception_message) err.message = `ComfyUI generation failed: ${last[1].exception_message.trim()}`;
    throw err;
  }
  const outputs = collectOutputs(history);
  const saved = [];
  for (const file of outputs) saved.push(await downloadComfyFile(file, outDir));
  return { promptId, workflowPath, outputs, saved };
}

function emptyHistory() {
  return {
    imagePrompt: [],
    imageNegativePrompt: [],
    videoPrompt: [],
    videoNegativePrompt: [],
  };
}

function loadHistory() {
  if (!fs.existsSync(historyPath)) return emptyHistory();
  try {
    return { ...emptyHistory(), ...JSON.parse(fs.readFileSync(historyPath, "utf8")) };
  } catch {
    return emptyHistory();
  }
}

function addHistory(kind, text) {
  const clean = String(text || "").trim();
  if (!clean) return;
  const data = loadHistory();
  const list = data[kind] || [];
  data[kind] = [clean, ...list.filter((item) => item !== clean)].slice(0, 20);
  fs.writeFileSync(historyPath, JSON.stringify(data, null, 2));
}

function savePromptHistory(body) {
  addHistory("imagePrompt", body.imagePrompt);
  addHistory("imageNegativePrompt", body.imageNegativePrompt || body.negativePrompt);
  addHistory("videoPrompt", body.videoPrompt);
  addHistory("videoNegativePrompt", body.videoNegativePrompt || body.negativePrompt);
}

async function handleApi(req, res, url) {
  if (url.pathname === "/api/remote-status") {
    try {
      const [stats, queue] = await Promise.all([
        comfyJson("/system_stats", { timeoutMs: 2500 }),
        comfyJson("/queue", { timeoutMs: 2500 }),
      ]);
      send(res, 200, { ok: true, connected: true, comfyBase, stats, queue, checkedAt: new Date().toISOString() });
    } catch (err) {
      send(res, 200, {
        ok: true,
        connected: false,
        comfyBase,
        error: err.message || "Remote ComfyUI connection failed",
        checkedAt: new Date().toISOString(),
      });
    }
    return;
  }

  if (url.pathname === "/api/status") {
    const [stats, queue] = await Promise.all([comfyJson("/system_stats"), comfyJson("/queue")]);
    send(res, 200, { ok: true, comfyBase, stats, queue });
    return;
  }

  if (url.pathname === "/api/assets") {
    send(res, 200, { ok: true, root, files: listAssets() });
    return;
  }

  if (url.pathname === "/api/prompt-history") {
    send(res, 200, { ok: true, history: loadHistory() });
    return;
  }

  if (url.pathname === "/api/generate-images" && req.method === "POST") {
    const body = await readJson(req);
    savePromptHistory(body);
    const imagePath = resolveImageInput(body);
    if (!fs.existsSync(imagePath) || !imageExt.test(imagePath)) return fail(res, 400, "Invalid image");
    const outDir = outDirForSource(imagePath);
    if ((body.imageEngine || "poster_composite") === "poster_composite") {
      const result = generatePosterComposites(imagePath, body, outDir);
      const images = result.saved.map((file) => ({
        id: encodeId(file),
        name: path.basename(file),
        path: file,
        url: `/file/${encodeId(file)}`,
      }));
      send(res, 200, { ok: true, seed: result.seed, quality: body.imageQuality || "low", ...result, images });
      return;
    }
    const uploadedName = await uploadToComfy(imagePath);
    const built = buildEffectWorkflow(uploadedName, body);
    const prefix = body.filenamePrefix || `tiktok_effect_${Date.now()}`;
    const result = await runPrompt(built.prompt, outDir, prefix);
    const images = result.saved.map((file) => ({
      id: encodeId(file),
      name: path.basename(file),
      path: file,
      url: `/file/${encodeId(file)}`,
    }));
    send(res, 200, { ok: true, seed: built.seed, quality: body.imageQuality || "low", ...result, images });
    return;
  }

  if (url.pathname === "/api/generate-video" && req.method === "POST") {
    const body = await readJson(req);
    savePromptHistory(body);
    const imagePath = resolveImageInput(body);
    if (!fs.existsSync(imagePath) || !imageExt.test(imagePath)) return fail(res, 400, "Invalid selected image");
    const uploadedName = await uploadToComfy(imagePath);
    const built = buildVideoWorkflow(uploadedName, body);
    const outDir = outDirForSource(imagePath);
    const result = await runPrompt(built.prompt, outDir, body.filenamePrefix || `tiktok_${Date.now()}`);
    const videos = result.saved.filter((file) => /\.mp4$/i.test(file)).map((file) => ({
      id: encodeId(file),
      name: path.basename(file),
      path: file,
      url: `/file/${encodeId(file)}`,
    }));
    send(res, 200, { ok: true, seed: built.seed, quality: body.videoQuality || "low", ...result, videos, previewUrl: videos[0]?.url || "" });
    return;
  }

  fail(res, 404, "Unknown API route");
}

function serveStatic(req, res, url) {
  if (url.pathname.startsWith("/file/")) {
    const id = decodeURIComponent(url.pathname.slice("/file/".length));
    let file;
    try {
      file = decodeId(id);
    } catch (err) {
      return fail(res, 400, err.message);
    }
    if (!fs.existsSync(file)) return fail(res, 404, "File not found");
    return send(res, 200, fs.readFileSync(file), mimeTypes[path.extname(file).toLowerCase()] || "application/octet-stream");
  }

  const requested = url.pathname === "/" ? "/index.html" : url.pathname;
  const file = path.join(publicDir, requested);
  if (!isInside(publicDir, file) || !fs.existsSync(file)) return fail(res, 404, "Not found");
  return send(res, 200, fs.readFileSync(file), mimeTypes[path.extname(file).toLowerCase()] || "application/octet-stream");
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
    } else {
      serveStatic(req, res, url);
    }
  } catch (err) {
    fail(res, 500, err.message || "Internal error", err.detail);
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`TikTok ComfyUI editor running at http://127.0.0.1:${port}`);
  console.log(`ComfyUI: ${comfyBase}`);
});
