# Renda

[![CI](https://github.com/vochsel/renda/actions/workflows/ci.yml/badge.svg)](https://github.com/vochsel/renda/actions/workflows/ci.yml)

**Open-source rendering for 3D files and scenes, built for agents. You run it yourself.**

Hand Renda a `.blend`, `.usdz`, `.glb`, `.gltf`, `.fbx`, `.obj`, `.stl`, `.ply`, `.dae`, `.3mf`, `.abc`,
a CAD part (`.step`, `.iges`), a three.js JSON scene or a Gaussian splat capture (`.ply`, `.splat`,
`.spz`) and get back a still, a turntable, a video, or the scene baked into a Gaussian splat. It runs on
your machine, or on GPUs in your own [Modal](https://modal.com) account.

> **No hosted service right now.** renda.vochsel.com, the `@rendahq/cli` / `@rendahq/mcp` npm packages and
> `uvx renda` are not available. Install from this repo as below. The Node CLI, MCP server and `web/` app
> are the hosted service's client and dashboard: they need a running `web/` deployment, so most people
> want the Python CLI in `core/`.

## Quick start

You need [uv](https://docs.astral.sh/uv/) and git.

```bash
git clone https://github.com/Vochsel/renda.git
cd renda/core
uv run renda --help                                # first run installs the Python package
uv run renda splat ~/models/chair.glb --preset fast  # mesh → Gaussian splat on your CPU, seconds
uv run renda render ~/models/chair.glb             # a still (Mitsuba/three.js locally; Blender if installed)
```

`--preset fast` places Gaussians on the mesh surface with its texture colours: no lighting, but it runs
anywhere in a few seconds. `standard` and `high` render training views with a real engine and refine
with [gsplat](https://github.com/nerfstudio-project/gsplat), which needs an NVIDIA GPU with CUDA and
Blender. On a Linux box with both, `uv run renda splat model.glb` just works.

### On GPUs in your own Modal account

No CUDA machine? `worker/selfhost.py` runs the same CLI in a GPU container on your own
[Modal](https://modal.com) account (Blender, Mitsuba, CUDA and gsplat preinstalled), and copies the
results back:

```bash
cd renda/worker
uv run modal setup                                 # once: log in to your Modal account
uv run modal run selfhost.py --input ~/models/chair.glb                    # standard bake, L4
uv run modal run selfhost.py --input ~/models/car/scene.gltf --preset high --gpu L40S
uv run modal run selfhost.py --input scene.blend --command render --args "--res 1920x1080"
```

The input's whole folder is uploaded, so a `.gltf` with its `.bin` and textures works. The first run
builds the GPU image (gsplat compiles from source, 10–20 minutes); after that a standard splat bake of a
typical object takes a few minutes on an L4, which is well under a dollar at Modal's list prices. It
prints the wall time, GPU seconds and an approximate cost. You pay Modal directly.

### Agents

The skills in [`skills/`](skills/) teach an agent the package format and the CLI:

```bash
npx skills add vochsel/renda        # skills.sh, straight from this repo
```

Or paste this into your agent and it'll set itself up from the repo:

```
set up renda — https://github.com/Vochsel/renda/blob/main/llms.txt
```

## Why

- **One input, many engines.** Blender (Cycles / Eevee / Workbench), Mitsuba 3, three.js and
  gsplat behind one CLI. Gaussian splats render in all of them (natively in three.js and gsplat,
  depth-composited over Blender and Mitsuba renders). A lightweight scene IR (Hydra-lite) means a `.blend` can be rendered in
  Mitsuba, or a three.js scene in Cycles.
- **Bake any scene into a Gaussian splat.** `renda splat model.glb` turns meshes (with their lighting)
  into `.ply`/`.spz`/`.splat`: mesh-initialised Gaussians, auto-fitted views rendered in parallel, an exact
  COLMAP model, and gsplat refinement. A few minutes on one GPU for a typical object.
- **A tiny typed package format** (`*.renda.json`) for what scene files can't say: resolution,
  camera, HDRI, lights, material overrides, frame range, output format. See [`spec/`](spec/).
- **Cheap to run.** Automatic CPU vs GPU selection, result + asset caching,
  chunked fan-out, denoising so fewer samples are needed. See [ARCHITECTURE.md §5](ARCHITECTURE.md#5-cost-optimisation-the-workers-job).
- **Agent-first.** Everything works from a terminal, output is JSON when piped, and every error tells
  an agent what to do next.
- **Video.** Turntables and animations encode to MP4/WebM/GIF/ProRes; HyperFrames HTML
  compositions render on the same infrastructure.

## Repo

| Dir | |
|---|---|
| [`spec/`](spec/) | `@rendahq/spec`: package format (Zod + JSON Schema) |
| [`core/`](core/) | `renda` Python package + CLI: IR, loaders, engine adapters, cloud client |
| [`worker/`](worker/) | Modal app that renders jobs for `web/`, plus `selfhost.py` for running on your own Modal account |
| [`web/`](web/) | Next.js dashboard, REST API, remote MCP (WorkOS, Stripe, Postgres, R2): the hosted service, not running right now |
| [`mcp/`](mcp/) | `@rendahq/mcp` stdio MCP server (+ hosted entry for the remote MCP) |
| [`cli/`](cli/) | `@rendahq/cli` Node CLI for the hosted API (not published to npm right now) |
| [`skills/`](skills/) | Agent skills + Claude Code plugin |

Read [ARCHITECTURE.md](ARCHITECTURE.md) for how it fits together.

## Telemetry

The CLIs, MCP server and local rendering send no telemetry. They identify themselves to the hosted API with a
User-Agent (`renda-cli/…`, `renda-mcp/…`, `renda-py/…`) and nothing else. The `web/` app, when deployed, uses
PostHog for usage analytics and error tracking: page views, job lifecycle events (format, engine, hardware,
duration, cost), stack traces and the error messages of failed jobs. Package contents and render outputs are never sent. Self-hosted
deployments send nothing unless you set `NEXT_PUBLIC_POSTHOG_KEY`.

## License

Renda is open source under two licenses:

| Part | License |
|---|---|
| `spec/`, `core/`, `cli/`, `mcp/`, `skills/`, `testdata/` — the format, CLI, engines, MCP server, skills | [Apache-2.0](LICENSE) |
| `web/`, `worker/` — the hosted service (API, dashboard, Modal worker) | [AGPL-3.0-only](web/LICENSE) |

Use the CLI, engines, MCP server and package format anywhere, including in closed-source products.
If you run a modified copy of the hosted service for others, the AGPL requires you to publish your changes.
