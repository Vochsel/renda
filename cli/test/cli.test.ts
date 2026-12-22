import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { run, type Deps } from "../src/cli.js";
import { parseArgs } from "../src/args.js";
import { removeTomlTable, stdioServer, type Sys } from "../src/agents.js";

type Route = (r: { method: string; url: string; body: any; headers: Record<string, string> }) => { status?: number; json?: unknown } | undefined;

function fakeFetch(route: Route) {
  const calls: { method: string; url: string; body: any; headers: Record<string, string> }[] = [];
  const f = (async (input: any, init: any = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    calls.push({ method, url, body, headers });
    const r = route({ method, url, body, headers });
    if (!r) return new Response(JSON.stringify({ error: { code: "not_found", message: `no route ${method} ${url}` } }), { status: 404 });
    return new Response(r.json === undefined ? "" : JSON.stringify(r.json), { status: r.status ?? 200 });
  }) as typeof fetch;
  return { fetch: f, calls };
}

async function setup(route: Route, opts: { creds?: object; sys?: Partial<Sys> } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "renda-cli-"));
  const home = join(dir, "home");
  await mkdir(home, { recursive: true });
  const credentialsFile = join(home, ".config", "renda", "credentials.json");
  if (opts.creds) {
    await mkdir(join(home, ".config", "renda"), { recursive: true });
    await writeFile(credentialsFile, JSON.stringify(opts.creds));
  }
  const out: string[] = [];
  const err: string[] = [];
  const ran: string[][] = [];
  const f = fakeFetch(route);
  const deps: Deps = {
    io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s), isTTY: false },
    env: { RENDA_API_URL: "https://api.test" },
    fetch: f.fetch,
    credentialsFile,
    pollMs: 1,
    sys: { home: () => home, cwd: () => dir, which: () => null, run: (c, a) => { ran.push([c, ...a]); return { status: 0, stdout: "", stderr: "" }; }, ...opts.sys },
  };
  const json = () => JSON.parse(out.join(""));
  return { deps, dir, home, credentialsFile, out, err, json, calls: f.calls, ran };
}

const TRIAL = { apiKey: "rnd_live_trialtrialtrialtrialtrial", claimUrl: "https://api.test/claim?token=abc", creditUsd: 0, freeSecondsLeft: 0, expiresAt: "2026-10-26T00:00:00Z" };
const job = (o: object = {}) => ({ id: "job_1", kind: "scene", status: "queued", progress: 0, billedSeconds: 0, costUsd: 0, cached: false, warnings: [], outputs: [], createdAt: "2026-10-19T00:00:00Z", ...o });

describe("args", () => {
  it("parses flags, aliases and --no-wait", () => {
    const p = parseArgs(["render", "a.glb", "--res", "640x480", "-o", "out", "--no-wait", "--json", "--agent", "cursor", "--agent", "codex"]);
    expect(p.positionals).toEqual(["render", "a.glb"]);
    expect(p.flags).toMatchObject({ res: "640x480", output: "out", wait: false, json: true, agent: "cursor,codex" });
  });
});

describe("exit codes + JSON contract", () => {
  it("usage error → 2", async () => {
    const t = await setup(() => undefined);
    expect(await run(["render"], t.deps)).toBe(2);
    expect(t.json()).toMatchObject({ status: "error", reason: "usage" });
  });

  it("402 → 4 with billing next step", async () => {
    const t = await setup(({ url }) => (url.endsWith("/me") ? { status: 402, json: { error: { code: "payment_required", message: "No credit left.", hint: "POST /api/v1/billing/checkout and send the url to the user." } } } : undefined), { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } });
    expect(await run(["whoami"], t.deps)).toBe(4);
    expect(t.json().next[0]).toContain("renda billing");
  });

  it("never prints API keys in output", async () => {
    const t = await setup(({ url }) => (url.endsWith("/auth/trial") ? { status: 201, json: TRIAL } : undefined));
    expect(await run(["trial"], t.deps)).toBe(0);
    expect(t.out.join("")).not.toContain(TRIAL.apiKey);
    expect(t.json().claimUrl).toBe(TRIAL.claimUrl);
    const saved = JSON.parse(await readFile(t.credentialsFile, "utf8"));
    expect(saved).toMatchObject({ apiKey: TRIAL.apiKey, claimUrl: TRIAL.claimUrl, apiUrl: "https://api.test" });
  });
});

describe("billing", () => {
  const KEY = { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" };

  it("whoami and balance show creditUsd and suggest renda billing at $0", async () => {
    const t = await setup(({ url }) => (url.endsWith("/me") ? { json: { user: null, org: { id: "o" }, balance: { creditUsd: 0, freeSecondsLeft: 0 }, billing: {} } } : undefined), { creds: KEY });
    expect(await run(["balance"], t.deps)).toBe(0);
    expect(t.json()).toMatchObject({ creditUsd: 0 });
    expect(t.json().next[0]).toContain("renda billing");
  });

  it("whoami with credit has no billing step; human output shows the balance", async () => {
    const t = await setup(({ url }) => (url.endsWith("/me") ? { json: { user: { id: "u", email: "a@b.co" }, org: { id: "o" }, balance: { creditUsd: 12.5, freeSecondsLeft: 0 }, billing: {} } } : undefined), { creds: KEY });
    t.deps.io.isTTY = true;
    expect(await run(["whoami"], t.deps)).toBe(0);
    expect(t.out.join("")).toContain("credit: $12.50");
    expect(t.out.join("")).not.toContain("renda billing");
  });

  it("billing --amount posts amountUsd to checkout and rejects out-of-range amounts", async () => {
    const t = await setup(({ url }) => (url.endsWith("/billing/checkout") ? { json: { url: "https://checkout.stripe.test/c" } } : undefined), { creds: KEY });
    expect(await run(["billing", "--amount", "50"], t.deps)).toBe(0);
    expect(t.json().url).toBe("https://checkout.stripe.test/c");
    expect(t.calls.at(-1)!.body).toEqual({ amountUsd: 50 });
    expect(await run(["billing", "--amount", "2"], t.deps)).toBe(2);
  });

  it("a render that starts a $0 trial exits 4 with both the billing step and the claim link", async () => {
    const t = await setup(({ method, url }) => {
      if (url.endsWith("/auth/trial")) return { status: 201, json: TRIAL };
      if (method === "POST" && url.endsWith("/jobs")) return { status: 402, json: { error: { code: "payment_required", message: "No credit left.", hint: "POST /api/v1/billing/checkout and send the url to the user." } } };
    });
    expect(await run(["render", "https://h.test/a.glb"], t.deps)).toBe(4);
    const next = t.json().next.join(" ");
    expect(next).toContain("renda billing");
    expect(next).toContain(TRIAL.claimUrl);
  });
});

describe("render", () => {
  it("auto-starts a trial, uploads the file, waits, downloads, and returns the claim link", async () => {
    let polls = 0;
    const t = await setup(({ method, url }) => {
      if (url.endsWith("/auth/trial")) return { status: 201, json: TRIAL };
      if (url.endsWith("/uploads")) return { json: { assetUri: `asset://${"a".repeat(64)}`, uploadUrl: "https://r2.test/put", exists: false } };
      if (url === "https://r2.test/put") return { json: {} };
      if (method === "POST" && url.endsWith("/jobs")) return { status: 201, json: job() };
      if (url.endsWith("/jobs/job_1")) return { json: job(++polls < 2 ? { status: "rendering", progress: 0.5 } : { status: "succeeded", progress: 1, outputs: [{ name: "frame_0001.png", url: "https://r2.test/o.png", contentType: "image/png", bytes: 3 }] }) };
      if (url === "https://r2.test/o.png") return { json: "png" };
    });
    await writeFile(join(t.dir, "model.glb"), "glTF....");
    const code = await run(["render", join(t.dir, "model.glb"), "--res", "640x480", "-o", join(t.dir, "out")], t.deps);
    expect(code).toBe(0);
    const res = t.json();
    expect(res.job.status).toBe("succeeded");
    expect(res.next.join(" ")).toContain(TRIAL.claimUrl);
    expect(existsSync(join(t.dir, "out", "frame_0001.png"))).toBe(true);
    const submitted = t.calls.find((c) => c.method === "POST" && c.url.endsWith("/jobs"))!;
    expect(submitted.headers.authorization).toBe(`Bearer ${TRIAL.apiKey}`);
    expect(submitted.body.package.render.resolution).toEqual([640, 480]);
    expect(submitted.body.package.assets.scene.uri).toBe(`asset://${"a".repeat(64)}`);
  });

  it("--fast submits priority rush", async () => {
    const route: Route = ({ method, url }) => {
      if (method === "POST" && url.endsWith("/jobs")) return { status: 201, json: job() };
      if (url.endsWith("/jobs/job_1")) return { json: job({ status: "succeeded", progress: 1 }) };
    };
    const t = await setup(route, { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } });
    expect(await run(["render", "https://example.com/a.glb", "--fast"], t.deps)).toBe(0);
    expect(t.calls.find((c) => c.method === "POST" && c.url.endsWith("/jobs"))!.body.priority).toBe("rush");
  });

  it("announces the job id + resume hint on stderr before waiting, then NDJSON progress with live cost", async () => {
    let polls = 0;
    const route: Route = ({ method, url }) => {
      if (method === "POST" && url.endsWith("/jobs")) {
        return { status: 201, json: job({ estimate: { hardware: "gpu-l4", estWallSeconds: [20, 60], estCostUsd: [0.003, 0.01] } }) };
      }
      if (url.endsWith("/jobs/job_1")) {
        polls++;
        return { json: job(polls < 3 ? { status: "rendering", progress: polls / 3, live: { costUsd: 0.002 * polls } } : { status: "succeeded", progress: 1 }) };
      }
    };
    const t = await setup(route, { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } });
    expect(await run(["bake", "https://example.com/a.glb", "-o", join(t.dir, "out")], t.deps)).toBe(0);
    expect(t.json().job.status).toBe("succeeded"); // stdout: still exactly one JSON document
    const events = t.err.join("").trim().split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    expect(events[0]).toMatchObject({ status: "submitted", id: "job_1", estimate: { estWallSeconds: [20, 60] } });
    expect(events[0].next[0]).toBe(`renda jobs job_1 --wait -o ${join(t.dir, "out")}`);
    const progress = events.filter((e) => e.status === "progress");
    expect(progress[0].liveCostUsd).toBe(0.002);
    expect(progress.at(-1).jobStatus).toBe("succeeded");
  });

  it("jobs <id> --wait resumes, downloads to -o, and fails with exit 1 on a failed job", async () => {
    let polls = 0;
    const out = { name: "baked.glb", url: "https://r2.test/b.glb", contentType: "model/gltf-binary", bytes: 4 };
    const t = await setup(({ url }) => {
      if (url.endsWith("/jobs/job_1")) return { json: job(++polls < 2 ? { status: "rendering" } : { status: "succeeded", progress: 1, outputs: [out] }) };
      if (url === out.url) return { json: "glb" };
    }, { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } });
    expect(await run(["jobs", "job_1", "--wait", "-o", join(t.dir, "res")], t.deps)).toBe(0);
    expect(existsSync(join(t.dir, "res", "baked.glb"))).toBe(true);
    const f = await setup(({ url }) => (url.endsWith("/jobs/job_2") ? { json: job({ id: "job_2", status: "failed", error: "boom" }) } : undefined),
      { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } });
    expect(await run(["jobs", "job_2", "--wait"], f.deps)).toBe(1);
    expect(f.json().reason).toBe("job_failed");
  });

  it("bake submits a glb package with the bake block (and --glb converts without baking)", async () => {
    const route: Route = ({ method, url }) => {
      if (method === "POST" && url.endsWith("/jobs")) return { status: 201, json: job() };
      if (url.endsWith("/jobs/job_1")) return { json: job({ status: "succeeded", progress: 1 }) };
    };
    const creds = { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } };
    let t = await setup(route, creds);
    expect(await run(["bake", "https://example.com/a.glb", "--mode", "ao", "--size", "1024", "--engine", "mitsuba"], t.deps)).toBe(0);
    let pkg = t.calls.find((c) => c.method === "POST" && c.url.endsWith("/jobs"))!.body.package;
    expect(pkg.output).toMatchObject({ format: "glb", bake: { mode: "ao", size: 1024 } });
    expect(pkg.render.engine).toBe("mitsuba");
    t = await setup(route, creds);
    expect(await run(["bake", "https://example.com/a.glb", "--glb"], t.deps)).toBe(0);
    pkg = t.calls.find((c) => c.method === "POST" && c.url.endsWith("/jobs"))!.body.package;
    expect(pkg.output.format).toBe("glb");
    expect(pkg.output.bake).toBeUndefined();
    t = await setup(route, creds);
    expect(await run(["bake", "https://example.com/a.glb", "--mode", "shiny"], t.deps)).toBe(2);
  });

  it("--texture (repeatable) adds texture overrides and uploads their files", async () => {
    let n = 0;
    const t = await setup(({ method, url, body }) => {
      if (url.endsWith("/uploads")) return { json: { assetUri: `asset://${String(++n).repeat(64).slice(0, 64)}`, exists: true } };
      if (method === "POST" && url.endsWith("/jobs")) return { status: 201, json: job() };
      if (url.endsWith("/jobs/job_1")) return { json: job({ status: "succeeded", progress: 1, outputs: [] }) };
    }, { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } });
    await writeFile(join(t.dir, "model.glb"), "glTF....");
    await writeFile(join(t.dir, "oak.jpg"), "JPEG");
    await writeFile(join(t.dir, "screen.mp4"), "MP4");
    const code = await run(["render", join(t.dir, "model.glb"),
      "--texture", `material=/wood,oak/i,scale=4:${join(t.dir, "oak.jpg")}`,
      "--texture", `object=Display,slot=emission:${join(t.dir, "screen.mp4")}`, "-o", join(t.dir, "out")], t.deps);
    expect(code).toBe(0);
    const pkg = t.calls.find((c) => c.method === "POST" && c.url.endsWith("/jobs"))!.body.package;
    expect(pkg.scene.textureOverrides).toHaveLength(2);
    expect(pkg.scene.textureOverrides[0]).toMatchObject({ match: { material: "/wood,oak/i" }, uv: { scale: 4 } });
    expect(pkg.scene.textureOverrides[1]).toMatchObject({ match: { object: "Display", slot: "emission" } });
    for (const t of pkg.scene.textureOverrides) expect(t.source).toMatch(/^asset:\/\//);
  });

  it("--ground adds a ground plane (shadow → shadowCatcher) and rejects unknown modes", async () => {
    const route: Route = ({ method, url }) => {
      if (method === "POST" && url.endsWith("/jobs")) return { status: 201, json: job() };
      if (url.endsWith("/jobs/job_1")) return { json: job({ status: "succeeded", progress: 1, outputs: [] }) };
    };
    const creds = { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } };
    let t = await setup(route, creds);
    expect(await run(["render", "https://example.com/a.glb", "--ground", "shadow"], t.deps)).toBe(0);
    const pkg = t.calls.find((c) => c.method === "POST" && c.url.endsWith("/jobs"))!.body.package;
    expect(pkg.scene.ground).toEqual({ mode: "shadowCatcher" });
    t = await setup(route, creds);
    expect(await run(["render", "https://example.com/a.glb", "--ground", "glass"], t.deps)).toBe(2);
  });

  it("--max-minutes refuses over-budget jobs before submitting", async () => {
    const t = await setup(({ method, url }) => {
      if (url.endsWith("/estimate")) return { json: { engine: "blender-cycles", hardware: "gpu-l4", estSeconds: [300, 900], estCostUsd: [0.2, 0.5] } };
      if (method === "POST" && url.endsWith("/jobs")) throw new Error("should not submit");
    }, { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } });
    const code = await run(["render", "https://example.com/a.glb", "--max-minutes", "5"], t.deps);
    expect(code).toBe(1);
    expect(t.json().reason).toBe("over_budget");
  });

  it("splat: submits a splat bake with preset, file type and view engine", async () => {
    const t = await setup(({ method, url }) => {
      if (method === "POST" && url.endsWith("/jobs")) return { status: 201, json: job({ status: "queued" }) };
    }, { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } });
    const code = await run(["splat", "https://example.com/chair.glb", "--preset", "high", "--format", "spz", "--engine", "blender-eevee",
      "--views", "120", "--dataset", "--init", "lit", "--no-wait"], t.deps);
    expect(code).toBe(0);
    const submitted = t.calls.find((c) => c.method === "POST" && c.url.endsWith("/jobs"))!;
    expect(submitted.body.package.output).toEqual({ format: "splat", splatFormat: "spz",
      splatBake: { preset: "high", views: 120, engine: "blender-eevee", dataset: true, init: "lit" } });
    expect(submitted.body.package.render?.engine).toBeUndefined();
  });

  it("splat: rejects unknown splat file types", async () => {
    const t = await setup(() => undefined, { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } });
    expect(await run(["splat", "a.glb", "--format", "glb"], t.deps)).toBe(2);
  });

  it("--local without uvx explains how to install uv", async () => {
    const t = await setup(() => undefined);
    expect(await run(["render", "a.glb", "--local"], t.deps)).toBe(1);
    expect(t.json()).toMatchObject({ reason: "uv_missing" });
    expect(t.json().hint).toContain("astral.sh/uv");
  });
});

describe("init + mcp add", () => {
  it("non-interactive init: trial, MCP for cursor + codex, bundled skills for codex", async () => {
    const t = await setup(({ url }) => (url.endsWith("/auth/trial") ? { status: 201, json: TRIAL } : undefined));
    const code = await run(["init", "--agent", "cursor,codex", "--yes"], t.deps);
    expect(code).toBe(0);
    const cursor = JSON.parse(await readFile(join(t.home, ".cursor", "mcp.json"), "utf8"));
    expect(cursor.mcpServers.renda).toEqual({ command: "npx", args: ["-y", "@rendahq/mcp"] });
    const toml = await readFile(join(t.home, ".codex", "config.toml"), "utf8");
    expect(toml).toContain("[mcp_servers.renda]");
    expect(await readFile(join(t.dir, "AGENTS.md"), "utf8")).toContain("<!-- renda -->");
    expect(t.json().claimUrl).toBe(TRIAL.claimUrl);
  });

  it("claude-code uses `claude mcp add` when the binary exists", async () => {
    const t = await setup(() => undefined, { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" }, sys: { which: (c) => (c === "claude" ? "/usr/bin/claude" : null) } });
    expect(await run(["mcp", "add", "--agent", "claude-code"], t.deps)).toBe(0);
    expect(t.ran.some((r) => r.join(" ") === "claude mcp add --scope user renda -- npx -y @rendahq/mcp")).toBe(true);
  });

  it("a build from a git clone runs its own MCP server; an npm copy goes through npx", async () => {
    const dir = await mkdtemp(join(tmpdir(), "renda-stdio-"));
    const at = async (...parts: string[]) => {
      const dist = join(dir, ...parts, "dist");
      await mkdir(dist, { recursive: true });
      await writeFile(join(dist, "bin.js"), "");
      return { url: pathToFileURL(join(dist, "agents.js")).href, bin: join(dist, "bin.js") };
    };
    const clone = await at("renda src", "cli");
    expect(stdioServer(clone.url)).toEqual({ command: "node", args: [clone.bin, "mcp"] });
    const npm = await at("node_modules", "@rendahq", "cli");
    expect(stdioServer(npm.url)).toEqual({ command: "npx", args: ["-y", "@rendahq/mcp"] });
  });

  it("mcp remove strips the codex table", () => {
    const toml = `[a]\nx = 1\n\n[mcp_servers.renda]\ncommand = "npx"\n\n[b]\ny = 2\n`;
    expect(removeTomlTable(toml, "mcp_servers.renda")).toBe(`[a]\nx = 1\n\n[b]\ny = 2\n`);
  });
});

describe("signup / verify", () => {
  it("remembers the email between signup and verify and clears a pending claim", async () => {
    const t = await setup(({ url, body }) => {
      if (url.endsWith("/auth/magic/start")) return { json: { ok: true } };
      if (url.endsWith("/auth/magic/verify") && body.email === "a@b.co" && body.code === "123456") return { json: { apiKey: "rnd_live_verifiedverifiedverified", user: { id: "u", email: "a@b.co" }, org: { id: "o" } } };
    }, { creds: { claimUrl: "https://old" } });
    expect(await run(["signup", "a@b.co"], t.deps)).toBe(0);
    t.out.length = 0;
    expect(await run(["verify", "123456"], t.deps)).toBe(0);
    const saved = JSON.parse(await readFile(t.credentialsFile, "utf8"));
    expect(saved.apiKey).toBe("rnd_live_verifiedverifiedverified");
    expect(saved.claimUrl).toBeUndefined();
  });
});

describe("layers + CAD", () => {
  it("flatten shows provenance; render submits the flat package with every layer's files uploaded", async () => {
    const t = await setup(({ method, url, body }) => {
      if (url.endsWith("/uploads")) return { json: { assetUri: `asset://${body.sha256}`, exists: true } };
      if (method === "POST" && url.endsWith("/jobs")) return { json: { id: "job_1", status: "queued", progress: 0, outputs: [], warnings: [] } };
    }, { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } });
    await mkdir(join(t.dir, "layers"));
    await writeFile(join(t.dir, "layers", "studio.renda.json"), JSON.stringify({ assets: { sky: { uri: "./sky.hdr" } }, environment: { hdri: "sky" }, render: { quality: "final" } }));
    await writeFile(join(t.dir, "layers", "sky.hdr"), "#?RADIANCE");
    await writeFile(join(t.dir, "part.stp"), "ISO-10303-21;");
    const shot = join(t.dir, "shot.renda.json");
    await writeFile(shot, JSON.stringify({ extends: "./layers/studio.renda.json", scene: { root: "./part.stp" } }));
    expect(await run(["flatten", shot, "--provenance"], t.deps)).toBe(0);
    const flat = t.json();
    expect(flat.provenance["render.quality"]).toBe(join(t.dir, "layers", "studio.renda.json"));
    expect(flat.package.assets.sky.uri).toBe(join(t.dir, "layers", "sky.hdr"));
    t.out.length = 0;
    expect(await run(["render", shot, "--no-wait"], t.deps)).toBe(0);
    const sent = t.calls.find((c) => c.method === "POST" && c.url.endsWith("/jobs"))!.body.package;
    expect(sent.extends).toBeUndefined();
    expect(sent.scene.root).toMatch(/^asset:\/\/[0-9a-f]{64}$/);
    expect(t.calls.filter((c) => c.url.endsWith("/uploads")).map((c) => c.body.filename).sort()).toEqual(["part.stp", "sky.hdr"]);
  });

  it("layer errors name the layer and field", async () => {
    const t = await setup(() => undefined);
    const shot = join(t.dir, "shot.renda.json");
    await writeFile(shot, JSON.stringify({ extends: ["./missing.renda.json"], scene: { root: "./a.stl" } }));
    expect(await run(["validate", shot], t.deps)).toBe(1);
    const e = t.json();
    expect(e.reason).toBe("layer_fetch");
    expect(e.field).toBe("extends[0]");
    expect(e.layer).toBe(shot);
  });
});

describe("video (HyperFrames)", () => {
  const sha = (n: number) => String(n).repeat(64).slice(0, 64);
  const creds = { creds: { apiKey: "rnd_live_xxxxxxxxxxxxxxxxxxxxxxxx" } };
  const clipOut = { name: "tt.mp4", url: "https://r2.test/outputs/job_tt/tt.mp4?sig=1", contentType: "video/mp4", bytes: 9 };

  async function project(dir: string) {
    await mkdir(join(dir, "card"), { recursive: true });
    await writeFile(join(dir, "card", "index.html"), "<html></html>");
  }

  it("--var: text passes through, local media uploads, job:<id> becomes that job's clip; quality aliases", async () => {
    let uploads = 0;
    const t = await setup(({ method, url, body }) => {
      if (url.endsWith("/uploads")) return { json: { assetUri: `asset://${sha(++uploads)}`, exists: true, filename: body.filename } };
      if (url.endsWith("/jobs/job_tt")) return { json: job({ id: "job_tt", status: "succeeded", outputs: [clipOut] }) };
      if (method === "POST" && url.endsWith("/jobs")) return { status: 201, json: job({ id: "job_hf", kind: "hyperframes" }) };
      if (url.endsWith("/jobs/job_hf")) return { json: job({ id: "job_hf", kind: "hyperframes", status: "succeeded", outputs: [] }) };
    }, creds);
    await project(t.dir);
    await writeFile(join(t.dir, "logo.png"), "\x89PNG");
    const code = await run(["video", join(t.dir, "card"), "--var", "title=Hello, world", "--var", "logo=logo.png",
      "--var", "clipUrl=job:job_tt", "--vars", '{"accent":"#f97316"}', "--quality", "final", "--fps", "24"], t.deps);
    expect(code).toBe(0);
    const post = t.calls.find((c) => c.method === "POST" && c.url.endsWith("/jobs"))!;
    expect(post.body.kind).toBe("hyperframes");
    expect(post.body.package).toMatchObject({ quality: "delivery", fps: 24 });
    expect(post.body.package.variables).toEqual({ accent: "#f97316", title: "Hello, world", logo: `asset://${sha(2)}`, clipUrl: clipOut.url });
  });

  it("a local 3D file variable renders a turntable first and drops its mp4 into the composition", async () => {
    const posts: any[] = [];
    const t = await setup(({ method, url, body }) => {
      if (url.endsWith("/uploads")) return { json: { assetUri: `asset://${sha(posts.length + 1)}`, exists: true } };
      if (method === "POST" && url.endsWith("/jobs")) {
        posts.push(body);
        return { status: 201, json: job({ id: body.kind === "hyperframes" ? "job_hf" : "job_tt" }) };
      }
      if (url.endsWith("/jobs/job_tt")) return { json: job({ id: "job_tt", status: "succeeded", outputs: [clipOut] }) };
      if (url.endsWith("/jobs/job_hf")) return { json: job({ id: "job_hf", status: "succeeded", outputs: [] }) };
    }, creds);
    await project(t.dir);
    await writeFile(join(t.dir, "robot.glb"), "glTF....");
    expect(await run(["video", join(t.dir, "card"), "--var", "clipUrl=robot.glb"], t.deps)).toBe(0);
    expect(posts.map((p) => p.kind ?? "scene")).toEqual(["scene", "hyperframes"]);
    expect(posts[0].package).toMatchObject({ output: { format: "mp4" }, animation: { turntable: { revolutions: 1 } } });
    expect(posts[1].package.variables.clipUrl).toBe(clipOut.url);
  });

  it("rejects malformed --var and unknown quality as usage errors", async () => {
    const t = await setup(() => undefined, creds);
    await project(t.dir);
    expect(await run(["video", join(t.dir, "card"), "--var", "novalue"], t.deps)).toBe(2);
    expect(await run(["video", join(t.dir, "card"), "--quality", "ultra"], t.deps)).toBe(2);
  });
});
