import { and, desc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { formatFromPath } from "@rendahq/spec";
import { db, schema } from "./db";
import { appUrl, envOptional } from "./env";
import { ApiError } from "./errors";
import { ensureVerifiedAssets, touchAssets } from "./assets";
import { getJob, submitJob, type Job } from "./jobs";
import { assetKey, copyObject, objectExists, presignGet, sha256OfObject } from "./r2";
import { registerUpload, UploadBody, type UploadTicket } from "./uploads";
import type { Priority } from "./estimate";
import { baseName, defaultEntry, isSceneFile, proxyPathFor, sceneFiles } from "./viewer/formats";

/**
 * Hosted scene projects: git-like, for binary scenes. A project is a folder of source files; each push makes a new
 * immutable version holding a full manifest of path → sha256. Bytes live once in R2 at assets/<sha256>, so versions
 * share unchanged files. History is linear: a push names the version it started from and is refused if the project
 * has moved on, like a non-fast-forward push.
 *
 * Scenes have proxies: a GLB with everything evaluated, for formats or features the browser can't read and for the
 * render engines, which open one file at a time.
 */
const { projects, projectVersions, projectFiles, projectProxies, assets, jobs, orgs } = schema;
type ProjectRow = typeof projects.$inferSelect;
type VersionRow = typeof projectVersions.$inferSelect;
type FileRow = typeof projectFiles.$inferSelect;
type Org = Pick<typeof orgs.$inferSelect, "id" | "isTrial" | "claimedAt">;

export const MAX_FILES = 2000;
/** Longest a commit spends hashing new uploads before asking the client to call again. */
const VERIFY_BUDGET_MS = 200_000;
const VERIFY_LANES = 6;
const GLB = "model/gltf-binary";

/** Paths are written to people's disks by `renda clone`, so nothing that escapes the folder or hides in tool dirs. */
export const FilePath = z.string().min(1).max(400).refine((p) => {
  const parts = p.split("/");
  return !/[\\\u0000-\u001f\u007f:*?"<>|]/.test(p)
    && parts.every((s) => s && s !== "." && s !== ".." && !/[. ]$/.test(s))
    && !parts.some((s) => /^\.(git|renda)$/i.test(s));
}, "a relative path with / separators, inside the project, without .git or .renda folders");

const Sha = z.string().regex(/^[0-9a-f]{64}$/, "lowercase hex sha256 of the file bytes");

export const CreateProjectBody = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits and dashes").optional(),
});

export const CommitBody = z.object({
  /** The version the change was made on; 0 for a first push. Refused with version_conflict if it isn't the latest. */
  baseVersion: z.number().int().min(0),
  message: z.string().trim().max(2000).default(""),
  /** The scene to open and render. Defaults to the previous version's, else the most likely source file. */
  entry: FilePath.optional(),
  /** The whole project, not a diff. */
  files: z.array(z.object({ path: FilePath, sha256: Sha })).min(1).max(MAX_FILES),
});

export const UploadsBody = z.object({ files: z.array(UploadBody).min(1).max(200) });
export const PublishBody = z.object({
  version: z.number().int().positive().optional(),
  /** Keep showing the newest version as it's pushed. */
  latest: z.boolean().default(false),
});
export const ProxyBody = z.union([
  z.object({ sha256: Sha, entry: FilePath.optional() }),
  z.object({ render: z.literal(true), entry: FilePath.optional(), priority: z.enum(["economy", "standard", "rush"]).optional(), maxCostUsd: z.number().positive().optional() }),
]);
export const RenderBody = z.object({
  entry: FilePath.optional(),
  /** Renda package fields (render, output, camera, environment, animation, …); `scene.root` is filled in. */
  package: z.record(z.string(), z.unknown()).default({}),
  priority: z.enum(["economy", "standard", "rush"]).default("standard"),
  maxCostUsd: z.number().positive().optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
});

export type ProjectSummary = {
  id: string; slug: string; name: string; head: number; url: string;
  published: { version: number; latest: boolean; url: string } | null;
  createdAt: string; updatedAt: string;
};
export type VersionSummary = {
  number: number; message: string; entry: string | null; fileCount: number; totalBytes: number; createdAt: string;
};
export type ProjectFile = { path: string; sha256: string; size: number; contentType: string; url: string };
export type Proxy = { source: "upload" | "render" | "file"; status: "ready"; url: string; sha256: string; size: number } | { source: "render"; status: "running" | "failed"; jobId: string };
export type VersionRender = { id: string; status: Job["status"]; name: string | null; progress: number; createdAt: string; url: string | null; thumbUrl: string | null; contentType: string | null };
export type VersionDetail = VersionSummary & { files: ProjectFile[]; proxy: Proxy | null };

export const serializeProject = (p: ProjectRow): ProjectSummary => ({
  id: p.id, slug: p.slug, name: p.name, head: p.head, url: `${appUrl()}/dashboard/projects/${p.slug}`,
  published: p.publicSlug && p.publishedVersion ? { version: p.publishLatest ? p.head : p.publishedVersion, latest: p.publishLatest, url: `${appUrl()}/p/${p.publicSlug}` } : null,
  createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString(),
});
export const serializeVersion = (v: VersionRow): VersionSummary => ({
  number: v.number, message: v.message, entry: v.entry, fileCount: v.fileCount, totalBytes: v.totalBytes, createdAt: v.createdAt.toISOString(),
});

export const slugify = (name: string) =>
  name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "") || "project";
const suffix = (n: number) => crypto.randomUUID().replace(/-/g, "").slice(0, n);

// ---- projects --------------------------------------------------------------

export async function createProject(orgId: string, input: z.infer<typeof CreateProjectBody>): Promise<ProjectRow> {
  const wanted = input.slug ?? slugify(input.name);
  // A slug someone asked for is theirs or an error; one derived from the name gets a suffix if it's taken.
  for (const slug of input.slug ? [wanted] : [wanted, `${wanted}-${suffix(4)}`, `${wanted}-${suffix(8)}`]) {
    const [row] = await db().insert(projects).values({ orgId, slug, name: input.name }).onConflictDoNothing().returning();
    if (row) return row;
  }
  throw new ApiError("conflict", `This workspace already has a project called ${wanted}.`, {}, "Pick another slug, or push to the existing project.");
}

export async function listProjects(orgId: string): Promise<ProjectRow[]> {
  return db().select().from(projects).where(eq(projects.orgId, orgId)).orderBy(desc(projects.updatedAt)).limit(200);
}

/** By id or slug, within the org. */
export async function getProject(orgId: string, ref: string): Promise<ProjectRow> {
  const [row] = await db().select().from(projects)
    .where(and(eq(projects.orgId, orgId), ref.startsWith("prj_") ? eq(projects.id, ref) : eq(projects.slug, ref))).limit(1);
  if (!row) throw new ApiError("not_found", `No project "${ref}" in this account.`, {}, "GET /api/v1/projects lists your projects.");
  return row;
}

export async function renameProject(orgId: string, ref: string, name: string): Promise<ProjectRow> {
  const p = await getProject(orgId, ref);
  const [row] = await db().update(projects).set({ name }).where(eq(projects.id, p.id)).returning();
  return row;
}

/** Deletes every version and the public page. Files nothing else uses go with the retention sweep, 30 days after last use. */
export async function deleteProject(orgId: string, ref: string) {
  const p = await getProject(orgId, ref);
  await db().delete(projects).where(eq(projects.id, p.id));
  return { id: p.id, slug: p.slug, deleted: true as const };
}

// ---- versions --------------------------------------------------------------

export async function listVersions(project: ProjectRow, opts: { limit?: number; before?: number } = {}): Promise<VersionRow[]> {
  return db().select().from(projectVersions)
    .where(and(eq(projectVersions.projectId, project.id), opts.before ? lt(projectVersions.number, opts.before) : undefined))
    .orderBy(desc(projectVersions.number)).limit(Math.min(Math.max(opts.limit ?? 50, 1), 200));
}

/** `ref`: a number, "head" or "published". */
export async function getVersion(project: ProjectRow, ref: string | number): Promise<VersionRow> {
  const number = ref === "head" ? project.head : ref === "published" ? serializeProject(project).published?.version ?? 0 : Number(ref);
  const [row] = Number.isInteger(number) && number > 0 && number <= project.head
    ? await db().select().from(projectVersions).where(and(eq(projectVersions.projectId, project.id), eq(projectVersions.number, number))).limit(1)
    : [];
  if (!row) throw new ApiError("not_found", project.head ? `${project.slug} has no version ${ref}.` : `${project.slug} has no versions yet.`, { head: project.head }, "GET /api/v1/projects/{project}/versions lists them.");
  return row;
}

const filesOf = (versionId: string) => db().select().from(projectFiles).where(eq(projectFiles.versionId, versionId)).orderBy(projectFiles.path);

export async function versionDetail(project: ProjectRow, v: VersionRow): Promise<VersionDetail> {
  const rows = await filesOf(v.id);
  const [files, proxy] = await Promise.all([
    Promise.all(rows.map(async (f) => ({ path: f.path, sha256: f.sha256, size: f.size, contentType: f.contentType, url: await presignGet(assetKey(f.sha256), undefined, baseName(f.path)) }))),
    v.entry ? proxyOf(project.orgId, v, v.entry, rows) : null,
  ]);
  return { ...serializeVersion(v), files, proxy };
}

/** Register a batch of files for a push; only those without `exists` need uploading. */
export async function registerUploads(orgId: string, files: z.infer<typeof UploadBody>[]): Promise<(UploadTicket & { sha256: string })[]> {
  const unique = [...new Map(files.map((f) => [f.sha256, f])).values()];
  return Promise.all(unique.map(async (f) => ({ sha256: f.sha256, ...(await registerUpload(orgId, f)) })));
}

/** Storage limit per workspace, in bytes, counting each distinct file once. */
export function storageLimit(org: Org): number {
  const gb = (name: string, fallback: number) => {
    const v = Number(envOptional(name));
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  return (org.isTrial && !org.claimedAt ? gb("PROJECT_STORAGE_GB_TRIAL", 1) : gb("PROJECT_STORAGE_GB", 10)) * 1024 ** 3;
}

export async function storageUsed(orgId: string): Promise<number> {
  const res = await db().execute(sql`
    select coalesce(sum(size), 0)::bigint as bytes from (
      select sha256, size from ${projectFiles} where org_id = ${orgId}
      union select sha256, size from ${projectProxies} where org_id = ${orgId} and sha256 is not null
    ) f`);
  return Number((res.rows[0] as { bytes: string | number }).bytes);
}

/**
 * Make sure every sha is this org's and matches its bytes. New uploads are hashed here, several at a time; each is
 * recorded as it passes, so when a big push runs out of time the client just repeats the call.
 */
async function verifyFiles(orgId: string, shas: string[]): Promise<Map<string, { size: number; contentType: string }>> {
  const rows = (await inChunks(shas, 500, (part) => db().select({ sha: assets.sha256, size: assets.size, contentType: assets.contentType, verifiedAt: assets.verifiedAt })
    .from(assets).where(and(eq(assets.orgId, orgId), inArray(assets.sha256, part))))).flat();
  const known = new Map(rows.map((r) => [r.sha, r]));
  // Files already in one of the org's projects can't have been removed, so they need no look-up in storage.
  const held = new Set((await inChunks(shas, 500, (part) => db().selectDistinct({ sha: projectFiles.sha256 }).from(projectFiles)
    .where(and(eq(projectFiles.orgId, orgId), inArray(projectFiles.sha256, part))))).flat().map((r) => r.sha));
  const queue = shas.filter((s) => !(held.has(s) && known.get(s)?.verifiedAt));
  const deadline = Date.now() + VERIFY_BUDGET_MS;
  const bad: Record<"missing" | "mismatched", string[]> = { missing: [], mismatched: [] };
  await Promise.all(Array.from({ length: VERIFY_LANES }, async () => {
    for (let sha = queue.pop(); sha; sha = queue.pop()) {
      if (Date.now() > deadline) throw new ApiError("verifying", undefined, { remaining: queue.length + 1, retryAfter: 1 });
      try {
        await ensureVerifiedAssets(orgId, [sha]);
      } catch (e) {
        if (e instanceof ApiError && e.code === "asset_missing") bad.missing.push(`asset://${sha}`);
        else if (e instanceof ApiError && e.code === "asset_mismatch") bad.mismatched.push(`asset://${sha}`);
        else throw e;
      }
    }
  }));
  if (bad.mismatched.length) throw new ApiError("asset_mismatch", undefined, { mismatched: bad.mismatched });
  if (bad.missing.length) {
    throw new ApiError("asset_missing", "Some files in this push haven't been uploaded.", { missing: bad.missing },
      "POST /api/v1/projects/{project}/uploads with those files, PUT the bytes to each uploadUrl, then send this request again.");
  }
  await inChunks([...held], 500, (part) => touchAssets(orgId, part));
  return known;
}

async function inChunks<T, R>(items: T[], size: number, fn: (part: T[]) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(await fn(items.slice(i, i + size)));
  return out;
}

export async function commitVersion(org: Org, userId: string | null, project: ProjectRow, input: z.infer<typeof CommitBody>): Promise<VersionRow> {
  const paths = input.files.map((f) => f.path);
  const folded = new Set<string>();
  for (const p of paths) {
    // Two names differing only by case can't both be checked out on macOS or Windows.
    if (folded.has(p.toLowerCase())) throw new ApiError("invalid_request", `"${p}" is in the project twice (names that differ only in capitals count as the same).`);
    folded.add(p.toLowerCase());
  }
  if (input.baseVersion !== project.head) throw conflict(project.slug, input.baseVersion, project.head);
  const previous = project.head ? await getVersion(project, project.head) : null;
  if (input.entry && !paths.includes(input.entry)) throw new ApiError("invalid_request", `The entry "${input.entry}" isn't one of the files.`);
  const entry = input.entry ?? (previous?.entry && paths.includes(previous.entry) ? previous.entry : defaultEntry(paths));

  const shas = [...new Set(input.files.map((f) => f.sha256))];
  const known = await verifyFiles(org.id, shas);
  const files = input.files.map((f) => ({ path: f.path, sha256: f.sha256, size: known.get(f.sha256)!.size, content_type: known.get(f.sha256)!.contentType }));
  const totalBytes = files.reduce((n, f) => n + f.size, 0);

  if (previous) {
    const before = new Map((await filesOf(previous.id)).map((f) => [f.path, f.sha256]));
    const same = before.size === files.length && files.every((f) => before.get(f.path) === f.sha256) && entry === previous.entry;
    if (same) throw new ApiError("conflict", `Nothing changed since version ${previous.number}.`, { head: project.head }, "Nothing to push.");
  }
  await checkStorage(org, files);

  // One statement, so it's atomic over neon-http (no interactive transactions): bump head only if it's still the
  // base, then write the version and its files off that row.
  const versionId = `ver_${suffix(20)}`;
  const message = input.message || (project.head ? "Update" : "First version");
  const res = await db().execute(sql`
    with p as (
      update ${projects} set head = head + 1, updated_at = now()
      where id = ${project.id} and org_id = ${org.id} and head = ${input.baseVersion}
      returning id, head
    ), v as (
      insert into ${projectVersions} (id, project_id, number, message, entry, file_count, total_bytes, created_by)
      select ${versionId}, p.id, p.head, ${message}, ${entry}, ${files.length}::int, ${totalBytes}::bigint, ${userId} from p
      returning id
    )
    insert into ${projectFiles} (version_id, path, org_id, sha256, size, content_type)
    select v.id, f.path, ${org.id}, f.sha256, f.size, f.content_type
    from v cross join jsonb_to_recordset(${JSON.stringify(files)}::jsonb) as f(path text, sha256 text, size bigint, content_type text)
    returning version_id`);
  if (!res.rows.length) {
    const now = await getProject(org.id, project.id);
    throw conflict(project.slug, input.baseVersion, now.head);
  }
  const [row] = await db().select().from(projectVersions).where(eq(projectVersions.id, versionId));
  return row;
}

const conflict = (slug: string, base: number, head: number) =>
  new ApiError("version_conflict", `${slug} is at version ${head}, but this push started from version ${base}.`, { head, baseVersion: base });

async function checkStorage(org: Org, files: { sha256: string; size: number }[]) {
  const limit = storageLimit(org);
  const held = new Set((await inChunks(files.map((f) => f.sha256), 500, (part) => db().selectDistinct({ sha: projectFiles.sha256 }).from(projectFiles)
    .where(and(eq(projectFiles.orgId, org.id), inArray(projectFiles.sha256, part))))).flat().map((r) => r.sha));
  const added = [...new Map(files.map((f) => [f.sha256, f.size]))].filter(([sha]) => !held.has(sha)).reduce((n, [, size]) => n + size, 0);
  if (!added) return;
  const used = await storageUsed(org.id);
  if (used + added > limit) throw new ApiError("storage_limit", undefined, { usedBytes: used, addedBytes: added, limitBytes: limit });
}

// ---- publishing ------------------------------------------------------------

export async function publishProject(orgId: string, ref: string, input: z.infer<typeof PublishBody>): Promise<ProjectRow> {
  const p = await getProject(orgId, ref);
  const v = await getVersion(p, input.version ?? "head");
  const [row] = await db().update(projects)
    .set({ publishedVersion: v.number, publishLatest: input.latest, publicSlug: p.publicSlug ?? `${p.slug}-${suffix(8)}` })
    .where(eq(projects.id, p.id)).returning();
  return row;
}

export async function unpublishProject(orgId: string, ref: string): Promise<ProjectRow> {
  const p = await getProject(orgId, ref);
  const [row] = await db().update(projects).set({ publishedVersion: null, publishLatest: false }).where(eq(projects.id, p.id)).returning();
  return row;
}

/** A published project by its public address. Anyone may call this. */
export async function getPublished(publicSlug: string): Promise<{ project: ProjectRow; version: VersionRow }> {
  const [row] = await db().select({ project: projects }).from(projects).innerJoin(orgs, eq(orgs.id, projects.orgId))
    .where(and(eq(projects.publicSlug, publicSlug), isNotNull(projects.publishedVersion), isNull(orgs.deletedAt))).limit(1);
  if (!row) throw new ApiError("not_found", "There's no published project at this address.", {}, "Ask whoever shared it for a current link.");
  return { project: row.project, version: await getVersion(row.project, "published") };
}

/** What the public may see of a project: no account, dashboard address or unfinished work. */
export async function publicDetail(publicSlug: string) {
  const { project, version } = await getPublished(publicSlug);
  const detail = await versionDetail(project, version);
  return {
    project: { name: project.name, slug: project.publicSlug!, url: `${appUrl()}/p/${project.publicSlug}` },
    version: { ...detail, proxy: detail.proxy?.status === "ready" ? detail.proxy : null },
    renders: (await listRenders(project.orgId, version)).filter((r) => r.status === "succeeded"),
  };
}

// ---- proxies ---------------------------------------------------------------

async function proxyOf(orgId: string, v: VersionRow, entry: string, files: FileRow[]): Promise<Proxy | null> {
  let [row] = await db().select().from(projectProxies).where(and(eq(projectProxies.versionId, v.id), eq(projectProxies.path, entry))).limit(1);
  // The worker's "done" event normally adopts the GLB; this catches a missed one and results served from cache.
  if (row?.jobId && !row.sha256) row = (await adoptProxy(row.jobId)) ?? row;
  if (row?.sha256) return { source: row.source, status: "ready", sha256: row.sha256, size: row.size ?? 0, url: await presignGet(assetKey(row.sha256), undefined, baseName(proxyPathFor(entry))) };
  const beside = files.find((f) => f.path === proxyPathFor(entry));
  if (beside) return { source: "file", status: "ready", sha256: beside.sha256, size: beside.size, url: await presignGet(assetKey(beside.sha256), undefined, baseName(beside.path)) };
  if (!row?.jobId) return null;
  const [job] = await db().select({ status: jobs.status }).from(jobs).where(and(eq(jobs.id, row.jobId), eq(jobs.orgId, orgId))).limit(1);
  const running = job && ["queued", "planning", "rendering", "encoding"].includes(job.status);
  return { source: "render", status: running ? "running" : "failed", jobId: row.jobId };
}

/** Attach an uploaded GLB as a version's proxy (the project page makes one from the scene it has open). */
export async function setProxy(org: Org, project: ProjectRow, v: VersionRow, sha256: string, entryPath?: string): Promise<Proxy | null> {
  const files = await filesOf(v.id);
  const entry = entryOf(v, files, entryPath);
  await ensureVerifiedAssets(org.id, [sha256]);
  const [asset] = await db().select({ size: assets.size }).from(assets).where(and(eq(assets.orgId, org.id), eq(assets.sha256, sha256)));
  await checkStorage(org, [{ sha256, size: asset.size }]);
  const values = { versionId: v.id, path: entry, orgId: project.orgId, source: "upload" as const, sha256, size: asset.size, jobId: null };
  await db().insert(projectProxies).values(values).onConflictDoUpdate({ target: [projectProxies.versionId, projectProxies.path], set: values });
  return proxyOf(project.orgId, v, entry, files);
}

/** Have Blender open the scene, apply every modifier, and export the GLB. A paid job like any other render. */
export async function renderProxy(org: Org, userId: string | null, project: ProjectRow, v: VersionRow, opts: { entry?: string; priority?: Priority; maxCostUsd?: number }): Promise<Job> {
  const files = await filesOf(v.id);
  const entry = entryOf(v, files, opts.entry);
  const root = files.find((f) => f.path === entry)!;
  if (!formatFromPath(entry)) throw new ApiError("invalid_request", `Renda can't convert ${baseName(entry)}.`, {}, `Export a GLB from the app that made it and push it as ${proxyPathFor(entry)}.`);
  const job = await submitJob({
    orgId: org.id, org, userId, kind: "scene", priority: opts.priority ?? "standard", maxCostUsd: opts.maxCostUsd, projectVersionId: v.id,
    package: { version: 1, name: `${project.slug}-proxy`, ...sceneRoot(root, files), output: { format: "glb" } },
  });
  const values = { versionId: v.id, path: entry, orgId: project.orgId, source: "render" as const, sha256: null, size: null, jobId: job.id };
  await db().insert(projectProxies).values(values).onConflictDoUpdate({ target: [projectProxies.versionId, projectProxies.path], set: values });
  if (job.status === "succeeded") await adoptProxy(job.id);
  return job;
}

/**
 * A proxy job finished: copy its GLB from outputs/ (deleted after 30 days) to the project's own files. Safe to run
 * twice; null if the job isn't a proxy job or has no GLB (yet).
 */
export async function adoptProxy(jobId: string): Promise<typeof projectProxies.$inferSelect | null> {
  const [proxy] = await db().select().from(projectProxies).where(and(eq(projectProxies.jobId, jobId), isNull(projectProxies.sha256))).limit(1);
  if (!proxy) return null;
  const job = await getJob(proxy.orgId, jobId);
  const glb = job.status === "succeeded" ? job.outputs.find((o) => /\.glb$/i.test(o.key)) : undefined;
  if (!glb || !(await objectExists(glb.key))) return null;
  const sha256 = await sha256OfObject(glb.key);
  if (!(await objectExists(assetKey(sha256)))) await copyObject(glb.key, assetKey(sha256));
  const now = new Date();
  await db().insert(assets).values({ orgId: proxy.orgId, sha256, filename: glb.name, size: glb.bytes, contentType: GLB, verifiedAt: now })
    .onConflictDoUpdate({ target: [assets.orgId, assets.sha256], set: { lastUsedAt: now, verifiedAt: now } });
  const [row] = await db().update(projectProxies).set({ sha256, size: glb.bytes }).where(and(eq(projectProxies.jobId, jobId), isNull(projectProxies.sha256))).returning();
  return row ?? null;
}

// ---- renders ---------------------------------------------------------------

/** The Renda package that renders a version: the caller's settings around the scene and its files. */
export async function versionPackage(project: ProjectRow, v: VersionRow, input: { entry?: string; package: Record<string, unknown> }) {
  const files = await filesOf(v.id);
  const entry = entryOf(v, files, input.entry);
  const root = files.find((f) => f.path === entry)!;
  let source = sceneRoot(root, files);
  // Code only runs in the browser, and no engine opens Unreal, Maya, … files: those render from their proxy.
  if (!formatFromPath(entry)) {
    const proxy = await proxyOf(project.orgId, v, entry, files);
    if (proxy?.status !== "ready") {
      throw new ApiError("proxy_needed", proxy?.status === "running" ? "This scene's proxy is still being made." : `The renderers can't open ${baseName(entry)} itself.`);
    }
    source = sceneRoot({ sha256: proxy.sha256, path: proxyPathFor(entry) }, []);
  }
  const { assets: extraAssets, scene, ...rest } = input.package as { assets?: Record<string, unknown>; scene?: Record<string, unknown> };
  return { version: 1, name: `${project.slug}-v${v.number}`, ...rest, assets: { ...extraAssets, ...source.assets }, scene: { ...scene, ...source.scene } };
}

export async function renderVersion(org: Org, userId: string | null, project: ProjectRow, v: VersionRow, input: z.infer<typeof RenderBody>): Promise<Job> {
  return submitJob({
    orgId: org.id, org, userId, kind: "scene", priority: input.priority, maxCostUsd: input.maxCostUsd, idempotencyKey: input.idempotencyKey, projectVersionId: v.id,
    package: await versionPackage(project, v, input),
  });
}

/** The scene as a package, along with the project files it may refer to by relative path. */
function sceneRoot(f: { sha256: string; path: string }, all: { sha256: string; path: string }[]) {
  const wanted = new Set(sceneFiles(f.path, all.map((x) => x.path)));
  const files = Object.fromEntries(all.filter((x) => wanted.has(x.path)).map((x) => [x.path, `asset://${x.sha256}`]));
  return {
    assets: { projectScene: { uri: `asset://${f.sha256}`, format: formatFromPath(f.path), path: f.path, ...(wanted.size ? { files } : {}) } },
    scene: { root: "projectScene" },
  };
}

function entryOf(v: VersionRow, files: FileRow[], wanted?: string): string {
  const entry = wanted ?? v.entry;
  if (!entry) throw new ApiError("invalid_request", "This version has no scene file to open.", {}, "Push a scene (.blend, .usd, .glb, …), or name one with `entry`.");
  if (!files.some((f) => f.path === entry)) throw new ApiError("invalid_request", `Version ${v.number} has no file ${entry}.`, { scenes: files.map((f) => f.path).filter(isSceneFile) });
  return entry;
}

/** Renders made from a version, newest first. Outputs are kept for 30 days like any other job's. */
export async function listRenders(orgId: string, v: Pick<VersionRow, "id">, limit = 24): Promise<VersionRender[]> {
  const rows = await db().select().from(jobs)
    .where(and(eq(jobs.orgId, orgId), eq(jobs.projectVersionId, v.id))).orderBy(desc(jobs.createdAt)).limit(limit);
  const proxies = new Set((await db().select({ jobId: projectProxies.jobId }).from(projectProxies).where(eq(projectProxies.versionId, v.id))).map((p) => p.jobId));
  return Promise.all(rows.filter((j) => !proxies.has(j.id)).map(async (j) => {
    const out = j.outputs.find((o) => !o.pass) ?? j.outputs[0];
    return {
      id: j.id, status: j.status, name: j.name, progress: j.progress, createdAt: j.createdAt.toISOString(), contentType: out?.contentType ?? null,
      url: out ? await presignGet(out.key, undefined, out.name) : null, thumbUrl: out?.thumbKey ? await presignGet(out.thumbKey) : null,
    };
  }));
}
