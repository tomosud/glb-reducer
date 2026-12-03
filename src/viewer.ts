import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MeshoptDecoder } from 'meshoptimizer';

export type PoseAxis = 'x' | 'y' | 'z';

export interface LoadInfo {
  skinned: boolean;
  clipNames: string[];
}

interface RestTransform {
  obj: THREE.Object3D;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  scale: THREE.Vector3;
}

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
  private bones: { bone: THREE.Bone; rest: THREE.Quaternion }[] = [];
  private restTransforms: RestTransform[] = [];
  private mixer: THREE.AnimationMixer | null = null;
  private clips: THREE.AnimationClip[] = [];
  private activeAction: THREE.AnimationAction | null = null;

  private poseAmount = 0;
  private poseAxis: PoseAxis = 'x';
  private framed = false;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;

    this.camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
    this.camera.position.set(2, 1.5, 3);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.roomEnv = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
    this.currentEnv = this.roomEnv;
    this.scene.environment = this.roomEnv;
    this.scene.background = this.roomEnv;

    this.setGrid(2);

    this.ktx2 = new KTX2Loader()
      .setTranscoderPath('basis/')
      .detectSupport(this.renderer);
    this.loader = new GLTFLoader()
      .setKTX2Loader(this.ktx2)
      .setMeshoptDecoder(MeshoptDecoder);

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
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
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
    if (this.modelRoot) {
      this.scene.remove(this.modelRoot);
      this.modelRoot.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.geometry.dispose();
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const m of mats) {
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
