const state = {
  assets: [],
  effects: [],
  selectedAssetId: "",
  selectedEffectId: "",
  busy: false,
  remoteConnected: null,
  statusPolling: false,
};

const els = {
  statusText: document.querySelector("#statusText"),
  remoteBanner: document.querySelector("#remoteBanner"),
  remoteBannerText: document.querySelector("#remoteBannerText"),
  assetCount: document.querySelector("#assetCount"),
  assetGrid: document.querySelector("#assetGrid"),
  effectGrid: document.querySelector("#effectGrid"),
  selectedPreview: document.querySelector("#selectedPreview"),
  effectPreview: document.querySelector("#effectPreview"),
  effectLabel: document.querySelector("#effectLabel"),
  resultVideo: document.querySelector("#resultVideo"),
  imageForm: document.querySelector("#imageForm"),
  videoForm: document.querySelector("#videoForm"),
  refreshBtn: document.querySelector("#refreshBtn"),
  generateImagesBtn: document.querySelector("#generateImagesBtn"),
  regenerateImagesBtn: document.querySelector("#regenerateImagesBtn"),
  generateVideoBtn: document.querySelector("#generateVideoBtn"),
  imageRunState: document.querySelector("#imageRunState"),
  videoRunState: document.querySelector("#videoRunState"),
};

function setText(el, text, cls = "") {
  el.textContent = text;
  el.className = cls;
}

async function api(route, options) {
  const res = await fetch(route, options);
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Request failed: ${res.status}`);
  }
  return data;
}

function setBusy(busy, target = "all") {
  state.busy = busy;
  if (target === "all" || target === "images") {
    els.generateImagesBtn.disabled = busy;
    els.regenerateImagesBtn.disabled = busy;
  }
  if (target === "all" || target === "video") {
    els.generateVideoBtn.disabled = busy;
  }
}

function selectedImageEngine() {
  return new FormData(els.imageForm).get("imageEngine") || "poster_composite";
}

function needsRemoteImageEngine(engine = selectedImageEngine()) {
  return engine === "qwen_image" || engine === "flux2pro";
}

function setRemoteState(connected, message = "") {
  state.remoteConnected = connected;
  if (connected) {
    els.remoteBanner.hidden = true;
    els.remoteBannerText.textContent = "";
    return;
  }
  els.remoteBanner.hidden = false;
  els.remoteBannerText.textContent = message || "远程 ComfyUI 无响应，Qwen/Flux/视频生成暂时不可用。";
}

function remoteUnavailableMessage() {
  return "远程 ComfyUI 连接失败。请先确认 gamebox.local:8188 已启动并可访问。";
}

async function refreshStatus() {
  if (state.statusPolling) return;
  state.statusPolling = true;
  try {
    const data = await api("/api/remote-status");
    if (!data.connected) {
      setRemoteState(false, `${data.comfyBase} 无响应：${data.error || "connection failed"}`);
      setText(els.statusText, "Remote ComfyUI disconnected", "bad");
      return;
    }
    const running = data.queue.queue_running?.length || 0;
    const pending = data.queue.queue_pending?.length || 0;
    const gpu = data.stats.devices?.[0];
    const vram = gpu ? `, VRAM free ${(gpu.vram_free / 1024 / 1024 / 1024).toFixed(1)}GB` : "";
    setRemoteState(true);
    setText(els.statusText, `ComfyUI ready (${running} running, ${pending} pending${vram})`, "ok");
  } catch (err) {
    setRemoteState(false, err.message);
    setText(els.statusText, `Remote ComfyUI disconnected: ${err.message}`, "bad");
  } finally {
    state.statusPolling = false;
  }
}

function fillHistorySelect(id, values) {
  const el = document.querySelector(`#${id}`);
  if (!el) return;
  const label = el.firstElementChild?.textContent || "选择历史提示词...";
  el.innerHTML = "";
  const empty = document.createElement("option");
  empty.value = "";
  empty.textContent = label;
  el.appendChild(empty);
  for (const value of values || []) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value.length > 80 ? `${value.slice(0, 80)}...` : value;
    el.appendChild(option);
  }
}

async function loadHistory() {
  try {
    const data = await api("/api/prompt-history");
    const h = data.history || {};
    fillHistorySelect("imagePromptHistory", h.imagePrompt);
    fillHistorySelect("imageNegativeHistory", h.imageNegativePrompt);
    fillHistorySelect("videoPromptHistory", h.videoPrompt);
    fillHistorySelect("videoNegativeHistory", h.videoNegativePrompt);
  } catch {
    // History is helpful but not required.
  }
}

function selectAsset(id) {
  state.selectedAssetId = id;
  const asset = state.assets.find((item) => item.id === id);
  els.selectedPreview.src = asset?.url || "";
  els.selectedPreview.alt = asset?.name || "";
  document.querySelectorAll(".assetBtn").forEach((btn) => {
    btn.setAttribute("aria-pressed", btn.dataset.id === id ? "true" : "false");
  });
}

function renderAssets() {
  els.assetGrid.innerHTML = "";
  for (const asset of state.assets) {
    const btn = document.createElement("button");
    btn.className = "assetBtn";
    btn.type = "button";
    btn.dataset.id = asset.id;
    btn.setAttribute("aria-pressed", asset.id === state.selectedAssetId ? "true" : "false");
    btn.innerHTML = `<img src="${asset.url}" alt=""><span title="${asset.relPath}">${asset.product}<br>${asset.name}</span>`;
    btn.addEventListener("click", () => selectAsset(asset.id));
    els.assetGrid.appendChild(btn);
  }
  els.assetCount.textContent = `${state.assets.length} images`;
}

async function loadAssets() {
  const data = await api("/api/assets");
  state.assets = data.files || [];
  const preferred = state.assets.find((asset) => asset.name === "13_red_back_model.jpg") || state.assets[0];
  state.selectedAssetId = preferred?.id || "";
  renderAssets();
  if (state.selectedAssetId) selectAsset(state.selectedAssetId);
}

function selectEffect(id) {
  state.selectedEffectId = id;
  const effect = state.effects.find((item) => item.id === id);
  els.effectPreview.src = effect?.url || "";
  els.effectPreview.alt = effect?.name || "";
  els.effectLabel.textContent = effect ? effect.name : "还没有选择效果图";
  document.querySelectorAll(".effectBtn").forEach((btn) => {
    btn.setAttribute("aria-pressed", btn.dataset.id === id ? "true" : "false");
  });
}

function renderEffects() {
  els.effectGrid.innerHTML = "";
  for (const [index, effect] of state.effects.entries()) {
    const btn = document.createElement("button");
    btn.className = "effectBtn";
    btn.type = "button";
    btn.dataset.id = effect.id;
    btn.setAttribute("aria-pressed", effect.id === state.selectedEffectId ? "true" : "false");
    btn.innerHTML = `<img src="${effect.url}" alt=""><span>${index + 1}. ${effect.name}</span>`;
    btn.addEventListener("click", () => selectEffect(effect.id));
    els.effectGrid.appendChild(btn);
  }
}

function imagePayload() {
  const fd = new FormData(els.imageForm);
  const payload = Object.fromEntries(fd.entries());
  payload.imageId = state.selectedAssetId;
  payload.seed = Number(payload.seed || 0);
  if (!payload.seed) payload.seed = Math.floor(Math.random() * 2147483647);
  payload.filenamePrefix = `tiktok_effect_${Date.now()}`;
  return payload;
}

function videoPayload() {
  const fd = new FormData(els.videoForm);
  const payload = Object.fromEntries(fd.entries());
  payload.selectedEffectId = state.selectedEffectId;
  payload.duration = Number(payload.duration || 5);
  payload.seed = Number(payload.seed || 0);
  if (!payload.seed) payload.seed = Math.floor(Math.random() * 2147483647);
  payload.filenamePrefix = payload.filenamePrefix || "tiktok_";
  if (!payload.filenamePrefix.startsWith("tiktok_")) payload.filenamePrefix = `tiktok_${payload.filenamePrefix}`;
  if (payload.filenamePrefix === "tiktok_") payload.filenamePrefix = `tiktok_${Date.now()}`;
  return payload;
}

async function generateImages(event) {
  event?.preventDefault();
  if (!state.selectedAssetId || state.busy) return;
  if (needsRemoteImageEngine() && state.remoteConnected === false) {
    setText(els.imageRunState, remoteUnavailableMessage(), "bad");
    return;
  }
  setBusy(true, "images");
  state.effects = [];
  state.selectedEffectId = "";
  renderEffects();
  selectEffect("");
  setText(els.imageRunState, "正在生成效果图...");
  try {
    const data = await api("/api/generate-images", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(imagePayload()),
    });
    state.effects = data.images || [];
    renderEffects();
    if (state.effects[0]) selectEffect(state.effects[0].id);
    setText(els.imageRunState, `Done. ${state.effects.length} images generated. Seed ${data.seed}.`, "ok");
    await loadHistory();
    await refreshStatus();
  } catch (err) {
    setText(els.imageRunState, err.message, "bad");
    await refreshStatus();
  } finally {
    setBusy(false, "images");
  }
}

async function generateVideo(event) {
  event.preventDefault();
  if (state.remoteConnected === false) {
    setText(els.videoRunState, remoteUnavailableMessage(), "bad");
    return;
  }
  if (!state.selectedEffectId || state.busy) {
    setText(els.videoRunState, "先从五张效果图里选中一张。", "bad");
    return;
  }
  setBusy(true, "video");
  els.resultVideo.hidden = true;
  setText(els.videoRunState, "Submitting video workflow to ComfyUI...");
  try {
    const data = await api("/api/generate-video", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(videoPayload()),
    });
    setText(els.videoRunState, `Done. Saved: ${data.videos?.[0]?.path || data.saved?.[0] || "video created"}`, "ok");
    if (data.previewUrl) {
      els.resultVideo.src = data.previewUrl;
      els.resultVideo.hidden = false;
      els.resultVideo.load();
    }
    await loadHistory();
    await refreshStatus();
  } catch (err) {
    setText(els.videoRunState, err.message, "bad");
    await refreshStatus();
  } finally {
    setBusy(false, "video");
  }
}

els.refreshBtn.addEventListener("click", async () => {
  await refreshStatus();
  await loadAssets();
  await loadHistory();
});
els.imageForm.elements.imageEngine.addEventListener("change", () => {
  if (needsRemoteImageEngine() && state.remoteConnected === false) {
    setText(els.imageRunState, remoteUnavailableMessage(), "bad");
  }
});
for (const select of document.querySelectorAll("select[data-target]")) {
  select.addEventListener("change", () => {
    if (!select.value) return;
    const target = document.querySelector(`[name="${select.dataset.target}"]`);
    if (target) target.value = select.value;
    select.value = "";
  });
}
els.imageForm.addEventListener("submit", generateImages);
els.regenerateImagesBtn.addEventListener("click", generateImages);
els.videoForm.addEventListener("submit", generateVideo);

(async function init() {
  await refreshStatus();
  await loadAssets();
  await loadHistory();
  setInterval(refreshStatus, 5000);
})();
