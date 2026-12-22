import { SITE_THREE_VERSION } from "./three-version";

/**
 * Code scenes: a project's own JavaScript (three.js), run live. It's somebody's code, so it runs in an iframe with
 * an opaque origin (`sandbox="allow-scripts"`, repeated as a CSP so opening the page directly is no different) and
 * no network: it can't see Renda cookies or storage, call the API, or send anything out. Project files are handed
 * in by the parent as bytes; three.js comes from the pinned CDN build.
 *
 * What a scene module can do, first match wins:
 *  - `export default function ({ THREE, scene, camera, renderer, controls }) {…}`, optionally returning an
 *    `update(time, delta)` function or an Object3D to show;
 *  - `export const scene` (and optionally `camera`, `update`);
 *  - neither: an ordinary three.js script that makes its own renderer and appends the canvas to document.body.
 */
export type SandboxFile = { path: string; bytes: ArrayBuffer; type: string };
export type ToSandbox = { type: "run"; entry: string; files: SandboxFile[] } | { type: "export" };
export type FromSandbox =
  | { type: "ready" }
  | { type: "running" }
  | { type: "error"; message: string }
  | { type: "missing"; path: string }
  | { type: "exported"; glb: ArrayBuffer }
  | { type: "export-failed"; message: string };

const CDN = `https://unpkg.com/three@${SITE_THREE_VERSION}/`;

export const SANDBOX_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline' 'wasm-unsafe-eval' blob: https://unpkg.com",
  "style-src 'unsafe-inline'",
  "img-src blob: data:",
  "media-src blob: data:",
  "font-src blob: data:",
  "connect-src blob: data:",
  "worker-src blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

export const SANDBOX_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Scene</title>
<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}canvas{display:block}</style></head>
<body><script>
const CDN = ${JSON.stringify(CDN)};
const post = (m, t) => parent.postMessage(m, "*", t || []);
const fail = (e) => post({ type: "error", message: String((e && (e.message || e.reason && e.reason.message)) || e).slice(0, 2000) });
addEventListener("error", (e) => fail(e.error || e.message));
addEventListener("unhandledrejection", (e) => fail(e.reason));

// three.js announces every Scene it creates here; that's how a script that keeps its scene private can be exported.
let lastScene = null;
window.__THREE_DEVTOOLS__ = new EventTarget();
window.__THREE_DEVTOOLS__.addEventListener("observe", (e) => { if (e.detail && e.detail.isScene) lastScene = e.detail; });

const normalize = (p) => {
  const out = [];
  for (const s of p.replace(/\\\\/g, "/").split("/")) s === ".." ? out.pop() : s && s !== "." && out.push(s);
  return out.join("/");
};

async function run({ entry, files }) {
  const dir = entry.slice(0, entry.lastIndexOf("/") + 1);
  const urls = new Map();
  const imports = { three: CDN + "build/three.module.js", "three/webgpu": CDN + "build/three.webgpu.js", "three/tsl": CDN + "build/three.tsl.js", "three/addons/": CDN + "examples/jsm/", "three/examples/jsm/": CDN + "examples/jsm/" };
  for (const f of files) {
    let body = f.bytes;
    if (/\\.m?js$/i.test(f.path)) {
      // Blob modules have no folder, so relative imports become import-map names.
      const from = f.path.slice(0, f.path.lastIndexOf("/") + 1);
      body = new TextDecoder().decode(f.bytes).replace(/(\\bfrom\\s*|\\bimport\\s*\\(?\\s*)(["'])(\\.{1,2}\\/[^"']+)\\2/g, (_, k, q, s) => k + q + "project/" + normalize(from + s) + q);
    }
    const url = URL.createObjectURL(new Blob([body], { type: f.type }));
    urls.set(f.path, url);
    if (/\\.(m?js|json)$/i.test(f.path)) imports["project/" + f.path] = url;
  }
  const map = document.createElement("script");
  map.type = "importmap";
  map.textContent = JSON.stringify({ imports });
  document.head.append(map);

  const resolve = (url) => {
    const s = String(url);
    if (/^(blob:|data:)/.test(s) || s.startsWith(CDN)) return s;
    let p = s.replace(/^[a-z]+:\\/\\/[^/]*\\//i, "").split(/[?#]/)[0];
    try { p = decodeURIComponent(p); } catch {}
    const hit = urls.get(normalize(dir + p)) || urls.get(normalize(p)) || urls.get(normalize("public/" + p));
    if (!hit) post({ type: "missing", path: normalize(p) });
    return hit || s;
  };
  const realFetch = window.fetch;
  window.fetch = (input, init) => realFetch(typeof input === "string" || input instanceof URL ? resolve(input) : input, init);

  const THREE = await import("three");
  THREE.DefaultLoadingManager.setURLModifier(resolve);
  const mod = await import("project/" + entry);
  if (typeof mod.default !== "function" && !(mod.scene && mod.scene.isObject3D)) return post({ type: "running" });

  const { OrbitControls } = await import("three/addons/controls/OrbitControls.js");
  const { RoomEnvironment } = await import("three/addons/environments/RoomEnvironment.js");
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  document.body.append(renderer.domElement);
  const scene = mod.scene && mod.scene.isScene ? mod.scene : new THREE.Scene();
  if (mod.scene && mod.scene !== scene) scene.add(mod.scene);
  const camera = mod.camera && mod.camera.isCamera ? mod.camera : new THREE.PerspectiveCamera(45, 1, 0.01, 5000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  let update = typeof mod.update === "function" ? mod.update : null;
  const before = camera.position.clone();
  if (typeof mod.default === "function") {
    const r = await mod.default({ THREE, scene, camera, renderer, controls, canvas: renderer.domElement });
    if (typeof r === "function") update = r;
    else if (r && r.isObject3D) scene.add(r);
    else if (r && typeof r.update === "function") update = r.update.bind(r);
  }
  lastScene = scene;
  let lit = false;
  scene.traverse((o) => { lit = lit || o.isLight; });
  if (!lit && !scene.environment) {
    scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.6; // without tone mapping, full strength washes light colours out
  }
  if (!mod.camera && camera.position.equals(before)) {
    const box = new THREE.Box3().setFromObject(scene), c = box.getCenter(new THREE.Vector3());
    const r = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.01);
    camera.position.copy(c).add(new THREE.Vector3(1, 0.6, 1.3).normalize().multiplyScalar(r / Math.sin(Math.PI / 8)));
    controls.target.copy(c);
  }
  const resize = () => {
    renderer.setSize(innerWidth, innerHeight);
    if (camera.isPerspectiveCamera) { camera.aspect = innerWidth / Math.max(innerHeight, 1); camera.updateProjectionMatrix(); }
  };
  addEventListener("resize", resize);
  resize();
  const start = performance.now();
  let last = start;
  renderer.setAnimationLoop((now) => {
    if (update) update((now - start) / 1000, (now - last) / 1000);
    last = now;
    controls.update();
    renderer.render(scene, camera);
  });
  post({ type: "running" });
}

async function exportGlb() {
  if (!lastScene) throw new Error("This script hasn't created a three.js Scene.");
  const { GLTFExporter } = await import("three/addons/exporters/GLTFExporter.js");
  const glb = await new GLTFExporter().parseAsync(lastScene, { binary: true, onlyVisible: true });
  post({ type: "exported", glb }, [glb]);
}

addEventListener("message", (e) => {
  if (e.source !== parent) return;
  if (e.data.type === "run") run(e.data).catch(fail);
  if (e.data.type === "export") exportGlb().catch((err) => post({ type: "export-failed", message: err.message }));
});
post({ type: "ready" });
</script></body></html>`;
