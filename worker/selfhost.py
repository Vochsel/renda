"""Run Renda on your own Modal account, without the hosted web app.

The hosted worker (renda_worker/app.py) takes jobs from the web app and writes to R2. This file is the
small self-host path: it ships your scene to a GPU container built from the same `splat` image (Blender,
Mitsuba, CUDA, gsplat, the renda core), runs the ordinary `renda` CLI there, and copies the outputs back.

    cd worker
    uv run modal run selfhost.py --input ../path/to/model.glb                       # standard splat bake on an L4
    uv run modal run selfhost.py --input model.gltf --preset high --gpu L40S
    uv run modal run selfhost.py --input scene.blend --command render --args "--res 1920x1080"

The input's whole folder is uploaded (so .gltf + .bin + textures work), up to 1 GB. The first run builds
the image (gsplat compiles from source, ~10-20 min); later runs reuse it.
"""

from __future__ import annotations

import io
import json
import shlex
import tarfile
import time
from pathlib import Path

import modal

from renda_worker.app import splat_image

app = modal.App("renda-selfhost")

MAX_UPLOAD = 1 << 30
# Modal's list prices (USD per GPU-second, https://modal.com/pricing, checked 2026-12). Approximate: the
# container's CPU and memory add a little on top.
GPU_RATE = {"L4": 0.000222, "L40S": 0.000542, "A100-80GB": 0.000694}


def _run(command: str, name: str, bundle: bytes, args: list[str]) -> dict:
    import subprocess

    work = Path("/tmp/renda")
    src, out = work / "in", work / "out"
    src.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(bundle)) as tar:
        tar.extractall(src, filter="data")
    t0 = time.time()
    proc = subprocess.run(["renda", command, str(src / name), "-o", str(out), "--json", *args],
                          capture_output=True, text=True)
    seconds = time.time() - t0
    try:
        result = json.loads(proc.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError):
        result = {"status": "error", "stdout": proc.stdout[-4000:]}
    files = {str(p.relative_to(out)): p.read_bytes() for p in out.rglob("*") if p.is_file()} if out.exists() else {}
    return {"exit": proc.returncode, "seconds": seconds, "result": result, "stderr": proc.stderr[-4000:], "files": files}


@app.function(image=splat_image, gpu="L4", timeout=3 * 3600)
def run_l4(command: str, name: str, bundle: bytes, args: list[str]) -> dict:
    return _run(command, name, bundle, args)


@app.function(image=splat_image, gpu="L40S", timeout=3 * 3600)
def run_l40s(command: str, name: str, bundle: bytes, args: list[str]) -> dict:
    return _run(command, name, bundle, args)


def _bundle(path: Path) -> bytes:
    """The input's folder as a tarball (a .gltf needs its .bin and textures next to it)."""
    buf = io.BytesIO()
    total = 0
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for f in sorted(path.parent.rglob("*")):
            if f.is_file():
                total += f.stat().st_size
                if total > MAX_UPLOAD:
                    raise SystemExit(f"{path.parent} is over 1 GB: move the model into a folder of its own")
                tar.add(f, arcname=str(f.relative_to(path.parent)))
    return buf.getvalue()


@app.local_entrypoint()
def main(input: str, command: str = "splat", preset: str = "standard", gpu: str = "L4", output: str = "renders",
         args: str = ""):
    path = Path(input).expanduser().resolve()
    extra = shlex.split(args)
    if command == "splat" and "--preset" not in extra:
        extra += ["--preset", preset]
    fn = {"L4": run_l4, "L40S": run_l40s}[gpu]
    t0 = time.time()
    r = fn.remote(command, path.name, _bundle(path), extra)
    wall = time.time() - t0
    dest = Path(output)
    for rel, data in r["files"].items():
        (dest / rel).parent.mkdir(parents=True, exist_ok=True)
        (dest / rel).write_bytes(data)
    summary = {
        "exit": r["exit"], "gpu": gpu, "wall_seconds": round(wall, 1), "gpu_seconds": round(r["seconds"], 1),
        "approx_cost_usd": round(r["seconds"] * GPU_RATE[gpu], 3),
        "files": [str(dest / rel) for rel in r["files"]],
        "warnings": r["result"].get("warnings", []),
    }
    print(json.dumps(summary, indent=2))
    if r["exit"]:
        print(r["stderr"])
        print(json.dumps(r["result"], indent=2))  # the CLI's own error: reason, message, hint
        raise SystemExit(r["exit"])
