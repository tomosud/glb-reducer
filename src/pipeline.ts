import { Document, Node, Primitive, WebIO, type Transform } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import {
  cloneDocument,
  compactPrimitive,
  meshopt,
  prune,
  quantize,
  simplify,
  weld,
} from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import { PropertyBinding } from 'three';

export async function createIO(): Promise<WebIO> {
  await MeshoptDecoder.ready;
  await MeshoptEncoder.ready;
  return new WebIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({
      'meshopt.decoder': MeshoptDecoder,
      'meshopt.encoder': MeshoptEncoder,
    });
}

export interface LoadedModel {
  doc: Document;
  name: string;
}

/** Reads a model from dropped/selected files (.glb, or .gltf + .bin + textures). */
export async function readModelFiles(io: WebIO, files: File[]): Promise<LoadedModel> {
  const glb = files.find((f) => f.name.toLowerCase().endsWith('.glb'));
  if (glb) {
    const doc = await io.readBinary(new Uint8Array(await glb.arrayBuffer()));
    return { doc, name: stripExt(glb.name) };
  }

  const gltf = files.find((f) => f.name.toLowerCase().endsWith('.gltf'));
  if (!gltf) throw new Error('.glb または .gltf ファイルが見つかりません。');

  const json = JSON.parse(await gltf.text());
  const byName = new Map(files.map((f) => [f.name, f]));
  const uris = new Set<string>();
  for (const buf of json.buffers ?? []) {
    if (buf.uri && !buf.uri.startsWith('data:')) uris.add(buf.uri as string);
  }
  for (const img of json.images ?? []) {
    if (img.uri && !img.uri.startsWith('data:')) uris.add(img.uri as string);
  }

  const resources: Record<string, Uint8Array<ArrayBuffer>> = {};
  for (const uri of uris) {
    const decoded = decodeURIComponent(uri);
    const base = decoded.split('/').pop()!;
    const file = byName.get(decoded) ?? byName.get(base);
    if (!file) {
      throw new Error(
        `外部ファイルが見つかりません: ${uri}\n.bin やテクスチャも一緒にドロップしてください。`,
      );
    }
    resources[uri] = new Uint8Array(await file.arrayBuffer());
  }

  const doc = await io.readJSON({ json, resources });
  return { doc, name: stripExt(gltf.name) };
}

function stripExt(name: string): string {
  return name.replace(/\.(glb|gltf)$/i, '');
}

export interface ReduceOptions {
  /** Target ratio of triangles to keep (0-1]. */
  ratio: number;
  /** Error tolerance, as a fraction of mesh radius. */
  error: number;
  /** Keep border/seam vertices pinned. */
  lockBorder: boolean;
  /** If > 0, force-merge vertices within this distance first (position only). */
  weldDistance: number;
  /** Quantize attributes (KHR_mesh_quantization) to shrink the file. */
  quantize: boolean;
  /** Compress with EXT_meshopt_compression (implies quantization). */
  compress: boolean;
}

/** Clones the document and applies weld + meshopt simplification. */
export async function reduceDocument(src: Document, opts: ReduceOptions): Promise<Document> {
  await MeshoptSimplifier.ready;
  const doc = cloneDocument(src);
  const transforms: Transform[] = [];
  if (opts.weldDistance > 0) transforms.push(weldByPosition(opts.weldDistance));
  transforms.push(
    weld(),
    simplify({
      simplifier: MeshoptSimplifier,
      ratio: opts.ratio,
      error: opts.error,
      lockBorder: opts.lockBorder,
    }),
    prune({ keepLeaves: true }),
    sparsifyMorphTargets(),
  );
  if (opts.compress) {
    transforms.push(meshopt({ encoder: MeshoptEncoder }));
  } else if (opts.quantize) {
    transforms.push(quantize());
  }
  await doc.transform(...transforms);
  return doc;
}

/**
 * Marks mostly-zero morph-target attribute accessors as sparse so the writer
 * stores them compactly. Simplification rebuilds these arrays densely, which
 * can otherwise make a blendshape-heavy model LARGER than the input.
 */
function sparsifyMorphTargets(): Transform {
  return (doc: Document) => {
    for (const mesh of doc.getRoot().listMeshes()) {
      for (const prim of mesh.listPrimitives()) {
        for (const target of prim.listTargets()) {
          for (const attr of target.listAttributes()) {
            const arr = attr.getArray();
            if (!arr) continue;
            const elementSize = attr.getElementSize();
            const count = attr.getCount();
            let nonZero = 0;
            for (let i = 0; i < count; i++) {
              const base = i * elementSize;
              for (let c = 0; c < elementSize; c++) {
                if (arr[base + c] !== 0) {
                  nonZero++;
                  break;
                }
              }
            }
            // Sparse stores index + element per non-zero entry; worth it below ~65%.
            attr.setSparse(count > 0 && nonZero / count < 0.65);
          }
        }
      }
    }
  };
}

/**
 * Gives every node a name that is unique even after three.js name
 * sanitization, so the viewer and the document can be cross-referenced.
 * Existing unique names are kept as-is.
 */
export function ensureUniqueNodeNames(doc: Document) {
  const seen = new Set<string>();
  doc.getRoot().listNodes().forEach((node, i) => {
    let name = node.getName() || `node_${i}`;
    let key = PropertyBinding.sanitizeNodeName(name);
    let n = 1;
    while (seen.has(key)) {
      name = `${node.getName() || 'node'}_${i}${n > 1 ? `_${n}` : ''}`;
      key = PropertyBinding.sanitizeNodeName(name);
      n++;
    }
    seen.add(key);
    node.setName(name);
  });
}

export interface SplitRecord {
  parent: string;
  children: string[];
  meshName: string;
  meshExtras: Record<string, unknown>;
  meshWeights: number[];
}

/**
 * Splits every multi-primitive mesh into one child node per primitive, so each
 * part (usually one per material) can be selected, hidden or deleted on its
 * own — the same granularity Maya shows after import. Returns what was split
 * so the export can put the parts back into a single mesh.
 */
export function splitPrimitives(doc: Document): SplitRecord[] {
  const root = doc.getRoot();
  const weightAnimated = new Set<Node>();
  for (const anim of root.listAnimations()) {
    for (const ch of anim.listChannels()) {
      const n = ch.getTargetNode();
      if (n && ch.getTargetPath() === 'weights') weightAnimated.add(n);
    }
  }
  const users = new Map<unknown, number>();
  for (const node of root.listNodes()) {
    const m = node.getMesh();
    if (m) users.set(m, (users.get(m) ?? 0) + 1);
  }

  const done: { parent: Node; kids: Node[]; rec: Omit<SplitRecord, 'parent' | 'children'> }[] = [];
  for (const node of [...root.listNodes()]) {
    const mesh = node.getMesh();
    if (!mesh || weightAnimated.has(node) || users.get(mesh) !== 1) continue;
    const prims = mesh.listPrimitives();
    if (prims.length < 2) continue;
    const skin = node.getSkin();
    const base = mesh.getName() || node.getName() || 'mesh';
    const extras = { ...(mesh.getExtras() ?? {}) };
    const weights = mesh.getWeights();
    const kids: Node[] = [];
    prims.forEach((prim, i) => {
      mesh.removePrimitive(prim);
      const mat = prim.getMaterial()?.getName();
      const name = `${base}_${String(i).padStart(2, '0')}${mat ? `_${mat}` : ''}`;
      const part = doc.createMesh(name).addPrimitive(prim).setExtras({ ...extras }).setWeights([...weights]);
      const kid = doc.createNode(name).setMesh(part).setSkin(skin).setWeights([...node.getWeights()]);
      node.addChild(kid);
      kids.push(kid);
    });
    node.setMesh(null);
    node.setSkin(null);
    mesh.dispose();
    done.push({ parent: node, kids, rec: { meshName: base, meshExtras: extras, meshWeights: [...weights] } });
  }
  ensureUniqueNodeNames(doc);
  return done.map((d) => ({
    parent: d.parent.getName(),
    children: d.kids.map((k) => k.getName()),
    ...d.rec,
  }));
}

/**
 * Clones the document and puts split parts back into one mesh per original
 * node, so the exported file keeps the structure of the input. Parts that were
 * moved (unskinned) or whose morph-target counts no longer match stay separate.
 */
export function mergeSplitMeshes(src: Document, records: SplitRecord[]): Document {
  const doc = cloneDocument(src);
  const byName = new Map(doc.getRoot().listNodes().map((n) => [n.getName(), n]));
  const identity = (n: Node) =>
    n.getTranslation().every((v) => v === 0) &&
    n.getScale().every((v) => v === 1) &&
    n.getRotation().every((v, i) => v === (i === 3 ? 1 : 0));
  for (const rec of records) {
    const parent = byName.get(rec.parent);
    if (!parent || parent.isDisposed() || parent.getMesh()) continue;
    const kids = rec.children
      .map((c) => byName.get(c))
      .filter((k): k is Node => !!k && !k.isDisposed() && !!k.getMesh())
      .filter((k) => k.getParentNode() === parent && (!!k.getSkin() || identity(k)));
    if (!kids.length) continue;
    const prims = kids.flatMap((k) => k.getMesh()!.listPrimitives());
    const targetCounts = new Set(prims.map((p) => p.listTargets().length));
    const skins = new Set(kids.map((k) => k.getSkin()));
    if (targetCounts.size !== 1 || skins.size !== 1) continue;
    const mesh = doc.createMesh(rec.meshName).setExtras({ ...kids[0].getMesh()!.getExtras() });
    mesh.setWeights([...kids[0].getMesh()!.getWeights()]);
    const skin = kids[0].getSkin();
    const nodeWeights = [...kids[0].getWeights()];
    for (const kid of kids) {
      const part = kid.getMesh()!;
      for (const prim of part.listPrimitives()) {
        part.removePrimitive(prim);
        mesh.addPrimitive(prim);
      }
      kid.dispose();
      part.dispose();
    }
    parent.setMesh(mesh).setSkin(skin).setWeights(nodeWeights);
  }
  return doc;
}

/**
 * Returns an error message if deleting the named node would break skinning
 * (its subtree contains joints used by a skinned mesh outside the subtree).
 */
export function findDeletionBlocker(doc: Document, name: string): string | null {
  const root = doc.getRoot();
  const target = root.listNodes().find((n) => n.getName() === name);
  if (!target) return null;
  const subtree = new Set<Node>();
  const collect = (node: Node) => {
    subtree.add(node);
    for (const c of node.listChildren()) collect(c);
  };
  collect(target);

  for (const skin of root.listSkins()) {
    if (!skin.listJoints().some((j) => subtree.has(j))) continue;
    const users = root.listNodes().filter((n) => n.getSkin() === skin);
    if (users.some((u) => !subtree.has(u))) {
      return 'このノード配下にスキンのジョイントが含まれています。削除するとスキニングが壊れるため削除できません (メッシュごと削除する場合は親ノードを選択してください)。';
    }
  }
  return null;
}

export interface NodeTRS {
  position: [number, number, number];
  quaternion: [number, number, number, number];
  scale: [number, number, number];
}

/**
 * Clones the source document, applies recorded local-transform edits
 * (by node name), removes the named nodes (whole subtrees) and prunes orphans.
 */
export async function buildWorkingDocument(
  src: Document,
  deletedNames: Set<string>,
  nodeTransforms?: Map<string, NodeTRS>,
  deletedMorphs?: Map<string, Set<number>>,
): Promise<Document> {
  const doc = cloneDocument(src);
  if (deletedMorphs?.size) {
    for (const [nodeName, indices] of deletedMorphs) {
      if (indices.size) removeMorphTargets(doc, nodeName, indices);
    }
  }
  if (nodeTransforms?.size) {
    for (const node of doc.getRoot().listNodes()) {
      const trs = nodeTransforms.get(node.getName());
      if (!trs) continue;
      node.setTranslation(trs.position);
      node.setRotation(trs.quaternion);
      node.setScale(trs.scale);
    }
  }
  if (deletedNames.size) {
    const disposeRecursive = (node: Node) => {
      for (const c of node.listChildren()) disposeRecursive(c);
      node.dispose();
    };
    for (const node of [...doc.getRoot().listNodes()]) {
      if (node.isDisposed()) continue;
      if (deletedNames.has(node.getName())) disposeRecursive(node);
    }
    await doc.transform(prune({ keepLeaves: true }));
  }
  return doc;
}

/**
 * Position-based vertex merge: remaps triangle indices so that all vertices
 * within `tolerance` of each other collapse onto one representative vertex,
 * regardless of normals/UVs/skin weights (destructive to seams by design).
 */
function weldByPosition(tolerance: number): Transform {
  return (doc: Document) => {
    const inv = 1 / tolerance;
    for (const mesh of doc.getRoot().listMeshes()) {
      for (const prim of mesh.listPrimitives()) {
        if (prim.getMode() !== Primitive.Mode.TRIANGLES) continue;
        const pos = prim.getAttribute('POSITION');
        if (!pos) continue;

        const count = pos.getCount();
        const remap = new Uint32Array(count);
        const seen = new Map<string, number>();
        const el: number[] = [];
        for (let i = 0; i < count; i++) {
          pos.getElement(i, el);
          const key = `${Math.round(el[0] * inv)}_${Math.round(el[1] * inv)}_${Math.round(el[2] * inv)}`;
          const rep = seen.get(key);
          if (rep === undefined) {
            seen.set(key, i);
            remap[i] = i;
          } else {
            remap[i] = rep;
          }
        }

        const srcIdx = prim.getIndices();
        const idxCount = srcIdx ? srcIdx.getCount() : count;
        const out: number[] = [];
        for (let t = 0; t + 2 < idxCount; t += 3) {
          const a = remap[srcIdx ? srcIdx.getScalar(t) : t];
          const b = remap[srcIdx ? srcIdx.getScalar(t + 1) : t + 1];
          const c = remap[srcIdx ? srcIdx.getScalar(t + 2) : t + 2];
          if (a === b || b === c || a === c) continue; // degenerate
          out.push(a, b, c);
        }

        const buffer = pos.getBuffer() ?? doc.getRoot().listBuffers()[0] ?? doc.createBuffer();
        const indices = doc
          .createAccessor()
          .setType('SCALAR')
          .setArray(new Uint32Array(out))
          .setBuffer(buffer);
        prim.setIndices(indices);
        compactPrimitive(prim); // drop now-unreferenced vertices
      }
    }
  };
}

export interface MorphTargetInfo {
  index: number;
  name: string;
}

/** Lists the morph targets of the mesh attached to the named node. */
export function listMorphTargets(doc: Document, nodeName: string): MorphTargetInfo[] {
  const node = doc.getRoot().listNodes().find((n) => n.getName() === nodeName);
  const mesh = node?.getMesh();
  const prim = mesh?.listPrimitives()[0];
  if (!mesh || !prim) return [];
  const names = (mesh.getExtras() as { targetNames?: unknown } | null)?.targetNames;
  const nameList = Array.isArray(names) ? (names as string[]) : null;
  return prim.listTargets().map((t, i) => ({
    index: i,
    name: nameList?.[i] || t.getName() || `target_${i}`,
  }));
}

/**
 * Removes the given morph-target indices from the mesh on the named node:
 * primitive targets, extras.targetNames, default weights, and any `weights`
 * animation channels (their sampler output is re-packed; if no targets
 * remain, those channels are removed).
 */
function removeMorphTargets(doc: Document, nodeName: string, indices: Set<number>) {
  const root = doc.getRoot();
  const node = root.listNodes().find((n) => n.getName() === nodeName);
  const mesh = node?.getMesh();
  if (!node || !mesh) return;
  const total = mesh.listPrimitives()[0]?.listTargets().length ?? 0;
  if (!total) return;
  const keep: number[] = [];
  for (let i = 0; i < total; i++) if (!indices.has(i)) keep.push(i);

  for (const prim of mesh.listPrimitives()) {
    prim.listTargets().forEach((t, i) => {
      if (indices.has(i)) t.dispose();
    });
  }

  const extras = { ...(mesh.getExtras() ?? {}) } as { targetNames?: string[] };
  if (Array.isArray(extras.targetNames)) {
    extras.targetNames = keep.map((i) => extras.targetNames![i]);
    mesh.setExtras(extras);
  }
  const mw = mesh.getWeights();
  if (mw.length) mesh.setWeights(keep.map((i) => mw[i] ?? 0));
  const users = root.listNodes().filter((n) => n.getMesh() === mesh);
  for (const u of users) {
    const nw = u.getWeights();
    if (nw.length) u.setWeights(keep.map((i) => nw[i] ?? 0));
  }

  for (const anim of root.listAnimations()) {
    for (const ch of anim.listChannels()) {
      if (ch.getTargetPath() !== 'weights') continue;
      const tn = ch.getTargetNode();
      if (!tn || !users.includes(tn)) continue;
      const sampler = ch.getSampler();
      const out = sampler?.getOutput();
      const input = sampler?.getInput();
      if (!sampler || !out || !input) continue;
      if (keep.length === 0) {
        ch.dispose();
        continue;
      }
      const frames = input.getCount();
      const arr = out.getArray()!;
      const stride = arr.length / frames; // total * (1 | 3 for cubicspline)
      const sets = Math.round(stride / total);
      const Ctor = arr.constructor as new (n: number) => typeof arr;
      const dst = new Ctor(frames * sets * keep.length);
      let w = 0;
      for (let f = 0; f < frames; f++) {
        for (let s = 0; s < sets; s++) {
          for (const k of keep) dst[w++] = arr[f * stride + s * total + k];
        }
      }
      out.setArray(dst);
    }
  }
}

export interface MeshStats {
  triangles: number;
  vertices: number;
}

export function getStats(doc: Document): MeshStats {
  let triangles = 0;
  let vertices = 0;
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== Primitive.Mode.TRIANGLES) continue;
      const pos = prim.getAttribute('POSITION');
      if (!pos) continue;
      const idx = prim.getIndices();
      triangles += Math.floor((idx ? idx.getCount() : pos.getCount()) / 3);
      vertices += pos.getCount();
    }
  }
  return { triangles, vertices };
}

export async function toGLB(io: WebIO, doc: Document): Promise<Uint8Array> {
  return io.writeBinary(doc);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}
