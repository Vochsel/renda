# Renda

[![CI](https://github.com/vochsel/renda/actions/workflows/ci.yml/badge.svg)](https://github.com/vochsel/renda/actions/workflows/ci.yml)

**Open-source rendering for 3D files and scenes, built for agents. You run it yourself.**

Hand Renda a `.blend`, `.usdz`, `.glb`, `.gltf`, `.fbx`, `.obj`, `.stl`, `.ply`, `.dae`, `.3mf`, `.abc`,
a CAD part (`.step`, `.iges`), a three.js JSON scene or a Gaussian splat capture (`.ply`, `.splat`,
`.spz`) and get back a still, a turntable, a video, or the scene baked into a Gaussian splat. It runs on
your machine, or on GPUs in your own [Modal](https://modal.com) account.

> **No hosted service right now.** renda.vochsel.com, the `@rendahq/cli` / `@rendahq/mcp` npm packages and
> `uvx renda` are not available. Install from this repo as below (no npx needed). The Node CLI, MCP server and `web/` app
> are the hosted service's client and dashboard: they need a running `web/` deployment, so most people
> want the Python CLI in `core/`.

## Quick start

You need [uv](https://docs.astral.sh/uv/) and git.

```bash
curl -fsSL https://raw.githubusercontent.com/Vochsel/renda/main/install.sh | sh -s -- --python
renda splat model.glb --preset fast      # mesh → Gaussian splat on your CPU, in seconds
```

That gives you a global `renda` command (the Python CLI in `core/`). See [Install](#install) for a plain git
install, the Node CLI, updating and removing. `--preset fast` places Gaussians on the mesh surface with its texture colours: no
lighting, but it runs anywhere.

`standard` and `high` render training views with a real engine and refine with
[gsplat](https://github.com/nerfstudio-project/gsplat), which needs an NVIDIA GPU with CUDA, plus Blender.
On a Linux box with both, `renda splat model.glb` just works. Everywhere else, add `--modal`:

### On GPUs in your own Modal account

```bash
uv run --project ~/.local/share/renda/worker modal setup    # once: log in to your Modal account (or your own clone's worker/)
renda splat model.glb --modal                # standard bake on an L4, outputs land in ./renders
renda splat model.glb --modal --preset high  # 200 views on an L40S
renda render scene.blend --modal --res 1920x1080
```

`--modal` runs the same command in a GPU container on your own [Modal](https://modal.com) account
(Blender, Mitsuba, CUDA and gsplat preinstalled; see [`worker/selfhost.py`](worker/selfhost.py)) and copies the
results back. The model's whole folder is uploaded, so a `.gltf` with its `.bin` and textures works. The
first run builds the GPU image (gsplat compiles from source, 10–20 minutes). After that, a standard splat
bake of a typical object takes about five minutes on an L4: a few cents at Modal's list prices, paid to
Modal directly. It prints the wall time, GPU seconds and an approximate cost.

### Install

There are two CLIs, and both install a command called `renda`:

| | Python CLI (`core/`) | Node CLI (`cli/`) |
|---|---|---|
| For | rendering on your machine or your own Modal account | a Renda server: `push`, `clone`, cloud renders, MCP |
| Needs | git, [uv](https://docs.astral.sh/uv/) | git, Node 20+ |
| Script | `curl -fsSL https://raw.githubusercontent.com/Vochsel/renda/main/install.sh \| sh -s -- --python` | `curl -fsSL https://raw.githubusercontent.com/Vochsel/renda/main/install.sh \| sh` |

[`install.sh`](install.sh) clones the repo to `~/.local/share/renda` and puts `renda` in `~/.local/bin`, without sudo.
Run it again to update. Add `-s -- --ref <branch|tag|commit>` after `sh` for another version, or `-s -- --uninstall`
to remove it.

With git instead of the script (this also works on Windows):

```bash
git clone https://github.com/Vochsel/renda.git

# Python CLI. -e keeps it pointing at the clone, so `git pull` updates it.
uv tool install -e ./renda/core

# Node CLI. After a `git pull`, repeat the two pnpm commands.
npm install -g pnpm
cd renda
pnpm install --filter "@rendahq/cli..."
pnpm --filter "@rendahq/cli..." build
npm install -g ./cli
```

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
- **A remote for scene files.** With `web/` deployed, `renda push` stores a folder of `.blend`, USD, glTF or
  three.js files with every version kept, and gives you a link where the scene opens in the browser: `.blend`
  files are read directly, no Blender or conversion involved. Also through MCP. See
  [ARCHITECTURE.md §3b](ARCHITECTURE.md#3b-hosted-projects).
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
