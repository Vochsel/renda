import { baseName } from "./formats";

/** One file of a project version as the viewer sees it: a project path and somewhere to fetch it. */
export type ViewerFile = { path: string; url: string; size: number };

/** Stands in for a missing texture: white, so the material's own colour still shows (a failed load draws black). */
const WHITE_PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==";
const standIn = (path: string) => (/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(path) ? WHITE_PIXEL : "data:,");

const BASE = "https://renda-files.invalid/";

/** Normalise separators, `.` and `..`; never climbs out of the project. */
export function normalizePath(path: string): string {
  const out: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return out.join("/");
}

/**
 * The files of one version, addressed by project path. Loaders ask for relative URLs ("textures/oak.png"); this
 * maps those back to where the bytes are, and remembers what was asked for and isn't there.
 */
export class FileSet {
  readonly missing = new Set<string>();
  private readonly byPath = new Map<string, ViewerFile>();
  private readonly byName = new Map<string, ViewerFile[]>();

  constructor(readonly files: ViewerFile[]) {
    for (const f of files) {
      this.byPath.set(f.path.toLowerCase(), f);
      const name = baseName(f.path).toLowerCase();
      this.byName.set(name, [...(this.byName.get(name) ?? []), f]);
    }
  }

  /** By path, else by file name when only one file has it (scenes often store the author's absolute paths). */
  find(path: string): ViewerFile | null {
    const p = normalizePath(path).toLowerCase();
    const named = this.byName.get(baseName(p));
    return this.byPath.get(p) ?? (named?.length === 1 ? named[0] : null);
  }

  /** URL prefix to hand a loader as its base path for files in `dir`. */
  baseUrl(dir: string): string {
    return BASE + dir;
  }

  /** For LoadingManager.setURLModifier. */
  resolve = (url: string): string => {
    if (!url.startsWith(BASE)) {
      // Absolute paths and other sites' URLs inside a scene: look for the file by name, never fetch them.
      if (/^(blob:|data:)/.test(url)) return url;
      const local = this.find(url.replace(/^[a-z]+:\/+/i, "").split(/[?#]/)[0]);
      if (local) return local.url;
      this.missing.add(baseName(url));
      return standIn(url);
    }
    let path = url.slice(BASE.length).split(/[?#]/)[0];
    try {
      path = decodeURIComponent(path);
    } catch {
      // a literal % in a file name
    }
    const f = this.find(path);
    if (f) return f.url;
    this.missing.add(normalizePath(path));
    return standIn(path);
  };

  async bytes(file: ViewerFile, signal?: AbortSignal, onProgress?: (loaded: number) => void): Promise<Uint8Array> {
    const res = await fetch(file.url, { signal });
    if (!res.ok) throw new Error(`Couldn't download ${file.path} (HTTP ${res.status}).`);
    if (!onProgress || !res.body) return new Uint8Array(await res.arrayBuffer());
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    for (const reader = res.body.getReader(); ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      onProgress((loaded += value.length));
    }
    const out = new Uint8Array(loaded);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }
}
