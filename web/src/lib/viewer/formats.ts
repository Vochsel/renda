/** Which files the browser can open, and which file of a project is "the scene". Shared by server and client. */
export type PreviewKind = "blend" | "usd" | "gltf" | "threejs" | "code" | "fbx" | "obj" | "stl" | "ply" | "dae" | "3mf" | "splat";

const KINDS: Record<string, PreviewKind> = {
  blend: "blend", usd: "usd", usda: "usd", usdc: "usd", usdz: "usd", glb: "gltf", gltf: "gltf", fbx: "fbx", obj: "obj",
  stl: "stl", ply: "ply", dae: "dae", "3mf": "3mf", spz: "splat", splat: "splat", ksplat: "splat", js: "code", mjs: "code",
};

/** Scene formats people will push that only open through a proxy. */
const PROXY_ONLY = new Set(["uproject", "umap", "uasset", "abc", "step", "stp", "iges", "igs", "ma", "mb", "max", "c4d", "hip", "hiplc", "hipnc"]);

/** Best guess at the main scene, most specific first. */
const ENTRY_ORDER = ["blend", "uproject", "umap", "usda", "usdc", "usd", "usdz", "hip", "hiplc", "hipnc", "ma", "mb", "max", "c4d", "glb", "gltf", "fbx", "abc", "dae", "3mf", "obj", "step", "stp", "iges", "igs", "spz", "splat", "ksplat", "ply", "stl"];
/** Entry points of a code scene; other .js files are its modules, not scenes. */
const CODE_ENTRY = /^(scene|main|index)\.m?js$/i;
const PROXY_NAME = /\.proxy\.glb$/i;

export const extOf = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? "";
export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const dirName = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);

/** How the viewer opens a file; null if it can't. */
export function previewKind(path: string): PreviewKind | null {
  const ext = extOf(path);
  // A .json is only a scene when it says so by name; package.json and friends aren't.
  if (ext === "json") return /(^|[./_-])scene\.json$|\.three\.json$/i.test(path) ? "threejs" : null;
  return KINDS[ext] ?? null;
}

export const isSceneFile = (path: string) =>
  !PROXY_NAME.test(path) && (PROXY_ONLY.has(extOf(path)) || (previewKind(path) !== null && (previewKind(path) !== "code" || CODE_ENTRY.test(baseName(path)))));

/** The scene to open first: shallowest folder, then the format most likely to be the source. */
export function defaultEntry(paths: string[]): string | null {
  const rank = (p: string) => {
    const ext = extOf(p);
    if (previewKind(p) === "threejs") return 50;
    if (previewKind(p) === "code") return 60;
    return ENTRY_ORDER.indexOf(ext);
  };
  const depth = (p: string) => p.split("/").length;
  return paths.filter(isSceneFile).sort((a, b) => depth(a) - depth(b) || rank(a) - rank(b) || a.localeCompare(b))[0] ?? null;
}

/** `scene.blend` → `scene.proxy.glb`: a proxy committed next to its source. */
export const proxyPathFor = (entry: string) => `${entry.replace(/\.[^./]+$/, "")}.proxy.glb`;

/** Formats that never refer to other files. */
const SINGLE_FILE = new Set(["glb", "usdz", "stl", "ply", "3mf", "abc", "spz", "splat", "ksplat", "step", "stp", "iges", "igs"]);
/** What scenes do refer to: textures, buffers, material libraries, linked scenes, caches, fonts. */
const REFERENCED = /\.(png|jpe?g|webp|avif|tga|bmp|gif|tiff?|exr|hdr|dds|ktx2?|psd|bin|mtl|blend|usd[acz]?|abc|vdb|mdd|pc2|ies|ttf|otf|mp4|mov|webm)$/i;

/** The project files to hand the renderer along with a scene. Which ones it uses is only known once it's open. */
export function sceneFiles(entry: string, paths: string[]): string[] {
  if (SINGLE_FILE.has(extOf(entry))) return [];
  return paths.filter((p) => p !== entry && !PROXY_NAME.test(p) && REFERENCED.test(p));
}
