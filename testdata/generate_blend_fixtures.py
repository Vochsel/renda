"""Fixtures for the browser .blend reader (web/src/lib/viewer/blend): one scene saved by several Blender versions,
each with a reference JSON of what Blender itself evaluates (matrices, triangle counts, bounds).

    pip install bpy==5.3.1            # or 4.5.18, 4.2.23: the file layout changes between versions
    python testdata/generate_blend_fixtures.py

Writes testdata/scenes/blend/features-<major>.<minor>.{blend,json}. All geometry is generated here (CC0).
"""

import json
import math
from pathlib import Path

import bpy
from mathutils import Matrix, Quaternion

OUT = Path(__file__).resolve().parent / "scenes" / "blend"


def material(name, color, metallic=0.0, roughness=0.5, image=None, emission=None, alpha=1.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*color, 1)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Alpha"].default_value = alpha
    if emission:
        bsdf.inputs["Emission Color"].default_value = (*emission, 1)
        bsdf.inputs["Emission Strength"].default_value = 2.0
    if image:
        tex = m.node_tree.nodes.new("ShaderNodeTexImage")
        tex.image = image
        m.node_tree.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    return m


def checker(name, a, b, size=32):
    img = bpy.data.images.new(name, size, size)
    img.pixels = [c for y in range(size) for x in range(size) for c in ((*a, 1) if (x // 8 + y // 8) % 2 else (*b, 1))]
    img.file_format = "PNG"
    return img


def mesh_object(name, verts, faces, mat, collection, smooth=False):
    me = bpy.data.meshes.new(name)
    me.from_pydata(verts, [], faces)
    me.materials.append(mat)
    for p in me.polygons:
        p.use_smooth = smooth
    ob = bpy.data.objects.new(name, me)
    collection.objects.link(ob)
    return ob


CUBE_V = [(x, y, z) for x in (-0.5, 0.5) for y in (-0.5, 0.5) for z in (-0.5, 0.5)]
CUBE_F = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]


def build():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    root = scene.collection
    red = material("Red", (0.8, 0.05, 0.05), roughness=0.3)
    gold = material("Gold", (1.0, 0.7, 0.3), metallic=1.0, roughness=0.2)
    glow = material("Glow", (0.1, 0.1, 0.1), emission=(0.1, 0.6, 1.0))
    glass = material("Glass", (0.6, 0.9, 1.0), alpha=0.4)

    packed = checker("packed.png", (1.0, 0.5, 0.1), (0.95, 0.95, 0.95))
    packed.pack()
    external = checker("external.png", (0.1, 0.5, 1.0), (0.95, 0.95, 0.95))
    external.filepath_raw = str(OUT / "textures" / "external.png")
    (OUT / "textures").mkdir(parents=True, exist_ok=True)
    external.save()

    # Modifiers the reader applies itself.
    sub = mesh_object("Subdivided", CUBE_V, CUBE_F, red, root, smooth=True)
    sub.location = (-2, 0, 0.5)
    sub.modifiers.new("Subdivision", "SUBSURF").levels = 2
    half = mesh_object("Mirrored", [(0, 0, 0), (0.6, 0, 0), (0.6, 0.4, 0), (0, 0.8, 0), (0, 0, 0.5)],
                       [(0, 3, 2, 1), (0, 1, 4), (1, 2, 4), (2, 3, 4)], gold, root)
    half.location = (0, 1.5, 0)
    half.modifiers.new("Mirror", "MIRROR").use_axis[0] = True
    arr = mesh_object("Arrayed", CUBE_V, CUBE_F, glow, root)
    arr.scale = (0.3, 0.3, 0.3)
    arr.location = (-1, -1.5, 0.15)
    mod = arr.modifiers.new("Array", "ARRAY")
    mod.count = 4
    mod.relative_offset_displace = (1.4, 0, 0)

    # Parenting with a parent inverse, non-uniform scale, quaternion and axis-angle rotation.
    parent = mesh_object("Parent", CUBE_V, CUBE_F, gold, root)
    parent.location = (2, 0, 0.5)
    parent.rotation_euler = (0.2, 0.3, 0.7)
    parent.scale = (1, 0.6, 0.8)
    child = mesh_object("Child", CUBE_V, CUBE_F, glass, root)
    child.parent = parent
    child.matrix_parent_inverse = Matrix.Translation((0.1, 0.2, 0.3))
    child.location = (0, 0, 1)
    child.scale = (0.5, 0.5, 0.5)
    child.rotation_mode = "QUATERNION"
    child.rotation_quaternion = Quaternion((0, 1, 1), math.radians(40))
    axis = mesh_object("AxisAngle", CUBE_V, CUBE_F, red, root)
    axis.location = (2, 2, 0.3)
    axis.scale = (0.4, 0.4, 0.4)
    axis.rotation_mode = "AXIS_ANGLE"
    axis.rotation_axis_angle = (math.radians(50), 0.3, 0.2, 1)

    # UVs, two materials, an n-gon, packed and external textures.
    hexagon = [(math.cos(i * math.pi / 3), math.sin(i * math.pi / 3), 0) for i in range(6)]
    tex = mesh_object("Textured", [*hexagon, (2, 0.8, 0), (2, -0.8, 0)], [(0, 1, 2, 3, 4, 5), (0, 5, 7, 6)],
                      material("Packed", (1, 1, 1), image=packed), root)
    tex.data.materials.append(material("External", (1, 1, 1), image=external))
    tex.data.polygons[1].material_index = 1
    uv = tex.data.uv_layers.new(name="UVMap")
    for loop in tex.data.loops:
        co = tex.data.vertices[loop.vertex_index].co
        uv.data[loop.index].uv = (co.x * 0.5 + 0.5, co.y * 0.5 + 0.5)
    tex.location = (0, -3, 0)

    # A collection that only shows through its instances, and things that must not show at all.
    prop = bpy.data.collections.new("Prop")
    mesh_object("PropCube", CUBE_V, CUBE_F, red, prop).location = (0, 0, 0.5)
    for i in range(3):
        e = bpy.data.objects.new(f"Instance{i}", None)
        e.instance_type = "COLLECTION"
        e.instance_collection = prop
        e.location = (-3, i - 1, 0)
        e.scale = (0.3, 0.3, 0.3 + 0.2 * i)
        root.objects.link(e)
    mesh_object("HiddenCube", CUBE_V, CUBE_F, red, root).hide_viewport = True
    excluded = bpy.data.collections.new("Excluded")
    root.children.link(excluded)
    mesh_object("ExcludedCube", CUBE_V, CUBE_F, red, excluded)
    bpy.context.view_layer.layer_collection.children["Excluded"].exclude = True

    # Reported, not evaluated, by the reader.
    solid = mesh_object("Solidified", [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)], [(0, 1, 2, 3)], gold, root)
    solid.location = (3, -2, 0)
    solid.modifiers.new("Solidify", "SOLIDIFY").thickness = 0.1
    font = bpy.data.objects.new("Label", bpy.data.curves.new("Label", "FONT"))
    font.data.body = "renda"
    root.objects.link(font)

    cam = bpy.data.objects.new("Camera", bpy.data.cameras.new("Camera"))
    cam.data.lens = 42
    cam.location = (6, -7, 5)
    cam.rotation_euler = (math.radians(62), 0, math.radians(41))
    root.objects.link(cam)
    scene.camera = cam
    for name, kind, energy in (("Sun", "SUN", 3), ("Point", "POINT", 200), ("Spot", "SPOT", 300), ("Area", "AREA", 150)):
        li = bpy.data.lights.new(name, kind)
        li.energy = energy
        li.color = (1, 0.9, 0.8)
        lo = bpy.data.objects.new(name, li)
        lo.location = (1, -1, 4)
        root.objects.link(lo)
    world = bpy.data.worlds.new("World")
    world.use_nodes = True
    bg = next(n for n in world.node_tree.nodes if n.type == "BACKGROUND")
    bg.inputs["Color"].default_value = (0.05, 0.06, 0.08, 1)
    scene.world = world


def reference():
    """What Blender's own depsgraph shows in the viewport, instances included."""
    deps = bpy.context.evaluated_depsgraph_get()
    out = []
    for inst in deps.object_instances:
        ob = inst.object
        if ob.type != "MESH" or ob.original.type != "MESH":
            continue
        me = ob.to_mesh()
        me.calc_loop_triangles()
        mat = inst.matrix_world.copy()
        pts = [mat @ v.co for v in me.vertices]
        out.append({
            "name": ob.original.name, "instance": inst.parent.original.name if inst.is_instance else None,
            "matrix": [round(mat[r][c], 5) for c in range(4) for r in range(4)],
            "triangles": len(me.loop_triangles),
            "min": [round(min(p[i] for p in pts), 4) for i in range(3)],
            "max": [round(max(p[i] for p in pts), 4) for i in range(3)],
            "area": round(sum(t.area for t in me.loop_triangles), 4),
        })
        ob.to_mesh_clear()
    return {"blender": bpy.app.version_string, "meshes": out}


if __name__ == "__main__":
    build()
    tag = "features-%d.%d" % bpy.app.version[:2]
    path = OUT / f"{tag}.blend"
    bpy.context.preferences.filepaths.save_version = 0
    # 4.5 is saved uncompressed so both paths are covered (the others are zstd).
    bpy.ops.wm.save_as_mainfile(filepath=str(path), compress=bpy.app.version[:2] != (4, 5), relative_remap=True)
    bpy.context.view_layer.update()
    (OUT / f"{tag}.json").write_text(json.dumps(reference(), indent=1) + "\n")
    print("wrote", path)
