---
name: renda
description: Render 3D files and scenes in the cloud with Renda: .blend, USD/USDZ, glTF/GLB, three.js JSON, FBX, OBJ, STL, PLY, DAE, 3MF, Alembic, CAD STEP/IGES (.step/.stp/.iges/.igs), and Gaussian splats (.ply/.splat/.spz captures, alone or mixed with meshes). Produces images (png/jpg/webp/exr), video (mp4/webm/gif/mov), a GLB with lighting baked into its textures, or a Gaussian splat baked from meshes, with Blender Cycles/Eevee, Mitsuba, three.js, or gsplat. Use this skill whenever the user wants to render, preview, visualise, thumbnail, screenshot or "see" a 3D model or scene, make product shots or turntables, bake lighting / lightmaps / ambient occlusion into a model, turn a mesh scene into a Gaussian splat (or a COLMAP dataset), convert a scene to GLB, batch-render assets, or mentions Renda, even if they don't say "render" (e.g. "what does this .glb look like?", "make a hero image of my STL", "render this STEP part").
---

# Renda: cloud rendering for agents

Renda takes a scene file or a **Renda package** (`*.renda.json`, typed render settings) and
returns images or video. It runs on cloud CPUs/GPUs and bills per second of render time,
so the habits below matter: they save the user money.

Related skills: `renda-onboarding` (no account / no key yet), `renda-package` (writing
packages), `renda-video` (turntables, animation, HyperFrames), `renda-projects` (hosting scene files
with versions, git-style), `renda-cost` (pricing).

## Pick an interface

> **Self-hosting for now.** There is no hosted service at the moment: renda.vochsel.com, the
> `@rendahq/*` npm packages and `uvx renda` are unavailable, so the MCP tools, trials and credit
> below won't work. Install from GitHub and run the Python CLI yourself, locally or on the user's own
> Modal account: follow https://github.com/Vochsel/renda/blob/main/llms.txt
> (`git clone https://github.com/Vochsel/renda.git && cd renda/core && uv run renda --help`).

1. **MCP tools** (`renda_*`), if they're in your tool list. Best choice: auto-uploads
   local files, waits with progress, returns an inline preview image you can look at.
2. **`renda` CLI**, if you have a shell but no MCP: install it from GitHub
   (`git clone https://github.com/Vochsel/renda.git && uv tool install -e ./renda/core`); it renders locally, or on the user's own Modal GPUs with `--modal`. Output is JSON when
   piped, with `next[]` hints; exit codes 0 ok, 1 error, 2 usage, 3 needs auth, 4 needs payment.
   Typical: `renda render scene.blend --quality draft`, `renda estimate scene.blend`, `renda jobs <id>`.
3. **REST API** (`https://renda.vochsel.com/api/v1`, `Authorization: Bearer rnd_live_…`) for
   code integrations. Every error has `{error:{code,message,hint}}`; follow the `hint`.

No key? Use `renda-onboarding` first (fastest: a trial). Never ask the user to paste a key
you could get through a trial or signup. Cloud renders are paid from prepaid credit (no free
render time), so a new workspace needs the human to buy credit before its first render.

## Workflow: draft, check, then final

1. **Draft first.** `renda_render {file: "./model.glb"}` defaults to `quality: "draft"`
   and an auto camera with studio lighting. Drafts cost cents and return in seconds.
2. **Look at the result.** The preview image is inline; check framing, orientation
   (wrong up-axis is the most common problem), scale, lighting and materials.
3. **Fix with a package**, not by re-rendering blindly. `renda_init_package` gives a
   starter; edit `camera`, `scene.upAxis`, `environment`, `scene.materialOverrides`
   (see `renda-package`). Validate with `renda_validate_package` (free, local).
4. **Estimate before expensive renders.** For `final`, high resolution, or any video, call
   `renda_estimate` and tell the user the range before submitting if it's more than about $1.
5. **Render final** and `renda_download` the outputs (URLs are presigned and expire).

Skip the draft only when the user already has a tuned package or explicitly wants final.

## Reading results

A job returns `status`, `outputs[]` (`name`, `url`, `contentType`, `bytes`), `billedSeconds`,
`costUsd`, `cached` and `warnings[]`.

- **Always read `warnings`.** They report features the engine couldn't honour (e.g. Mitsuba
  ignoring a pass, an FBX material approximated). Pass relevant ones on to the user.
- `cached: true` means an identical render already existed. It cost $0.
- `failed`: read `error`, fix the package, resubmit. Don't retry an identical package
  unless the error looks transient (network, timeout).
- Still running after the wait window: `renda_get_job {id, wait: true}`.

### Long jobs from a shell with a command timeout

Bakes, splats and long videos can take minutes. Two safe patterns with the CLI:

- **Submit, then reattach:** `renda splat model.glb --no-wait --json` returns the job at once
  (`id` + `next`), then `renda jobs <id> --wait -o renders --json` waits and downloads. Run the
  second command again if it times out; it never resubmits.
- **Wait in one go:** without `--no-wait`, the CLI prints the job id and resume command on stderr
  within a second of submitting (NDJSON in `--json` mode: `{"status":"submitted","id":…,"next":[…]}`,
  then `{"status":"progress",…,"liveCostUsd":…}` lines), while stdout stays one final JSON result.
  If your command gets killed, run the `next` command instead of rendering again.

## Engine choice (short version)

Leave `render.engine: "auto"` unless there's a reason. Auto uses Blender for `.blend` and
picks a cheap engine for drafts. Override it when:
- **photoreal / final product shots** → `blender-cycles` (or `mitsuba` for spectral or physically exact work)
- **fast stylised or video previews** → `blender-eevee`
- **clay / geometry checks** → `blender-workbench` (cheapest, CPU)
- **three.js JSON scenes, or matching a web viewer** → `threejs`
- **Gaussian splat captures** → leave `auto` (picks `gsplat`, the cheapest); for a mesh inside a
  capture use `scene.include` and `threejs` (draft) or `blender-cycles` (final; splats composited by depth)

The full matrix is in `renda-package`.

## Baking lighting into a GLB

When the user wants a model that *looks lit* in a web viewer, game engine or AR without real-time
lights (or wants lightmaps / AO), bake instead of render:

```bash
renda bake model.blend                      # unlit: full lighting baked into the colour (default)
renda bake model.glb --mode ao --size 1024  # AO texture, PBR materials kept
renda bake model.glb --mode lightmap        # lighting-only texture on TEXCOORD_1 (extras.renda.lightmap)
renda bake scene.json --engine threejs      # cheapest (CPU, no bounce light)
renda bake robot.fbx --glb                  # plain conversion to GLB
```

MCP: `renda_bake` (same inputs as `renda_render`, plus `mode`, `size`, `engine`, `plain`). The
lighting comes from the package's `environment` + `lights`, so set those like a render. Default
engine is `blender-cycles` (GPU, global illumination + glossy); `mitsuba` is similar; `threejs` is
cheapest but direct light only. Splats can't be baked. Output is one `.glb` in `outputs`.

## Baking a scene into a Gaussian splat

`renda splat model.glb` (CLI) or the `renda_bake_splat` tool turns meshes into a splat file:
- `--preset fast`: direct mesh → Gaussians in seconds, albedo only (no lighting). Good for a quick
  splat of a textured asset or as a placeholder.
- `standard` (default): ~96 views placed by surface coverage, rendered with any engine (`--engine`;
  auto = Eevee for diffuse scenes, Cycles for glossy/glass) and refined with gsplat, so the scene's lighting,
  shadows and reflections are baked in. A few minutes, roughly $0.1–0.2; `renda estimate` prints cost and
  wall time per `--priority` (economy/standard renders views inside the training GPU; rush fans out).
- `high`: 200 views at 1024px on an L40S, for hero assets.
- Your own cameras: pass `splatBake.cameras: [{position, target, fovDeg}]` in a package (or `cameras` on
  the MCP tool); `--coverage orbit` gives one ring. Output defaults to `.spz` (compact, widely supported).
- `--dataset` also returns the rendered views with an exact COLMAP model (poses are known, no SfM),
  for training in other tools. The job warnings report held-out PSNR/SSIM: above ~30 dB looks clean.

## Errors you'll see

| code | do |
|---|---|
| `unauthenticated` | run the `renda-onboarding` flow |
| `payment_required` / `insufficient_credit` | out of prepaid credit (or less than the job's estimate): `renda_billing_link`, then give the checkout URL to the human so they can buy credit. You can't pay. |
| `invalid_package` | apply the per-path fixes, then validate again |
| `unsupported_format` | convert, or check the extension (a three.js `.json` needs `metadata.type: "Object"`) |
| `asset_not_found` | a `uri` was wrong or a presigned URL expired; re-upload |
