"""Scenes made of several files: laid out as their author had them, whatever the cache calls the blobs."""

import hashlib
import json
from pathlib import Path

import pytest
from pydantic import ValidationError
from renda import assets
from renda.ir.loaders import blender
from renda.spec import RendaPackage

SHA = "ab" * 32


def package(path, files=None, **asset):
    return RendaPackage.model_validate({"version": 1, "assets": {"a": {"uri": f"asset://{SHA}", "path": path, **({"files": files} if files is not None else {}), **asset}},
                          "scene": {"root": "a"}})


class Blobs:
    """Content-addressed store, like the worker's: names say nothing about paths or types."""

    def __init__(self, root: Path):
        self.root = root

    def add(self, data: bytes) -> str:
        sha = hashlib.sha256(data).hexdigest()
        (self.root / sha).write_bytes(data)
        return f"asset://{sha}"

    def fetch(self, uri: str) -> Path:
        return self.root / uri.removeprefix("asset://")


@pytest.fixture
def blobs(tmp_path):
    (tmp_path / "blobs").mkdir()
    return Blobs(tmp_path / "blobs")


@pytest.mark.parametrize("bad", ["../x", "/etc/x", "a/../../x", "a//b", "./a", "a\\b", "C:/x", "", "a/."])
def test_paths_stay_in_their_folder(bad):
    with pytest.raises(ValidationError):
        package(bad)
    with pytest.raises(ValidationError):
        package("ok.gltf", {bad: f"asset://{SHA}"})


def test_files_are_uploaded_ones_and_need_a_path():
    with pytest.raises(ValidationError):
        package("a.gltf", {"a.bin": "https://example.com/a.bin"})
    with pytest.raises(ValidationError):
        package(None, {"a.bin": f"asset://{SHA}"})


def gltf_project(blobs, tmp_path):
    import trimesh

    src = tmp_path / "src"
    src.mkdir()
    trimesh.creation.box().export(src / "box.gltf")
    doc = json.loads((src / "box.gltf").read_text())
    files = {}
    for i, buf in enumerate(doc["buffers"]):
        files[f"data/my box {i}.bin"] = blobs.add((src / buf["uri"]).read_bytes())
        buf["uri"] = f"../data/my%20box%20{i}.bin"
    doc["images"] = [{"uri": "../tex/oak.png"}]
    from PIL import Image

    Image.new("RGB", (4, 4), (200, 30, 30)).save(src / "oak.png")
    scene = blobs.add(json.dumps(doc).encode())
    files["tex/oak.png"] = blobs.add((src / "oak.png").read_bytes())
    return RendaPackage.model_validate({"version": 1, "assets": {"a": {"uri": scene, "path": "scenes/box.gltf", "files": files}}, "scene": {"root": "a"}})


def test_scene_loads_with_files_in_other_folders(blobs, tmp_path):
    from renda.ir.loaders import load_stage

    path = assets.resolve(gltf_project(blobs, tmp_path), tmp_path, blobs.fetch, tmp_path / "work")["a"]
    assert path.name == "box.gltf"
    assert path.is_relative_to(tmp_path / "work")
    assert load_stage(path).meshes


def test_a_scene_cannot_read_files_outside_its_folder(blobs, tmp_path):
    from renda.engines.threejs import _copy_gltf

    (tmp_path / "secret").write_text("s")
    (tmp_path / "plain").mkdir()
    plain = tmp_path / "plain" / "a.gltf"
    tree = assets.resolve(gltf_project(blobs, tmp_path), tmp_path, blobs.fetch, tmp_path / "work")["a"]
    for scene, ref in ((plain, "../secret"), (tree, "../../../../secret"), (tree, "/etc/hostname")):
        with pytest.raises(assets.AssetError):
            assets.beside(scene, ref)
    assert not assets.beside(tree, "..%2F..%2F..%2F..%2Fsecret").exists()  # escaped: only ever a file of that odd name
    plain.write_text(json.dumps({"buffers": [{"uri": "../secret"}]}))
    with pytest.raises(assets.AssetError):
        _copy_gltf(plain, tmp_path)


def test_threejs_gets_a_gltfs_files(blobs, tmp_path):
    from renda.engines.threejs import _copy_gltf

    path = assets.resolve(gltf_project(blobs, tmp_path), tmp_path, blobs.fetch, tmp_path / "work")["a"]
    served = tmp_path / "served"
    served.mkdir()
    _copy_gltf(path, served)
    doc = json.loads((served / "scene.gltf").read_text())
    for item in doc["buffers"] + doc["images"]:
        assert "/" not in item["uri"] and (served / item["uri"]).stat().st_size


def test_each_scene_is_extracted_into_its_own_cache_entry(tmp_path, monkeypatch):
    """The cache is on a Volume that every job shares: one scene must never load as another."""
    ran = []

    def extract(script, job, timeout=None):
        ran.append(job["input"])
        out = Path(job["output"])
        out.mkdir(parents=True)
        (out / "stage.json").write_text(Path(job["input"]).read_text())
        return {}

    monkeypatch.setattr(blender, "run_blender_script", extract)
    monkeypatch.setattr(blender, "read_rir", lambda p: type("S", (), {"text": (p / "stage.json").read_text()})())
    one, two = tmp_path / "one.blend", tmp_path / "two.blend"
    one.write_text("one")
    two.write_text("two")
    cache = tmp_path / "cache"
    assert [blender.load(p, "blend", cache).text for p in (one, two, one)] == ["one", "two", "one"]
    assert ran == [str(one), str(two)]

    # The same .blend with another texture next to it is another scene.
    for colour in ("red", "blue"):
        tree = tmp_path / colour / assets.TREE_DIR
        tree.mkdir(parents=True)
        (tree / "one.blend").write_text("one")
        (tree / "tex.png").write_text(colour)
        blender.load(tree / "one.blend", "blend", cache)
    assert len(ran) == 4
    assert not list((cache / "rir").glob(".extract-*"))
