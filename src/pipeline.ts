import { Document, Node, Primitive, WebIO, type Transform } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import {
  cloneDocument,
  compactPrimitive,
  prune,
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
  );
  await doc.transform(...transforms);
  return doc;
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

/** Clones the source document and removes the named nodes (whole subtrees), then prunes orphans. */
export async function buildWorkingDocument(
  src: Document,
  deletedNames: Set<string>,
): Promise<Document> {
  const doc = cloneDocument(src);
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
