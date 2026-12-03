import type { Document, WebIO } from '@gltf-transform/core';
import { PropertyBinding } from 'three';
import { Viewer, isTyping, type GizmoMode, type PoseAxis, type WireMode } from './viewer';
import {
  buildWorkingDocument,
  type NodeTRS,
  createIO,
  ensureUniqueNodeNames,
  findDeletionBlocker,
  formatBytes,
  getStats,
  listMorphTargets,
  mergeSplitMeshes,
  splitPrimitives,
  type SplitRecord,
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
const quantizeInput = $<HTMLInputElement>('quantizeOut');
const compressInput = $<HTMLInputElement>('compressOut');
const reduceBtn = $<HTMLButtonElement>('reduceBtn');
const showOriginalBtn = $<HTMLButtonElement>('showOriginal');
const showReducedBtn = $<HTMLButtonElement>('showReduced');
const downloadBtn = $<HTMLButtonElement>('downloadBtn');

const wireOff = $<HTMLButtonElement>('wireOff');
const wireOnly = $<HTMLButtonElement>('wireOnly');
const wireBoth = $<HTMLButtonElement>('wireBoth');
const gizmoMove = $<HTMLButtonElement>('gizmoMove');
const gizmoRotate = $<HTMLButtonElement>('gizmoRotate');
const jointsVisibleInput = $<HTMLInputElement>('jointsVisible');

const outlinerEl = $<HTMLDivElement>('outliner');
const outlinerAllBtn = $<HTMLButtonElement>('outlinerAll');
const outlinerMeshBtn = $<HTMLButtonElement>('outlinerMesh');
const deleteNodeBtn = $<HTMLButtonElement>('deleteNodeBtn');
const undoBtn = $<HTMLButtonElement>('undoBtn');
const redoBtn = $<HTMLButtonElement>('redoBtn');
const splitInput = $<HTMLInputElement>('splitOnLoad');
const keepSplitInput = $<HTMLInputElement>('keepSplit');

const morphList = $<HTMLDivElement>('morphList');
const morphDeleteBtn = $<HTMLButtonElement>('morphDeleteBtn');
const morphDeleteAllBtn = $<HTMLButtonElement>('morphDeleteAllBtn');
const morphResetBtn = $<HTMLButtonElement>('morphResetBtn');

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
  /** Total byte size of the dropped input files. */
  inputSize: number;
  /** Loaded document; never mutated after load. */
  originalDoc: Document | null;
  originalBytes: Uint8Array | null;
  /** originalDoc with deletions / node moves applied (same object when no edits). */
  workingDoc: Document | null;
  workingBytes: Uint8Array | null;
  reducedBytes: Uint8Array | null;
  view: 'original' | 'reduced';
  skinned: boolean;
  deletedNames: Set<string>;
  hiddenNames: Set<string>;
  nodeTransforms: Map<string, NodeTRS>;
  deletedMorphs: Map<string, Set<number>>;
  workingDirty: boolean;
  selectedName: string | null;
  selectedIsJoint: boolean;
}

const state: AppState = {
  io: null,
  name: '',
  inputSize: 0,
  originalDoc: null,
  originalBytes: null,
  workingDoc: null,
  workingBytes: null,
  reducedBytes: null,
  view: 'original',
  skinned: false,
  deletedNames: new Set(),
  hiddenNames: new Set(),
  nodeTransforms: new Map(),
  deletedMorphs: new Map(),
  workingDirty: false,
  selectedName: null,
  selectedIsJoint: false,
};

let reducedDoc: Document | null = null;
const collapsed = new Set<string>();
let sanitizedToDoc = new Map<string, string>();
let outlinerMeshOnly = false;
let splitRecords: SplitRecord[] = [];
let busy = false;

const viewer = new Viewer(canvas);

// ---------- helpers ----------

function status(msg: string, isError = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', isError);
}

async function withBusy<T>(msg: string, fn: () => Promise<T>): Promise<T> {
  const outer = !busy;
  busy = true;
  busyEl.textContent = msg;
  busyEl.classList.add('show');
  await new Promise((r) => setTimeout(r, 30)); // let the overlay paint
  try {
    return await fn();
  } finally {
    if (outer) {
      busy = false;
      busyEl.classList.remove('show');
    }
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
  if (state.workingDoc) {
    const s = getStats(state.workingDoc);
    set('triBefore', s.triangles.toLocaleString());
    set('vertBefore', s.vertices.toLocaleString());
    set('sizeBefore', formatBytes(state.inputSize));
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

function hasEdits(): boolean {
  if (state.deletedNames.size > 0 || state.nodeTransforms.size > 0) return true;
  for (const s of state.deletedMorphs.values()) if (s.size) return true;
  return false;
}

function updateDownloadState() {
  const reducedShown = state.view === 'reduced' && !!state.reducedBytes;
  const editedOriginal = state.view === 'original' && hasEdits() && !!state.workingDoc;
  downloadBtn.disabled = !(reducedShown || editedOriginal);
}

// ---------- undo / redo ----------

interface Snapshot {
  deleted: string[];
  hidden: string[];
  transforms: [string, NodeTRS][];
  morphs: [string, number[]][];
}

const undoStack: { snap: Snapshot; label: string }[] = [];
const redoStack: { snap: Snapshot; label: string }[] = [];

function snapshot(): Snapshot {
  return {
    deleted: [...state.deletedNames].sort(),
    hidden: [...state.hiddenNames].sort(),
    transforms: [...state.nodeTransforms].sort((a, b) => a[0].localeCompare(b[0])),
    morphs: [...state.deletedMorphs]
      .map(([k, v]) => [k, [...v].sort((a, b) => a - b)] as [string, number[]])
      .filter(([, v]) => v.length)
      .sort((a, b) => a[0].localeCompare(b[0])),
  };
}

function updateUndoButtons() {
  undoBtn.disabled = undoStack.length === 0;
  redoBtn.disabled = redoStack.length === 0;
  undoBtn.title = undoStack.length ? `元に戻す: ${undoStack[undoStack.length - 1].label} (Ctrl+Z)` : '元に戻す (Ctrl+Z)';
  redoBtn.title = redoStack.length ? `やり直し: ${redoStack[redoStack.length - 1].label} (Ctrl+Y)` : 'やり直し (Ctrl+Y)';
}

/** Call BEFORE changing the edit state. */
function pushHistory(label: string) {
  undoStack.push({ snap: snapshot(), label });
  if (undoStack.length > 200) undoStack.shift();
  redoStack.length = 0;
  updateUndoButtons();
}

function originalTRS(name: string): NodeTRS | null {
  const node = state.originalDoc?.getRoot().listNodes().find((n) => n.getName() === name);
  if (!node) return null;
  return {
    position: [...node.getTranslation()] as NodeTRS['position'],
    quaternion: [...node.getRotation()] as NodeTRS['quaternion'],
    scale: [...node.getScale()] as NodeTRS['scale'],
  };
}

async function restoreSnapshot(target: Snapshot, msg: string) {
  const cur = snapshot();
  const docChanged =
    JSON.stringify([cur.deleted, cur.morphs]) !== JSON.stringify([target.deleted, target.morphs]);
  const curT = new Map(cur.transforms);
  const newT = new Map(target.transforms);
  let transformsChanged = false;
  for (const name of new Set([...curT.keys(), ...newT.keys()])) {
    if (JSON.stringify(curT.get(name)) === JSON.stringify(newT.get(name))) continue;
    transformsChanged = true;
    const trs = newT.get(name) ?? originalTRS(name);
    if (trs) viewer.setLocalTRSByDocName(name, trs);
  }
  const hiddenBefore = new Set(cur.hidden);
  const hiddenAfter = new Set(target.hidden);

  state.deletedNames = new Set(target.deleted);
  state.hiddenNames = hiddenAfter;
  state.nodeTransforms = newT;
  state.deletedMorphs = new Map(target.morphs.map(([k, v]) => [k, new Set(v)]));
  if (state.selectedName && state.deletedNames.has(state.selectedName)) {
    state.selectedName = null;
    state.selectedIsJoint = false;
    deleteNodeBtn.disabled = true;
    viewer.selectByDocName(null);
  }
  updateUndoButtons();

  if (docChanged) {
    await applyEditsAndRefresh(msg);
    return;
  }
  for (const name of new Set([...hiddenBefore, ...hiddenAfter])) {
    if (hiddenBefore.has(name) !== hiddenAfter.has(name)) {
      viewer.setVisibleByDocName(name, !hiddenAfter.has(name));
    }
  }
  if (transformsChanged) state.workingDirty = true;
  updateDownloadState();
  buildOutliner();
  updateMorphPanel();
  status(msg);
}

async function undo() {
  if (busy) return;
  const entry = undoStack.pop();
  if (!entry) return;
  redoStack.push({ snap: snapshot(), label: entry.label });
  await restoreSnapshot(entry.snap, `元に戻しました: ${entry.label}`);
}

async function redo() {
  if (busy) return;
  const entry = redoStack.pop();
  if (!entry) return;
  undoStack.push({ snap: snapshot(), label: entry.label });
  await restoreSnapshot(entry.snap, `やり直しました: ${entry.label}`);
}

// ---------- outliner ----------

type DocNode = ReturnType<Document['getRoot']>['listNodes'] extends () => infer R
  ? R extends (infer N)[]
    ? N
    : never
  : never;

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
  viewer.knownNames = new Set(sanitizedToDoc.keys());
  const joints = new Set(root.listSkins().flatMap((s) => s.listJoints()));

  const meshDeep = new Map<DocNode, boolean>();
  const hasMeshDeep = (node: DocNode): boolean => {
    const cached = meshDeep.get(node);
    if (cached !== undefined) return cached;
    let v = !!node.getMesh();
    if (!v) v = node.listChildren().some((c) => hasMeshDeep(c as DocNode));
    meshDeep.set(node, v);
    return v;
  };

  const frag = document.createDocumentFragment();
  let count = 0;
  const LIMIT = 1500;

  const addNode = (node: DocNode, depth: number) => {
    if (outlinerMeshOnly && !hasMeshDeep(node)) return;
    if (count++ > LIMIT) return;
    const name = node.getName();
    const kids = node.listChildren() as DocNode[];
    const shownKids = outlinerMeshOnly ? kids.filter((k) => hasMeshDeep(k)) : kids;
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
    row.style.paddingLeft = `${depth * 10 + 2}px`;
    row.title = name;

    const expanded = !collapsed.has(name);
    const tw = document.createElement('span');
    tw.className = 'tw';
    tw.textContent = shownKids.length ? (expanded ? '▾' : '▸') : '·';
    if (shownKids.length) {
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

    if (expanded) for (const k of shownKids) addNode(k, depth + 1);
  };

  for (const scene of root.listScenes()) {
    for (const n of scene.listChildren()) addNode(n as DocNode, 0);
  }
  if (count > LIMIT) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.style.margin = '4px';
    p.textContent = `ノードが多いため ${LIMIT} 件で打ち切りました`;
    frag.append(p);
  }
  if (count === 0) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.style.margin = '4px';
    p.textContent = outlinerMeshOnly ? 'メッシュを含むノードがありません' : 'ノードがありません';
    frag.append(p);
  }
  outlinerEl.append(frag);
}

function selectNode(name: string | null, isJoint: boolean) {
  state.selectedName = name;
  state.selectedIsJoint = isJoint;
  deleteNodeBtn.disabled = !name;
  if (name && isJoint && !jointsVisibleInput.checked) {
    jointsVisibleInput.checked = true;
    viewer.setJointsVisible(true);
  }
  viewer.selectByDocName(name);
  buildOutliner();
  updateMorphPanel();
}

viewer.onNodeSelected = (threeName, bone) => {
  if (threeName) {
    state.selectedName = sanitizedToDoc.get(threeName) ?? threeName;
    state.selectedIsJoint = bone;
  } else {
    state.selectedName = null;
    state.selectedIsJoint = false;
  }
  deleteNodeBtn.disabled = !state.selectedName;
  buildOutliner();
  updateMorphPanel();
};

viewer.onNodeTransformed = (threeName, local) => {
  const docName = sanitizedToDoc.get(threeName) ?? threeName;
  pushHistory(`移動/回転 ${docName}`);
  state.nodeTransforms.set(docName, local);
  state.workingDirty = true;
  updateDownloadState();
  status(`移動を記録: ${docName} (出力に反映されます)`);
};

function toggleHidden(name: string) {
  pushHistory(`表示切替 ${name}`);
  if (state.hiddenNames.has(name)) {
    state.hiddenNames.delete(name);
    viewer.setVisibleByDocName(name, true);
  } else {
    state.hiddenNames.add(name);
    viewer.setVisibleByDocName(name, false);
  }
  buildOutliner();
}

async function ensureWorking() {
  if (!state.io || !state.originalDoc || !state.workingDirty) return;
  if (!hasEdits()) {
    state.workingDoc = state.originalDoc;
    state.workingBytes = state.originalBytes;
  } else {
    state.workingDoc = await buildWorkingDocument(
      state.originalDoc,
      state.deletedNames,
      state.nodeTransforms,
      state.deletedMorphs,
    );
    state.workingBytes = await toGLB(state.io, state.workingDoc);
  }
  state.workingDirty = false;
}

/** Rebuilds the working document (and reduction, if present), reloads the view. */
async function applyEditsAndRefresh(msg: string) {
  state.workingDirty = true;
  try {
    await withBusy('適用中…', async () => {
      await ensureWorking();
      if (state.reducedBytes) {
        await runReduceInner(); // keep reduction in sync
      }
      const bytes =
        state.view === 'reduced' && state.reducedBytes ? state.reducedBytes : state.workingBytes!;
      await displayBytes(bytes, true);
      updateStats();
      updateDownloadState();
      buildOutliner();
      updateMorphPanel();
      status(`${msg}\n編集後サイズ: ${formatBytes(state.workingBytes!.length)}`);
    });
  } catch (err) {
    console.error(err);
    status(`適用エラー: ${friendlyError(err)}`, true);
  }
}

async function deleteSelected() {
  if (!state.selectedName || !state.workingDoc) return;
  const blocker = findDeletionBlocker(state.workingDoc, state.selectedName);
  if (blocker) {
    status(blocker, true);
    return;
  }
  const name = state.selectedName;
  pushHistory(`削除 ${name}`);
  state.deletedNames.add(name);
  state.hiddenNames.delete(name);
  state.selectedName = null;
  state.selectedIsJoint = false;
  deleteNodeBtn.disabled = true;
  viewer.selectByDocName(null);
  await applyEditsAndRefresh(`削除: ${name}`);
}

// ---------- morph targets ----------

function updateMorphPanel() {
  morphList.innerHTML = '';
  morphDeleteBtn.disabled = true;
  morphDeleteAllBtn.disabled = true;
  morphResetBtn.disabled = true;
  const name = state.selectedName;
  const doc = state.originalDoc;
  const hint = (text: string) => {
    morphList.innerHTML = `<p class="hint" style="margin:4px">${text}</p>`;
  };
  if (!doc || !name) {
    hint('メッシュノードを選択すると表示されます');
    return;
  }
  const targets = listMorphTargets(doc, name);
  if (!targets.length) {
    hint('選択ノードにモーフターゲットはありません');
    return;
  }
  const deleted = state.deletedMorphs.get(name) ?? new Set<number>();
  for (const t of targets) {
    const row = document.createElement('label');
    row.className = 'onode';
    row.title = t.name;
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.idx = String(t.index);
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = t.name;
    if (deleted.has(t.index)) {
      cb.disabled = true;
      row.style.opacity = '0.4';
      nm.style.textDecoration = 'line-through';
    }
    row.append(cb, nm);
    morphList.append(row);
  }
  morphDeleteBtn.disabled = false;
  morphDeleteAllBtn.disabled = deleted.size >= targets.length;
  morphResetBtn.disabled = deleted.size === 0;
}

function selectedMorphSet(): Set<number> {
  const name = state.selectedName!;
  let set = state.deletedMorphs.get(name);
  if (!set) {
    set = new Set();
    state.deletedMorphs.set(name, set);
  }
  return set;
}

async function deleteCheckedMorphs() {
  if (!state.selectedName || !state.originalDoc) return;
  const checked = [...morphList.querySelectorAll<HTMLInputElement>('input:checked:not(:disabled)')];
  if (!checked.length) {
    status('削除するモーフターゲットにチェックを入れてください', true);
    return;
  }
  pushHistory(`モーフ削除 ${state.selectedName}`);
  const set = selectedMorphSet();
  for (const cb of checked) set.add(Number(cb.dataset.idx));
  await applyEditsAndRefresh(`モーフターゲットを ${checked.length} 件削除: ${state.selectedName}`);
}

async function deleteAllMorphs() {
  if (!state.selectedName || !state.originalDoc) return;
  const targets = listMorphTargets(state.originalDoc, state.selectedName);
  pushHistory(`モーフ全削除 ${state.selectedName}`);
  const set = selectedMorphSet();
  for (const t of targets) set.add(t.index);
  await applyEditsAndRefresh(`モーフターゲットを全て削除 (${targets.length} 件): ${state.selectedName}`);
}

async function resetMorphs() {
  if (!state.selectedName) return;
  pushHistory(`モーフ削除の取り消し ${state.selectedName}`);
  state.deletedMorphs.delete(state.selectedName);
  await applyEditsAndRefresh(`モーフターゲットの削除を取り消し: ${state.selectedName}`);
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
    ? 'スライダーで全ボーンに一定回転。ジョイント表示を ON にすると、球をクリック→ギズモで個別に回転できます (ジョイントのポーズはダウンロードに反映されません)。'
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
  // Restore selection (gizmo)
  if (state.selectedName) viewer.selectByDocName(state.selectedName);
}

async function loadModel(files: File[]) {
  try {
    await withBusy('モデルを読み込み中…', async () => {
      if (!state.io) state.io = await createIO();
      const { doc, name } = await readModelFiles(state.io, files);
      ensureUniqueNodeNames(doc);
      splitRecords = splitInput.checked ? splitPrimitives(doc) : [];
      undoStack.length = 0;
      redoStack.length = 0;
      updateUndoButtons();
      const bytes = await toGLB(state.io, doc);
      state.originalDoc = doc;
      state.originalBytes = bytes;
      state.workingDoc = doc;
      state.workingBytes = bytes;
      state.name = name;
      state.inputSize = files.reduce((sum, f) => sum + f.size, 0);
      state.reducedBytes = null;
      reducedDoc = null;
      state.view = 'original';
      state.deletedNames.clear();
      state.hiddenNames.clear();
      state.nodeTransforms.clear();
      state.deletedMorphs.clear();
      state.workingDirty = false;
      state.selectedName = null;
      state.selectedIsJoint = false;
      deleteNodeBtn.disabled = true;
      clipSelect.value = '';

      // Collapse deep trees by default so meshes stay visible.
      collapsed.clear();
      if (doc.getRoot().listNodes().length > 60) {
        const walk = (node: DocNode, depth: number) => {
          if (depth >= 1 && node.listChildren().length) collapsed.add(node.getName());
          for (const c of node.listChildren()) walk(c as DocNode, depth + 1);
        };
        for (const s of doc.getRoot().listScenes()) {
          for (const n of s.listChildren()) walk(n as DocNode, 0);
        }
      }

      await displayBytes(bytes, false);

      fileName.textContent = `${name} (${formatBytes(state.inputSize)})`;
      reduceBtn.disabled = false;
      showOriginalBtn.disabled = true;
      showReducedBtn.disabled = true;
      showOriginalBtn.classList.add('active');
      showReducedBtn.classList.remove('active');
      updateStats();
      updateDownloadState();
      buildOutliner();
      updateMorphPanel();

      const s = getStats(doc);
      status(
        `読み込み完了: ${name}\n三角形 ${s.triangles.toLocaleString()} / 頂点 ${s.vertices.toLocaleString()}` +
          (splitRecords.length
            ? `\nメッシュを部品ごとに分けました (${splitRecords.reduce((n, r) => n + r.children.length, 0)} 個)`
            : '') +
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
  if (!state.io) return;
  await ensureWorking();
  if (!state.workingDoc) return;
  const opts = {
    ratio: Number(ratioInput.value) / 100,
    error: errorFromSlider(Number(errorInput.value)),
    lockBorder: lockBorder.checked,
    weldDistance: Math.max(0, Number(weldTol.value) || 0),
    quantize: quantizeInput.checked,
    compress: compressInput.checked,
  };
  const doc = await reduceDocument(state.workingDoc, opts);
  const bytes = await toGLB(state.io, doc);
  reducedDoc = doc;
  state.reducedBytes = bytes;
}

async function runReduce() {
  if (!state.originalDoc || !state.io) return;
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
          `\n頂点: ${before.vertices.toLocaleString()} → ${after.vertices.toLocaleString()}` +
          `\n出力サイズ: ${formatBytes(state.reducedBytes!.length)}`,
      );
    });
  } catch (err) {
    console.error(err);
    status(`リダクションエラー: ${friendlyError(err)}`, true);
  }
}

async function switchView(view: 'original' | 'reduced') {
  if (state.view === view) return;
  if (view === 'original') await ensureWorking();
  const bytes = view === 'original' ? state.workingBytes : state.reducedBytes;
  if (!bytes) return;
  state.view = view;
  showOriginalBtn.classList.toggle('active', view === 'original');
  showReducedBtn.classList.toggle('active', view === 'reduced');
  await displayBytes(bytes, true);
  updateDownloadState();
  buildOutliner();
  status(view === 'original' ? '表示: 元モデル' : '表示: 削減後モデル');
}

async function download() {
  const reduced = state.view === 'reduced' && state.reducedBytes;
  let bytes: Uint8Array | null;
  if (reduced) {
    bytes = state.reducedBytes!;
  } else {
    await ensureWorking();
    bytes = state.workingBytes;
  }
  if (!bytes) return;
  // Put split parts back into one mesh so the file keeps the input's structure.
  const srcDoc = reduced ? reducedDoc : state.workingDoc;
  if (splitRecords.length && !keepSplitInput.checked && srcDoc && state.io) {
    const io = state.io;
    try {
      bytes = await withBusy('書き出し中…', () => toGLB(io, mergeSplitMeshes(srcDoc, splitRecords)));
    } catch (err) {
      console.error(err);
      status(`書き出しエラー: ${friendlyError(err)}`, true);
      return;
    }
  }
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

// Gizmo mode
const gizmoButtons: [HTMLButtonElement, GizmoMode][] = [
  [gizmoMove, 'translate'],
  [gizmoRotate, 'rotate'],
];
for (const [btn, mode] of gizmoButtons) {
  btn.addEventListener('click', () => {
    for (const [b] of gizmoButtons) b.classList.toggle('active', b === btn);
    viewer.setGizmoMode(mode);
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

// Outliner filter
outlinerAllBtn.addEventListener('click', () => {
  outlinerMeshOnly = false;
  outlinerAllBtn.classList.add('active');
  outlinerMeshBtn.classList.remove('active');
  buildOutliner();
});
outlinerMeshBtn.addEventListener('click', () => {
  outlinerMeshOnly = true;
  outlinerMeshBtn.classList.add('active');
  outlinerAllBtn.classList.remove('active');
  buildOutliner();
});

deleteNodeBtn.addEventListener('click', deleteSelected);
undoBtn.addEventListener('click', undo);
redoBtn.addEventListener('click', redo);

// Maya-style shortcuts (F / A are handled by the viewer).
window.addEventListener('keydown', (e) => {
  if (isTyping() || e.altKey) return;
  const k = e.key.toLowerCase();
  if (e.ctrlKey || e.metaKey) {
    if (k === 'z') {
      e.preventDefault();
      void (e.shiftKey ? redo() : undo());
    } else if (k === 'y') {
      e.preventDefault();
      void redo();
    }
    return;
  }
  if (e.repeat) return;
  if (k === 'z') void (e.shiftKey ? redo() : undo());
  else if (k === 'w') gizmoMove.click();
  else if (k === 'e') gizmoRotate.click();
  else if (k === '4') wireOnly.click();
  else if (k === '5') wireOff.click();
  else if (k === '6') wireBoth.click();
  else if (k === 'h' && state.selectedName) toggleHidden(state.selectedName);
  else if ((k === 'delete' || k === 'backspace') && state.selectedName && !busy) void deleteSelected();
});
morphDeleteBtn.addEventListener('click', deleteCheckedMorphs);
morphDeleteAllBtn.addEventListener('click', deleteAllMorphs);
morphResetBtn.addEventListener('click', resetMorphs);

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

status(
  'GLB / glTF ファイルをドロップしてください\n' +
    '操作 (Maya風): Alt+左 回転 / Alt+中 パン / Alt+右 ズーム / ホイール ズーム\n' +
    'クリック: 選択 / 空クリック: 解除 / F: 選択にフィット / A: 全体 / Ctrl+Z・Ctrl+Y: 元に戻す・やり直し',
);
