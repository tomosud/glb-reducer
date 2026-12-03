import type { Document, WebIO } from '@gltf-transform/core';
import { Viewer, type PoseAxis } from './viewer';
import {
  createIO,
  formatBytes,
  getStats,
  readModelFiles,
  reduceDocument,
  toGLB,
} from './pipeline';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const canvas = $<HTMLCanvasElement>('canvas');
const viewport = $<HTMLDivElement>('viewport');
const dropzone = $<HTMLDivElement>('dropzone');
const fileInput = $<HTMLInputElement>('fileInput');
const fileName = $<HTMLParagraphElement>('fileName');
const statusEl = $<HTMLDivElement>('status');
const busyEl = $<HTMLDivElement>('busy');

const ratioInput = $<HTMLInputElement>('ratio');
const ratioVal = $<HTMLSpanElement>('ratioVal');
const errorInput = $<HTMLInputElement>('errorTol');
const errorVal = $<HTMLSpanElement>('errorVal');
const lockBorder = $<HTMLInputElement>('lockBorder');
const weldTol = $<HTMLInputElement>('weldTol');
const reduceBtn = $<HTMLButtonElement>('reduceBtn');
const showOriginalBtn = $<HTMLButtonElement>('showOriginal');
const showReducedBtn = $<HTMLButtonElement>('showReduced');
const downloadBtn = $<HTMLButtonElement>('downloadBtn');

const poseAmount = $<HTMLInputElement>('poseAmount');
const poseVal = $<HTMLSpanElement>('poseVal');
const poseAxis = $<HTMLSelectElement>('poseAxis');
const clipSelect = $<HTMLSelectElement>('clipSelect');

const envSelect = $<HTMLSelectElement>('envSelect');
const exposure = $<HTMLInputElement>('exposure');
const exposureVal = $<HTMLSpanElement>('exposureVal');
const envRot = $<HTMLInputElement>('envRot');
const envRotVal = $<HTMLSpanElement>('envRotVal');
const bgVisible = $<HTMLInputElement>('bgVisible');
const gridVisible = $<HTMLInputElement>('gridVisible');

const HDRIS = [
  { key: 'studio', label: 'スタジオライト (HDR)', url: 'hdri/studio_small_08_1k.hdr' },
  { key: 'sunset', label: 'ヴェネツィア夕景 (HDR)', url: 'hdri/venice_sunset_1k.hdr' },
  { key: 'outdoor', label: '屋外 薄曇り (HDR)', url: 'hdri/kloofendal_48d_partly_cloudy_puresky_1k.hdr' },
];

interface AppState {
  io: WebIO | null;
  name: string;
  originalDoc: Document | null;
  originalBytes: Uint8Array | null;
  reducedBytes: Uint8Array | null;
  view: 'original' | 'reduced';
  skinned: boolean;
}

const state: AppState = {
  io: null,
  name: '',
  originalDoc: null,
  originalBytes: null,
  reducedBytes: null,
  view: 'original',
  skinned: false,
};

const viewer = new Viewer(canvas);

// ---------- helpers ----------

function status(msg: string, isError = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', isError);
}

async function withBusy<T>(msg: string, fn: () => Promise<T>): Promise<T> {
  busyEl.textContent = msg;
  busyEl.classList.add('show');
  await new Promise((r) => setTimeout(r, 30)); // let the overlay paint
  try {
    return await fn();
  } finally {
    busyEl.classList.remove('show');
  }
}

function friendlyError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/draco/i.test(msg)) {
    return 'Draco 圧縮された glTF は未対応です。圧縮なしで書き出したファイルを使用してください。';
  }
  return msg;
}

const errorFromSlider = (v: number) => 10 ** (-4 + (v / 100) * 4); // 0.0001 .. 1
const exposureFromSlider = (v: number) => 2 ** (v / 10); // 0.125 .. 8

// ---------- stats ----------

function updateStats() {
  const set = (id: string, text: string) => ($<HTMLTableCellElement>(id).textContent = text);
  if (state.originalDoc && state.originalBytes) {
    const s = getStats(state.originalDoc);
    set('triBefore', s.triangles.toLocaleString());
    set('vertBefore', s.vertices.toLocaleString());
    set('sizeBefore', formatBytes(state.originalBytes.length));
  } else {
    set('triBefore', '-');
    set('vertBefore', '-');
    set('sizeBefore', '-');
  }
  if (state.reducedBytes && reducedDoc) {
    const s = getStats(reducedDoc);
    const before = getStats(state.originalDoc!);
    const pct = before.triangles > 0 ? ((s.triangles / before.triangles) * 100).toFixed(1) : '-';
    set('triAfter', `${s.triangles.toLocaleString()} (${pct}%)`);
    set('vertAfter', s.vertices.toLocaleString());
    set('sizeAfter', formatBytes(state.reducedBytes.length));
  } else {
    set('triAfter', '-');
    set('vertAfter', '-');
    set('sizeAfter', '-');
  }
}

let reducedDoc: Document | null = null;

// ---------- model loading ----------

async function displayBytes(bytes: Uint8Array, keepCamera: boolean) {
  const info = await viewer.loadGLB(bytes, keepCamera);
  state.skinned = info.skinned;

  // Pose UI
  poseAmount.disabled = !info.skinned;
  poseAxis.disabled = !info.skinned;
  $<HTMLParagraphElement>('poseHint').textContent = info.skinned
    ? `ボーン数に応じて全ボーンへ一定回転を加えます。スキニングの崩れ具合を確認してください。`
    : 'スキンメッシュを含むモデルを読み込むと有効になります。';

  // Animation clips
  clipSelect.innerHTML = '<option value="">(なし)</option>';
  for (const name of info.clipNames) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    clipSelect.appendChild(opt);
  }
  clipSelect.disabled = info.clipNames.length === 0;

  // Re-apply current pose / clip selection
  if (clipSelect.value) {
    viewer.playClip(clipSelect.value);
  } else {
    viewer.setPose(Number(poseAmount.value) / 100, poseAxis.value as PoseAxis);
  }
}

async function loadModel(files: File[]) {
  try {
    await withBusy('モデルを読み込み中…', async () => {
      if (!state.io) state.io = await createIO();
      const { doc, name } = await readModelFiles(state.io, files);
      const bytes = await toGLB(state.io, doc);
      state.originalDoc = doc;
      state.originalBytes = bytes;
      state.name = name;
      state.reducedBytes = null;
      reducedDoc = null;
      state.view = 'original';

      await displayBytes(bytes, false);

      fileName.textContent = `${name} (${formatBytes(bytes.length)})`;
      reduceBtn.disabled = false;
      showOriginalBtn.disabled = true;
      showReducedBtn.disabled = true;
      showOriginalBtn.classList.add('active');
      showReducedBtn.classList.remove('active');
      downloadBtn.disabled = true;
      updateStats();

      const s = getStats(doc);
      status(
        `読み込み完了: ${name}\n三角形 ${s.triangles.toLocaleString()} / 頂点 ${s.vertices.toLocaleString()}` +
          (state.skinned ? '\nスキンメッシュ検出 → ポーズテスト有効' : ''),
      );
    });
  } catch (err) {
    console.error(err);
    status(`読み込みエラー: ${friendlyError(err)}`, true);
  }
}

async function handleFiles(files: File[]) {
  const hdr = files.find((f) => /\.hdr$/i.test(f.name));
  if (hdr) {
    try {
      await viewer.setCustomEnvironmentHDR(hdr);
      ensureCustomEnvOption(hdr.name);
      status(`環境マップを適用: ${hdr.name}`);
    } catch (err) {
      status(`HDR 読み込みエラー: ${friendlyError(err)}`, true);
    }
  }
  const modelFiles = files.filter((f) => !/\.hdr$/i.test(f.name));
  if (modelFiles.some((f) => /\.(glb|gltf)$/i.test(f.name))) {
    await loadModel(modelFiles);
  }
}

// ---------- reduction ----------

async function runReduce() {
  if (!state.originalDoc || !state.io) return;
  const opts = {
    ratio: Number(ratioInput.value) / 100,
    error: errorFromSlider(Number(errorInput.value)),
    lockBorder: lockBorder.checked,
    weldDistance: Math.max(0, Number(weldTol.value) || 0),
  };
  try {
    await withBusy('リダクション中…', async () => {
      const doc = await reduceDocument(state.originalDoc!, opts);
      const bytes = await toGLB(state.io!, doc);
      reducedDoc = doc;
      state.reducedBytes = bytes;
      state.view = 'reduced';
      await displayBytes(bytes, true);
      showOriginalBtn.disabled = false;
      showReducedBtn.disabled = false;
      showOriginalBtn.classList.remove('active');
      showReducedBtn.classList.add('active');
      downloadBtn.disabled = false;
      updateStats();

      const before = getStats(state.originalDoc!);
      const after = getStats(doc);
      status(
        `リダクション完了\n三角形: ${before.triangles.toLocaleString()} → ${after.triangles.toLocaleString()}` +
          `\n頂点: ${before.vertices.toLocaleString()} → ${after.vertices.toLocaleString()}`,
      );
    });
  } catch (err) {
    console.error(err);
    status(`リダクションエラー: ${friendlyError(err)}`, true);
  }
}

async function switchView(view: 'original' | 'reduced') {
  const bytes = view === 'original' ? state.originalBytes : state.reducedBytes;
  if (!bytes || state.view === view) return;
  state.view = view;
  showOriginalBtn.classList.toggle('active', view === 'original');
  showReducedBtn.classList.toggle('active', view === 'reduced');
  await displayBytes(bytes, true);
  status(view === 'original' ? '表示: 元モデル' : '表示: 削減後モデル');
}

function download() {
  if (!state.reducedBytes) return;
  const buf = state.reducedBytes.slice().buffer;
  const blob = new Blob([buf], { type: 'model/gltf-binary' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.name}_reduced.glb`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

// ---------- environment ----------

function ensureCustomEnvOption(label: string) {
  let opt = envSelect.querySelector<HTMLOptionElement>('option[value="custom"]');
  if (!opt) {
    opt = document.createElement('option');
    opt.value = 'custom';
    envSelect.appendChild(opt);
  }
  opt.textContent = `カスタム: ${label}`;
  envSelect.value = 'custom';
}

async function applyEnvSelection() {
  const v = envSelect.value;
  if (v === 'room') {
    viewer.setRoomEnvironment();
    return;
  }
  if (v === 'custom') return; // already applied on drop
  const h = HDRIS.find((h) => h.key === v);
  if (!h) return;
  try {
    await withBusy('環境マップを読み込み中…', () => viewer.setEnvironmentHDR(h.key, h.url));
  } catch (err) {
    status(`環境マップの読み込みに失敗: ${friendlyError(err)}`, true);
    envSelect.value = 'room';
    viewer.setRoomEnvironment();
  }
}

// ---------- wiring ----------

for (const h of HDRIS) {
  const opt = document.createElement('option');
  opt.value = h.key;
  opt.textContent = h.label;
  envSelect.appendChild(opt);
}
envSelect.addEventListener('change', applyEnvSelection);

exposure.addEventListener('input', () => {
  const v = exposureFromSlider(Number(exposure.value));
  exposureVal.textContent = v.toFixed(2);
  viewer.setExposure(v);
});

envRot.addEventListener('input', () => {
  envRotVal.textContent = `${envRot.value}°`;
  viewer.setEnvRotationDeg(Number(envRot.value));
});

bgVisible.addEventListener('change', () => viewer.setBackgroundVisible(bgVisible.checked));
gridVisible.addEventListener('change', () => viewer.setGridVisible(gridVisible.checked));

ratioInput.addEventListener('input', () => (ratioVal.textContent = `${ratioInput.value}%`));
errorInput.value = '50';
errorInput.addEventListener('input', () => {
  errorVal.textContent = errorFromSlider(Number(errorInput.value)).toPrecision(2);
});
errorVal.textContent = errorFromSlider(50).toPrecision(2);

reduceBtn.addEventListener('click', runReduce);
showOriginalBtn.addEventListener('click', () => switchView('original'));
showReducedBtn.addEventListener('click', () => switchView('reduced'));
downloadBtn.addEventListener('click', download);

poseAmount.addEventListener('input', () => {
  poseVal.textContent = `${poseAmount.value}%`;
  viewer.setPose(Number(poseAmount.value) / 100, poseAxis.value as PoseAxis);
});
poseAxis.addEventListener('change', () => {
  viewer.setPose(Number(poseAmount.value) / 100, poseAxis.value as PoseAxis);
});
clipSelect.addEventListener('change', () => {
  const playing = clipSelect.value !== '';
  viewer.playClip(playing ? clipSelect.value : null);
  poseAmount.disabled = playing || !state.skinned;
  poseAxis.disabled = playing || !state.skinned;
});

// File input / drag & drop
dropzone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  if (fileInput.files?.length) handleFiles([...fileInput.files]);
  fileInput.value = '';
});

for (const el of [viewport, dropzone]) {
  el.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.classList.add('dragover');
  });
  el.addEventListener('dragleave', () => el.classList.remove('dragover'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    el.classList.remove('dragover');
    const files = e.dataTransfer?.files;
    if (files?.length) handleFiles([...files]);
  });
}
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

status('GLB / glTF ファイルをドロップしてください');
