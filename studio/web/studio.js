"use strict";

const $ = (id) => document.getElementById(id);
const token = document.querySelector('meta[name="studio-token"]').content;
const modes = Array.from(document.querySelectorAll("[data-mode]"));
const video = $("video");
const scrub = $("scrub");
const track = $("timeline-track");
const preview = $("preview-media");
const pathDialog = $("path-dialog");
const jobDialog = $("job-dialog");
const webview = window.chrome?.webview;
const nativeDrop = typeof webview?.postMessageWithAdditionalObjects === "function";

const state = {
  ready: false, importing: false, clips: [], selected: null,
  excluded: {concat: new Set(), remux: new Set()}, outputFormat: "mp4",
  mode: "cut", ranges: new Map(), audio: new Map(), explicitName: false,
  position: 0, frameMode: false, loaded: false, job: null, sending: false,
  removing: new Set(), defaultOutput: "", savingDefault: false, nativeFilePicker: false,
  remuxNames: new Map(), watchJob: null,
};
const modeNames = {cut: "자르기", concat: "이어 붙이기", shorts: "쇼츠", remux: "리먹스", scale: "크기 조절"};
const jobNames = {fast: "자르기", precise: "자르기", split: "분할", concat: "이어 붙이기",
  shorts: "쇼츠", remux: "리먹스", scale: "크기 조절"};
const scaleHints = {
  h264: "CPU로 H.264(CRF 18)로 인코딩합니다. HDR은 10비트로 저장합니다.",
  hevc_nvenc: "NVIDIA 그래픽카드의 NVENC로 HEVC(QP 18) 인코딩합니다. NVIDIA GPU가 필요해요.",
  av1_nvenc: "NVIDIA NVENC로 AV1(QP 15) 인코딩합니다. RTX 40 시리즈 이상 GPU가 필요해요.",
};
const cutHints = {
  fast: "재인코딩 없이 저장합니다. 지정한 시작점 앞의 키프레임부터 포함될 수 있어요.",
  precise: "지정한 시간에 맞춰 자르고 H.264로 다시 인코딩합니다.",
  split: "뒷부분의 시작점은 키프레임에 맞춰질 수 있어요. MP4에 복사할 수 없는 자막은 제외됩니다.",
};
const timeFormat = new Intl.NumberFormat("en", {minimumIntegerDigits: 2, useGrouping: false});
let frameTimer;
let pollTimer;
let doneTimer;

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function clip() {
  return state.clips.find((item) => item.id === state.selected);
}

function selectedBatch(mode) {
  return state.clips.filter((item) => !state.excluded[mode].has(item.id) &&
    (mode !== "remux" || item.is_mkv));
}

function usesRange() {
  return state.mode === "cut" || state.mode === "shorts" || state.mode === "scale";
}

function stemOf(name) {
  return name.replace(/\.[^.]+$/, "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_");
}

function nameProblem(value) {
  const name = value.trim().replace(/\.(mp4|mkv)$/i, "").replace(/[ .]+$/, "");
  if (!name) return "파일 이름을 입력해 주세요.";
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name)) return "\\ / : * ? \" < > | 문자는 쓸 수 없어요.";
  if (new TextEncoder().encode(name).length > 200) return "이름을 더 짧게 써 주세요.";
  return "";
}

function remuxName(item) {
  if (!state.remuxNames.has(item.id)) state.remuxNames.set(item.id, stemOf(item.name));
  return state.remuxNames.get(item.id);
}

function scaleTarget(item) {
  if (!item) return null;
  const even = (value) => Math.max(2, Math.round(value / 2) * 2);
  const choice = $("scale-target").value;
  const aspect = item.display_aspect;
  let width;
  let height;
  if (choice.startsWith("x")) {
    const factor = Number(choice.slice(1));
    height = even(item.height * factor);
    width = even(item.height * aspect * factor);
  } else if (choice.startsWith("p")) {
    // Resolution names such as 1440p refer to the short side, so portrait videos stay portrait.
    const short = Number(choice.slice(1));
    width = aspect >= 1 ? even(short * aspect) : short;
    height = aspect >= 1 ? short : even(short / aspect);
  } else {
    const read = (id) => {
      const text = $(id).value.trim();
      return !text ? null : /^\d+$/.test(text) ? Number(text) : NaN;
    };
    const customWidth = read("scale-width");
    const customHeight = read("scale-height");
    if (Number.isNaN(customWidth) || Number.isNaN(customHeight)) return {message: "가로와 세로는 숫자로 입력해 주세요."};
    if (customWidth === null && customHeight === null) {
      return {message: "가로나 세로 크기를 입력해 주세요. 하나만 쓰면 원본 비율에 맞춰 계산해요."};
    }
    width = even(customWidth ?? customHeight * aspect);
    height = even(customHeight ?? customWidth / aspect);
  }
  if (width < 16 || height < 16 || width > 8192 || height > 8192) {
    return {width, height, message: "가로와 세로는 16~8192 픽셀 사이여야 해요."};
  }
  return {width, height, message: ""};
}

function renderScale() {
  const item = clip();
  const target = scaleTarget(item);
  const summary = $("scale-summary");
  $("scale-custom").hidden = $("scale-target").value !== "custom";
  $("scale-hint").textContent = scaleHints[$("scale-encoder").value] +
    " 선택한 범위만 저장합니다. MP4에 복사할 수 없는 오디오 트랙은 AAC로 변환합니다.";
  summary.classList.toggle("error", Boolean(target?.message));
  if (!item) {
    summary.replaceChildren("영상을 선택하면 출력 크기를 보여 드려요.");
  } else if (target.message) {
    summary.replaceChildren(target.message);
  } else {
    const ratio = target.width * target.height / (item.width * item.height);
    const kind = ratio > 1.0001 ? "up" : ratio < 0.9999 ? "down" : "same";
    summary.replaceChildren(
      element("span", "scale-size", item.width + " × " + item.height),
      element("span", "scale-arrow", "→"),
      element("strong", "scale-size", target.width + " × " + target.height),
      element("span", "scale-badge " + kind, {up: "업스케일", down: "다운스케일", same: "원본 크기"}[kind]));
  }
}

function renderRemuxNames() {
  const list = $("remux-name-list");
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  const selection = focused ? [focused.selectionStart, focused.selectionEnd] : null;
  list.replaceChildren();
  if (state.mode !== "remux") return;
  for (const item of selectedBatch("remux")) {
    const id = "remux-name-" + item.id;
    const row = element("div", "name-row");
    const source = element("label", "name-source", item.name);
    source.htmlFor = id;
    source.title = item.name;
    const input = element("input");
    Object.assign(input, {id, type: "text", autocomplete: "off", spellcheck: false, value: remuxName(item)});
    input.dataset.clipId = item.id;
    input.placeholder = "파일 이름";
    const error = element("p", "field-hint inline-error name-error");
    error.id = id + "-error";
    input.setAttribute("aria-describedby", error.id);
    const check = () => {
      const problem = nameProblem(input.value);
      error.textContent = problem;
      error.hidden = !problem;
      input.setAttribute("aria-invalid", String(Boolean(problem)));
    };
    input.addEventListener("input", () => {
      state.remuxNames.set(item.id, input.value);
      check();
      renderEstimate();
    });
    check();
    const field = element("div", "name-field");
    field.append(input, element("span", "name-ext", ".mp4"));
    row.append(source, field, error);
    list.append(row);
    if (focused?.dataset.clipId === item.id) {
      input.focus({preventScroll: true});
      input.setSelectionRange(...selection);
    }
  }
}

function formatTime(value, decimals = true) {
  const total = Math.max(0, Math.round(value * 1000));
  const aggregate = Math.floor(total / 1000);
  const base = [
    Math.floor(aggregate / 3600),
    Math.floor(aggregate / 60) % 60,
    aggregate % 60,
  ].map((part) => timeFormat.format(part)).join(":");
  return decimals ? base + "." + String(total % 1000).padStart(3, "0") : base;
}

function readTime(text) {
  const value = text.trim().replace(",", ".");
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (!/^\d+(?::\d{1,2}){1,2}(?:\.\d+)?$/.test(value)) return NaN;
  const parts = value.split(":").map(Number);
  if (parts.slice(1).some((part) => part >= 60)) return NaN;
  return parts.reduce((total, part) => total * 60 + part);
}

function editingMode() {
  return state.mode === "cut" ? $("cut-mode").value : state.mode;
}

async function api(url, body) {
  const response = await fetch(url, body === undefined ? {} : {
    method: "POST",
    headers: {"Content-Type": "application/json", "X-Studio-Token": token},
    body: JSON.stringify(body),
  });
  if (!response.headers.get("Content-Type")?.includes("application/json")) {
    throw new Error("편집기 서버에 연결할 수 없습니다.");
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function notify(message, isError = false) {
  const toast = element("div", isError ? "notice error" : "notice", message);
  $("notifications").append(toast);
  setTimeout(() => toast.remove(), isError ? 8000 : 3300);
}

function running() {
  return state.sending || state.job?.status === "running";
}

function renderLibrary() {
  const list = $("clip-list");
  const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.clipId : null;
  const focusAction = document.activeElement.dataset.clipAction;
  list.replaceChildren();
  for (const item of state.clips) {
    const active = state.selected === item.id;
    const row = element("div", active ? "clip-row selected" : "clip-row");
    const button = element("button", "clip-button");
    button.type = "button";
    button.title = item.name;
    button.dataset.clipId = item.id;
    button.dataset.clipAction = "select";
    button.setAttribute("aria-pressed", String(active));
    const thumb = element("span", "thumb");
    if (item.thumbnail) {
      const img = element("img");
      img.alt = "";
      img.src = "/clip/" + item.id + "/thumbnail";
      img.loading = "lazy";
      thumb.append(img);
    } else {
      thumb.append(icon("film"));
    }
    const details = element("span", "clip-text");
    details.append(element("span", "clip-name", item.name),
      element("span", "clip-detail", formatTime(item.duration, false) + " · " + item.height + "p"));
    button.append(thumb, details);
    button.addEventListener("click", () => selectClip(item.id));
    row.append(button);
    if (state.mode === "concat" || (state.mode === "remux" && item.is_mkv)) {
      const mode = state.mode;
      const excluded = state.excluded[mode];
      const checkbox = element("input", "clip-checkbox");
      checkbox.type = "checkbox";
      checkbox.dataset.clipId = item.id;
      checkbox.dataset.clipAction = "include";
      checkbox.checked = !excluded.has(item.id);
      checkbox.setAttribute("aria-label", item.name + " · " + modeNames[mode] + "에 포함");
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) excluded.delete(item.id);
        else excluded.add(item.id);
        if (mode === "remux") renderRemuxNames();
        renderEstimate();
      });
      row.append(checkbox);
    }
    const remove = element("button", "icon-button clip-remove");
    remove.type = "button";
    remove.title = "목록에서 제거";
    remove.dataset.clipId = item.id;
    remove.dataset.clipAction = "remove";
    remove.setAttribute("aria-label", item.name + " 목록에서 제거");
    remove.disabled = state.removing.has(item.id);
    remove.append(icon("trash"));
    remove.addEventListener("click", () => removeClip(item.id));
    row.append(remove);
    list.append(row);
    if (focusedId === item.id) {
      row.querySelector('[data-clip-action="' + focusAction + '"]')?.focus({preventScroll: true});
    }
  }
  $("clip-count").textContent = state.clips.length;
  const index = state.clips.findIndex((item) => item.id === state.selected);
  $("move-up").disabled = index <= 0;
  $("move-down").disabled = index < 0 || index >= state.clips.length - 1;
  $("remove-clip").disabled = index < 0 || state.removing.has(state.selected);
}

function selectClip(id) {
  if (state.selected === id) return;
  state.selected = id;
  state.position = 0;
  state.frameMode = false;
  state.loaded = false;
  clearTimeout(frameTimer);
  video.pause();
  video.removeAttribute("src");
  $("still").removeAttribute("src");
  const item = clip();
  if (item) {
    if (!state.ranges.has(id)) {
      state.ranges.set(id, {start: formatTime(0), end: formatTime(item.duration), split: formatTime(item.duration / 2)});
    }
    video.src = "/clip/" + item.id + "/media";
  }
  video.load();
  scrub.max = item ? item.duration : 1;
  $("empty-monitor").hidden = Boolean(item);
  $("preview-name").textContent = item?.name || "";
  $("preview-name").title = item?.name || "";
  $("source-size").hidden = !item;
  $("source-size").textContent = item ? item.width + " × " + item.height + " · " + item.codec.toUpperCase() : "";
  $("duration").textContent = " / " + formatTime(item?.duration || 0);
  $("ticks").replaceChildren(...[0, .25, .5, .75, 1].map((point) =>
    element("span", "", formatTime(point * (item?.duration || 0), false))));
  refreshTransport();
  resizePreview();
  renderLibrary();
  renderSettings();
}

function resizePreview() {
  const item = clip();
  if (!item) return;
  const monitor = $("monitor");
  const aspect = item.display_aspect;
  const height = Math.min(monitor.clientHeight, monitor.clientWidth / aspect);
  preview.style.height = height + "px";
  preview.style.width = height * aspect + "px";
  $("shorts-guides").style.setProperty("--crop-width", Math.min(100, 100 * 4 / 3 / aspect) + "%");
}

function refreshTransport() {
  const item = clip();
  preview.hidden = !item;
  video.hidden = state.frameMode;
  $("still").hidden = !state.frameMode;
  $("frame-note").hidden = !state.frameMode;
  $("play").disabled = !item || !state.loaded || state.frameMode;
  $("jump-start").disabled = !item;
  $("jump-end").disabled = !item;
  $("fullscreen").disabled = !item;
  scrub.disabled = !item;
  track.classList.toggle("has-clip", Boolean(item));
  $("fullscreen").title = document.fullscreenElement ? "전체 화면 닫기" : "전체 화면";
  $("fullscreen").setAttribute("aria-label", $("fullscreen").title);
  updatePosition(state.position);
  updatePlayButton();
}

function updatePosition(time) {
  const item = clip();
  state.position = Math.max(0, Math.min(item?.duration || 0, time));
  scrub.value = state.position;
  $("play-time").textContent = formatTime(state.position);
  scrub.setAttribute("aria-valuetext", formatTime(state.position));
  track.style.setProperty("--position", (item ? 100 * state.position / item.duration : 0) + "%");
}

function requestFrame() {
  const item = clip();
  if (item) $("still").src = "/clip/" + item.id + "/frame?t=" + state.position.toFixed(3);
}

function seek(time) {
  if (!clip()) return;
  updatePosition(time);
  if (state.frameMode) {
    clearTimeout(frameTimer);
    frameTimer = setTimeout(requestFrame, 110);
  } else if (state.loaded) {
    video.currentTime = Math.min(state.position, Number.isFinite(video.duration) ? video.duration : state.position);
  }
}

function updatePlayButton() {
  const name = video.paused ? "재생" : "일시정지";
  $("play").replaceChildren(icon(video.paused ? "play" : "pause"));
  $("play").title = name;
  $("play").setAttribute("aria-label", name);
}

async function togglePlayback() {
  if (!state.loaded || state.frameMode) return;
  if (!video.paused) {
    video.pause();
    return;
  }
  try {
    await video.play();
  } catch (error) {
    if (error.name !== "AbortError") notify("영상 재생을 시작할 수 없습니다.", true);
  }
}

function suggestName() {
  if (state.explicitName) return;
  const item = state.mode === "remux" ? selectedBatch("remux")[0] : clip();
  const stem = item ? stemOf(item.name) : "영상";
  const target = state.mode === "scale" ? scaleTarget(item) : null;
  const scaled = target && !target.message ? "_" + Math.min(target.width, target.height) + "p" : "_scaled";
  $("filename").value = state.mode === "concat" ? "이어 붙인 영상" : item ? stem +
    {shorts: "_short", split: "", fast: "_clip", precise: "_clip", remux: "", scale: scaled}[editingMode()] : "";
}

function audioOptions() {
  const item = clip();
  const audio = $("audio");
  const isShorts = state.mode === "shorts";
  audio.replaceChildren();
  if (!item) {
    audio.add(new Option("영상 선택 후 설정", "none"));
    audio.disabled = true;
    return;
  }
  for (const channel of item.audio) {
    const extra = [channel.title, channel.language === "und" ? "" : channel.language,
      channel.codec.toUpperCase()].filter(Boolean).join(" · ");
    audio.add(new Option("트랙 " + (channel.index + 1) + (extra ? " · " + extra : ""), channel.index));
  }
  if (!isShorts && item.audio.length > 1) audio.add(new Option("모든 오디오 트랙", "all"));
  audio.add(new Option("오디오 없음", "none"));
  audio.disabled = !item.audio.length;
  const index = isShorts ? 1 : 2;
  const defaultTrack = !item.audio.length ? "none" : state.mode === "scale"
    ? (item.audio.length > 1 ? "all" : "0") : String(item.audio.length > index ? index : 0);
  audio.value = state.audio.get(item.id + state.mode) || defaultTrack;
}

function renderSettings() {
  const item = clip();
  const split = editingMode() === "split";
  $("settings-title").textContent = modeNames[state.mode] + " 설정";
  $("cut-controls").hidden = state.mode !== "cut";
  $("concat-controls").hidden = state.mode !== "concat";
  $("shorts-controls").hidden = state.mode !== "shorts";
  $("remux-controls").hidden = state.mode !== "remux";
  $("scale-controls").hidden = state.mode !== "scale";
  $("range-controls").hidden = !usesRange();
  $("point-actions").hidden = !usesRange();
  $("audio-controls").hidden = !usesRange() || split;
  $("cut-hint").textContent = cutHints[$("cut-mode").value];
  $("shorts-guides").hidden = state.mode !== "shorts" || !item || item.display_aspect <= 4 / 3;
  $("start-label").textContent = split ? "분할 시간" : "시작 시간";
  $("set-start").querySelector("span").textContent = split ? "분할 위치 지정" : "시작 지정";
  $("set-start").disabled = !item;
  $("set-end").disabled = !item;
  $("set-end").hidden = split;
  $("end-field").hidden = split;
  $("start-time").disabled = !item;
  $("end-time").disabled = !item;
  const range = state.ranges.get(state.selected);
  $("start-time").value = (split ? range?.split : range?.start) || formatTime(0);
  $("end-time").value = range?.end || formatTime(0);
  const mp4Only = state.mode === "shorts" || state.mode === "remux";
  $("file-format").disabled = mp4Only;
  $("file-format").value = mp4Only ? "mp4" : state.outputFormat;
  audioOptions();
  suggestName();
  renderRemuxNames();
  renderEstimate();
}

function getRange() {
  const item = clip();
  const split = editingMode() === "split";
  const start = readTime($("start-time").value);
  const end = split ? item?.duration : readTime($("end-time").value);
  let message = "";
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    message = "시:분:초 또는 초 단위로 입력해 주세요.";
  } else if (split && !(start > 0 && start < end)) {
    message = "영상의 시작과 끝 사이를 선택해 주세요.";
  } else if (!split && !(start >= 0 && start < end && end <= item.duration + .0005 && start < item.duration)) {
    message = "시작·종료 시간을 영상 길이 안에서 확인해 주세요.";
  }
  return {start, end, message};
}

function renderEstimate() {
  const item = clip();
  const concat = state.mode === "concat";
  const remux = state.mode === "remux";
  const batch = concat || remux;
  const split = editingMode() === "split";
  const range = item && usesRange() ? getRange() : null;
  const hasSelection = Boolean(range && !range.message);
  track.classList.toggle("has-selection", hasSelection);
  if (hasSelection) {
    track.style.setProperty("--in", (100 * range.start / item.duration) + "%");
    track.style.setProperty("--out", (100 * Math.min(range.end, item.duration) / item.duration) + "%");
  }
  $("range-error").hidden = !range?.message;
  $("range-error").textContent = range?.message || "";
  const items = batch ? selectedBatch(state.mode) : [];
  const count = items.length;
  const estimate = batch && count ? items.reduce((total, current) => total + current.duration, 0)
    : hasSelection ? Math.min(range.end, item.duration) - range.start : null;
  $("estimate-label").textContent = split ? "선택 길이 · 앞부분 / 뒷부분" : batch && count
    ? "예상 길이 · " + count + "개" : editingMode() === "fast" ? "선택 길이" : "예상 길이";
  $("estimate").textContent = estimate === null ? "—" : split
    ? formatTime(range.start, false) + " / " + formatTime(estimate, false) : formatTime(estimate);
  const output = $("output-directory").value.trim();
  const changed = output !== state.defaultOutput;
  $("save-default-output").disabled = !state.defaultOutput || state.savingDefault || !output || !changed;
  $("use-default-output").disabled = !state.defaultOutput || state.savingDefault || !changed;
  $("output-name-controls").hidden = remux;
  $("remux-names").hidden = !remux || !count;
  const namesReady = remux ? items.every((current) => !nameProblem(remuxName(current)))
    : Boolean($("filename").value.trim());
  const scale = state.mode === "scale";
  if (scale) renderScale();
  const scaleReady = !scale || !scaleTarget(item)?.message;
  const readyToExport = (batch ? count >= (concat ? 2 : 1) : hasSelection) && scaleReady;
  $("export-button").disabled = !state.ready || state.importing || running() ||
    !readyToExport || !namesReady || !output;
}

function keepRange(event) {
  const range = state.ranges.get(state.selected);
  if (!range) return;
  const key = event.target.id === "end-time" ? "end" : editingMode() === "split" ? "split" : "start";
  range[key] = event.target.value;
  renderEstimate();
}

function setPoint(id) {
  if (!clip()) return;
  const field = $(id);
  field.value = formatTime(state.position);
  field.dispatchEvent(new Event("input"));
}

function addClip(item) {
  state.clips.push(item);
  if (!state.selected) selectClip(item.id);
  else {
    renderLibrary();
    renderRemuxNames();
    renderEstimate();
  }
}

function setImporting(value) {
  state.importing = value;
  for (const id of ["open-button", "open-path", "drop-zone"]) {
    $(id).disabled = !state.ready || value;
  }
  renderEstimate();
}

function upload(file, update) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", "/api/upload");
    request.setRequestHeader("X-Studio-Token", token);
    request.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.responseType = "json";
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) update(event.loaded / event.total);
    };
    request.onload = () => {
      if (request.status === 201 && request.response) resolve(request.response);
      else reject(new Error(request.response?.error || "가져오기를 완료할 수 없습니다."));
    };
    request.onerror = () => reject(new Error("편집기 서버 연결이 끊어졌습니다."));
    request.send(file);
  });
}

async function importFiles(files, fromPaths = false) {
  if (!state.ready || state.importing || !files.length) return;
  setImporting(true);
  const status = $("import-progress");
  const description = status.querySelector(".import-description");
  const progress = status.querySelector("progress");
  status.hidden = false;
  try {
    for (const file of files) {
      description.textContent = file.name + (fromPaths ? " 분석 중" : " 로컬 복사 중");
      if (fromPaths) progress.removeAttribute("value");
      else progress.value = 0;
      try {
        const item = fromPaths ? await api("/api/open", {path: file.path}) :
          await upload(file, (fraction) => {
            progress.value = Math.round(fraction * 100);
            if (fraction === 1) description.textContent = file.name + " 분석 중";
          });
        addClip(item);
      } catch (error) {
        notify(file.name + " · " + error.message, true);
      }
    }
  } finally {
    status.hidden = true;
    setImporting(false);
  }
}

async function openFiles() {
  if (!state.ready || state.importing) return;
  if (!state.nativeFilePicker) {
    $("file-input").click();
    return;
  }
  setImporting(true);
  let paths = [];
  try {
    const result = await api("/api/pick-files", {});
    paths = result.paths;
  } catch (error) {
    notify(error.message, true);
  } finally {
    setImporting(false);
  }
  await importPaths(paths);
}

function importPaths(paths) {
  return importFiles(paths.map((path) => ({path, name: path.split(/[\\/]/).pop()})), true);
}

function moveClip(change) {
  const index = state.clips.findIndex((item) => item.id === state.selected);
  const target = index + change;
  if (index < 0 || target < 0 || target >= state.clips.length) return;
  const [item] = state.clips.splice(index, 1);
  state.clips.splice(target, 0, item);
  renderLibrary();
  renderRemuxNames();
}

async function removeClip(id) {
  if (!id || state.removing.has(id)) return;
  state.removing.add(id);
  try {
    await api("/api/remove", {id});
    const index = state.clips.findIndex((item) => item.id === id);
    if (index < 0) return;
    const restoreFocus = document.activeElement.dataset.clipId === id;
    state.clips.splice(index, 1);
    for (const excluded of Object.values(state.excluded)) excluded.delete(id);
    state.ranges.delete(id);
    state.remuxNames.delete(id);
    for (const mode of Object.keys(modeNames)) state.audio.delete(id + mode);
    if (state.selected === id) selectClip(state.clips[Math.min(index, state.clips.length - 1)]?.id || null);
    else {
      renderLibrary();
      renderRemuxNames();
      renderEstimate();
    }
    if (restoreFocus) {
      const next = $("clip-list").querySelector(".selected .clip-button");
      (next || $("open-button")).focus({preventScroll: true});
    }
    notify("목록에서 제거했습니다.");
  } catch (error) {
    state.removing.delete(id);
    renderLibrary();
    notify(error.message, true);
  } finally {
    state.removing.delete(id);
  }
}

function hideDone() {
  clearTimeout(doneTimer);
  $("done-banner").hidden = true;
}

function showDone(job) {
  const banner = $("done-banner");
  const names = job.files.map((file) => file.name);
  $("done-title").textContent = (jobNames[job.mode] || "내보내기") + " 완료";
  $("done-files").textContent = names.length > 2
    ? names.slice(0, 2).join(", ") + " 외 " + (names.length - 2) + "개" : names.join(", ");
  $("done-files").title = names.join("\n");
  $("done-folder").textContent = job.output_dir;
  $("done-folder").title = job.output_dir;
  banner.hidden = false;
  banner.classList.remove("enter");
  void banner.offsetWidth;
  banner.classList.add("enter");
  clearTimeout(doneTimer);
  doneTimer = setTimeout(hideDone, 12000);
}

function showJob(job, open = false) {
  const changed = state.job?.id !== job.id || state.job?.status !== job.status;
  // Only celebrate jobs started (or still running) in this window, not results restored on reload.
  const finished = job.status === "done" && state.watchJob === job.id;
  if (job.status !== "running" && state.watchJob === job.id) state.watchJob = null;
  state.job = job;
  clearTimeout(pollTimer);
  if (open && !jobDialog.open) jobDialog.showModal();
  const busy = job.status === "running";
  const done = job.status === "done";
  $("job-title").textContent = busy ? "영상 내보내는 중" : done ? "내보내기 완료" :
    job.status === "cancelled" ? "내보내기 취소" : "내보내기 실패";
  $("job-progress-row").hidden = !busy && !done;
  $("job-progress").value = job.progress;
  $("job-percent").textContent = job.progress + "%";
  $("cancel-job").hidden = !busy;
  $("show-job").hidden = false;
  $("show-job").classList.toggle("done", done);
  $("show-job").replaceChildren(...(done ? [icon("check")] : []),
    busy ? "내보내는 중 · " + job.progress + "%" : $("job-title").textContent);
  $("job-message").textContent = busy ? "FFmpeg가 영상을 처리하고 있습니다." :
    done ? "저장 폴더\n" + job.output_dir : job.error;
  $("job-message").classList.toggle("inline-error", job.status === "failed");
  $("output-files").replaceChildren(...job.files.map((file) => {
    const link = element("a", "button secondary");
    link.href = file.url;
    link.download = file.name;
    link.append(icon("download"), file.name);
    return link;
  }));
  renderEstimate();
  if (changed) renderLibrary();
  if (busy) pollTimer = setTimeout(pollJob, 460);
  if (finished) {
    if (jobDialog.open) jobDialog.close();
    showDone(job);
  }
}

async function pollJob() {
  try {
    const job = await api("/api/job");
    if (job) {
      showJob(job);
    } else {
      state.job = null;
      jobDialog.close();
      $("show-job").hidden = true;
      renderEstimate();
      notify("편집기가 다시 시작되었습니다. 영상을 다시 열어 주세요.", true);
    }
  } catch {
    $("job-message").textContent = "편집기 연결을 다시 확인하고 있습니다.";
    pollTimer = setTimeout(pollJob, 1800);
  }
}

async function exportVideo(event) {
  event.preventDefault();
  if ($("export-button").disabled) return;
  const mode = editingMode();
  const audio = $("audio").value;
  const options = {
    mode, format: $("file-format").value, name: $("filename").value, output_dir: $("output-directory").value,
    clips: usesRange() ? [state.selected] : selectedBatch(mode).map((item) => item.id),
    audio: /^\d+$/.test(audio) ? Number(audio) : audio,
  };
  if (usesRange()) {
    const {start, end} = getRange();
    Object.assign(options, {start, end});
  }
  if (mode === "remux") options.names = selectedBatch(mode).map(remuxName);
  if (mode === "scale") {
    const {width, height} = scaleTarget(clip());
    Object.assign(options, {width, height, scale_filter: $("scale-filter").value, encoder: $("scale-encoder").value});
  }
  state.sending = true;
  renderEstimate();
  try {
    $("cancel-job").disabled = false;
    const job = await api("/api/export", options);
    state.watchJob = job.id;
    hideDone();
    showJob(job, job.status === "running");
  } catch (error) {
    notify(error.message, true);
  } finally {
    state.sending = false;
    renderEstimate();
  }
}

for (const button of modes) {
  button.addEventListener("click", () => {
    state.mode = button.dataset.mode;
    for (const mode of modes) mode.setAttribute("aria-pressed", String(mode === button));
    renderLibrary();
    renderSettings();
  });
}
$("cut-mode").addEventListener("change", renderSettings);
for (const id of ["scale-target", "scale-width", "scale-height"]) {
  $(id).addEventListener(id === "scale-target" ? "change" : "input", () => {
    suggestName();
    renderEstimate();
  });
}
$("scale-filter").addEventListener("change", renderEstimate);
$("scale-encoder").addEventListener("change", renderEstimate);
$("file-format").addEventListener("change", (event) => state.outputFormat = event.target.value);
$("audio").addEventListener("change", (event) => state.audio.set(state.selected + state.mode, event.target.value));
$("filename").addEventListener("input", (event) => {
  state.explicitName = Boolean(event.target.value.trim());
  renderEstimate();
});
$("output-directory").addEventListener("input", renderEstimate);
$("use-default-output").addEventListener("click", () => {
  $("output-directory").value = state.defaultOutput;
  renderEstimate();
});
$("save-default-output").addEventListener("click", async () => {
  const field = $("output-directory");
  const path = field.value;
  state.savingDefault = true;
  renderEstimate();
  try {
    const result = await api("/api/default-output", {path});
    state.defaultOutput = result.path;
    $("use-default-output").title = result.path;
    if (field.value === path) field.value = result.path;
    notify("기본 저장 폴더를 변경했습니다.");
  } catch (error) {
    notify(error.message, true);
  } finally {
    state.savingDefault = false;
    renderEstimate();
  }
});
$("pick-output-directory").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const field = $("output-directory");
    const result = await api("/api/pick-folder", {path: field.value});
    if (result.path) field.value = result.path;
    renderEstimate();
  } catch (error) {
    notify(error.message, true);
  } finally {
    button.disabled = false;
  }
});
$("start-time").addEventListener("input", keepRange);
$("end-time").addEventListener("input", keepRange);
$("set-start").addEventListener("click", () => setPoint("start-time"));
$("set-end").addEventListener("click", () => setPoint("end-time"));
$("move-up").addEventListener("click", () => moveClip(-1));
$("move-down").addEventListener("click", () => moveClip(1));
$("remove-clip").addEventListener("click", () => removeClip(state.selected));
$("play").addEventListener("click", togglePlayback);
$("jump-start").addEventListener("click", () => seek(0));
$("jump-end").addEventListener("click", () => seek(clip()?.duration || 0));
$("fullscreen").addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await $("monitor").requestFullscreen();
  } catch {
    notify("이 창에서는 전체 화면을 열 수 없습니다.", true);
  }
});
document.addEventListener("fullscreenchange", refreshTransport);
scrub.addEventListener("input", () => seek(Number(scrub.value)));
scrub.addEventListener("keydown", (event) => {
  const action = {ArrowLeft: -1, ArrowDown: -1, ArrowUp: 1, ArrowRight: 1}[event.key];
  if (action) {
    event.preventDefault();
    seek(state.position + action * (event.shiftKey ? .1 : 1));
  }
});
video.addEventListener("loadedmetadata", () => {
  state.loaded = true;
  if (state.position > 0) seek(state.position);
  refreshTransport();
});
video.addEventListener("timeupdate", () => {
  if (state.loaded && !state.frameMode) updatePosition(video.currentTime);
});
for (const name of ["play", "pause", "ended"]) video.addEventListener(name, updatePlayButton);
video.addEventListener("error", () => {
  if (!clip() || !video.getAttribute("src")) return;
  state.frameMode = true;
  refreshTransport();
  requestFrame();
});
new ResizeObserver(resizePreview).observe($("monitor"));

for (const id of ["open-button", "drop-zone"]) $(id).addEventListener("click", openFiles);
$("file-input").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  importFiles(files);
});
$("open-path").addEventListener("click", () => {
  $("path-error").hidden = true;
  pathDialog.showModal();
  $("path-input").focus();
});
$("close-path").addEventListener("click", () => pathDialog.close());
$("path-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.importing) return;
  const errorBox = $("path-error");
  const submit = $("submit-path");
  errorBox.hidden = true;
  submit.disabled = true;
  submit.textContent = "분석 중…";
  setImporting(true);
  try {
    addClip(await api("/api/open", {path: $("path-input").value}));
    pathDialog.close();
    $("path-input").value = "";
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
    if (!pathDialog.open && !jobDialog.open) pathDialog.showModal();
  } finally {
    submit.disabled = false;
    submit.textContent = "열기";
    setImporting(false);
  }
});

let dragDepth = 0;
const overlay = $("drop-overlay");
let dropTimer;
if (nativeDrop) {
  $("drop-zone").querySelector("small").textContent = "원본 경로에서 바로 열기";
  webview.addEventListener("message", (event) => {
    if (event.data?.type !== "movieclip-drop" || !dropTimer) return;
    clearTimeout(dropTimer);
    dropTimer = undefined;
    setImporting(false);
    if (event.data.paths.length) importPaths(event.data.paths);
    else notify("탐색기에서 영상 파일을 다시 놓아 주세요.", true);
  });
}
document.addEventListener("dragenter", (event) => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  dragDepth += 1;
  overlay.hidden = !state.ready || state.importing || pathDialog.open || jobDialog.open;
});
document.addEventListener("dragover", (event) => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = overlay.hidden ? "none" : "copy";
});
document.addEventListener("dragleave", (event) => {
  if (!event.dataTransfer.types.includes("Files")) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) overlay.hidden = true;
});
document.addEventListener("drop", (event) => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  dragDepth = 0;
  overlay.hidden = true;
  if (!state.ready || state.importing || jobDialog.open || pathDialog.open) return;
  const files = Array.from(event.dataTransfer.files);
  if (!files.length) return;
  if (!nativeDrop) {
    importFiles(files);
    return;
  }
  try {
    webview.postMessageWithAdditionalObjects("movieclip-drop", files);
    setImporting(true);
    dropTimer = setTimeout(() => {
      dropTimer = undefined;
      setImporting(false);
      notify("파일 경로를 받지 못했습니다. 탐색기에서 영상을 다시 놓아 주세요.", true);
    }, 5000);
  } catch {
    notify("파일 경로를 읽을 수 없습니다. 탐색기에서 영상을 다시 놓아 주세요.", true);
  }
});
window.addEventListener("blur", () => {
  dragDepth = 0;
  overlay.hidden = true;
});

$("export-form").addEventListener("submit", exportVideo);
$("close-job").addEventListener("click", () => jobDialog.close());
$("show-job").addEventListener("click", () => {
  hideDone();
  jobDialog.showModal();
});
$("done-close").addEventListener("click", hideDone);
$("done-details").addEventListener("click", () => {
  hideDone();
  if (!jobDialog.open) jobDialog.showModal();
});
$("done-banner").addEventListener("mouseenter", () => clearTimeout(doneTimer));
$("done-banner").addEventListener("mouseleave", () => {
  clearTimeout(doneTimer);
  doneTimer = setTimeout(hideDone, 4000);
});
$("cancel-job").addEventListener("click", async () => {
  $("cancel-job").disabled = true;
  try {
    await api("/api/cancel", {id: state.job.id});
  } catch (error) {
    $("cancel-job").disabled = false;
    $("job-message").textContent = error.message;
  }
});
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || pathDialog.open || jobDialog.open) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "o") {
    event.preventDefault();
    openFiles();
  } else if (event.key === "Delete" && event.target.closest(".library") &&
             !event.target.closest("input, select, textarea")) {
    event.preventDefault();
    removeClip(event.target.dataset.clipId || state.selected);
  } else if (event.code === "Space" && !event.target.closest("button, input, select, textarea, a") &&
             !$("play").disabled) {
    event.preventDefault();
    togglePlayback();
  }
});

async function init() {
  setImporting(false);
  renderSettings();
  selectClip(null);
  $("ticks").replaceChildren(...Array.from({length: 5}, () => element("span", "", "00:00:00")));
  try {
    const workspace = await api("/api/state");
    state.ready = workspace.ready;
    state.nativeFilePicker = workspace.file_picker;
    state.clips = workspace.clips;
    state.defaultOutput = workspace.default_output_dir;
    $("output-directory").value = state.defaultOutput;
    $("use-default-output").title = state.defaultOutput;
    $("pick-output-directory").hidden = !workspace.folder_picker;
    if (state.clips.length) selectClip(state.clips[0].id);
    else renderLibrary();
    $("engine-status").textContent = state.ready ? "FFmpeg 연결됨" : "FFmpeg 설치 필요";
    $("engine-lamp").classList.add(state.ready ? "ready" : "error");
    if (workspace.job?.status === "running") state.watchJob = workspace.job.id;
    if (workspace.job) showJob(workspace.job);
  } catch {
    $("engine-lamp").classList.add("error");
    $("engine-status").textContent = "편집기 연결 끊김";
  } finally {
    setImporting(false);
  }
}

init();
