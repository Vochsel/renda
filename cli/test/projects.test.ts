import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeProjectServer } from "../../mcp/test/fake-projects.js";
import { run, type Deps } from "../src/cli.js";

async function setup() {
  const home = await mkdtemp(join(tmpdir(), "renda-cli-"));
  const server = fakeProjectServer();
  let cwd = join(home, "scene");
  await mkdir(cwd);
  const err: string[] = [];
  /** Run a command as an agent would (JSON on stdout). */
  const renda = async (line: string[], extra: Partial<Deps> = {}) => {
    const out: string[] = [];
    const code = await run(line, {
      io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s), isTTY: false }, env: { RENDA_API_URL: "https://api.test", RENDA_API_KEY: "k" }, fetch: server.fetch,
      credentialsFile: join(home, "credentials.json"), pollMs: 5, sys: { home: () => home, cwd: () => cwd, which: () => null, run: () => ({ status: 0, stdout: "", stderr: "" }) }, ...extra,
    } as Deps);
    return { code, json: out.length ? JSON.parse(out.join("")) : null };
  };
  return { renda, server, err, dir: () => cwd, cd: (d: string) => { cwd = d; }, home };
}

describe("project commands", () => {
  it("push, log, diff, clone, pull, checkout and publish from a folder", async () => {
    const { renda, dir, cd, home } = await setup();
    await writeFile(join(dir(), "scene.blend"), "one");
    expect((await renda(["status"])).json).toMatchObject({ status: "error", reason: "not_a_project" });
    expect((await renda(["push", "-m", "First look"])).json).toMatchObject({ project: { slug: "scene" }, version: { number: 1, message: "First look" } });
    const first = dir();
    cd(home);
    expect((await renda(["clone", "https://api.test/dashboard/projects/scene", "copy"])).json).toMatchObject({ project: "scene", version: 1 });

    cd(first);
    await writeFile(join(first, "scene.blend"), "two");
    expect((await renda(["diff"])).json.changes).toMatchObject([{ path: "scene.blend", type: "modified" }]);
    await renda(["push"]);
    expect((await renda(["log"])).json.versions.map((v: { number: number }) => v.number)).toEqual([2, 1]);
    expect((await renda(["diff", "1", "2"])).json.changes).toHaveLength(1);

    cd(join(home, "copy"));
    expect((await renda(["status"])).json).toMatchObject({ behind: true, next: ["renda pull"] });
    expect((await renda(["pull"])).json.version).toBe(2);
    expect((await renda(["checkout", "1"])).json).toMatchObject({ version: 1, head: 2 });
    expect(await readFile(join(home, "copy", "scene.blend"), "utf8")).toBe("one");
    expect((await renda(["checkout", "soon"])).code).toBe(2);

    expect((await renda(["publish"])).json.project.published.url).toBe("https://api.test/p/scene-pub");
    cd(home);
    expect((await renda(["clone", "https://api.test/p/scene-pub", "public"], { env: { RENDA_API_URL: "https://api.test" } })).code).toBe(0);
  });

  it("deletes only when confirmed", async () => {
    const { renda, server, dir } = await setup();
    await writeFile(join(dir(), "a.glb"), "1");
    await renda(["push"]);
    expect((await renda(["projects", "delete", "scene"])).json.reason).toBe("not_confirmed");
    expect(server.projects.size).toBe(1);
    expect((await renda(["projects", "delete", "scene", "--yes"])).json.deleted).toBe(true);
    expect((await renda(["projects"])).json.projects).toEqual([]);
  });

  it("renders the pushed version when no file is given, with the usual flags", async () => {
    const { renda, dir } = await setup();
    await writeFile(join(dir(), "a.glb"), "1");
    await renda(["push"]);
    const { json } = await renda(["render", "--res", "640x480", "--quality", "draft", "--format", "webp", "--no-wait"]);
    expect(json.job.sent.package).toMatchObject({ render: { resolution: [640, 480], quality: "draft" }, output: { format: "webp" } });
    expect(JSON.stringify(json.job.sent.package)).not.toContain("project-scene");
  });

  it("--watch pushes each save once it has settled", async () => {
    const { renda, server, dir, err } = await setup();
    await writeFile(join(dir(), "a.blend"), "1");
    const stop = new AbortController();
    const watching = renda(["push", "--watch"], { signal: stop.signal });
    const until = async (n: number) => { for (let i = 0; i < 400 && (server.projects.get("scene")?.versions.length ?? 0) < n; i++) await new Promise((r) => setTimeout(r, 10)); };
    await until(1);
    await new Promise((r) => setTimeout(r, 50));
    await writeFile(join(dir(), "a.blend"), "22");
    await until(2);
    await new Promise((r) => setTimeout(r, 80));
    stop.abort();
    await watching;
    expect(server.projects.get("scene")!.versions).toHaveLength(2);
    expect(err.join("")).toContain('"status":"pushed"');
  });
});
