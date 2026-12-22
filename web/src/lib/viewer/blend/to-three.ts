import * as THREE from "three";
import { dirName, extOf } from "../formats";
import type { FileSet } from "../files";
import type { BlendReply } from "./worker";
import type { BlendLight, BlendScene } from "./scene";
import type { BlendImage, BlendMaterial, BlendTexture } from "./materials";

export function parseInWorker(bytes: Uint8Array, signal?: AbortSignal): Promise<BlendScene> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const finish = (fn: () => void) => {
      worker.terminate();
      fn();
    };
    signal?.addEventListener("abort", () => finish(() => reject(signal.reason)));
    worker.onmessage = (e: MessageEvent<BlendReply>) => finish(() => (e.data.ok ? resolve(e.data.scene) : reject(new Error(e.data.error))));
    worker.onerror = (e) => finish(() => reject(new Error(e.message || "The .blend reader crashed.")));
    const buffer = bytes.slice().buffer;
    worker.postMessage(buffer, [buffer]);
  });
}

/** Turn a parsed .blend into a three.js group (still Z-up; the caller rotates it). */
export async function blendToThree(s: BlendScene, entry: string, files: FileSet, manager: THREE.LoadingManager): Promise<THREE.Group> {
  const warnings = s.warnings;
  const images = await Promise.all(s.images.map((i) => loadImage(i, entry, files, manager, warnings)));
  const materials = s.materials.map((m) => toMaterial(m, s, images));
  const fallback = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.5, side: THREE.DoubleSide });

  const geometries = s.meshes.map((m) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(m.positions, 3));
    g.setAttribute("normal", new THREE.BufferAttribute(m.normals, 3));
    if (m.uvs) g.setAttribute("uv", new THREE.BufferAttribute(m.uvs, 2));
    if (m.colors) g.setAttribute("color", new THREE.BufferAttribute(m.colors, 4));
    return g;
  });

  const root = new THREE.Group();
  for (const o of s.objects) {
    let node: THREE.Object3D;
    if (o.kind === "light") node = toLight(o.light);
    else {
      const groups = s.meshes[o.mesh].groups;
      const slot = (i: number) => materials[o.materials[Math.min(i, o.materials.length - 1)]] ?? fallback;
      const geometry = geometries[o.mesh];
      if (groups.length > 1) {
        if (!geometry.groups.length) groups.forEach((g, i) => geometry.addGroup(g.start, g.count, i));
        node = new THREE.Mesh(geometry, groups.map((g) => slot(g.material)));
      } else node = new THREE.Mesh(geometry, slot(groups[0]?.material ?? 0));
    }
    node.name = o.name;
    const m = new THREE.Matrix4().fromArray(o.matrix);
    if (o.kind === "light") aim(node as THREE.Light, m);
    else {
      // Kept as a matrix: parented, unevenly scaled objects can shear, which position/rotation/scale can't hold.
      node.matrixAutoUpdate = false;
      node.matrix.copy(m);
      m.decompose(node.position, node.quaternion, node.scale);
    }
    node.castShadow = node.receiveShadow = o.kind === "mesh";
    root.add(node);
  }
  return root;
}

/** Blender lights point down their local −Z and are measured in watts. */
function toLight(l: BlendLight): THREE.Light {
  const color = new THREE.Color().setRGB(...l.color);
  const watts = l.energy / (4 * Math.PI);
  switch (l.type) {
    case "sun": return new THREE.DirectionalLight(color, l.energy);
    case "spot": return new THREE.SpotLight(color, watts, 0, l.angle / 2, l.blend);
    case "area": return new THREE.RectAreaLight(color, l.energy / (Math.PI * Math.max(l.size[0] * l.size[1], 1e-6)), l.size[0], l.size[1]);
    default: return new THREE.PointLight(color, watts);
  }
}

function aim(light: THREE.Light, m: THREE.Matrix4) {
  m.decompose(light.position, light.quaternion, light.scale);
  if (light instanceof THREE.DirectionalLight || light instanceof THREE.SpotLight) {
    // Parent the target so the light stays aimed when the whole scene is rotated.
    light.target.position.set(0, 0, -1);
    light.add(light.target);
  }
  light.scale.set(1, 1, 1);
}

function toMaterial(m: BlendMaterial, s: BlendScene, images: (THREE.Texture | null)[]): THREE.MeshStandardMaterial {
  const map = (t: BlendTexture | undefined, color = false) => {
    const src = t && images[t.image];
    if (!t || !src) return null;
    const tex = src.clone();
    tex.colorSpace = color && s.images[t.image].srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.wrapS = tex.wrapT = t.clamp ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    tex.repeat.set(...t.repeat);
    tex.offset.set(...t.offset);
    tex.rotation = t.rotation;
    tex.anisotropy = 8;
    tex.needsUpdate = true;
    return tex;
  };
  const glass = m.transmission > 0.01;
  const mat = glass
    ? new THREE.MeshPhysicalMaterial({ transmission: m.transmission, ior: Math.min(2.333, Math.max(1, m.ior)), thickness: 0 })
    : new THREE.MeshStandardMaterial();
  mat.name = m.name;
  mat.side = THREE.DoubleSide;
  mat.color.setRGB(...m.color);
  mat.metalness = m.metallic;
  mat.roughness = m.roughness;
  mat.vertexColors = m.vertexColor;
  mat.map = map(m.maps.color, true);
  mat.metalnessMap = map(m.maps.metallic);
  mat.roughnessMap = map(m.maps.roughness);
  mat.normalMap = map(m.maps.normal);
  mat.normalScale.setScalar(m.normalScale);
  mat.emissive.setRGB(...m.emission);
  mat.emissiveIntensity = m.emissionStrength;
  mat.emissiveMap = map(m.maps.emission, true);
  mat.opacity = m.opacity;
  // Alpha from the colour image is already in `map`; from another image it needs its own map.
  if (m.maps.opacity && m.maps.opacity.image !== m.maps.color?.image) mat.alphaMap = map(m.maps.opacity);
  mat.transparent = m.opacity < 1 || Boolean(m.maps.opacity);
  return mat;
}

async function loadImage(i: BlendImage, entry: string, files: FileSet, manager: THREE.LoadingManager, warnings: string[]): Promise<THREE.Texture | null> {
  const path = i.path.startsWith("//") ? dirName(entry) + i.path.slice(2) : i.path;
  let url: string;
  if (i.bytes) url = URL.createObjectURL(new Blob([i.bytes as BlobPart]));
  else {
    if (!i.path) return null; // generated or render-result image: nothing stored
    const f = files.find(path);
    if (!f) {
      files.missing.add(path.replace(/^.*[\\/]/, ""));
      return null;
    }
    url = f.url;
  }
  try {
    const ext = extOf(i.path || i.name);
    if (ext === "exr") return await new (await import("three/addons/loaders/EXRLoader.js")).EXRLoader(manager).loadAsync(url);
    if (ext === "hdr") return await new (await import("three/addons/loaders/HDRLoader.js")).HDRLoader(manager).loadAsync(url);
    if (ext === "tga") return await new (await import("three/addons/loaders/TGALoader.js")).TGALoader(manager).loadAsync(url);
    return await new THREE.TextureLoader(manager).loadAsync(url);
  } catch {
    warnings.push(`Texture "${i.name}" couldn't be decoded by the browser.`);
    return null;
  } finally {
    if (i.bytes) URL.revokeObjectURL(url);
  }
}
