import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MeshoptDecoder } from 'meshoptimizer';

export type PoseAxis = 'x' | 'y' | 'z';
export type WireMode = 'shaded' | 'wire' | 'both';
export type GizmoMode = 'translate' | 'rotate';

export interface LoadInfo {
  skinned: boolean;
  clipNames: string[];
}

export interface LocalTRS {
  position: [number, number, number];
  quaternion: [number, number, number, number];
  scale: [number, number, number];
}

interface RestTransform {
  obj: THREE.Object3D;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  scale: THREE.Vector3;
}

const WIRE_NAME = '__wire__';
const SEL_NAME = '__sel__';
const isOverlay = (o: THREE.Object3D) => o.name === WIRE_NAME || o.name === SEL_NAME;

/** True while the user is typing in a text-like field (shortcuts must not fire). */
export function isTyping(): boolean {
  const el = document.activeElement as HTMLInputElement | null;
  if (!el) return false;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.tagName !== 'INPUT') return false;
  return !['range', 'checkbox', 'radio', 'button', 'file'].includes(el.type);
}

const sanitize = (name: string) => THREE.PropertyBinding.sanitizeNodeName(name);

const isBone = (obj: THREE.Object3D | null): obj is THREE.Bone =>
  !!obj && (obj as THREE.Bone).isBone === true;

export class Viewer {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private loader: GLTFLoader;
  private ktx2: KTX2Loader;
  private clock = new THREE.Clock();

  private roomEnv: THREE.Texture;
  private currentEnv: THREE.Texture;
  private customEnv: THREE.Texture | null = null;
  private envCache = new Map<string, THREE.Texture>();
  private bgColor = new THREE.Color(0x15181c);
  private bgVisible = true;

  private grid: THREE.GridHelper | null = null;
  private gridVisible = true;

  private modelRoot: THREE.Group | null = null;
  private modelRadius = 1;
  private bones: { bone: THREE.Bone; rest: THREE.Quaternion }[] = [];
  private restTransforms: RestTransform[] = [];
  private mixer: THREE.AnimationMixer | null = null;
  private clips: THREE.AnimationClip[] = [];
  private activeAction: THREE.AnimationAction | null = null;

  private poseAmount = 0;
  private poseAxis: PoseAxis = 'x';
  private framed = false;

  // Wireframe
  private wireMode: WireMode = 'shaded';
  private wireMat = new THREE.MeshBasicMaterial({
    wireframe: true,
    color: 0x4da3ff,
    transparent: true,
    opacity: 0.4,
    depthWrite: false,
  });

  // Joint display
  private jointsVisible = false;
  private markerGroup = new THREE.Group();
  private markers: { mesh: THREE.Mesh; bone: THREE.Bone }[] = [];
  private markerGeo = new THREE.SphereGeometry(1, 10, 8);
  private markerMat = new THREE.MeshBasicMaterial({
    color: 0x2ec9c9,
    depthTest: false,
    transparent: true,
    opacity: 0.85,
  });
  private markerMatSel = new THREE.MeshBasicMaterial({
    color: 0xffc83c,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  });
  private skelHelper: THREE.SkeletonHelper | null = null;

  // Selection / gizmo
  private tcontrols: TransformControls;
  private selectedObj: THREE.Object3D | null = null;
  private boxHelper: THREE.BoxHelper | null = null;
  private selMat = new THREE.MeshBasicMaterial({
    wireframe: true,
    color: 0x5fffd0,
    transparent: true,
    opacity: 0.6,
    depthWrite: false,
  });
  private selOverlays: THREE.Object3D[] = [];
  private gizmoMode: GizmoMode = 'rotate';
  private raycaster = new THREE.Raycaster();
  private tcDragging = false;
  private lastDragEnd = 0;
  private downPos: { x: number; y: number; button: number; alt: boolean } | null = null;

  /** Sanitized three.js names of pickable glTF document nodes (set by the app after load). */
  knownNames = new Set<string>();
  /** Fired when a node is picked in the viewport (sanitized three.js name, or null = deselect). */
  onNodeSelected: ((threeName: string | null, bone: boolean) => void) | null = null;
  /** Fired after a non-joint node is moved/rotated with the gizmo (local TRS, glTF order). */
  onNodeTransformed: ((threeName: string, local: LocalTRS) => void) | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;

    this.camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
    this.camera.position.set(2, 1.5, 3);

    // Maya-style navigation: Alt+LMB tumble / MMB pan / Alt+RMB dolly / wheel zoom.
    // Plain LMB (and RMB) are reserved for selection. This capture listener is
    // registered BEFORE OrbitControls adds its own, so it can block them.
    canvas.addEventListener(
      'pointerdown',
      (e) => {
        this.downPos = { x: e.clientX, y: e.clientY, button: e.button, alt: e.altKey };
        const overGizmo =
          this.tcontrols &&
          (this.tcontrols as unknown as { axis: string | null }).axis != null;
        if (!overGizmo && !e.altKey && (e.button === 0 || e.button === 2)) {
          e.stopImmediatePropagation();
        }
      },
      true,
    );

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.DOLLY,
    };
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || isTyping()) return;
      const k = e.key.toLowerCase();
      if (k === 'f') this.frameSelection();
      else if (k === 'a') this.frameAll();
    });
    // Alt is the navigation modifier: keep the browser from focusing its menu bar.
    const swallowAlt = (e: KeyboardEvent) => {
      if (e.key === 'Alt') e.preventDefault();
    };
    window.addEventListener('keydown', swallowAlt);
    window.addEventListener('keyup', swallowAlt);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.roomEnv = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
    this.currentEnv = this.roomEnv;
    this.scene.environment = this.roomEnv;
    this.scene.background = this.roomEnv;

    this.setGrid(2);
    this.scene.add(this.markerGroup);

    this.ktx2 = new KTX2Loader()
      .setTranscoderPath('basis/')
      .detectSupport(this.renderer);
    this.loader = new GLTFLoader()
      .setKTX2Loader(this.ktx2)
      .setMeshoptDecoder(MeshoptDecoder);

    this.tcontrols = new TransformControls(this.camera, canvas);
    this.tcontrols.setMode('rotate');
    this.tcontrols.setSpace('local');
    this.tcontrols.setSize(0.65);
    this.tcontrols.addEventListener('dragging-changed', (e) => {
      const dragging = !!e.value;
      this.tcDragging = dragging;
      this.controls.enabled = !dragging;
      if (!dragging) {
        this.lastDragEnd = performance.now();
        this.commitTransformEdit();
      }
    });
    this.scene.add(this.tcontrols.getHelper());

    // Picking (joints + meshes); click on empty space deselects.
    canvas.addEventListener('pointerup', (e) => {
      const d = this.downPos;
      this.downPos = null;
      if (!d || d.button !== 0 || d.alt || e.altKey) return;
      const moved = Math.hypot(e.clientX - d.x, e.clientY - d.y);
      if (moved > 4) return;
      if (this.tcDragging || performance.now() - this.lastDragEnd < 200) return;
      this.pick(e, canvas);
    });

    const parent = canvas.parentElement!;
    const resize = () => {
      const w = parent.clientWidth;
      const h = parent.clientHeight;
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    };
    new ResizeObserver(resize).observe(parent);
    resize();

    this.renderer.setAnimationLoop(() => {
      const dt = this.clock.getDelta();
      if (this.mixer && this.activeAction) this.mixer.update(dt);
      if (this.jointsVisible && this.markers.length && this.modelRoot) {
        this.modelRoot.updateMatrixWorld(true);
        for (const m of this.markers) m.mesh.position.setFromMatrixPosition(m.bone.matrixWorld);
      }
      this.boxHelper?.update();
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
    });
  }

  /** Frame the whole model — Maya's A. */
  frameAll() {
    this.frameSelection(true);
  }

  /** Frame the selected node (or the whole model) in view — Maya's F. */
  frameSelection(all = false) {
    if (!this.modelRoot) return;
    let box: THREE.Box3 | null = null;
    const obj = all ? null : this.selectedObj;
    if (obj) {
      if (isBone(obj)) {
        const p = new THREE.Vector3().setFromMatrixPosition(obj.matrixWorld);
        const r = this.modelRadius * 0.15;
        box = new THREE.Box3(p.clone().subScalar(r), p.clone().addScalar(r));
      } else {
        box = new THREE.Box3().setFromObject(obj);
      }
    }
    if (!box || box.isEmpty()) box = new THREE.Box3().setFromObject(this.modelRoot);
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.001);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    this.camera.position.copy(center).addScaledVector(dir, radius * 2.4);
    this.controls.target.copy(center);
    this.controls.update();
  }

  // ---- picking / selection ----

  private pick(e: PointerEvent, canvas: HTMLCanvasElement) {
    if (!this.modelRoot) return;
    const rect = canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);

    const markerHit = this.jointsVisible
      ? this.raycaster.intersectObjects(
          this.markers.map((m) => m.mesh),
          false,
        )[0]
      : undefined;
    const shown = (o: THREE.Object3D | null) => {
      for (; o; o = o.parent) if (!o.visible) return false;
      return true;
    };
    const meshHit = this.raycaster
      .intersectObject(this.modelRoot, true)
      .find((h) => shown(h.object));

    // Prefer the joint sphere unless a mesh surface is clearly in front of it.
    const markerSlack = this.modelRadius * 0.08;
    if (markerHit && (!meshHit || markerHit.distance <= meshHit.distance + markerSlack)) {
      this.selectObject(markerHit.object.userData.bone as THREE.Bone, true);
      return;
    }
    if (meshHit) {
      let obj: THREE.Object3D | null = meshHit.object;
      while (obj && obj !== this.modelRoot) {
        if (!isBone(obj) && this.knownNames.has(obj.name)) break;
        obj = obj.parent;
      }
      if (obj && obj !== this.modelRoot) {
        this.selectObject(obj, true);
        return;
      }
    }
    this.selectObject(null, true);
  }

  private selectObject(obj: THREE.Object3D | null, fire: boolean) {
    this.selectedObj = obj;
    const bone = isBone(obj) ? obj : null;
    for (const m of this.markers) {
      m.mesh.material = m.bone === bone ? this.markerMatSel : this.markerMat;
    }
    if (this.boxHelper) {
      this.scene.remove(this.boxHelper);
      this.boxHelper.dispose();
      this.boxHelper = null;
    }
    for (const o of this.selOverlays) o.parent?.remove(o);
    this.selOverlays = [];
    if (obj) {
      this.tcontrols.attach(obj);
      this.tcontrols.setMode(this.gizmoMode);
      if (!bone) {
        // Maya-like highlight: wireframe over every mesh of the selected node.
        const meshes: THREE.Mesh[] = [];
        obj.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh && !isOverlay(m)) meshes.push(m);
        });
        for (const mesh of meshes) {
          const overlay = this.makeOverlay(mesh, this.selMat, SEL_NAME);
          overlay.renderOrder = 998;
          mesh.add(overlay);
          this.selOverlays.push(overlay);
        }
        if (!meshes.length) {
          this.boxHelper = new THREE.BoxHelper(obj, 0xffc83c);
          this.scene.add(this.boxHelper);
        }
      }
    } else {
      this.tcontrols.detach();
    }
    if (fire) this.onNodeSelected?.(obj ? obj.name : null, !!bone);
  }

  /** Select a node by glTF document node name (null to deselect). */
  selectByDocName(docName: string | null) {
    if (!docName || !this.modelRoot) {
      this.selectObject(null, false);
      return;
    }
    const name = sanitize(docName);
    const fromBones = this.bones.find((b) => b.bone.name === name)?.bone;
    const obj = fromBones ?? this.modelRoot.getObjectByName(name) ?? null;
    this.selectObject(obj, false);
  }

  private makeOverlay(mesh: THREE.Mesh, mat: THREE.Material, name: string): THREE.Mesh {
    let overlay: THREE.Mesh;
    if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) {
      const sm = mesh as THREE.SkinnedMesh;
      const o = new THREE.SkinnedMesh(sm.geometry, mat);
      o.bind(sm.skeleton, sm.bindMatrix);
      overlay = o;
    } else {
      overlay = new THREE.Mesh(mesh.geometry, mat);
    }
    if (mesh.morphTargetInfluences) overlay.morphTargetInfluences = mesh.morphTargetInfluences;
    overlay.name = name;
    overlay.frustumCulled = false;
    overlay.raycast = () => {};
    return overlay;
  }

  /** Set a node's local transform (undo/redo of gizmo edits). */
  setLocalTRSByDocName(docName: string, trs: LocalTRS) {
    const obj = this.modelRoot?.getObjectByName(sanitize(docName));
    if (!obj) return;
    obj.position.fromArray(trs.position);
    obj.quaternion.fromArray(trs.quaternion);
    obj.scale.fromArray(trs.scale);
    const rest = this.restTransforms.find((t) => t.obj === obj);
    if (rest) {
      rest.position.copy(obj.position);
      rest.quaternion.copy(obj.quaternion);
      rest.scale.copy(obj.scale);
    }
  }

  setGizmoMode(mode: GizmoMode) {
    this.gizmoMode = mode;
    if (this.selectedObj) this.tcontrols.setMode(mode);
  }

  private commitTransformEdit() {
    const obj = this.selectedObj;
    if (!obj || isBone(obj)) return; // joint edits are view-only
    // Keep rest transforms in sync so pose/animation restore doesn't undo the move.
    const rest = this.restTransforms.find((t) => t.obj === obj);
    if (rest) {
      rest.position.copy(obj.position);
      rest.quaternion.copy(obj.quaternion);
      rest.scale.copy(obj.scale);
    }
    this.onNodeTransformed?.(obj.name, {
      position: obj.position.toArray() as [number, number, number],
      quaternion: obj.quaternion.toArray() as [number, number, number, number],
      scale: obj.scale.toArray() as [number, number, number],
    });
  }

  // ---- model ----

  loadGLB(bytes: Uint8Array, keepCamera: boolean): Promise<LoadInfo> {
    // Copy into a fresh ArrayBuffer (bytes may be a view into a larger buffer).
    const buffer = bytes.slice().buffer;
    return new Promise((resolve, reject) => {
      this.loader.parse(
        buffer,
        '',
        (gltf) => {
          this.clearModel();
          this.modelRoot = gltf.scene;
          this.scene.add(this.modelRoot);
          this.modelRoot.updateMatrixWorld(true);

          // Collect unique bones + rest transforms for pose restore.
          const boneSet = new Set<THREE.Bone>();
          this.modelRoot.traverse((obj) => {
            this.restTransforms.push({
              obj,
              position: obj.position.clone(),
              quaternion: obj.quaternion.clone(),
              scale: obj.scale.clone(),
            });
            if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
              for (const b of (obj as THREE.SkinnedMesh).skeleton.bones) boneSet.add(b);
            }
          });
          this.bones = [...boneSet].map((bone) => ({ bone, rest: bone.quaternion.clone() }));

          this.clips = gltf.animations ?? [];
          this.mixer = this.clips.length ? new THREE.AnimationMixer(this.modelRoot) : null;

          this.frameModel(keepCamera && this.framed);
          this.framed = true;
          this.applyPose();
          this.applyWireMode();
          this.rebuildJointHelpers();

          resolve({
            skinned: this.bones.length > 0,
            clipNames: this.clips.map((c, i) => c.name || `clip ${i}`),
          });
        },
        (err) => reject(err),
      );
    });
  }

  private clearModel() {
    this.selectObject(null, false);
    this.removeJointHelpers();
    if (this.modelRoot) {
      this.scene.remove(this.modelRoot);
      this.modelRoot.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh && !isOverlay(mesh)) {
          mesh.geometry.dispose();
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const m of mats) {
            if (m === this.wireMat) continue;
            for (const v of Object.values(m)) {
              if (v && (v as THREE.Texture).isTexture) (v as THREE.Texture).dispose();
            }
            m.dispose();
          }
        }
      });
    }
    this.modelRoot = null;
    this.bones = [];
    this.restTransforms = [];
    this.mixer = null;
    this.clips = [];
    this.activeAction = null;
  }

  private frameModel(keepCamera: boolean) {
    if (!this.modelRoot) return;
    const box = new THREE.Box3().setFromObject(this.modelRoot);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(size.length() / 2, 0.001);
    this.modelRadius = radius;

    this.camera.near = radius / 100;
    this.camera.far = radius * 100;
    this.camera.updateProjectionMatrix();

    if (!keepCamera) {
      const dir = new THREE.Vector3(1, 0.5, 1.6).normalize();
      this.camera.position.copy(center).addScaledVector(dir, radius * 2.4);
      this.controls.target.copy(center);
      this.controls.update();
    }
    this.setGrid(radius * 4, box.min.y);
  }

  private setGrid(size: number, y = 0) {
    if (this.grid) {
      this.scene.remove(this.grid);
      this.grid.geometry.dispose();
      (this.grid.material as THREE.Material).dispose();
    }
    this.grid = new THREE.GridHelper(size, 20, 0x555c66, 0x2a2f36);
    this.grid.position.y = y;
    this.grid.visible = this.gridVisible;
    this.scene.add(this.grid);
  }

  setGridVisible(v: boolean) {
    this.gridVisible = v;
    if (this.grid) this.grid.visible = v;
  }

  /** Show/hide a node (by glTF document node name). View-only. */
  setVisibleByDocName(docName: string, visible: boolean) {
    const obj = this.modelRoot?.getObjectByName(sanitize(docName));
    if (obj) obj.visible = visible;
  }

  // ---- wireframe ----

  setWireMode(mode: WireMode) {
    this.wireMode = mode;
    this.applyWireMode();
  }

  private applyWireMode() {
    if (!this.modelRoot) return;
    const wire = this.wireMode === 'wire';
    const both = this.wireMode === 'both';
    const toAdd: { parent: THREE.Mesh; overlay: THREE.Mesh }[] = [];
    this.modelRoot.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || isOverlay(mesh)) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        const mm = m as THREE.MeshStandardMaterial;
        mm.wireframe = wire;
        mm.polygonOffset = both;
        mm.polygonOffsetFactor = 1;
        mm.polygonOffsetUnits = 1;
        mm.needsUpdate = true;
      }
      let overlay = mesh.children.find((c) => c.name === WIRE_NAME) as THREE.Mesh | undefined;
      if (both && !overlay) {
        overlay = this.makeOverlay(mesh, this.wireMat, WIRE_NAME);
        toAdd.push({ parent: mesh, overlay });
      }
      if (overlay) overlay.visible = both;
    });
    for (const { parent, overlay } of toAdd) parent.add(overlay);
  }

  // ---- joints ----

  setJointsVisible(v: boolean) {
    this.jointsVisible = v;
    this.rebuildJointHelpers();
    if (!v && isBone(this.selectedObj)) this.selectObject(null, false);
  }

  private rebuildJointHelpers() {
    this.removeJointHelpers();
    if (!this.jointsVisible || !this.bones.length || !this.modelRoot) return;
    this.skelHelper = new THREE.SkeletonHelper(this.modelRoot);
    this.scene.add(this.skelHelper);
    const s = this.modelRadius * 0.018;
    for (const { bone } of this.bones) {
      const mesh = new THREE.Mesh(
        this.markerGeo,
        bone === this.selectedObj ? this.markerMatSel : this.markerMat,
      );
      mesh.scale.setScalar(s);
      mesh.renderOrder = 999;
      mesh.userData.bone = bone;
      this.markerGroup.add(mesh);
      this.markers.push({ mesh, bone });
    }
  }

  private removeJointHelpers() {
    if (this.skelHelper) {
      this.scene.remove(this.skelHelper);
      this.skelHelper.dispose();
      this.skelHelper = null;
    }
    this.markerGroup.clear();
    this.markers = [];
  }

  // ---- pose / animation ----

  setPose(amount: number, axis: PoseAxis) {
    this.poseAmount = amount;
    this.poseAxis = axis;
    if (!this.activeAction) this.applyPose();
  }

  private applyPose() {
    if (!this.bones.length) return;
    const angle = this.poseAmount * THREE.MathUtils.degToRad(45);
    const axisVec =
      this.poseAxis === 'x'
        ? new THREE.Vector3(1, 0, 0)
        : this.poseAxis === 'y'
          ? new THREE.Vector3(0, 1, 0)
          : new THREE.Vector3(0, 0, 1);
    const q = new THREE.Quaternion().setFromAxisAngle(axisVec, angle);
    for (const { bone, rest } of this.bones) {
      bone.quaternion.copy(rest).multiply(q);
    }
  }

  /** Restore every node to its rest transform (slider + joint gizmo edits cleared). */
  resetPose() {
    this.poseAmount = 0;
    for (const t of this.restTransforms) {
      t.obj.position.copy(t.position);
      t.obj.quaternion.copy(t.quaternion);
      t.obj.scale.copy(t.scale);
    }
  }

  playClip(name: string | null) {
    if (this.activeAction) {
      this.activeAction.stop();
      this.activeAction = null;
    }
    if (this.mixer) this.mixer.stopAllAction();

    if (name && this.mixer) {
      const clip =
        this.clips.find((c) => c.name === name) ??
        this.clips[Number(name.replace('clip ', ''))];
      if (clip) {
        this.activeAction = this.mixer.clipAction(clip);
        this.activeAction.reset().play();
        return;
      }
    }
    // Restore rest transforms, then re-apply slider pose.
    for (const t of this.restTransforms) {
      t.obj.position.copy(t.position);
      t.obj.quaternion.copy(t.quaternion);
      t.obj.scale.copy(t.scale);
    }
    this.applyPose();
  }

  get isPlaying(): boolean {
    return this.activeAction !== null;
  }

  // ---- environment ----

  async setEnvironmentHDR(key: string, url: string): Promise<void> {
    let tex = this.envCache.get(key);
    if (!tex) {
      tex = await new RGBELoader().loadAsync(url);
      tex.mapping = THREE.EquirectangularReflectionMapping;
      this.envCache.set(key, tex);
    }
    this.applyEnv(tex);
  }

  async setCustomEnvironmentHDR(file: File): Promise<void> {
    const url = URL.createObjectURL(file);
    try {
      const tex = await new RGBELoader().loadAsync(url);
      tex.mapping = THREE.EquirectangularReflectionMapping;
      if (this.customEnv) this.customEnv.dispose();
      this.customEnv = tex;
      this.applyEnv(tex);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  setRoomEnvironment() {
    this.applyEnv(this.roomEnv);
  }

  private applyEnv(tex: THREE.Texture) {
    this.currentEnv = tex;
    this.scene.environment = tex;
    this.updateBackground();
  }

  setBackgroundVisible(v: boolean) {
    this.bgVisible = v;
    this.updateBackground();
  }

  private updateBackground() {
    this.scene.background = this.bgVisible ? this.currentEnv : this.bgColor;
  }

  setExposure(v: number) {
    this.renderer.toneMappingExposure = v;
  }

  setEnvRotationDeg(deg: number) {
    const r = THREE.MathUtils.degToRad(deg);
    this.scene.environmentRotation.set(0, r, 0);
    this.scene.backgroundRotation.set(0, r, 0);
  }
}
