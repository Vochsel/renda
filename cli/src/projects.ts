import { resolve } from "node:path";
import { ProjectError, WorkingCopy, diffManifests, listFiles, manifestOf, type Change, type RendaClient } from "@rendahq/mcp";
import { bool, num, str, UsageError } from "./args.js";
import type { Ctx, Handler } from "./cli.js";
import { CliError, EXIT } from "./output.js";

/** Hosted projects, git-style: `renda clone / status / push / pull / log / diff / checkout / publish`. */

export const PROJECT_HELP = `Projects (a remote for scene files, with history; works like git, but for binaries)
  renda push [dir] [-m "message"]            upload what changed as the next version (first time: creates the project)
               [--name "Robot arm"] [--entry scene.blend]  name it · which file is the scene
               [--watch]  keep running and push on every save; open pages follow along
  renda clone <project|link> [dir] [--at N]  download a project, or someone's public link
  renda status · diff [N] [M]                what changed here since the last push · between two versions
  renda pull [--mine|--theirs]               bring in newer versions; the flags settle files changed on both sides
  renda log [project]                        versions, newest first
  renda checkout <N|head> [--force]          put an older version's files back (then push to make it the newest)
  renda publish [--at N] [--latest] [--off]  public page anyone can open and clone · follow new versions · unpublish
  renda render                               with no file: render the pushed version  [--at N] [--max-cost USD] and the flags below
  renda proxy [--at N]                       have Blender make a GLB with every modifier applied, for previews and renders
  renda projects [delete <project> --yes]    list your projects · delete one with all its versions
               .rendaignore uses .gitignore patterns; dotfiles, renders/ and Blender backups are left out already`;

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);
const MARK = { added: "+", modified: "~", deleted: "-" } as const;
const describe = (changes: Change[]) => changes.map((c) => `  ${MARK[c.type]} ${c.path}  ${size(c.size)}`).join("\n");
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Working-copy problems become the CLI's structured errors. */
export async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ProjectError) throw new CliError(e.code, e.message, EXIT.error, e.hint, [], e.paths.length ? { paths: e.paths } : {});
    throw e;
  }
}

/** One line that rewrites itself on a terminal; silent for agents. */
function progress(ctx: Ctx) {
  let last = "";
  return (message: string) => {
    if (message !== last) ctx.out.info((last = message));
  };
}

/** Version flag/argument: a number or "head". */
function versionArg(value: string | undefined): string | undefined {
  if (value !== undefined && value !== "head" && !/^[1-9]\d*$/.test(value)) throw new UsageError(`"${value}" isn't a version (use a number from \`renda log\`, or head)`);
  return value;
}

const cwd = (ctx: Ctx, dir?: string) => resolve(ctx.deps.sys.cwd(), dir ?? ".");

/** The project the current folder pushes to, or the one named. */
export async function currentProject(ctx: Ctx, client: RendaClient, named?: string): Promise<string> {
  if (named) return named;
  const wc = await guarded(() => WorkingCopy.open(client, cwd(ctx)));
  if (!wc.project) throw new CliError("read_only", "This folder is a copy of someone's public project.", EXIT.error, "Run `renda push --name \"My version\"` to make your own.");
  return wc.project;
}

export const PROJECT_COMMANDS: Record<string, Handler> = {
  async push(ctx, [dir]) {
    const root = cwd(ctx, dir);
    const { client, trial } = await ctx.authed(true);
    const options = { message: str(ctx.flags, "message"), name: str(ctx.flags, "name"), entry: str(ctx.flags, "entry"), onProgress: progress(ctx) };
    const r = await guarded(() => WorkingCopy.push(client, root, options));
    const human = r.version
      ? `${describe(r.changes)}\nPushed version ${r.version.number} of ${r.project.slug} (${plural(r.uploaded, "file")}, ${size(r.uploadedBytes)} uploaded).\n${r.project.url}`
      : `Nothing changed since version ${r.project.head} of ${r.project.slug}.`;
    if (bool(ctx.flags, "watch")) {
      ctx.out.event({ status: "watching", project: r.project.slug, version: r.project.head, url: r.project.url }, `${human}\nWatching ${root}. Press Ctrl+C to stop.`);
      return watch(ctx, client, root);
    }
    const next = trial ? [`Give the user this link to keep the workspace: ${trial.claimUrl}`] : [];
    ctx.out.ok({ project: r.project, version: r.version, changes: r.changes, uploaded: r.uploaded, uploadedBytes: r.uploadedBytes }, human, next);
  },

  async clone(ctx, [ref, dir]) {
    if (!ref) throw new UsageError("usage: renda clone <project or link> [dir]");
    // Public links need no account.
    const client = /\/p\/[^/]+\/?$/.test(ref) ? await ctx.client() : (await ctx.authed()).client;
    const at = versionArg(str(ctx.flags, "at"));
    const wc = await guarded(() => WorkingCopy.clone(client, ref, dir, { version: at, cwd: ctx.deps.sys.cwd(), onProgress: progress(ctx) }));
    ctx.out.ok({ dir: wc.root, project: wc.project, version: at ? Number(at) || wc.version : wc.version }, `Cloned into ${wc.root}.`);
  },

  async status(ctx, [dir]) {
    const client = await ctx.client();
    const s = await guarded(async () => (await WorkingCopy.open(client, cwd(ctx, dir))).status());
    const behind = s.head > s.version;
    ctx.out.ok({ ...s, behind }, [
      `${s.project ?? "Public copy"} at version ${s.checkedOut ?? s.version}${s.checkedOut ? `, checked out over version ${s.version}` : ""}${behind ? `; version ${s.head} is available` : ""}`,
      s.changes.length ? describe(s.changes) : "Nothing to push.",
      ...(s.url ? [s.url] : []),
    ].join("\n"), behind ? ["renda pull"] : s.changes.length && s.project ? ['renda push -m "What changed"'] : []);
  },

  async pull(ctx, [dir]) {
    if (bool(ctx.flags, "mine") && bool(ctx.flags, "theirs")) throw new UsageError("use --mine or --theirs, not both");
    const client = await ctx.client();
    const resolveWith = bool(ctx.flags, "mine") ? "mine" as const : bool(ctx.flags, "theirs") ? "theirs" as const : undefined;
    const r = await guarded(async () => (await WorkingCopy.open(client, cwd(ctx, dir))).pull({ resolve: resolveWith, onProgress: progress(ctx) }));
    ctx.out.ok({ ...r }, r.changes.length || r.kept.length
      ? `${describe(r.changes)}\nNow at version ${r.version}.${r.kept.length ? ` Kept yours: ${r.kept.join(", ")}.` : ""}` : `Already at the latest version (${r.version}).`);
  },

  async log(ctx, [ref]) {
    const { client } = await ctx.authed();
    const project = await currentProject(ctx, client, ref);
    const r = await client.listProjectVersions(project, { limit: num(ctx.flags, "limit") ?? 20 });
    ctx.out.ok({ project, ...r }, r.versions.map((v) => `${String(v.number).padStart(4)}  ${v.createdAt.slice(0, 16).replace("T", " ")}  ${size(v.totalBytes).padStart(8)}  ${v.message.split("\n")[0]}`).join("\n") || "No versions yet.");
  },

  async diff(ctx, [a, b]) {
    const client = await ctx.client();
    let changes: Change[];
    if (!a) changes = await guarded(async () => (await WorkingCopy.open(client, cwd(ctx))).localChanges());
    else {
      const project = await currentProject(ctx, client, str(ctx.flags, "project"));
      const [from, to] = await Promise.all([versionArg(a)!, versionArg(b) ?? "head"].map((v) => client.getProjectVersion(project, v)));
      changes = diffManifests(manifestOf(from.version.files), manifestOf(to.version.files));
    }
    ctx.out.ok({ changes }, describe(changes) || "No differences.");
  },

  async checkout(ctx, [version]) {
    const ref = versionArg(version);
    if (!ref) throw new UsageError("usage: renda checkout <version|head>");
    const { client } = await ctx.authed();
    const r = await guarded(async () => (await WorkingCopy.open(client, cwd(ctx))).checkout(ref, { force: bool(ctx.flags, "force"), onProgress: progress(ctx) }));
    ctx.out.ok({ ...r }, `${describe(r.changes)}${r.changes.length ? "\n" : ""}The folder now holds version ${r.version}.`,
      r.version === r.head ? [] : [`renda push -m "Back to version ${r.version}"   # make it the newest version`, "renda checkout head   # return to the latest"]);
  },

  async publish(ctx, [ref]) {
    const { client } = await ctx.authed();
    const project = await currentProject(ctx, client, ref);
    if (bool(ctx.flags, "off")) {
      ctx.out.ok({ project: await client.unpublishProject(project) }, `${project} is private again.`);
      return;
    }
    const at = versionArg(str(ctx.flags, "at"));
    const p = await client.publishProject(project, { version: at && at !== "head" ? Number(at) : undefined, latest: bool(ctx.flags, "latest") });
    ctx.out.ok({ project: p }, `${p.published!.url}\nAnyone with this link can view and download ${p.published!.latest ? "the latest version" : `version ${p.published!.version}`}, source files included.`);
  },

  async projects(ctx, [sub, ref]) {
    const { client } = await ctx.authed();
    if (sub === "delete") {
      if (!ref) throw new UsageError("usage: renda projects delete <project> --yes");
      if (!bool(ctx.flags, "yes")) {
        const answer = await ctx.deps.ask?.(`Delete ${ref} with all its versions and its public page? This can't be undone. [y/N] `);
        if (!answer || !/^y/i.test(answer)) throw new CliError("not_confirmed", `${ref} was not deleted.`, EXIT.error, "Deleting removes every version for good. Only do it if the user asked; then add --yes.");
      }
      const r = await client.deleteProject(ref);
      ctx.out.ok({ ...r }, `Deleted ${r.slug}.`);
      return;
    }
    if (sub) throw new UsageError(`unknown subcommand "projects ${sub}" (use delete, or nothing to list)`);
    const r = await client.listProjects();
    ctx.out.ok({ ...r }, [
      ...r.projects.map((p) => `${p.slug.padEnd(28)} version ${String(p.head).padEnd(4)} ${p.updatedAt.slice(0, 10)}${p.published ? `  ${p.published.url}` : ""}`),
      `${size(r.storage.usedBytes)} of ${size(r.storage.limitBytes)} used`,
    ].join("\n"), r.projects.length ? [] : ["cd my-scene && renda push"]);
  },
};

/** Push whenever files change and then stay still for one check, so a save in progress is never sent. */
async function watch(ctx: Ctx, client: RendaClient, root: string): Promise<void> {
  const every = ctx.deps.pollMs ?? 1000;
  const look = async () => JSON.stringify([...(await listFiles(root))].map(([p, s]) => [p, s.size, s.mtimeMs]));
  let pushed = await look();
  let seen = pushed;
  while (!ctx.deps.signal?.aborted) {
    await new Promise((r) => setTimeout(r, every));
    const now = await look();
    const settled = now === seen;
    seen = now;
    if (!settled || now === pushed) continue;
    try {
      const r = await WorkingCopy.push(client, root, { message: str(ctx.flags, "message") ?? "Saved" });
      pushed = now;
      if (r.version) ctx.out.event({ status: "pushed", version: r.version.number, changes: r.changes }, `Version ${r.version.number}: ${r.changes.map((c) => `${MARK[c.type]} ${c.path}`).join(", ")}`);
    } catch (e) {
      // Someone else pushed: carrying on would fail forever, so stop and say what to do.
      if (e instanceof ProjectError) throw new CliError(e.code, e.message, EXIT.error, e.hint);
      const status = (e as { status?: number }).status;
      const transient = status === undefined || status === 0 || status === 422 || status === 429 || status >= 500;
      if (!transient) throw e;
      ctx.out.event({ status: "retrying", message: (e as Error).message }, `${(e as Error).message} Trying again.`);
    }
  }
}
