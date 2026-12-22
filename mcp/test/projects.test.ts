import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { RendaClient } from "../src/client.js";
import { WorkingCopy, isSafePath, listFiles } from "../src/projects.js";
import { fakeProjectServer } from "./fake-projects.js";
import { connect } from "./helpers.js";

async function folder(files: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "renda-wc-"));
  await put(dir, files);
  return dir;
}
async function put(dir: string, files: Record<string, string>) {
  for (const [p, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, p)), { recursive: true });
    await writeFile(join(dir, p), text);
  }
}
async function contents(dir: string) {
  return Object.fromEntries(await Promise.all([...(await listFiles(dir)).keys()].map(async (p) => [p, await readFile(join(dir, p), "utf8")])));
}
function setup() {
  const server = fakeProjectServer();
  const client = new RendaClient({ baseUrl: "https://api.test", apiKey: "k", fetch: server.fetch });
  const push = (dir: string, opts = {}) => WorkingCopy.push(client, dir, opts);
  const open = (dir: string) => WorkingCopy.open(client, dir);
  const clone = async (ref: string, opts = {}) => (await WorkingCopy.clone(client, ref, await mkdtemp(join(tmpdir(), "renda-clone-")), opts)).root;
  return { server, client, push, open, clone };
}

describe("which files are pushed", () => {
  it("leaves out dotfiles, renders and app leftovers, and follows .rendaignore", async () => {
    const dir = await folder({
      "scene.blend": "b", "scene.blend1": "old", "scene.blend@": "tmp", ".env": "SECRET", ".git/config": "x", "renders/a.png": "r", "tex/renders/a.png": "keep", "node_modules/x/i.js": "x",
      "ref/big.psd": "p", "ref/keep.psd": "p", "cache/a.bin": "c", "sub/cache/b.bin": "c", "notes [old].txt": "n",
      ".rendaignore": "# mine\n*.psd\n!ref/keep.psd\n/cache/\n",
    });
    expect([...(await listFiles(dir)).keys()]).toEqual([".rendaignore", "notes [old].txt", "ref/keep.psd", "scene.blend", "sub/cache/b.bin", "tex/renders/a.png"]);
  });

  it("leaves out what Unreal regenerates, only in Unreal projects", async () => {
    const files = { "Saved/log.txt": "l", "Content/Map.umap": "m" };
    expect([...(await listFiles(await folder(files))).keys()]).toEqual(["Content/Map.umap", "Saved/log.txt"]);
    expect([...(await listFiles(await folder({ ...files, "Game.uproject": "{}" }))).keys()]).toEqual(["Content/Map.umap", "Game.uproject"]);
  });

  it("knows unsafe paths", () => {
    for (const p of ["../x", "/x", "a/../../x", ".git/hooks/pre-push", "a/.Git/x", ".renda/project.json", "a\\b", "C:/x", "a//b", "x.", ""]) expect(isSafePath(p), p).toBe(false);
    expect(isSafePath("tex/Oak Wood (2).png")).toBe(true);
  });
});

describe("push, clone and pull", () => {
  it("round-trips a folder, uploading only what changed", async () => {
    const { server, push, open, clone } = setup();
    const a = await folder({ "arm.blend": "v1", "tex/steel.png": "steel", "tex/copy.png": "steel" });
    server.state.verifying = 2; // a big push is checked over several calls
    const first = await push(a, { name: "Robot Arm", message: "First" });
    expect(first).toMatchObject({ project: { slug: "robot-arm" }, version: { number: 1, message: "First" }, uploaded: 2 });
    expect((await push(a)).version).toBeNull();

    const b = await clone("robot-arm");
    expect(await contents(b)).toEqual(await contents(a));
    expect((await (await open(b)).status()).changes).toEqual([]);

    await put(a, { "arm.blend": "v2!" });
    await rm(join(a, "tex/copy.png"));
    expect((await (await open(a)).localChanges()).map((c) => [c.type, c.path])).toEqual([["modified", "arm.blend"], ["deleted", "tex/copy.png"]]);
    const before = server.uploads();
    expect((await push(a)).version?.number).toBe(2);
    expect(server.uploads() - before).toBe(1);

    await put(b, { "notes.txt": "mine" });
    expect(await (await open(b)).pull()).toMatchObject({ version: 2, kept: [] });
    expect(await contents(b)).toEqual({ "arm.blend": "v2!", "tex/steel.png": "steel", "notes.txt": "mine" });
    expect((await (await open(b)).localChanges()).map((c) => c.path)).toEqual(["notes.txt"]);
  });

  it("notices an edit that keeps the size, right after a push", async () => {
    const { push, open } = setup();
    const a = await folder({ "a.blend": "one" });
    await push(a);
    await writeFile(join(a, "a.blend"), "two");
    expect(await (await open(a)).localChanges()).toHaveLength(1);
  });

  it("won't push over someone else's version, or lose files changed on both sides", async () => {
    const { push, open, clone } = setup();
    const a = await folder({ "a.blend": "base", "b.png": "base" });
    await push(a, { name: "shared" });
    const b = await clone("shared");
    const c = await clone("shared");
    await put(a, { "a.blend": "alice", "b.png": "alice" });
    await push(a);
    await put(b, { "a.blend": "bob" });
    await put(c, { "a.blend": "carol" });
    await expect(push(b)).rejects.toMatchObject({ code: "version_conflict" });
    await expect((await open(b)).pull()).rejects.toMatchObject({ code: "pull_conflict", paths: ["a.blend"] });
    expect(await contents(b)).toEqual({ "a.blend": "bob", "b.png": "base" });

    expect(await (await open(b)).pull({ resolve: "mine" })).toMatchObject({ kept: ["a.blend"] });
    expect(await contents(b)).toEqual({ "a.blend": "bob", "b.png": "alice" });
    expect((await push(b)).version?.number).toBe(3);

    await (await open(c)).pull({ resolve: "theirs" });
    expect(await contents(c)).toEqual({ "a.blend": "bob", "b.png": "alice" });
  });

  it("restores an older version as a new one", async () => {
    const { push, open } = setup();
    const a = await folder({ "a.blend": "one" });
    await push(a, { name: "p" });
    await put(a, { "a.blend": "two", "extra/x.png": "x" });
    await push(a);
    const wc = await open(a);
    expect(await wc.checkout(1)).toMatchObject({ version: 1, head: 2 });
    expect(await contents(a)).toEqual({ "a.blend": "one" });
    expect(await readdir(a)).not.toContain("extra");
    await wc.checkout("head"); // clean, so moving on needs no force
    expect(await contents(a)).toEqual({ "a.blend": "two", "extra/x.png": "x" });
    await put(a, { "a.blend": "unsaved" });
    await expect((await open(a)).checkout(1)).rejects.toMatchObject({ code: "local_changes", paths: ["a.blend"] });
    await (await open(a)).checkout(1, { force: true });
    expect((await push(a, { message: "Back" })).version?.number).toBe(3);
  });

  it("clones a public link without an account, and pushes only to a project of one's own", async () => {
    const { server, client, push } = setup();
    await push(await folder({ "a.glb": "1" }), { name: "show" });
    await client.publishProject("show");
    const anonymous = new RendaClient({ baseUrl: "https://api.test", fetch: server.fetch });
    const dir = join(await folder(), "copy");
    await WorkingCopy.clone(anonymous, "https://api.test/p/show-pub", dir);
    expect(await contents(dir)).toEqual({ "a.glb": "1" });
    await expect(push(dir)).rejects.toMatchObject({ code: "read_only" });
    expect((await push(dir, { name: "remix" })).project.slug).toBe("remix");
    await expect(WorkingCopy.clone(client, "https://elsewhere.test/p/x", undefined)).rejects.toMatchObject({ code: "wrong_server" });
    await expect(WorkingCopy.clone(client, "show", dir)).rejects.toMatchObject({ code: "not_empty" });
  });

  it("never writes outside the folder, whatever the server or the folder says", async () => {
    const { server, push, open, clone } = setup();
    const a = await folder({ "a.glb": "1", "tex/t.png": "t" });
    await push(a, { name: "evil" });
    const b = await clone("evil");
    const outside = await folder({ "t.png": "outside" });
    await rm(join(b, "tex"), { recursive: true });
    await symlink(outside, join(b, "tex"));
    await expect((await open(b)).checkout("head", { force: true })).rejects.toMatchObject({ code: "bad_path" });
    expect(await readFile(join(outside, "t.png"), "utf8")).toBe("outside");

    server.projects.get("evil")!.versions[0].files[0].path = "../escape.glb";
    await expect(clone("evil")).rejects.toMatchObject({ code: "bad_path" });
  });

  it("rejects a download that doesn't match its hash and leaves the folder alone", async () => {
    const { server, push, open, clone } = setup();
    const a = await folder({ "a.glb": "good" });
    await push(a, { name: "x" });
    const b = await clone("x");
    await put(a, { "a.glb": "newer" });
    await push(a);
    server.objects.set(server.projects.get("x")!.versions[1].files[0].sha256, new TextEncoder().encode("garbage"));
    await expect((await open(b)).pull()).rejects.toMatchObject({ code: "bad_download" });
    expect(await contents(b)).toEqual({ "a.glb": "good" });
  });
});

describe("project tools", () => {
  const text = (r: any) => r.content[0].text as string;

  it("push, status and pull work on folders", async () => {
    const { client, push, clone } = setup();
    const mcp = await connect(client);
    const dir = await folder({ "scene.blend": "1" });
    const r = await mcp.callTool({ name: "renda_push", arguments: { dir, name: "Agent Scene", message: "hi" } });
    expect(text(r)).toContain("/dashboard/projects/agent-scene");
    const other = await clone("agent-scene");
    await put(other, { "scene.blend": "2" });
    await push(other);
    const s = text(await mcp.callTool({ name: "renda_project_status", arguments: { dir } }));
    expect(s).toContain('"behind": true');
    await put(dir, { "scene.blend": "3" });
    const clash: any = await mcp.callTool({ name: "renda_pull", arguments: { dir } });
    expect(clash.isError).toBe(true);
    expect(text(clash)).toContain("scene.blend");
    expect(text(await mcp.callTool({ name: "renda_project_diff", arguments: { project: "agent-scene", from: 1 } }))).toContain("modified");
  });

  it("remote agents can write text files, and render a version", async () => {
    const { client, server } = setup();
    const mcp = await connect(client, "remote");
    await mcp.callTool({ name: "renda_write_project_files", arguments: { create: "Code", files: [{ path: "scene.js", text: "export default () => {}" }, { path: "a.txt", text: "x" }] } });
    await mcp.callTool({ name: "renda_write_project_files", arguments: { project: "code", files: [{ path: "a.txt", delete: true }, { path: "b.txt", text: "y" }] } });
    expect(server.projects.get("code")!.versions[1].files.map((f) => f.path)).toEqual(["scene.js", "b.txt"]);
    const r = await mcp.callTool({ name: "renda_render_project", arguments: { project: "code", package: { output: { format: "webp" } } } });
    expect(text(r)).toContain("job_9");
    expect(server.log).toContain("POST /projects/code/versions/head/render");
  });
});
