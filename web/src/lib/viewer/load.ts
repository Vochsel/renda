import * as THREE from "three";
import { dirName, extOf, previewKind, type PreviewKind } from "./formats";
import { FileSet, type ViewerFile } from "./files";
import { SITE_THREE_VERSION } from "./three-version";
import type { BlendCamera } from "./blend/scene";

export type LoadedScene = {
  /** Y-up, ready to add. */
  root: THREE.Object3D;
  animations: THREE.AnimationClip[];
  camera: THREE.PerspectiveCamera | null;
  hasLights: boolean;
  /** The file's own lights are how it's meant to look (Blender, three.js), not incidental to the format. */
  authoredLighting: boolean;
  /** Flat background and ambient colour the file asks for (linear). */
  world: [number, number, number] | null;
  toneMapping: THREE.ToneMapping;
  exposure: number;
  /** Splats need Spark's renderer in the scene. */
  splats: boolean;
  warnings: string[];
  /** Facts for the info panel, e.g. "Blender 4.5". */
  about: string | null;
};

type Progress = (message: string, fraction?: number) => void;
type Context = { entry: string; files: FileSet; bytes: Uint8Array; manager: THREE.LoadingManager; base: string; renderer: THREE.WebGLRenderer; signal?: AbortSignal };
type Part = Partial<LoadedScene> & { root: THREE.Object3D };

/** Formats that are Z-up by convention; the others are Y-up or say which they are. */
const Z_UP = new Set<PreviewKind>(["blend", "stl", "3mf"]);

/** Download and open one file of a project for the viewer. Code scenes run in their own sandbox (sandbox.ts). */
export async function loadScene(entry: ViewerFile, all: ViewerFile[], renderer: THREE.WebGLRenderer, opts: { signal?: AbortSignal; onProgress?: Progress } = {}): Promise<LoadedScene> {
  const kind = previewKind(entry.path);
  if (!kind || kind === "code") throw new Error(`.${extOf(entry.path)} files can't be opened in the browser. Add a proxy to preview this file.`);
  const files = new FileSet(all);
  const manager = new THREE.LoadingManager();
  manager.setURLModifier(files.resolve);
  opts.onProgress?.("Downloading", 0);
  const bytes = await files.bytes(entry, opts.signal, (n) => opts.onProgress?.("Downloading", entry.size ? Math.min(1, n / entry.size) : undefined));
  opts.onProgress?.("Opening");
  const part = await LOADERS[kind]({ entry: entry.path, files, bytes, manager, base: files.baseUrl(dirName(entry.path)), renderer, signal: opts.signal });
  opts.signal?.throwIfAborted();

  const warnings = [...(part.warnings ?? [])];
  if (files.missing.size) {
    const names = [...files.missing];
    warnings.push(`Missing from this project: ${names.slice(0, 4).join(", ")}${names.length > 4 ? ` and ${names.length - 4} more` : ""}.`);
  }
  let hasLights = false;
  part.root.traverse((o) => { hasLights ||= o instanceof THREE.Light; });
  const root = new THREE.Group();
  root.add(part.root);
  if (Z_UP.has(kind)) root.rotation.x = -Math.PI / 2;
  root.updateMatrixWorld(true);
  return {
    authoredLighting: kind === "blend" || kind === "threejs", animations: [], camera: null, world: null, toneMapping: THREE.NeutralToneMapping, exposure: 1, splats: false, about: null,
    ...part, root, hasLights, warnings,
  };
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);
const buffer = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const plain = () => new THREE.MeshStandardMaterial({ color: 0xb8b8b8, roughness: 0.55, side: THREE.DoubleSide });

/** Resolves once everything the manager started (textures, mostly) has finished or failed. */
function settled(manager: THREE.LoadingManager, start: () => void): Promise<void> {
  return new Promise((resolve) => {
    const gate = "renda:gate";
    manager.onLoad = () => resolve();
    manager.itemStart(gate);
    try {
      start();
    } finally {
      manager.itemEnd(gate);
    }
  });
}

function firstCamera(root: THREE.Object3D): THREE.PerspectiveCamera | null {
  let found: THREE.PerspectiveCamera | null = null;
  root.traverse((o) => { if (!found && o instanceof THREE.PerspectiveCamera) found = o; });
  return found;
}

/** glTF lights are photometric (candela, lux); Blender and this viewer's exposure work in watts. Factor from the glTF spec. */
export const LUMENS_PER_WATT = 683;
function photometricToWatts(root: THREE.Object3D) {
  const lights: THREE.Light[] = [];
  root.traverse((o) => { if (o instanceof THREE.Light) lights.push(o); });
  // Many exporters write unitless values around 1 instead; those are already in range.
  if (lights.some((l) => l.intensity > 200)) for (const l of lights) l.intensity /= LUMENS_PER_WATT;
}

const LOADERS: Record<Exclude<PreviewKind, "code">, (c: Context) => Promise<Part>> = {
  async blend(c) {
    const { parseInWorker, blendToThree } = await import("./blend/to-three");
    const s = await parseInWorker(c.bytes, c.signal);
    const root = await blendToThree(s, c.entry, c.files, c.manager);
    const camera = s.camera && blendCamera(s.camera, s.resolution);
    if (camera) root.add(camera);
    if (!s.objects.some((o) => o.kind === "mesh")) s.warnings.push("No visible meshes in this .blend's scene.");
    return {
      root, camera, world: s.world, warnings: s.warnings, about: `Blender ${s.version}`, exposure: 2 ** s.view.exposure,
      toneMapping: /agx|filmic/i.test(s.view.transform) ? THREE.AgXToneMapping : THREE.NoToneMapping,
    };
  },

  async gltf(c) {
    const [{ GLTFLoader }, { DRACOLoader }, { KTX2Loader }, { MeshoptDecoder }] = await Promise.all([
      import("three/addons/loaders/GLTFLoader.js"), import("three/addons/loaders/DRACOLoader.js"),
      import("three/addons/loaders/KTX2Loader.js"), import("three/addons/libs/meshopt_decoder.module.js"),
    ]);
    const draco = new DRACOLoader().setDecoderPath("https://www.gstatic.com/draco/versioned/decoders/1.5.7/");
    const ktx2 = new KTX2Loader().setTranscoderPath(`https://unpkg.com/three@${SITE_THREE_VERSION}/examples/jsm/libs/basis/`).detectSupport(c.renderer);
    try {
      const g = await new GLTFLoader(c.manager).setDRACOLoader(draco).setKTX2Loader(ktx2).setMeshoptDecoder(MeshoptDecoder).parseAsync(buffer(c.bytes), c.base);
      photometricToWatts(g.scene);
      return { root: g.scene, animations: g.animations, camera: firstCamera(g.scene), about: g.asset.generator ?? null };
    } catch (e) {
      if (c.files.missing.size) throw new Error(`This .gltf needs ${[...c.files.missing].join(", ")}, which isn't in the project.`);
      throw e;
    } finally {
      draco.dispose();
      ktx2.dispose();
    }
  },

  async usd(c) {
    const { USDLoader } = await import("three/addons/loaders/USDLoader.js");
    let data = c.bytes;
    // USDLoader only composes references, payloads and sublayers from inside a .usdz. So a loose stage is handed
    // over as one: an uncompressed zip, in memory, of the root layer and the project's other layers and textures.
    if (extOf(c.entry) !== "usdz") {
      const siblings = c.files.files.filter((f) => f.path !== c.entry && /\.(usd|usda|usdc|png|jpe?g|avif)$/i.test(f.path));
      const { zipSync } = await import("three/addons/libs/fflate.module.js");
      const zip: Record<string, Uint8Array> = { [c.entry]: c.bytes };
      await Promise.all(siblings.map(async (f) => { zip[f.path] = await c.files.bytes(f, c.signal); }));
      data = zipSync(Object.fromEntries([c.entry, ...siblings.map((f) => f.path)].map((p) => [p, zip[p]])), { level: 0 });
    }
    const root = await new Promise<THREE.Group>((resolve, reject) => {
      new USDLoader(c.manager).parse(buffer(data), dirName(c.entry), resolve as (g: THREE.Group) => void, reject);
    });
    return { root, animations: root.animations, camera: firstCamera(root), about: "USD" };
  },

  async threejs(c) {
    const root = await new THREE.ObjectLoader(c.manager).setResourcePath(c.base).parseAsync(JSON.parse(text(c.bytes)));
    return { root, animations: root.animations, camera: firstCamera(root), about: "three.js scene" };
  },

  async fbx(c) {
    const { FBXLoader } = await import("three/addons/loaders/FBXLoader.js");
    let root!: THREE.Group;
    await settled(c.manager, () => { root = new FBXLoader(c.manager).parse(buffer(c.bytes), c.base); });
    return { root, animations: root.animations };
  },

  async obj(c) {
    const [{ OBJLoader }, { MTLLoader }] = await Promise.all([import("three/addons/loaders/OBJLoader.js"), import("three/addons/loaders/MTLLoader.js")]);
    const src = text(c.bytes);
    const loader = new OBJLoader(c.manager);
    const lib = /^mtllib\s+(.+?)\s*$/m.exec(src)?.[1];
    const mtl = lib && c.files.find(dirName(c.entry) + lib);
    if (lib && !mtl) c.files.missing.add(lib);
    const mtlText = mtl && text(await c.files.bytes(mtl, c.signal));
    let root!: THREE.Group;
    await settled(c.manager, () => {
      if (mtl && mtlText) {
        const materials = new MTLLoader(c.manager).parse(mtlText, c.files.baseUrl(dirName(mtl.path)));
        materials.preload();
        loader.setMaterials(materials);
      }
      root = loader.parse(src);
    });
    return { root };
  },

  async dae(c) {
    const { ColladaLoader } = await import("three/addons/loaders/ColladaLoader.js");
    let root!: THREE.Object3D;
    await settled(c.manager, () => {
      const parsed = new ColladaLoader(c.manager).parse(text(c.bytes), c.base);
      if (!parsed) throw new Error("This COLLADA file couldn't be read.");
      root = parsed.scene;
    });
    return { root, animations: root.animations, camera: firstCamera(root) };
  },

  async stl(c) {
    const { STLLoader } = await import("three/addons/loaders/STLLoader.js");
    return { root: new THREE.Mesh(new STLLoader().parse(buffer(c.bytes)), plain()) };
  },

  async ply(c) {
    // 3D Gaussian splats share the extension with ordinary meshes.
    if (/property float f_dc_0/.test(text(c.bytes.subarray(0, 4096)))) return LOADERS.splat(c);
    const { PLYLoader } = await import("three/addons/loaders/PLYLoader.js");
    const g = new PLYLoader().parse(buffer(c.bytes));
    if (!g.attributes.normal) g.computeVertexNormals();
    const colored = Boolean(g.attributes.color);
    if (!g.index) return { root: new THREE.Points(g, new THREE.PointsMaterial({ size: 1.5, sizeAttenuation: false, vertexColors: colored })) };
    const material = plain();
    if (colored) material.setValues({ vertexColors: true, color: 0xffffff });
    return { root: new THREE.Mesh(g, material) };
  },

  async "3mf"(c) {
    const { ThreeMFLoader } = await import("three/addons/loaders/3MFLoader.js");
    // Some writers (trimesh) list build items for objects they didn't write, which the loader trips over.
    const { unzipSync, zipSync } = await import("three/addons/libs/fflate.module.js");
    const parts = unzipSync(c.bytes) as Record<string, Uint8Array>;
    for (const name of Object.keys(parts).filter((n) => n.endsWith(".model"))) {
      const xml = text(parts[name]);
      const ids = new Set(Array.from(xml.matchAll(/<object\b[^>]*?\sid="([^"]+)"/g), (m) => m[1]));
      const kept = xml.replace(/<item\b[^>]*?\sobjectid="([^"]+)"[^>]*?(\/>|>\s*<\/item>)/g, (item, id) => (ids.has(id) || /\bpath="/.test(item) ? item : ""));
      if (kept !== xml) parts[name] = new TextEncoder().encode(kept);
    }
    return { root: new ThreeMFLoader(c.manager).parse(buffer(zipSync(parts, { level: 0 }))) };
  },

  async splat(c) {
    const { SplatMesh } = await import("@sparkjsdev/spark");
    const splat = new SplatMesh({ fileBytes: c.bytes, fileName: c.entry });
    await splat.initialized;
    // Captures (.ply, .splat) are Y-down, .spz is Y-up; same convention as the renderers.
    if (extOf(c.entry) !== "spz") splat.rotation.x = Math.PI;
    return { root: splat, splats: true, toneMapping: THREE.NoToneMapping, about: "Gaussian splat" };
  },
};

function blendCamera(c: BlendCamera, [w, h]: [number, number]): THREE.PerspectiveCamera | null {
  if (c.ortho !== null) return null;
  // Blender's sensor width spans the larger image side ("auto" sensor fit).
  const aspect = w / h;
  const larger = 2 * Math.atan(c.sensor / 2 / c.lens);
  const fov = aspect >= 1 ? 2 * Math.atan(Math.tan(larger / 2) / aspect) : larger;
  const cam = new THREE.PerspectiveCamera(THREE.MathUtils.radToDeg(fov), aspect, c.near, c.far);
  new THREE.Matrix4().fromArray(c.matrix).decompose(cam.position, cam.quaternion, new THREE.Vector3());
  return cam;
}
