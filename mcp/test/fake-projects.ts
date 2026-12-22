import { createHash } from "node:crypto";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
type File = { path: string; sha256: string; size: number };

/**
 * The hosted-project endpoints and object storage in memory, with the server's rules that clients depend on
 * (web/src/lib/projects.ts): uploads are checked by hash, and a push must start from the latest version.
 */
export function fakeProjectServer(base = "https://api.test") {
  const objects = new Map<string, Uint8Array>();
  const projects = new Map<string, { slug: string; name: string; published: number | null; versions: { message: string; entry: string | null; files: File[] }[] }>();
  const log: string[] = [];
  /** Answer the next commit with "still verifying" this many times. */
  const state = { verifying: 0 };

  const summary = (p: ReturnType<typeof get>) => ({
    id: `prj_${p.slug}`, slug: p.slug, name: p.name, head: p.versions.length, url: `${base}/dashboard/projects/${p.slug}`, createdAt: "2026-12-22T00:00:00Z", updatedAt: "2026-12-22T00:00:00Z",
    published: p.published ? { version: p.published, latest: false, url: `${base}/p/${p.slug}-pub` } : null,
  });
  const get = (slug: string) => {
    const p = projects.get(slug);
    if (!p) throw { status: 404, code: "not_found", message: `No project "${slug}"` };
    return p;
  };
  const version = (p: ReturnType<typeof get>, ref: string) => {
    const number = ref === "head" ? p.versions.length : Number(ref);
    const v = p.versions[number - 1];
    if (!v) throw { status: 404, code: "not_found", message: `No version ${ref}` };
    return { number, message: v.message, entry: v.entry, fileCount: v.files.length, totalBytes: v.files.reduce((n, f) => n + f.size, 0), createdAt: "2026-12-22T00:00:00Z", proxy: null,
      files: v.files.map((f) => ({ ...f, contentType: "x/y", url: `https://r2.test/${f.sha256}` })) };
  };

  const handle = async (method: string, path: string, body: any): Promise<unknown> => {
    const m = /^\/projects(?:\/([^/]+))?(?:\/(uploads|versions|publish))?(?:\/([^/]+))?(?:\/(render))?$/.exec(path);
    if (path.startsWith("/public/projects/")) {
      const p = get(path.split("/")[3].replace(/-pub$/, ""));
      return { project: { name: p.name, slug: `${p.slug}-pub`, url: `${base}/p/${p.slug}-pub` }, version: version(p, String(p.published)), renders: [] };
    }
    if (!m) throw { status: 404, code: "not_found", message: `no route ${method} ${path}` };
    const [, slug, part, ref, action] = m;
    if (!slug) {
      if (method === "GET") return { projects: [...projects.values()].map(summary), storage: { usedBytes: 0, limitBytes: 1024 ** 3 } };
      const s = body.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      projects.set(s, { slug: s, name: body.name, published: null, versions: [] });
      return summary(get(s));
    }
    const p = get(slug);
    if (!part) {
      if (method === "DELETE") { projects.delete(slug); return { slug, deleted: true }; }
      return summary(p);
    }
    if (part === "uploads") {
      return { uploads: body.files.map((f: any) => ({ sha256: f.sha256, assetUri: `asset://${f.sha256}`, exists: objects.has(f.sha256), uploadUrl: objects.has(f.sha256) ? undefined : `https://r2.test/${f.sha256}` })) };
    }
    if (part === "publish") { p.published = method === "DELETE" ? null : body.version ?? p.versions.length; return summary(p); }
    if (action === "render") return { id: "job_9", kind: "scene", status: "succeeded", progress: 1, billedSeconds: 1, costUsd: 0.01, cached: false, warnings: [], createdAt: "", outputs: [], sent: body };
    if (ref) return { project: summary(p), version: version(p, ref), renders: [] };
    if (method === "GET") return { head: p.versions.length, versions: p.versions.map((_, i) => version(p, String(i + 1))).reverse() };
    if (state.verifying-- > 0) throw { status: 503, code: "verifying", message: "Still checking" };
    if (body.baseVersion !== p.versions.length) throw { status: 409, code: "version_conflict", message: "moved on" };
    for (const f of body.files) if (!objects.has(f.sha256)) throw { status: 422, code: "asset_missing", message: f.path };
    p.versions.push({ message: body.message ?? "Update", entry: body.entry ?? null, files: body.files.map((f: any) => ({ ...f, size: objects.get(f.sha256)!.length })) });
    return version(p, "head");
  };

  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    if (url.startsWith("https://r2.test/")) {
      const key = url.slice("https://r2.test/".length);
      if (method === "PUT") {
        const bytes = new Uint8Array(await new Response(init.body).arrayBuffer());
        if (sha(bytes) !== key) return new Response("bad", { status: 400 });
        objects.set(key, bytes);
        log.push(`PUT ${bytes.length}`);
        return new Response("");
      }
      log.push("GET file");
      return objects.has(key) ? new Response(objects.get(key) as BodyInit) : new Response("", { status: 404 });
    }
    const path = url.slice(`${base}/api/v1`.length);
    log.push(`${method} ${path}`);
    try {
      return Response.json(await handle(method, path.split("?")[0], init.body ? JSON.parse(init.body) : undefined));
    } catch (e: any) {
      if (!e.code) throw e;
      return Response.json({ error: { code: e.code, message: e.message } }, { status: e.status });
    }
  }) as typeof fetch;
  return { fetch: fetchImpl, projects, objects, log, state, uploads: () => log.filter((l) => l.startsWith("PUT")).length };
}
