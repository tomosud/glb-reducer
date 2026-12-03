import type { Document, WebIO } from '@gltf-transform/core';
import { PropertyBinding } from 'three';
import { Viewer, type PoseAxis, type WireMode } from './viewer';
import {
  buildWorkingDocument,
  createIO,
  ensureUniqueNodeNames,
  findDeletionBlocker,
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

const wireOff = $<HTMLButtonElement>('wireOff');
const wireOnly = $<HTMLButtonElement>('wireOnly');
const wireBoth = $<HTMLButtonElement>('wireBoth');
const jointsVisibleInput = $<HTMLInputElement>('jointsVisible');

const outlinerEl = $<HTMLDivElement>('outliner');
const deleteNodeBtn = $<HTMLButtonElement>('deleteNodeBtn');

const poseAmount = $<HTMLInputElement>('poseAmount');
const poseVal = $<HTMLSpanElement>('poseVal');
const poseAxis = $<HTMLSelectElement>('poseAxis');
const clipSelect = $<HTMLSelectElement>('clipSelect');
const resetPoseBtn = $<HTMLButtonElement>('resetPoseBtn');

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
  /** Loaded document; never mutated after load. */
  originalDoc: Document | null;
  originalBytes: Uint8Array | null;
  /** originalDoc with deletions applied (same object as originalDoc when no deletions). */
  workingDoc: Document | null;
  workingBytes: Uint8Array | null;
  reducedBytes: Uint8Array | null;
  view: 'original' | 'reduced';
  skinned: boolean;
  deletedNames: Set<string>;
  hiddenNames: Set<string>;
  selectedName: string | null;
  selectedIsJoint: boolean;
}

const state: AppState = {
  io: null,
  name: '',
  originalDoc: null,
  originalBytes: null,
  workingDoc: null,
  workingBytes: null,
  reducedBytes: null,
  view: 'original',
  skinned: false,
  deletedNames: new Set(),
  hiddenNames: new Set(),
  selectedName: null,
  selectedIsJoint: false,
};

let reducedDoc: Document | null = null;
const collapsed = new Set<string>();
let sanitizedToDoc = new Map<string, string>();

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

// ---------- stats / download ----------

function updateStats() {
  const set = (id: string, text: string) => ($<HTMLTableCellElement>(id).textContent = text);
  if (state.workingDoc && state.workingBytes) {
    const s = getStats(state.workingDoc);
    set('triBefore', s.triangles.toLocaleString());
    set('vertBefore', s.vertices.toLocaleString());
    set('sizeBefore', formatBytes(state.workingBytes.length));
  } else {
    set('triBefore', '-');
    set('vertBefore', '-');
    set('sizeBefore', '-');
  }
  if (state.reducedBytes && reducedDoc && state.workingDoc) {
    const s = getStats(reducedDoc);
    const before = getStats(state.workingDoc);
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

function updateDownloadState() {
  const reducedShown = state.view === 'reduced' && !!state.reducedBytes;
  const editedOriginal = state.view === 'original' && state.deletedNames.size > 0 && !!state.workingBytes;
  downloadBtn.disabled = !(reducedShown || editedOriginal);
}

// ---------- outliner ----------

function buildOutliner() {
  outlinerEl.innerHTML = '';
  const doc = state.view === 'reduced' && reducedDoc ? reducedDoc : state.workingDoc;
  if (!doc) {
    outlinerEl.innerHTML = '<p class="hint" style="margin:4px">モデル未読み込み</p>';
    return;
  }
  const root = doc.getRoot();
  sanitizedToDoc = new Map(
    root.listNodes().map((n) => [PropertyBinding.sanitizeNodeName(n.getName()), n.getName()]),
  );
  const joints = new Set(root.listSkins().flatMap((s) => s.listJoints()));
  const frag = document.createDocumentFragment();
  let count = 0;
  const LIMIT = 1500;

  type DocNode = ReturnType<typeof root.listNodes>[number];
  const addNode = (node: DocNode, depth: number) => {
    if (count++ > LIMIT) return;
    const name = node.getName();
    const kids = node.listChildren();
    const mesh = node.getMesh();
    let tris = 0;
    if (mesh) {
      for (const p of mesh.listPrimitives()) {
        const idx = p.getIndices();
        const pos = p.getAttribute('POSITION');
        tris += Math.floor((idx ? idx.getCount() : pos ? pos.getCount() : 0) / 3);
      }
    }
    const isJoint = joints.has(node);

    const row = document.createElement('div');
    row.className =
      'onode' + (isJoint ? ' joint' : '') + (state.selectedName === name ? ' selected' : '');
    row.style.paddingLeft = `${depth * 12 + 2}px`;

    const expanded = !collapsed.has(name);
    const tw = document.createElement('span');
    tw.className = 'tw';
    tw.textContent = kids.length ? (expanded ? '▾' : '▸') : '·';
    if (kids.length) {
      tw.onclick = (e) => {
        e.stopPropagation();
        collapsed.has(name) ? collapsed.delete(name) : collapsed.add(name);
        buildOutliner();
      };
    }

    const eye = document.createElement('span');
    eye.className = 'eye' + (state.hiddenNames.has(name) ? ' off' : '');
    eye.textContent = '👁';
    eye.title = '表示のみ切替 (出力に影響なし)';
    eye.onclick = (e) => {
      e.stopPropagation();
      toggleHidden(name);
    };

    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = (isJoint ? '◆ ' : mesh ? '▣ ' : '○ ') + name;

    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = mesh ? `▲${tris.toLocaleString()}` : '';

    row.append(tw, eye, nm, meta);
    row.onclick = () => selectNode(name, isJoint);
    frag.append(row);

    if (expanded) for (const k of kids) addNode(k, depth + 1);
  };

  for (const scene of root.listScenes()) {
    for (const n of scene.listChildren()) addNode(n, 0);
  }
  if (count > LIMIT) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.style.margin = '4px';
    p.textContent = `ノードが多いため ${LIMIT} 件で打ち切りました`;
    frag.append(p);
  }
  outlinerEl.append(frag);
}

function selectNode(name: string, isJoint: boolean) {
  state.selectedName = name;
  state.selectedIsJoint = isJoint;
  deleteNodeBtn.disabled = false;
  if (isJoint) {
    if (!jointsVisibleInput.checked) {
      jointsVisibleInput.checked = true;
      viewer.setJointsVisible(true);
    }
    viewer.selectBoneByDocName(name);
  } else {
    viewer.selectBoneByDocName(null);
  }
  buildOutliner();
}

viewer.onBoneSelected = (threeName) => {
  if (threeName) {
    state.selectedName = sanitizedToDoc.get(threeName) ?? threeName;
    state.selectedIsJoint = true;
  } else {
    state.selectedName = null;
    state.selectedIsJoint = false;
  }
  deleteNodeBtn.disabled = !state.selectedName;
  buildOutliner();
};

function toggleHidden(name: string) {
  if (state.hiddenNames.has(name)) {
    state.hiddenNames.delete(name);
    viewer.setVisibleByDocName(name, true);
  } else {
    state.hiddenNames.add(name);
    viewer.setVisibleByDocName(name, false);
  }
  buildOutliner();
}

async function rebuildWorking() {
  if (!state.io || !state.originalDoc) return;
  if (state.deletedNames.size === 0) {
    state.workingDoc = state.originalDoc;
    state.workingBytes = state.originalBytes;
    return;
  }
  state.workingDoc = await buildWorkingDocument(state.originalDoc, state.deletedNames);
  state.workingBytes = await toGLB(state.io, state.workingDoc);
}

async function deleteSelected() {
  if (!state.selectedName || !state.workingDoc) return;
  const blocker = findDeletionBlocker(state.workingDoc, state.selectedName);
  if (blocker) {
    status(blocker, true);
    return;
  }
  const name = state.selectedName;
  state.deletedNames.add(name);
  state.hiddenNames.delete(name);
  state.selectedName = null;
  state.selectedIsJoint = false;
  deleteNodeBtn.disabled = true;
  viewer.selectBoneByDocName(null);

  try {
    await withBusy('ノードを削除中…', async () => {
      await rebuildWorking();
      if (state.reducedBytes) {
        await runReduceInner(); // keep reduction in sync
      }
      const bytes = state.view === 'reduced' && state.reducedBytes ? state.reducedBytes : state.workingBytes!;
      await displayBytes(bytes, true);
      updateStats();
      updateDownloadState();
      buildOutliner();
      status(`削除: ${name}`);
    });
  } catch (err) {
    console.error(err);
    status(`削除エラー: ${friendlyError(err)}`, true);
  }
}

// ---------- model loading ----------

async function displayBytes(bytes: Uint8Array, keepCamera: boolean) {
  const info = await viewer.loadGLB(bytes, keepCamera);
  state.skinned = info.skinned;

  // Pose UI
  const playing = clipSelect.value !== '';
  poseAmount.disabled = !info.skinned || playing;
  poseAxis.disabled = !info.skinned || playing;
  resetPoseBtn.disabled = !info.skinned;
  $<HTMLParagraphElement>('poseHint').textContent = info.skinned
    ? 'スライダーで全ボーンに一定回転。ジョイント表示を ON にすると、球をクリック→ギズモで個別に回転できます (ダウンロードには反映されません)。'
    : 'スキンメッシュを含むモデルを読み込むと有効になります。';

  // Animation clips
  const prevClip = clipSelect.value;
  clipSelect.innerHTML = '<option value="">(なし)</option>';
  for (const name of info.clipNames) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    clipSelect.appendChild(opt);
  }
  clipSelect.disabled = info.clipNames.length === 0;
  if (prevClip && info.clipNames.includes(prevClip)) clipSelect.value = prevClip;

  // Re-apply hidden nodes, pose / clip selection
  for (const n of state.hiddenNames) viewer.setVisibleByDocName(n, false);
  if (clipSelect.value) {
    viewer.playClip(clipSelect.value);
  } else {
    viewer.setPose(Number(poseAmount.value) / 100, poseAxis.value as PoseAxis);
  }
  // Restore outliner selection of a joint (gizmo)
  if (state.selectedName && state.selectedIsJoint) {
    viewer.selectBoneByDocName(state.selectedName);
  }
}

async function loadModel(files: File[]) {
  try {
    await withBusy('モデルを読み込み中…', async () => {
      if (!state.io) state.io = await createIO();
      const { doc, name } = await readModelFiles(state.io, files);
      ensureUniqueNodeNames(doc);
      const bytes = await toGLB(state.io, doc);
      state.originalDoc = doc;
      state.originalBytes = bytes;
      state.workingDoc = doc;
      state.workingBytes = bytes;
      state.name = name;
      state.reducedBytes = null;
      reducedDoc = null;
      state.view = 'original';
      state.deletedNames.clear();
      state.hiddenNames.clear();
      state.selectedName = null;
      state.selectedIsJoint = false;
      collapsed.clear();
      deleteNodeBtn.disabled = true;
      clipSelect.value = '';

      await displayBytes(bytes, false);

      fileName.textContent = `${name} (${formatBytes(bytes.length)})`;
      reduceBtn.disabled = false;
      showOriginalBtn.disabled = true;
      showReducedBtn.disabled = true;
      showOriginalBtn.classList.add('active');
      showReducedBtn.classList.remove('active');
      updateStats();
      updateDownloadState();
      buildOutliner();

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

async function runReduceInner() {
  if (!state.workingDoc || !state.io) return;
  const opts = {
    ratio: Number(ratioInput.value) / 100,
    error: errorFromSlider(Number(errorInput.value)),
    lockBorder: lockBorder.checked,
    weldDistance: Math.max(0, Number(weldTol.value) || 0),
  };
  const doc = await reduceDocument(state.workingDoc, opts);
  const bytes = await toGLB(state.io, doc);
  reducedDoc = doc;
  state.reducedBytes = bytes;
}

async function runReduce() {
  if (!state.workingDoc || !state.io) return;
  try {
    await withBusy('リダクション中…', async () => {
      await runReduceInner();
      state.view = 'reduced';
      await displayBytes(state.reducedBytes!, true);
      showOriginalBtn.disabled = false;
      showReducedBtn.disabled = false;
      showOriginalBtn.classList.remove('active');
      showReducedBtn.classList.add('active');
      updateStats();
      updateDownloadState();
      buildOutliner();

      const before = getStats(state.workingDoc!);
      const after = getStats(reducedDoc!);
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
  const bytes = view === 'original' ? state.workingBytes : state.reducedBytes;
  if (!bytes || state.view === view) return;
  state.view = view;
  showOriginalBtn.classList.toggle('active', view === 'original');
  showReducedBtn.classList.toggle('active', view === 'reduced');
  await displayBytes(bytes, true);
  updateDownloadState();
  buildOutliner();
  status(view === 'original' ? '表示: 元モデル' : '表示: 削減後モデル');
}

function download() {
  const reduced = state.view === 'reduced' && state.reducedBytes;
  const bytes = reduced ? state.reducedBytes! : state.workingBytes;
  if (!bytes) return;
  const suffix = reduced ? '_reduced' : '_edit';
  const buf = bytes.slice().buffer;
  const blob = new Blob([buf], { type: 'model/gltf-binary' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.name}${suffix}.glb`;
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

// Wireframe mode
const wireButtons: [HTMLButtonElement, WireMode][] = [
  [wireOff, 'shaded'],
  [wireOnly, 'wire'],
  [wireBoth, 'both'],
];
for (const [btn, mode] of wireButtons) {
  btn.addEventListener('click', () => {
    for (const [b] of wireButtons) b.classList.toggle('active', b === btn);
    viewer.setWireMode(mode);
  });
}

jointsVisibleInput.addEventListener('change', () => {
  viewer.setJointsVisible(jointsVisibleInput.checked);
  if (!jointsVisibleInput.checked && state.selectedIsJoint) {
    state.selectedName = null;
    state.selectedIsJoint = false;
    deleteNodeBtn.disabled = true;
    buildOutliner();
  }
});

deleteNodeBtn.addEventListener('click', deleteSelected);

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
resetPoseBtn.addEventListener('click', () => {
  clipSelect.value = '';
  viewer.playClip(null);
  poseAmount.value = '0';
  poseVal.textContent = '0%';
  poseAmount.disabled = !state.skinned;
  poseAxis.disabled = !state.skinned;
  viewer.resetPose();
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
