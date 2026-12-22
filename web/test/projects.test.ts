/**
 * Hosted projects through the real routes and queries on PGlite (real migrations). R2 and Modal are faked.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "@/lib/db/schema";

process.env.RENDA_WORKER_SECRET = "worker-secret";
process.env.RENDA_WORKER_TOKEN = "worker-token";
process.env.MODAL_SUBMIT_URL = "https://modal.test/submit";
process.env.APP_URL = "https://renda.test";
process.env.R2_OUTPUT_TTL_SECONDS = "3600";
process.env.RATE_LIMIT_DISABLED = "1";
process.env.MAX_ACTIVE_JOBS_FREE = "100";

const pg = new PGlite();
const testDb = drizzle(pg, { schema });
vi.mock("@/lib/db", () => ({ db: () => testDb, schema }));

const objects = new Map<string, Buffer>();
const hashed: string[] = [];
vi.mock("@/lib/r2", () => ({
  assetKey: (sha: string) => `assets/${sha}`,
  stagingKey: (org: string, sha: string) => `staging/${org}/${sha}`,
  outputPrefix: (id: string) => `outputs/${id}/`,
  workPrefix: (id: string) => `work/${id}/`,
  objectExists: async (k: string) => objects.has(k),
  presignPut: async (k: string) => `https://r2.test/put/${k}`,
  presignGet: async (k: string) => `https://r2.test/get/${k}`,
  sha256OfObject: async (k: string) => { hashed.push(k); return createHash("sha256").update(objects.get(k)!).digest("hex"); },
  copyObject: async (from: string, to: string) => void objects.set(to, objects.get(from)!),
  deleteObject: async (k: string) => void objects.delete(k),
  deletePrefix: async (prefix: string) => { for (const k of [...objects.keys()]) if (k.startsWith(prefix)) objects.delete(k); return 0; },
}));
vi.mock("@/lib/stripe", () => ({ stripeConfigured: () => false }));
vi.mock("@/lib/workos", () => ({ workos: () => ({}) }));
vi.mock("@workos-inc/authkit-nextjs", () => ({ withAuth: vi.fn() }));

const modal: { inputs: Record<string, string>; package: { name: string; assets: Record<string, { uri: string; format: string }>; scene: { root: string }; output: { format: string } } }[] = [];
vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
  modal.push(JSON.parse(String(init?.body)));
  return new Response(JSON.stringify({ callId: "fc-1" }), { status: 200 });
}));

const { generateApiKey } = await import("@/lib/apikeys");
const { applyWorkerEvent } = await import("@/lib/jobs");
const { adoptProxy } = await import("@/lib/projects");
const { expireUnusedAssets, deleteAsset } = await import("@/lib/assets");
const { deleteAccount } = await import("@/lib/account-deletion");
const R = "@/app/api/v1";
const projectsRoute = await import(`${R}/projects/route`);
const projectRoute = await import(`${R}/projects/[project]/route`);
const uploadsRoute = await import(`${R}/projects/[project]/uploads/route`);
const versionsRoute = await import(`${R}/projects/[project]/versions/route`);
const versionRoute = await import(`${R}/projects/[project]/versions/[version]/route`);
const publishRoute = await import(`${R}/projects/[project]/publish/route`);
const proxyRoute = await import(`${R}/projects/[project]/versions/[version]/proxy/route`);
const renderRoute = await import(`${R}/projects/[project]/versions/[version]/render/route`);
const jobRoute = await import(`${R}/jobs/[id]/route`);
const publicRoute = await import(`${R}/public/projects/[slug]/route`);

beforeAll(async () => {
  const dir = join(__dirname, "..", "drizzle");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    for (const stmt of readFileSync(join(dir, f), "utf8").split("--> statement-breakpoint")) if (stmt.trim()) await pg.exec(stmt);
  }
});
beforeEach(() => { objects.clear(); modal.length = 0; hashed.length = 0; });

type Files = Record<string, string>;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const uri = (s: string) => `asset://${sha(s)}`;

/** One account and the calls it can make. */
async function account() {
  const [org] = await testDb.insert(schema.orgs).values({ name: "org" }).returning();
  await testDb.insert(schema.billing).values({ orgId: org.id, freeSecondsRemaining: 0, creditUsd: 100 });
  const k = generateApiKey();
  await testDb.insert(schema.apiKeys).values({ orgId: org.id, name: "k", prefix: k.prefix, hash: k.hash });
  const call = async (handler: (r: Request, c: never) => Promise<Response>, params: object, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const res = await handler(new Request("https://renda.test/x", { method, headers: { authorization: `Bearer ${k.key}` }, body: body === undefined ? undefined : JSON.stringify(body) }), { params: Promise.resolve(params) } as never);
    return { status: res.status, body: await res.json() };
  };
  const upload = async (project: string, contents: string[]) => {
    const files = contents.map((c, i) => ({ filename: `f${i}`, size: c.length, sha256: sha(c) }));
    const { body } = await call(uploadsRoute.POST, { project }, { files });
    let sent = 0;
    for (const u of body.uploads) if (!u.exists) { objects.set(u.uploadUrl.replace("https://r2.test/put/", ""), Buffer.from(contents.find((c) => sha(c) === u.sha256)!)); sent++; }
    return sent;
  };
  const push = async (project: string, baseVersion: number, files: Files, more: object = {}) => {
    const uploaded = await upload(project, Object.values(files));
    const r = await call(versionsRoute.POST, { project }, { baseVersion, files: Object.entries(files).map(([path, c]) => ({ path, sha256: sha(c) })), ...more });
    return { ...r, uploaded };
  };
  const create = async (name: string) => (await call(projectsRoute.POST, {}, { name })).body.slug as string;
  const version = async (project: string, v: string | number) => (await call(versionRoute.GET, { project, version: String(v) }));
  return { org, call, upload, push, create, version };
}

describe("versions", () => {
  it("stores each push as a full version and only uploads what changed", async () => {
    const a = await account();
    const p = await a.create("Robot Arm!");
    expect(p).toBe("robot-arm");
    const v1 = await a.push(p, 0, { "arm.blend": "blend1", "tex/steel.png": "steel" }, { message: "First" });
    expect(v1).toMatchObject({ status: 201, uploaded: 2, body: { number: 1, message: "First", entry: "arm.blend", fileCount: 2, totalBytes: 11 } });
    const v2 = await a.push(p, 1, { "arm.blend": "blend2", "tex/steel.png": "steel" });
    expect(v2).toMatchObject({ uploaded: 1, body: { number: 2, entry: "arm.blend" } });
    // steel.png was checked for version 1 and isn't read again
    expect(hashed.filter((k) => k.includes(sha("steel")))).toHaveLength(1);

    const old = (await a.version(p, 1)).body.version;
    expect(old.files.map((f: { path: string; url: string }) => [f.path, f.url])).toEqual([
      ["arm.blend", `https://r2.test/get/assets/${sha("blend1")}`], ["tex/steel.png", `https://r2.test/get/assets/${sha("steel")}`],
    ]);
    expect((await a.version(p, "head")).body.version.number).toBe(2);
    expect((await a.version(p, 3)).status).toBe(404);
    const log = await a.call(versionsRoute.GET, { project: p });
    expect(log.body.versions.map((v: { number: number }) => v.number)).toEqual([2, 1]);
  });

  it("refuses a push from an old version, also when two race", async () => {
    const a = await account();
    const p = await a.create("race");
    await a.push(p, 0, { "a.glb": "1" });
    await a.upload(p, ["2", "3", "4"]);
    const commit = (c: string) => a.call(versionsRoute.POST, { project: p }, { baseVersion: 1, files: [{ path: "a.glb", sha256: sha(c) }] });
    const results = await Promise.all([commit("2"), commit("3")]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const late = await commit("4");
    expect(late.body.error).toMatchObject({ code: "version_conflict", head: 2, baseVersion: 1 });
    expect((await a.call(versionsRoute.GET, { project: p })).body.head).toBe(2);
  });

  it("refuses unchanged pushes, unsafe paths and files that were never uploaded", async () => {
    const a = await account();
    const p = await a.create("bad");
    await a.push(p, 0, { "a.glb": "1" });
    expect((await a.push(p, 1, { "a.glb": "1" })).body.error.message).toMatch(/Nothing changed/);
    for (const path of ["../a.glb", "/a.glb", "x/../../a", ".git/hooks/pre-commit", "x/.GIT/config", ".renda/project.json", "a\\b", "a//b", "C:/x", "end./x"]) {
      expect((await a.call(versionsRoute.POST, { project: p }, { baseVersion: 1, files: [{ path, sha256: sha("1") }] })).status, path).toBe(400);
    }
    const twice = await a.call(versionsRoute.POST, { project: p }, { baseVersion: 1, files: [{ path: "A.glb", sha256: sha("1") }, { path: "a.glb", sha256: sha("1") }] });
    expect(twice.status).toBe(400);
    const missing = await a.call(versionsRoute.POST, { project: p }, { baseVersion: 1, files: [{ path: "a.glb", sha256: sha("nope") }] });
    expect(missing.body.error).toMatchObject({ code: "asset_missing", missing: [uri("nope")] });
  });

  it("won't take another account's file by its hash, or show another account's project", async () => {
    const a = await account();
    const b = await account();
    const p = await a.create("secret");
    await a.push(p, 0, { "a.glb": "top secret" });
    const q = await b.create("theirs");
    const steal = await b.call(versionsRoute.POST, { project: q }, { baseVersion: 0, files: [{ path: "a.glb", sha256: sha("top secret") }] });
    expect(steal.body.error.code).toBe("asset_missing");
    expect((await b.version(p, 1)).status).toBe(404);
    const id = (await a.call(projectRoute.GET, { project: p })).body.id;
    expect((await b.version(id, 1)).status).toBe(404);
    expect((await b.call(projectRoute.DELETE, { project: id }, undefined, "DELETE")).status).toBe(404);
  });

  it("enforces the storage limit on distinct files, by the size that was really uploaded", async () => {
    process.env.PROJECT_STORAGE_GB = String(20 / 1024 ** 3);
    try {
      const a = await account();
      const p = await a.create("quota");
      expect((await a.push(p, 0, { "a.glb": "0123456789", "copy.glb": "0123456789" })).status).toBe(201);
      // Claiming a smaller size first doesn't stick.
      await a.call(uploadsRoute.POST, { project: p }, { files: [{ filename: "b", size: 1, sha256: sha("abcdefghijk") }] });
      const over = await a.push(p, 1, { "a.glb": "0123456789", "b.glb": "abcdefghijk" });
      expect(over.body.error).toMatchObject({ code: "storage_limit", usedBytes: 10, addedBytes: 11 });
    } finally {
      delete process.env.PROJECT_STORAGE_GB;
    }
  });
});

describe("keeping files", () => {
  it("keeps project files past the 30-day sweep, and lets them go once the project is deleted", async () => {
    const a = await account();
    const p = await a.create("keep");
    await a.push(p, 0, { "a.glb": "kept" });
    await a.upload(p, ["loose"]);
    const later = new Date(Date.now() + 40 * 86_400_000);
    await expireUnusedAssets(30, 200, later);
    expect(objects.has(`assets/${sha("kept")}`)).toBe(true);
    expect(objects.has(`staging/${a.org.id}/${sha("loose")}`)).toBe(false);
    await expect(deleteAsset(a.org.id, sha("kept"))).rejects.toMatchObject({ code: "conflict" });

    expect((await a.call(projectRoute.DELETE, { project: p }, undefined, "DELETE")).body.deleted).toBe(true);
    await expireUnusedAssets(30, 200, later);
    expect(objects.has(`assets/${sha("kept")}`)).toBe(false);
  });

  it("removes projects, their files and public pages with the account", async () => {
    const a = await account();
    const p = await a.create("gone");
    await a.push(p, 0, { "a.glb": "bye" });
    const slug = (await a.call(publishRoute.POST, { project: p }, {})).body.published.url.split("/p/")[1];
    await deleteAccount(a.org.id);
    expect(await testDb.select().from(schema.projects).where(eq(schema.projects.orgId, a.org.id))).toEqual([]);
    expect(objects.has(`assets/${sha("bye")}`)).toBe(false);
    expect((await a.call(publicRoute.GET, { slug })).status).toBe(404);
  });
});

describe("publishing", () => {
  it("pins a version at a stable link until told to follow the latest", async () => {
    const a = await account();
    const p = await a.create("show");
    await a.push(p, 0, { "a.glb": "one" });
    const pub = (await a.call(publishRoute.POST, { project: p }, {})).body;
    const slug = pub.published.url.split("/p/")[1];
    await a.push(p, 1, { "a.glb": "two" });
    const seen = async () => (await a.call(publicRoute.GET, { slug })).body;
    expect((await seen()).version.number).toBe(1);
    expect(JSON.stringify(await seen())).not.toContain(a.org.id);
    await a.call(publishRoute.POST, { project: p }, { latest: true });
    await a.push(p, 2, { "a.glb": "three" });
    expect((await seen()).version.number).toBe(3);
    await a.call(publishRoute.DELETE, { project: p }, undefined, "DELETE");
    expect((await a.call(publicRoute.GET, { slug })).status).toBe(404);
    expect((await a.call(publishRoute.POST, { project: p }, { version: 2 })).body.published).toMatchObject({ version: 2, url: pub.published.url });
  });
});

describe("renders and proxies", () => {
  const finish = async (jobId: string, name: string, bytes: string) => {
    objects.set(`outputs/${jobId}/${name}`, Buffer.from(bytes));
    await applyWorkerEvent({ jobId, type: "done", outputs: [{ key: `outputs/${jobId}/${name}`, contentType: "x/y", bytes: bytes.length }] });
  };

  it("renders a version from its own file and lists the render with that version", async () => {
    const a = await account();
    const p = await a.create("still");
    await a.push(p, 0, { "a.blend": "solo" });
    await a.push(p, 1, { "a.blend": "solo2" });
    const job = await a.call(renderRoute.POST, { project: p, version: "1" }, { package: { output: { format: "webp" }, scene: { root: "https://evil.example/x.glb" } } });
    expect(job.status).toBe(201);
    const sent = modal[0].package;
    expect(sent.assets[sent.scene.root]).toEqual({ uri: uri("solo"), format: "blend", path: "a.blend" });
    expect(sent).toMatchObject({ name: "still-v1", output: { format: "webp" } });
    await finish(job.body.id, "still.webp", "img");
    expect((await a.version(p, 1)).body.renders).toMatchObject([{ id: job.body.id, status: "succeeded", url: `https://r2.test/get/outputs/${job.body.id}/still.webp` }]);
    expect((await a.version(p, 2)).body.renders).toEqual([]);
    // …and the render knows which version it came from.
    const project = (await a.call(jobRoute.GET, { id: job.body.id })).body.project;
    expect(project).toMatchObject({ slug: "still", version: 1 });
    expect(project.url).toMatch(/\/dashboard\/projects\/still\?v=1$/);
  });

  it("sends a scene's textures, buffers and linked files along with it", async () => {
    const a = await account();
    const p = await a.create("multi");
    await a.push(p, 0, { "scenes/a.gltf": "scene", "scenes/a.bin": "geometry", "tex/wood.png": "wood", "notes.md": "n", "old.proxy.glb": "p" });
    expect((await a.call(renderRoute.POST, { project: p, version: "head" }, {})).status).toBe(201);
    expect(modal[0].package.assets.projectScene).toEqual({
      uri: uri("scene"), format: "gltf", path: "scenes/a.gltf", files: { "scenes/a.bin": uri("geometry"), "tex/wood.png": uri("wood") },
    });
    expect(Object.keys(modal[0].inputs).sort()).toEqual([uri("scene"), uri("geometry"), uri("wood")].sort());
  });

  it("needs a proxy for code scenes, then renders from it", async () => {
    const a = await account();
    const p = await a.create("code");
    await a.push(p, 0, { "scene.js": "code", "tex.png": "t" });
    const target = { project: p, version: "head" };
    expect((await a.call(renderRoute.POST, target, {})).body.error.code).toBe("proxy_needed");
    await a.upload(p, ["glb!"]);
    const set = await a.call(proxyRoute.POST, target, { sha256: sha("glb!") });
    expect(set.body.proxy).toMatchObject({ source: "upload", status: "ready", size: 4 });
    await a.call(renderRoute.POST, target, {});
    expect(modal[0].package.assets[modal[0].package.scene.root]).toEqual({ uri: uri("glb!"), format: "gltf", path: "scene.proxy.glb" });
    // The proxy is kept like any project file.
    await expireUnusedAssets(30, 200, new Date(Date.now() + 40 * 86_400_000));
    expect(objects.has(`assets/${sha("glb!")}`)).toBe(true);
  });

  it("uses a .proxy.glb pushed next to the scene", async () => {
    const a = await account();
    const p = await a.create("beside");
    await a.push(p, 0, { "Game.uproject": "ue", "Game.proxy.glb": "ue-glb" });
    expect((await a.version(p, 1)).body.version).toMatchObject({ entry: "Game.uproject", proxy: { source: "file", sha256: sha("ue-glb") } });
    await a.call(renderRoute.POST, { project: p, version: "1" }, {});
    expect(modal[0].package.assets.projectScene.uri).toBe(uri("ue-glb"));
  });

  it("has Blender make a proxy and moves it into the project when the job is done", async () => {
    const a = await account();
    const p = await a.create("evaluated");
    await a.push(p, 0, { "a.blend": "mods" });
    const target = { project: p, version: "1" };
    const { body } = await a.call(proxyRoute.POST, target, { render: true });
    expect(modal[0].package).toMatchObject({ output: { format: "glb" }, assets: { projectScene: { uri: uri("mods") } } });
    expect((await a.version(p, 1)).body.version.proxy).toEqual({ source: "render", status: "running", jobId: body.job.id });
    await finish(body.job.id, "evaluated-proxy.glb", "evaluated glb");
    await Promise.all([adoptProxy(body.job.id), adoptProxy(body.job.id)]);
    objects.delete(`outputs/${body.job.id}/evaluated-proxy.glb`); // the 30-day lifecycle rule
    const v = (await a.version(p, 1)).body;
    expect(v.version.proxy).toMatchObject({ source: "render", status: "ready", sha256: sha("evaluated glb") });
    expect(objects.has(`assets/${sha("evaluated glb")}`)).toBe(true);
    expect(v.renders).toEqual([]); // the conversion isn't shown as a render
  });

  it("says when making the proxy failed", async () => {
    const a = await account();
    const p = await a.create("fails");
    await a.push(p, 0, { "a.blend": "x" });
    const { body } = await a.call(proxyRoute.POST, { project: p, version: "1" }, { render: true });
    await applyWorkerEvent({ jobId: body.job.id, type: "failed", error: "nope" });
    expect((await a.version(p, 1)).body.version.proxy).toMatchObject({ status: "failed" });
  });
});
