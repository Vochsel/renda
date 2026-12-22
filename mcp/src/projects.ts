import { createHash } from "node:crypto";
import { createReadStream, openAsBlob } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { RendaApiError, type ProjectSummary, type ProjectVersion, type RendaClient, type VersionDetail } from "./client.js";
import { contentTypeFor, sha256 } from "./local.js";

/**
 * A working copy of a hosted project: a folder with `.renda/project.json` recording which version its files came
 * from. Git-like, but for binaries and with linear history: `push` uploads and commits in one step, and is refused
 * if someone pushed since, until you `pull`. Shared by the `renda` CLI and the MCP tools.
 */
const STATE_DIR = ".renda";
const REGISTER_BATCH = 100;
const TRANSFERS = 4;

type Entry = { sha256: string; size: number };
type Tracked = Entry & { mtimeMs: number };
export type Manifest = Map<string, Entry>;

interface State {
  /** Slug of the project pushes go to; absent for a clone of someone's public link. */
  project?: string;
  /** Public address this was cloned from. */
  public?: string;
  apiUrl: string;
  /** Version the files came from; 0 before the first push. */
  version: number;
  /** An older version put in the folder by `checkout`; the base for the next push is still `version`. */
  checkedOut?: number;
  /** The base version's files, with the size and time they had on disk, so unchanged files aren't hashed again. */
  files: Record<string, Tracked>;
  savedAt: number;
}

export interface Change {
  path: string;
  type: "added" | "modified" | "deleted";
  size: number;
}

/** A problem the person can fix, with the command that fixes it. */
export class ProjectError extends Error {
  constructor(public code: string, message: string, public hint?: string, public paths: string[] = []) {
    super(message);
    this.name = "ProjectError";
  }
}

export type Progress = (message: string) => void;

// ---- manifests -------------------------------------------------------------

export const manifestOf = (files: { path: string; sha256: string; size: number }[]): Manifest =>
  new Map(files.map((f) => [f.path, { sha256: f.sha256, size: f.size }]));

export function diffManifests(from: Manifest, to: Manifest): Change[] {
  const out: Change[] = [];
  for (const [path, f] of to) {
    const before = from.get(path);
    if (!before) out.push({ path, type: "added", size: f.size });
    else if (before.sha256 !== f.sha256) out.push({ path, type: "modified", size: f.size });
  }
  for (const [path, f] of from) if (!to.has(path)) out.push({ path, type: "deleted", size: f.size });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** The server's rule for paths. Checked again before writing: a manifest must never reach outside the folder. */
export function isSafePath(path: string): boolean {
  const parts = path.split("/");
  return path.length > 0 && path.length <= 400
    // eslint-disable-next-line no-control-regex
    && !/[\\\u0000-\u001f\u007f:*?"<>|]/.test(path)
    && parts.every((s) => s && s !== "." && s !== ".." && !/[. ]$/.test(s))
    && !parts.some((s) => /^\.(git|renda)$/i.test(s));
}

// ---- which files belong ----------------------------------------------------

const IGNORE_FILE = ".rendaignore";
/** Never part of a project unless a .rendaignore line starting with ! brings them back. */
const DEFAULT_IGNORES = ["node_modules/", "__pycache__/", "/renders/", "Thumbs.db", "desktop.ini", "*.blend[0-9]", "*.blend[0-9][0-9]", "*.blend@", "*.tmp", "*~"];
/** What Unreal regenerates; often larger than the project itself. */
const UNREAL_IGNORES = ["/Intermediate/", "/Saved/", "/DerivedDataCache/", "/Binaries/"];

type Rule = { re: RegExp; dirOnly: boolean; keep: boolean };

/** One .gitignore-style line: `*`, `**`, `?`, `[…]`, leading `/` anchors, trailing `/` for folders, `!` to keep. */
function parseRule(line: string): Rule | null {
  let p = line.trim();
  if (!p || p.startsWith("#")) return null;
  const keep = p.startsWith("!");
  if (keep) p = p.slice(1);
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.slice(0, -1);
  const anchored = p.includes("/");
  p = p.replace(/^\//, "");
  const body = p.replace(/\*\*\/|\*\*|\*|\?|\[[^\]]+\]|[^*?[]+|\[/g, (t) =>
    t === "**/" ? "(?:.*/)?" : t === "**" ? ".*" : t === "*" ? "[^/]*" : t === "?" ? "[^/]"
      : /^\[.+\]$/.test(t) ? t.replace(/^\[!/, "[^").replace(/\\/g, "\\\\") : t.replace(/[.+^${}()|[\]\\]/g, "\\$&"));
  return { re: new RegExp(`^${anchored ? "" : "(?:.*/)?"}${body}$`), dirOnly, keep };
}

/** Last matching rule wins, like git. Dotfiles are left out (they hold tool state and secrets) except .rendaignore. */
function ignoredBy(rules: Rule[], path: string, isDir: boolean): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  let ignored = name.startsWith(".") && path !== IGNORE_FILE;
  for (const r of rules) if ((!r.dirOnly || isDir) && r.re.test(path)) ignored = !r.keep;
  return ignored || /^\.(git|renda)$/i.test(name);
}

/** Every file that would be pushed from `root`, with size and modified time. Symlinks are not followed. */
export async function listFiles(root: string): Promise<Map<string, { size: number; mtimeMs: number }>> {
  const own = await readFile(join(root, IGNORE_FILE), "utf8").catch(() => "");
  const unreal = (await readdir(root)).some((n) => n.toLowerCase().endsWith(".uproject"));
  const rules = [...DEFAULT_IGNORES, ...(unreal ? UNREAL_IGNORES : []), ...own.split(/\r?\n/)].map(parseRule).filter((r) => r !== null);
  const out = new Map<string, { size: number; mtimeMs: number }>();
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const path = prefix + e.name;
      if (!(e.isFile() || e.isDirectory()) || ignoredBy(rules, path, e.isDirectory())) continue;
      if (e.isDirectory()) await walk(join(dir, e.name), `${path}/`);
      else {
        // A file may vanish between listing and stat while an app is saving.
        const s = await stat(join(dir, e.name)).catch(() => null);
        if (s && s.size > 0) out.set(path, { size: s.size, mtimeMs: s.mtimeMs });
      }
    }
  };
  await walk(root, "");
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b)));
}

async function hashFile(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Uint8Array);
  return h.digest("hex");
}

// ---- the working copy ------------------------------------------------------

export interface Status {
  dir: string;
  project: string | null;
  version: number;
  /** Latest version on the server. */
  head: number;
  checkedOut?: number;
  changes: Change[];
  url: string | null;
}

export type PushResult = { project: ProjectSummary; version: ProjectVersion | null; changes: Change[]; uploaded: number; uploadedBytes: number };
export type PullResult = { version: number; changes: Change[]; kept: string[] };

export class WorkingCopy {
  private constructor(readonly root: string, private readonly client: RendaClient, private state: State) {}

  /** The working copy that `dir` is in: it or the nearest folder above with a `.renda/project.json`. */
  static async find(client: RendaClient, dir: string): Promise<WorkingCopy | null> {
    for (let d = resolve(/* turbopackIgnore: true */ dir); ; d = dirname(d)) {
      const raw = await readFile(join(d, STATE_DIR, "project.json"), "utf8").catch(() => null);
      if (raw !== null) {
        const state = JSON.parse(raw) as State;
        if (state.apiUrl !== client.baseUrl) {
          throw new ProjectError("wrong_server", `${d} belongs to ${state.apiUrl}, but renda is set to ${client.baseUrl}.`, `Set RENDA_API_URL=${state.apiUrl} for this folder.`);
        }
        return new WorkingCopy(d, client, state);
      }
      if (dirname(d) === d) return null;
    }
  }

  static async open(client: RendaClient, dir: string): Promise<WorkingCopy> {
    const wc = await WorkingCopy.find(client, dir);
    if (!wc) throw new ProjectError("not_a_project", `${resolve(/* turbopackIgnore: true */ dir)} isn't a Renda project.`, "Run `renda push` in the scene's folder to make it one, or `renda clone <project>` to get an existing one.");
    return wc;
  }

  /** Download a project into a new folder. `ref` is a slug, or the link of a project or public page. */
  static async clone(client: RendaClient, ref: string, dir: string | undefined, opts: { version?: string | number; cwd?: string; onProgress?: Progress } = {}): Promise<WorkingCopy> {
    const target = parseRef(ref, client.baseUrl);
    const { slug, version } = target.public
      ? await client.getPublicProject(target.slug).then((r) => ({ slug: r.project.slug, version: r.version }))
      : await client.getProjectVersion(target.slug, opts.version ?? "head").then((r) => ({ slug: r.project.slug, version: r.version }));
    const root = resolve(/* turbopackIgnore: true */ opts.cwd ?? process.cwd(), dir ?? slug);
    if ((await readdir(root).catch(() => [])).length) throw new ProjectError("not_empty", `${root} already exists and isn't empty.`, "Pass another folder: renda clone <project> <folder>.");
    await mkdir(root, { recursive: true });
    const wc = new WorkingCopy(root, client, { ...(target.public ? { public: slug } : { project: slug }), apiUrl: client.baseUrl, version: 0, files: {}, savedAt: 0 });
    // Cloning an old version still bases pushes on the latest one, so its history isn't lost.
    const head = target.public || opts.version === undefined ? version : (await client.getProjectVersion(slug, "head")).version;
    await wc.write(version, new Map(), opts.onProgress);
    await wc.rebase(head, version.number === head.number ? undefined : version.number);
    return wc;
  }

  get version() { return this.state.version; }
  get project() { return this.state.project ?? null; }

  private get base(): Manifest {
    return new Map(Object.entries(this.state.files));
  }

  /** Current files by hash. Unchanged size and time since the last sync means unchanged content. */
  private async scan(): Promise<Map<string, Tracked>> {
    const out = new Map<string, Tracked>();
    const bad: string[] = [];
    for (const [path, s] of await listFiles(this.root)) {
      if (!isSafePath(path)) {
        bad.push(path);
        continue;
      }
      const known = this.state.files[path];
      const same = known && known.size === s.size && known.mtimeMs === s.mtimeMs && s.mtimeMs < this.state.savedAt;
      out.set(path, { ...s, sha256: same ? known.sha256 : await hashFile(join(this.root, path)) });
    }
    if (bad.length) throw new ProjectError("bad_path", `These names can't be stored: ${bad.slice(0, 5).join(", ")}.`, "Rename them (no \\ : * ? \" < > | and no trailing dots or spaces), or list them in .rendaignore.", bad);
    return out;
  }

  async localChanges(): Promise<Change[]> {
    return diffManifests(this.base, await this.scan());
  }

  private async remote(ref: string | number = "head"): Promise<{ project: ProjectSummary | null; version: VersionDetail | null }> {
    if (this.state.public) return { project: null, version: (await this.client.getPublicProject(this.state.public)).version };
    const project = await this.client.getProject(this.state.project!);
    return { project, version: project.head ? (await this.client.getProjectVersion(project.slug, ref)).version : null };
  }

  async status(): Promise<Status> {
    const changes = await this.localChanges();
    if (this.state.public) {
      const { version } = await this.remote();
      return { dir: this.root, project: null, version: this.state.version, head: version!.number, changes, url: `${this.state.apiUrl}/p/${this.state.public}` };
    }
    const p = await this.client.getProject(this.state.project!);
    return { dir: this.root, project: p.slug, version: this.state.version, head: p.head, checkedOut: this.state.checkedOut, changes, url: p.url };
  }

  /**
   * Upload what changed and commit it as the next version. In a folder that isn't a project yet, `name` creates one.
   * `version` is null when there was nothing to push.
   */
  static async push(client: RendaClient, dir: string, opts: { message?: string; name?: string; entry?: string; onProgress?: Progress } = {}): Promise<PushResult> {
    let wc = await WorkingCopy.find(client, dir);
    let created = false;
    if (!wc || wc.state.public) {
      const root = wc?.root ?? resolve(/* turbopackIgnore: true */ dir);
      if (wc && !opts.name) throw new ProjectError("read_only", "This folder is a copy of someone's public project, so there's nowhere to push.", "Run `renda push --name \"My version\"` to make your own project from it.");
      if (!(await listFiles(root)).size) throw new ProjectError("empty", `There are no files to push in ${root}.`);
      const project = await client.createProject(opts.name ?? root.slice(root.lastIndexOf(sep) + 1));
      wc = new WorkingCopy(root, client, { project: project.slug, apiUrl: client.baseUrl, version: 0, files: {}, savedAt: 0 });
      // Saved before uploading, so a failed first push is retried into the same project.
      await wc.save();
      created = true;
    } else if (opts.name && wc.state.version > 0) {
      throw new ProjectError("already_a_project", `${wc.root} is already the project ${wc.state.project}.`, "Leave out --name to push to it.");
    }
    return wc.pushChanges(opts, created);
  }

  private async pushChanges(opts: { message?: string; entry?: string; onProgress?: Progress }, created: boolean): Promise<PushResult> {
    const files = await this.scan();
    const project = await this.client.getProject(this.state.project!);
    const changes = diffManifests(this.base, files);
    if (project.head !== this.state.version) {
      throw new ProjectError("version_conflict", `${project.slug} is at version ${project.head}, and this folder is based on version ${this.state.version}.`, "Run `renda pull` first, then push again.");
    }
    if (!files.size) throw new ProjectError("empty", "Every file is gone, so there's nothing to push.", "To remove the project itself: renda projects delete <project>.");
    const newEntry = opts.entry !== undefined && !created;
    if (!changes.length && !newEntry) return { project, version: null, changes, uploaded: 0, uploadedBytes: 0 };

    const stored = new Set([...this.base.values()].map((f) => f.sha256));
    const fresh = [...new Map([...files].filter(([, f]) => !stored.has(f.sha256)).map(([path, f]) => [f.sha256, { path, ...f }])).values()];
    const { count, bytes } = await this.upload(fresh, opts.onProgress);
    opts.onProgress?.("Saving the version");
    const version = await commit(this.client, project.slug, {
      baseVersion: this.state.version, message: opts.message, entry: opts.entry,
      files: [...files].map(([path, f]) => ({ path, sha256: f.sha256 })),
    });
    this.state = { ...this.state, version: version.number, checkedOut: undefined, files: Object.fromEntries(files) };
    await this.save();
    return { project: { ...project, head: version.number }, version, changes, uploaded: count, uploadedBytes: bytes };
  }

  private async upload(files: (Tracked & { path: string })[], onProgress?: Progress): Promise<{ count: number; bytes: number }> {
    const total = files.reduce((n, f) => n + f.size, 0);
    let count = 0;
    let bytes = 0;
    let done = 0;
    for (let i = 0; i < files.length; i += REGISTER_BATCH) {
      const batch = files.slice(i, i + REGISTER_BATCH);
      const tickets = new Map((await this.client.registerProjectUploads(this.state.project!, batch.map((f) => ({
        filename: f.path.slice(f.path.lastIndexOf("/") + 1), size: f.size, sha256: f.sha256, contentType: contentTypeFor(f.path),
      })))).map((t) => [t.sha256, t]));
      await inParallel(batch, async (f) => {
        const t = tickets.get(f.sha256);
        if (t && !t.exists && t.uploadUrl) {
          // Streams from disk; scene files can be larger than memory allows.
          await this.client.putUpload(t.uploadUrl, await openAsBlob(join(this.root, f.path)), contentTypeFor(f.path));
          count++;
          bytes += f.size;
        }
        done += f.size;
        onProgress?.(`Uploading ${files.length === 1 ? "1 file" : `${files.length} files`}, ${Math.round((done / Math.max(total, 1)) * 100)}%`);
      });
    }
    return { count, bytes };
  }

  /**
   * Bring in the latest version. Files changed on both sides stop the pull, unless `resolve` says whose to keep:
   * "mine" leaves local files alone (the next push replaces the remote ones), "theirs" overwrites them.
   */
  async pull(opts: { resolve?: "mine" | "theirs"; onProgress?: Progress } = {}): Promise<PullResult> {
    const { version } = await this.remote();
    if (!version || version.number === this.state.version) return { version: this.state.version, changes: [], kept: [] };
    const local = await this.scan();
    const base = this.base;
    const theirs = manifestOf(version.files);
    const incoming = diffManifests(base, theirs);
    const mine = new Set(diffManifests(base, local).map((c) => c.path));
    const clashes = incoming.filter((c) => mine.has(c.path) && local.get(c.path)?.sha256 !== theirs.get(c.path)?.sha256).map((c) => c.path);
    if (clashes.length && !opts.resolve) {
      throw new ProjectError("pull_conflict", `Changed both here and in version ${version.number}: ${clashes.slice(0, 8).join(", ")}${clashes.length > 8 ? ` and ${clashes.length - 8} more` : ""}.`,
        "Scenes can't be merged automatically. `renda pull --theirs` replaces these files with the pushed ones; `renda pull --mine` keeps yours. Everything else is brought in either way.", clashes);
    }
    const keep = new Set(opts.resolve === "mine" ? clashes : []);
    // Only touch what changed remotely, so other local edits stay.
    const wanted = incoming.filter((c) => !keep.has(c.path));
    const goal = new Map<string, Entry>(local);
    for (const c of wanted) {
      if (c.type === "deleted") goal.delete(c.path);
      else goal.set(c.path, theirs.get(c.path)!);
    }
    await this.write({ files: version.files.filter((f) => goal.get(f.path)?.sha256 === f.sha256) }, local, opts.onProgress, wanted.filter((c) => c.type === "deleted").map((c) => c.path));
    await this.rebase(version);
    return { version: version.number, changes: wanted, kept: [...keep] };
  }

  /** Put another version's files in the folder. Pushing afterwards makes them the newest version. */
  async checkout(ref: string | number, opts: { force?: boolean; onProgress?: Progress } = {}): Promise<{ version: number; head: number; changes: Change[] }> {
    if (this.state.public) throw new ProjectError("read_only", "Public projects only offer their published version.");
    const [{ version }, { version: head }] = await Promise.all([this.remote(ref), this.remote()]);
    if (!version || !head) throw new ProjectError("empty", "This project has no versions yet.");
    const local = await this.scan();
    if (!opts.force) {
      // Clean means: exactly the version last synced or checked out.
      const at = this.state.checkedOut ? manifestOf((await this.remote(this.state.checkedOut)).version!.files) : this.base;
      const edits = diffManifests(at, local);
      if (edits.length) throw new ProjectError("local_changes", `This would lose changes that aren't pushed: ${edits.slice(0, 8).map((c) => c.path).join(", ")}${edits.length > 8 ? "…" : ""}.`, "Push them first, or add --force to discard them.", edits.map((c) => c.path));
    }
    const goal = manifestOf(version.files);
    const changes = diffManifests(local, goal);
    await this.write(version, local, opts.onProgress, changes.filter((c) => c.type === "deleted").map((c) => c.path));
    await this.rebase(head, version.number === head.number ? undefined : version.number);
    return { version: version.number, head: head.number, changes };
  }

  /** Download files that differ from `local`, check them, then move them into place and remove `remove`. */
  private async write(version: Pick<VersionDetail, "files">, local: Manifest, onProgress?: Progress, remove: string[] = []): Promise<void> {
    const unsafe = [...version.files.map((f) => f.path), ...remove].filter((p) => !isSafePath(p));
    if (unsafe.length) throw new ProjectError("bad_path", `Refusing to write ${unsafe[0]}.`);
    const need = version.files.filter((f) => local.get(f.path)?.sha256 !== f.sha256);
    const tmp = join(this.root, STATE_DIR, "tmp");
    await rm(tmp, { recursive: true, force: true });
    await mkdir(tmp, { recursive: true });
    try {
      const total = need.reduce((n, f) => n + f.size, 0);
      let done = 0;
      const unique = [...new Map(need.map((f) => [f.sha256, f])).values()];
      await inParallel(unique, async (f) => {
        const part = join(tmp, f.sha256);
        await this.client.download(f.url, part);
        if ((await hashFile(part)) !== f.sha256) throw new ProjectError("bad_download", `${f.path} arrived damaged.`, "Try again.");
        done += f.size;
        onProgress?.(`Downloading ${need.length === 1 ? "1 file" : `${need.length} files`}, ${Math.min(100, Math.round((done / Math.max(total, 1)) * 100))}%`);
      });
      // Everything arrived; only now change the folder.
      const root = await realpath(this.root);
      for (const path of remove) {
        await rm(await this.inside(root, path), { force: true });
        await this.pruneEmpty(dirname(path));
      }
      const uses = new Map<string, number>();
      for (const f of need) uses.set(f.sha256, (uses.get(f.sha256) ?? 0) + 1);
      for (const f of need) {
        const to = await this.inside(root, f.path);
        const left = uses.get(f.sha256)! - 1;
        uses.set(f.sha256, left);
        if (left) await writeFile(to, await readFile(join(tmp, f.sha256)));
        else {
          await rm(to, { force: true });
          await rename(join(tmp, f.sha256), to);
        }
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /** Absolute path for a project file, with its folder made; refuses folders that lead elsewhere through a symlink. */
  private async inside(root: string, path: string): Promise<string> {
    const abs = join(root, path);
    await mkdir(dirname(abs), { recursive: true });
    const parent = await realpath(dirname(abs));
    if (parent !== root && !parent.startsWith(root + sep)) throw new ProjectError("bad_path", `${path} is behind a link that leaves the project folder.`);
    return abs;
  }

  private async pruneEmpty(dir: string): Promise<void> {
    for (let d = dir; d && d !== "."; d = dirname(d)) {
      if ((await readdir(join(this.root, d)).catch(() => ["x"])).length) return;
      await rm(join(this.root, d), { recursive: true });
    }
  }

  /** Record `version` as what the next push builds on. */
  private async rebase(version: Pick<VersionDetail, "number" | "files">, checkedOut?: number): Promise<void> {
    const files: State["files"] = {};
    for (const f of version.files) {
      const s = await stat(join(this.root, f.path)).catch(() => null);
      // A file that isn't this version's content gets no time, so it's hashed and shows as changed.
      const matches = s && s.size === f.size && (checkedOut === undefined) && (await hashFile(join(this.root, f.path))) === f.sha256;
      files[f.path] = { sha256: f.sha256, size: f.size, mtimeMs: matches ? s.mtimeMs : 0 };
    }
    this.state = { ...this.state, version: version.number, checkedOut, files };
    await this.save();
  }

  private async save(): Promise<void> {
    await mkdir(join(this.root, STATE_DIR), { recursive: true });
    this.state.savedAt = Date.now();
    const to = join(this.root, STATE_DIR, "project.json");
    await writeFile(`${to}.tmp`, JSON.stringify(this.state, null, 1) + "\n");
    await rename(`${to}.tmp`, to);
  }
}

/** Commit, repeating while the server is still checking a big upload. */
async function commit(client: RendaClient, project: string, input: Parameters<RendaClient["commitProjectVersion"]>[1]): Promise<ProjectVersion> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.commitProjectVersion(project, input);
    } catch (e) {
      if (!(e instanceof RendaApiError && e.code === "verifying" && attempt < 30)) throw e;
    }
  }
}

export type FileEdit = { path: string; text?: string; delete?: boolean };

/** Change a few text files of a project without a working copy (remote agents have no disk). */
export async function editProject(client: RendaClient, slug: string, edits: FileEdit[], opts: { message?: string; entry?: string } = {}): Promise<ProjectVersion> {
  const project = await client.getProject(slug);
  const files = project.head ? manifestOf((await client.getProjectVersion(project.slug, project.head)).version.files) : new Map<string, Entry>();
  const bodies = new Map<string, { path: string; bytes: Uint8Array }>();
  for (const e of edits) {
    if (e.delete) {
      if (!files.delete(e.path)) throw new ProjectError("not_found", `${slug} has no file ${e.path}.`);
      continue;
    }
    const bytes = new TextEncoder().encode(e.text ?? "");
    if (!bytes.length) throw new ProjectError("empty", `${e.path} would be empty.`, "Give its text, or delete: true to remove it.");
    const sha = sha256(bytes);
    bodies.set(sha, { path: e.path, bytes });
    files.set(e.path, { sha256: sha, size: bytes.length });
  }
  if (bodies.size) {
    const tickets = await client.registerProjectUploads(project.slug, [...bodies].map(([sha, b]) => ({ filename: b.path.slice(b.path.lastIndexOf("/") + 1), size: b.bytes.length, sha256: sha, contentType: contentTypeFor(b.path) })));
    await inParallel(tickets.filter((t) => !t.exists && t.uploadUrl), (t) => {
      const b = bodies.get(t.sha256)!;
      return client.putUpload(t.uploadUrl!, b.bytes, contentTypeFor(b.path));
    });
  }
  return commit(client, project.slug, { baseVersion: project.head, message: opts.message, entry: opts.entry, files: [...files].map(([path, f]) => ({ path, sha256: f.sha256 })) });
}

/** "robot-arm", ".../dashboard/projects/robot-arm" or ".../p/robot-arm-1a2b3c4d". */
export function parseRef(ref: string, apiUrl: string): { slug: string; public: boolean } {
  if (!/^https?:\/\//.test(ref)) return { slug: ref, public: false };
  const url = new URL(ref);
  if (url.origin !== new URL(apiUrl).origin) throw new ProjectError("wrong_server", `${url.origin} isn't the server renda is set to (${apiUrl}).`, `Set RENDA_API_URL=${url.origin} to use it.`);
  const m = /^\/(?:(p)|dashboard\/projects)\/([^/]+)\/?$/.exec(url.pathname);
  if (!m) throw new ProjectError("bad_link", `${ref} isn't a project link.`);
  return { slug: decodeURIComponent(m[2]), public: Boolean(m[1]) };
}

async function inParallel<T>(items: T[], fn: (item: T) => Promise<unknown>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(TRANSFERS, items.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  }));
}
