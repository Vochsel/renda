import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { RectAreaLightUniformsLib } from "three/addons/lights/RectAreaLightUniformsLib.js";
import { LUMENS_PER_WATT, type LoadedScene } from "./load";

export type StageOptions = {
  lighting: "studio" | "scene";
  wireframe: boolean;
  grid: boolean;
  playing: boolean;
};
export type SceneStats = { objects: number; triangles: number; materials: number; size: [number, number, number] };

const SHADOW_LIGHTS = 3;

/** The WebGL side of the viewer: one renderer and camera that outlive the scenes shown in them. */
export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
  private readonly controls: OrbitControls;
  private readonly studio: THREE.Texture;
  private readonly observer: ResizeObserver;
  private readonly clock = new THREE.Timer();
  private readonly wire = new THREE.MeshBasicMaterial({ color: 0x3b82f6, wireframe: true });
  private readonly lights: THREE.Light[] = [];
  private options: StageOptions = { lighting: "studio", wireframe: false, grid: false, playing: true };
  private loaded: LoadedScene | null = null;
  private mixer: THREE.AnimationMixer | null = null;
  private worldEnv: THREE.Texture | null = null;
  private grid: THREE.GridHelper | null = null;
  private spark: THREE.Object3D | null = null;
  private bounds = new THREE.Box3();
  private dirty = true;

  constructor(private readonly host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.domElement.style.cssText = "width:100%;height:100%;display:block;touch-action:none";
    host.append(this.renderer.domElement);
    RectAreaLightUniformsLib.init();
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.studio = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.addEventListener("change", () => { this.dirty = true; });
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(host);
    this.resize();
    this.renderer.setAnimationLoop((t) => this.tick(t));
  }

  /** Swap the scene. `keepView` leaves the camera where the viewer put it, for a new version of the same file. */
  async show(loaded: LoadedScene, keepView: boolean): Promise<SceneStats> {
    this.clear();
    this.loaded = loaded;
    if (loaded.splats && !this.spark) {
      const { SparkRenderer } = await import("@sparkjsdev/spark");
      this.spark = new SparkRenderer({ renderer: this.renderer });
      this.scene.add(this.spark);
    }
    this.scene.add(loaded.root);
    loaded.root.traverse((o) => { if (o instanceof THREE.Light) this.lights.push(o); });
    this.bounds = boundsOf(loaded.root);
    this.fitShadows();
    if (loaded.world) this.worldEnv = flatEnvironment(this.renderer, loaded.world);
    if (loaded.animations.length) {
      this.mixer = new THREE.AnimationMixer(loaded.root);
      for (const clip of loaded.animations) this.mixer.clipAction(clip).play();
    }
    this.set(this.options);
    if (!keepView) this.frame();
    return this.stats();
  }

  set(options: Partial<StageOptions>) {
    this.options = { ...this.options, ...options };
    const { lighting, wireframe, grid } = this.options;
    const own = lighting === "scene";
    for (const l of this.lights) l.visible = own;
    this.scene.environment = own ? this.worldEnv : this.studio;
    this.scene.background = own && this.loaded?.world ? new THREE.Color().setRGB(...this.loaded.world) : null;
    this.scene.overrideMaterial = wireframe ? this.wire : null;
    this.renderer.toneMapping = own || this.loaded?.splats ? this.loaded?.toneMapping ?? THREE.NeutralToneMapping : THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = own ? this.loaded?.exposure ?? 1 : 1;
    if (this.grid) {
      this.scene.remove(this.grid);
      this.grid.dispose();
      this.grid = null;
    }
    if (grid && !this.bounds.isEmpty()) {
      const size = this.bounds.getSize(new THREE.Vector3());
      const cell = 10 ** Math.floor(Math.log10(Math.max(size.x, size.z, 1e-3)));
      const cells = Math.ceil((Math.max(size.x, size.z) * 1.6) / cell / 2) * 2;
      this.grid = new THREE.GridHelper(cells * cell, cells, 0x888888, 0x888888);
      this.grid.material.transparent = true;
      this.grid.material.opacity = 0.35;
      this.scene.add(this.grid);
    }
    this.dirty = true;
  }

  /** Fit everything in view. */
  frame() {
    const sphere = this.bounds.getBoundingSphere(new THREE.Sphere());
    const radius = Math.max(sphere.radius, 1e-3);
    const half = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const fit = Math.min(half, Math.atan(Math.tan(half) * this.camera.aspect));
    const dist = (radius / Math.sin(fit)) * 0.9;
    this.camera.up.set(0, 1, 0);
    this.camera.position.copy(sphere.center).addScaledVector(new THREE.Vector3(1, 0.55, 1.3).normalize(), dist);
    this.controls.target.copy(sphere.center);
    this.clip(dist, radius);
  }

  /** Look through the camera saved in the file. */
  useSceneCamera() {
    const cam = this.loaded?.camera;
    if (!cam) return;
    cam.updateWorldMatrix(true, false);
    const position = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
    const forward = new THREE.Vector3(0, 0, -1).transformDirection(cam.matrixWorld);
    const sphere = this.bounds.getBoundingSphere(new THREE.Sphere());
    const reach = Math.max(sphere.center.clone().sub(position).dot(forward), sphere.radius * 0.1, 1e-3);
    this.camera.position.copy(position);
    // Keep the file's framing whole when the viewer is narrower than the render.
    const v = Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
    this.camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(v * Math.max(1, cam.aspect / this.camera.aspect)));
    this.controls.target.copy(position).addScaledVector(forward, reach);
    this.clip(position.distanceTo(sphere.center), sphere.radius);
  }

  /** The scene on show as a binary glTF: a proxy anyone can open, and that the render engines read. */
  async exportGlb(): Promise<Blob> {
    if (!this.loaded || this.loaded.splats) throw new Error("There's no mesh scene to export.");
    const { GLTFExporter } = await import("three/addons/exporters/GLTFExporter.js");
    const shown = this.lights.map((l) => [l, l.visible, l.intensity] as const);
    for (const l of this.lights) {
      l.visible = true;
      l.intensity *= LUMENS_PER_WATT;
    }
    try {
      const glb = await new GLTFExporter().parseAsync(this.loaded.root, { binary: true, animations: this.loaded.animations });
      return new Blob([glb as ArrayBuffer], { type: "model/gltf-binary" });
    } finally {
      for (const [l, visible, intensity] of shown) Object.assign(l, { visible, intensity });
    }
  }

  dispose() {
    this.renderer.setAnimationLoop(null);
    this.observer.disconnect();
    this.clear();
    this.controls.dispose();
    this.studio.dispose();
    this.wire.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  private clip(dist: number, radius: number) {
    this.camera.near = Math.max((dist + radius) / 5000, 1e-4);
    this.camera.far = (dist + radius) * 20;
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.dirty = true;
  }

  private resize() {
    const { clientWidth: w, clientHeight: h } = this.host;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }

  private tick(time: number) {
    this.clock.update(time);
    if (this.mixer && this.options.playing) {
      this.mixer.update(this.clock.getDelta());
      this.dirty = true;
    }
    this.controls.update();
    // Still scenes cost nothing; splats keep drawing because Spark sorts them in the background.
    if (!this.dirty && !this.loaded?.splats) return;
    this.dirty = false;
    this.renderer.render(this.scene, this.camera);
  }

  /** Blender and USD lights cast shadows by default. A shadow map covers the scene's bounds; only the first few lights get one. */
  private fitShadows() {
    const { center, radius } = this.bounds.getBoundingSphere(new THREE.Sphere());
    let left = SHADOW_LIGHTS;
    for (const l of this.lights) {
      if (!(l instanceof THREE.DirectionalLight || l instanceof THREE.SpotLight) || left-- <= 0 || !(radius > 0)) continue;
      l.castShadow = true;
      l.shadow.mapSize.set(2048, 2048);
      l.shadow.normalBias = radius / 1000;
      const cam = l.shadow.camera;
      if (cam instanceof THREE.OrthographicCamera) {
        // A sun has direction only, so move it to where its shadow frustum takes in the whole scene.
        l.updateWorldMatrix(true, true);
        const dir = new THREE.Vector3().setFromMatrixPosition(l.matrixWorld).sub(new THREE.Vector3().setFromMatrixPosition(l.target.matrixWorld)).normalize();
        const at = center.clone().addScaledVector(dir, radius * 2);
        l.position.copy(l.parent ? l.parent.worldToLocal(at) : at);
        Object.assign(cam, { left: -radius, right: radius, top: radius, bottom: -radius, near: radius * 0.5, far: radius * 4 });
      } else {
        const d = new THREE.Vector3().setFromMatrixPosition(l.matrixWorld).distanceTo(center);
        Object.assign(cam, { near: Math.max((d - radius) * 0.5, (d + radius) / 500), far: d + radius * 2 });
      }
      cam.updateProjectionMatrix();
    }
  }

  private stats(): SceneStats {
    let objects = 0;
    let triangles = 0;
    const materials = new Set<THREE.Material>();
    this.loaded?.root.traverse((o) => {
      if (!(o instanceof THREE.Mesh) || !(o.geometry instanceof THREE.BufferGeometry)) return;
      objects++;
      const count = o.geometry.index?.count ?? o.geometry.attributes.position?.count ?? 0;
      triangles += (count / 3) * (o instanceof THREE.InstancedMesh ? o.count : 1);
      for (const m of [o.material].flat()) materials.add(m);
    });
    return { objects, triangles: Math.round(triangles), materials: materials.size, size: this.bounds.isEmpty() ? [0, 0, 0] : this.bounds.getSize(new THREE.Vector3()).toArray() };
  }

  private clear() {
    this.mixer?.stopAllAction();
    this.mixer = null;
    this.lights.length = 0;
    this.worldEnv?.dispose();
    this.worldEnv = null;
    const root = this.loaded?.root;
    this.loaded = null;
    if (!root) return;
    this.scene.remove(root);
    root.traverse((o) => {
      if (!(o instanceof THREE.Mesh || o instanceof THREE.Points || o instanceof THREE.Line)) {
        if ("dispose" in o && typeof o.dispose === "function") o.dispose();
        return;
      }
      if (typeof o.geometry?.dispose === "function") o.geometry.dispose();
      for (const m of [o.material].flat()) {
        if (!(m instanceof THREE.Material)) continue;
        for (const v of Object.values(m)) if (v instanceof THREE.Texture) v.dispose();
        m.dispose();
      }
      if (!(o.geometry instanceof THREE.BufferGeometry) && "dispose" in o && typeof o.dispose === "function") o.dispose();
    });
  }
}

type Splats = THREE.Object3D & { forEachSplat(fn: (index: number, center: THREE.Vector3) => void): void };

/** Captures trail stray splats far from the subject, so frame the middle 96% on each axis. */
function splatBounds(o: Splats): THREE.Box3 {
  const axes: number[][] = [[], [], []];
  const p = new THREE.Vector3();
  let count = 0;
  o.forEachSplat(() => count++);
  const step = Math.ceil(count / 50_000);
  o.forEachSplat((i, center) => {
    if (i % step) return;
    p.copy(center).applyMatrix4(o.matrixWorld);
    axes.forEach((a, k) => a.push(p.getComponent(k)));
  });
  if (!axes[0].length) return new THREE.Box3();
  for (const a of axes) a.sort((x, y) => x - y);
  const at = (q: number) => new THREE.Vector3(...axes.map((a) => a[Math.round(q * (a.length - 1))]));
  return new THREE.Box3(at(0.02), at(0.98));
}

/** Bounds of what's drawn. */
function boundsOf(root: THREE.Object3D): THREE.Box3 {
  const box = new THREE.Box3();
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    if ("forEachSplat" in o) box.union(splatBounds(o as Splats));
    else if (o instanceof THREE.InstancedMesh) {
      o.computeBoundingBox();
      if (o.boundingBox) box.union(o.boundingBox.clone().applyMatrix4(o.matrixWorld));
    } else if (o instanceof THREE.Mesh || o instanceof THREE.Points || o instanceof THREE.Line) {
      o.geometry.computeBoundingBox();
      if (o.geometry.boundingBox && !o.geometry.boundingBox.isEmpty()) box.union(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld));
    }
  });
  return box;
}

function flatEnvironment(renderer: THREE.WebGLRenderer, color: [number, number, number]): THREE.Texture {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color().setRGB(...color);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const texture = pmrem.fromScene(scene).texture;
  pmrem.dispose();
  return texture;
}
