import { resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Job, RendaClient, VersionDetail, VersionRender } from "./client.js";
import { WorkingCopy, diffManifests, editProject, manifestOf, type FileEdit } from "./projects.js";
import { ok, safe, type ToolResult } from "./results.js";

/** Hosted projects as tools: a remote for scene files, with git's words. */
const Project = z.string().describe("Project slug from renda_list_projects, e.g. robot-arm");
const Version = z.union([z.number().int().positive(), z.enum(["head", "published"])]).default("head").describe("Version number, or head for the latest");
const Dir = z.string().describe("Folder on this machine. Relative paths resolve against the server's working directory, so prefer absolute.");

const MAX_LISTED = 200;
/** Changes and file lists can be thousands long; agents need the shape, not every path. */
const trim = <T>(items: T[]) => (items.length <= MAX_LISTED ? items : [...items.slice(0, MAX_LISTED), `… and ${items.length - MAX_LISTED} more`]);

export function registerProjectTools(server: McpServer, { client, local, finishJob }: {
  client: RendaClient;
  local: boolean;
  /** Wait for a render and show its preview, as renda_render does. */
  finishJob: (job: Job, wait: boolean | undefined, extra: unknown) => Promise<ToolResult>;
}) {
  const dirOf = (dir: string) => resolve(/* turbopackIgnore: true */ dir);

  server.registerTool("renda_list_projects", {
    title: "List hosted projects",
    description: "List hosted scene projects: folders of 3D source files (.blend, USD, glTF, textures, three.js code…) stored on Renda with every version kept. Each has a page with a live 3D viewer. Also shows storage used.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, safe(async () => {
    const r = await client.listProjects();
    return ok(r, r.projects.length ? undefined : local ? "Create one from a folder with renda_push." : "Create one with renda_write_project_files.");
  }));

  server.registerTool("renda_project_log", {
    title: "Project history",
    description: "List a project's versions, newest first, with their messages (like git log).",
    inputSchema: { project: Project, limit: z.number().int().min(1).max(200).optional() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, safe(async ({ project, limit }: { project: string; limit?: number }) => ok(await client.listProjectVersions(project, { limit }))));

  server.registerTool("renda_get_project_version", {
    title: "Show a project version",
    description: "One version of a project: its files with download URLs, its proxy, its renders, and the page where the user can view it in 3D.",
    inputSchema: { project: Project, version: Version },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, safe(async ({ project, version }: { project: string; version: string | number }) => {
    const r = await client.getProjectVersion(project, version);
    return ok(summary(r), `Show the user ${r.project.url}`);
  }));

  server.registerTool("renda_project_diff", {
    title: "Compare project versions",
    description: "Which files were added, modified or deleted between two versions (like git diff --stat).",
    inputSchema: { project: Project, from: z.number().int().positive(), to: Version },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, safe(async ({ project, from, to }: { project: string; from: number; to: string | number }) => {
    const [a, b] = await Promise.all([client.getProjectVersion(project, from), client.getProjectVersion(project, to)]);
    return ok({ from, to: b.version.number, changes: trim(diffManifests(manifestOf(a.version.files), manifestOf(b.version.files))) });
  }));

  if (local) {
    server.registerTool("renda_push", {
      title: "Push a scene folder",
      description: "Upload what changed in a local folder as the project's next version (git add, commit and push in one). The first push of a folder creates the project. Unchanged files are never uploaded again. Refused with version_conflict if someone pushed since: pull first. Skips dotfiles, renders/ and Blender backups; .rendaignore excludes more.",
      inputSchema: {
        dir: Dir,
        message: z.string().optional().describe("What changed, for the history"),
        name: z.string().max(100).optional().describe("First push only: the project's name (default: the folder's name)"),
        entry: z.string().optional().describe("Project path of the main scene file, if the guess is wrong"),
      },
      annotations: { openWorldHint: true },
    }, safe(async ({ dir, ...opts }: { dir: string; message?: string; name?: string; entry?: string }) => {
      const r = await WorkingCopy.push(client, dirOf(dir), opts);
      if (!r.version) return ok({ project: r.project, pushed: false }, "Nothing changed since the last push.");
      return ok({ project: r.project, version: r.version, changes: trim(r.changes), uploadedBytes: r.uploadedBytes }, `Show the user ${r.project.url}. Render this version with renda_render_project.`);
    }));

    server.registerTool("renda_clone", {
      title: "Clone a project",
      description: "Download a hosted project into a new local folder, by slug or by link. Public links (…/p/…) need no account.",
      inputSchema: { project: z.string().describe("Slug, project link or public link"), dir: Dir, version: z.number().int().positive().optional() },
      annotations: { openWorldHint: true },
    }, safe(async ({ project, dir, version }: { project: string; dir: string; version?: number }) => {
      const wc = await WorkingCopy.clone(client, project, dirOf(dir), { version });
      return ok({ dir: wc.root, project: wc.project, version: version ?? wc.version }, "Edit the files, then renda_push the folder.");
    }));

    server.registerTool("renda_project_status", {
      title: "Status of a project folder",
      description: "What changed in a local project folder since its last push or pull, and whether the server has a newer version (like git status).",
      inputSchema: { dir: Dir },
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, safe(async ({ dir }: { dir: string }) => {
      const s = await (await WorkingCopy.open(client, dirOf(dir))).status();
      return ok({ ...s, changes: trim(s.changes), behind: s.head > s.version }, s.head > s.version ? "renda_pull to get the newer version." : s.changes.length ? "renda_push to save these changes." : undefined);
    }));

    server.registerTool("renda_pull", {
      title: "Pull a project folder",
      description: "Bring a local project folder up to the latest version. Files changed both locally and remotely stop the pull and are listed; ask the user whose to keep before passing `resolve`.",
      inputSchema: { dir: Dir, resolve: z.enum(["mine", "theirs"]).optional().describe('For files changed on both sides: "mine" keeps the local ones, "theirs" overwrites them') },
      annotations: { destructiveHint: true, openWorldHint: true },
    }, safe(async ({ dir, resolve: side }: { dir: string; resolve?: "mine" | "theirs" }) => {
      const r = await (await WorkingCopy.open(client, dirOf(dir))).pull({ resolve: side });
      return ok({ ...r, changes: trim(r.changes) });
    }));

    server.registerTool("renda_checkout", {
      title: "Restore an older version",
      description: "Put another version's files in a local project folder. Push afterwards to make them the newest version; check out head to go back. Refuses to overwrite changes that aren't pushed.",
      inputSchema: { dir: Dir, version: Version },
      annotations: { destructiveHint: true, openWorldHint: true },
    }, safe(async ({ dir, version }: { dir: string; version: string | number }) => {
      const r = await (await WorkingCopy.open(client, dirOf(dir))).checkout(version);
      return ok({ ...r, changes: trim(r.changes) }, r.version === r.head ? undefined : `renda_push to make version ${r.version} the newest, or renda_checkout head to return.`);
    }));
  }

  server.registerTool("renda_write_project_files", {
    title: "Write text files to a project",
    description: "Add, replace or delete text files (a three.js scene.js, .usda, .gltf, .json, shaders…) in a hosted project and save them as its next version, without a local folder. With `create`, starts a new project instead. A scene.js can `export default function ({ THREE, scene, camera, renderer }) {…}` and runs live on the project's page. For binaries or whole folders use renda_push.",
    inputSchema: {
      project: Project.optional(),
      create: z.string().max(100).optional().describe("Name of a new project to create, instead of `project`"),
      files: z.array(z.object({ path: z.string(), text: z.string().optional(), delete: z.boolean().optional() })).min(1).max(100),
      message: z.string().optional().describe("What changed, for the history"),
      entry: z.string().optional().describe("Project path of the main scene file, if the guess is wrong"),
    },
    annotations: { openWorldHint: true },
  }, safe(async ({ project, create, files, message, entry }: { project?: string; create?: string; files: FileEdit[]; message?: string; entry?: string }) => {
    if (Boolean(project) === Boolean(create)) throw new Error("Pass either project (existing) or create (name of a new one).");
    const slug = project ?? (await client.createProject(create!)).slug;
    const version = await editProject(client, slug, files, { message, entry });
    const p = await client.getProject(slug);
    return ok({ project: p, version }, `Show the user ${p.url}`);
  }));

  server.registerTool("renda_publish_project", {
    title: "Publish a project",
    description: "Make a version public at a link anyone can open, view in 3D and clone, including its source files. Ask the user first. `latest` keeps showing the newest version; `unpublish` makes it private again.",
    inputSchema: { project: Project, version: z.number().int().positive().optional().describe("Default: the latest now"), latest: z.boolean().optional(), unpublish: z.boolean().optional() },
    annotations: { openWorldHint: true },
  }, safe(async ({ project, version, latest, unpublish }: { project: string; version?: number; latest?: boolean; unpublish?: boolean }) =>
    ok(unpublish ? await client.unpublishProject(project) : await client.publishProject(project, { version, latest }))));

  server.registerTool("renda_render_project", {
    title: "Render a project version",
    description: "Render a hosted version's scene. The render is listed on that version's page. `package` takes any Renda package fields except the scene file (render, output, camera, environment, animation; see renda://docs/package). Textures and other files the scene refers to come along from the project. Code scenes (.js, .html) and Unreal or Maya files need a proxy first: renda_make_proxy. Uses credit.",
    inputSchema: {
      project: Project, version: Version,
      package: z.record(z.string(), z.any()).optional().describe('e.g. {"render": {"quality": "draft"}, "output": {"format": "webp"}}'),
      entry: z.string().optional(),
      priority: z.enum(["economy", "standard", "rush"]).optional(),
      maxCostUsd: z.number().positive().optional(),
      wait: z.boolean().optional().describe("Wait for the result (default true)"),
    },
    annotations: { openWorldHint: true },
  }, safe(async ({ project, version, wait, ...input }: { project: string; version: string | number; package?: Record<string, unknown>; entry?: string; priority?: "economy" | "standard" | "rush"; maxCostUsd?: number; wait?: boolean }, extra) =>
    finishJob(await client.renderProjectVersion(project, version, input), wait, extra)));

  server.registerTool("renda_make_proxy", {
    title: "Make a proxy for a project version",
    description: "Have Blender open a version's scene, apply every modifier, and save it as a GLB with the version. The page's viewer can switch to it, and scenes the renderers can't open directly render from it. Textures and linked files come along from the project. Uses credit.",
    inputSchema: { project: Project, version: Version, entry: z.string().optional(), wait: z.boolean().optional() },
    annotations: { openWorldHint: true },
  }, safe(async ({ project, version, entry, wait }: { project: string; version: string | number; entry?: string; wait?: boolean }, extra) =>
    finishJob((await client.renderProjectProxy(project, version, { entry })).job, wait, extra)));
}

function summary(r: { project: unknown; version: VersionDetail; renders: VersionRender[] }) {
  return { project: r.project, version: { ...r.version, files: trim(r.version.files) }, renders: r.renders };
}
