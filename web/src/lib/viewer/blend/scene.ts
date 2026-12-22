import { Matrix4, Euler, Quaternion, Vector3, type EulerOrder } from "three";
import { BlendFile, type Node } from "./file";
import {
  arrayModifier, edgeKey, faceCount, MAX_FACES, mirrorModifier, relativeOffset, subdivide, triangulate, type PolyMesh, type TriMesh,
} from "./geometry";
import { MaterialReader, type BlendImage, type BlendMaterial } from "./materials";

/** Everything the viewer draws from a .blend, as plain transferable data (built in a worker). Z-up, Blender units. */
export type BlendObject =
  | { kind: "mesh"; name: string; matrix: number[]; mesh: number; materials: number[] }
  | { kind: "light"; name: string; matrix: number[]; light: BlendLight };
export type BlendLight = {
  type: "point" | "sun" | "spot" | "area"; color: [number, number, number]; energy: number; radius: number;
  angle: number; blend: number; size: [number, number];
};
export type BlendCamera = { matrix: number[]; lens: number; sensor: number; ortho: number | null; near: number; far: number; shift: [number, number] };
export type BlendScene = {
  version: string;
  objects: BlendObject[];
  meshes: TriMesh[];
  materials: BlendMaterial[];
  images: BlendImage[];
  camera: BlendCamera | null;
  world: [number, number, number] | null;
  view: { transform: string; exposure: number };
  resolution: [number, number];
  warnings: string[];
};

const OB = { mesh: 1, curve: 2, surface: 3, font: 4, meta: 5, light: 10, camera: 11 } as const;
const UNDRAWN: Record<number, string> = {
  2: "curve", 3: "NURBS surface", 4: "text", 5: "metaball", 26: "Grease Pencil", 27: "hair", 28: "point cloud", 29: "volume", 31: "Grease Pencil",
};
const DUPLI = { verts: 1 << 4, collection: 1 << 8, faces: 1 << 9 };
const BASE_HIDDEN = 1 << 8, LAYER_EXCLUDE = 1 << 4, HIDE_VIEWPORT = 1;
const MODIFIER_REALTIME = 1;

export async function readBlendScene(bytes: Uint8Array): Promise<BlendScene> {
  return new SceneReader(await BlendFile.open(bytes)).read();
}

type Attribute = { data: ArrayBuffer; type: "bool" | "int" | "int2" | "float2" | "float3" | "byteColor" | "floatColor" | "other"; single: boolean };
type Domain = "point" | "edge" | "face" | "corner";
const CD_TYPES: Record<number, Attribute["type"]> = { 10: "other", 11: "int", 17: "byteColor", 46: "int2", 47: "floatColor", 48: "float3", 49: "float2", 50: "bool" };
const ATTR_TYPES: Record<number, Attribute["type"]> = { 0: "bool", 3: "int", 4: "int2", 6: "float2", 7: "float3", 9: "byteColor", 10: "floatColor" };

/** A mesh's named attributes, whichever of Blender's three storage schemes wrote them. */
class Attributes {
  private readonly map = new Map<string, Attribute>();

  constructor(private readonly me: Node) {
    for (const [domain, field] of [["point", "vdata"], ["edge", "edata"], ["face", "pdata"], ["corner", "ldata"]] as const) {
      for (const l of me.sub(field)?.array("layers") ?? []) {
        const b = l.target("data");
        if (b) this.map.set(`${domain}:${l.str("name")}`, { data: me.file.data(b), type: CD_TYPES[l.num("type")] ?? "other", single: false });
      }
    }
    // 5.0+: one list, where an array holding a single value may be stored as just that value.
    for (const a of me.sub("attribute_storage")?.array("dna_attributes") ?? []) {
      const domain = (["point", "edge", "face", "corner"] as const)[a.num("domain")];
      const store = a.ptr("data"), b = store?.target("data");
      if (domain && store && b) {
        this.map.set(`${domain}:${a.str("name")}`, {
          data: me.file.data(b), type: ATTR_TYPES[a.num("data_type")] ?? "other", single: a.num("storage_type") === 1 || store.num("is_single") === 1,
        });
      }
    }
  }

  get(domain: Domain, name: string): Attribute | undefined {
    return this.map.get(`${domain}:${name}`);
  }

  ofType(domain: Domain, type: Attribute["type"]): [string, Attribute][] {
    return [...this.map].filter(([k, a]) => k.startsWith(`${domain}:`) && a.type === type).map(([k, a]) => [k.slice(domain.length + 1), a]);
  }

  ints(domain: Domain, name: string, n: number, width = 1): Int32Array | null {
    const a = this.get(domain, name);
    return a ? expand(new Int32Array(a.data), n, width, a.single) : null;
  }
  floats(domain: Domain, name: string, n: number, width: number): Float32Array | null {
    const a = this.get(domain, name);
    return a ? expand(new Float32Array(a.data), n, width, a.single) : null;
  }
  bools(domain: Domain, name: string, n: number): Uint8Array | null {
    const a = this.get(domain, name);
    return a ? expand(new Uint8Array(a.data), n, 1, a.single) : null;
  }
}

function expand<T extends Int32Array | Float32Array | Uint8Array>(src: T, n: number, width: number, single: boolean): T {
  if (!single) return src.subarray(0, n * width) as T;
  const out = new (src.constructor as new (n: number) => T)(n * width);
  for (let i = 0; i < out.length; i++) out[i] = src[i % width];
  return out;
}

const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

class SceneReader {
  private readonly warnings = new Set<string>();
  private readonly materials: BlendMaterial[] = [];
  private readonly materialIndex = new Map<bigint, number>();
  private readonly meshes: TriMesh[] = [];
  private readonly meshIndex = new Map<string, number>();
  private readonly world = new Map<bigint, Matrix4>();
  private readonly objects: BlendObject[] = [];
  private readonly undrawn = new Map<string, number>();
  private readonly skippedModifiers = new Map<string, Set<string>>();
  private readonly reader = new MaterialReader((m) => this.warnings.add(m));

  constructor(private readonly file: BlendFile) {}

  read(): BlendScene {
    const f = this.file;
    const scene = f.blocks.filter((b) => b.code === "GLOB").map((b) => f.node(b).ptr("curscene"))[0] ?? f.datablocks("SC")[0];
    if (!scene) throw new Error("The .blend has no scene (it may be an asset library).");
    const layers = [...scene.list("view_layers")];
    for (const ob of this.visible(layers[0], scene)) this.emit(ob, null, 0);

    const view = scene.sub("view_settings"), r = scene.sub("r");
    const world = this.reader.world(scene.ptr("world"));
    for (const [kind, n] of this.undrawn) this.warnings.add(`${n} ${kind} object${n > 1 ? "s aren't" : " isn't"} drawn in the source preview.`);
    for (const [kind, names] of this.skippedModifiers) {
      const list = [...names];
      this.warnings.add(`${kind} modifier not applied on ${list.slice(0, 3).join(", ")}${list.length > 3 ? ` and ${list.length - 3} more` : ""}.`);
    }
    if (f.datablocks("AC").length) this.warnings.add("Animation isn't played in the source preview; this is the frame the file was saved on.");
    if (f.datablocks("LI").length) this.warnings.add("This file links data from other .blend files; linked objects aren't shown.");
    return {
      version: `${Math.floor(f.version / 100)}.${f.version % 100}`,
      objects: this.objects, meshes: this.meshes, materials: this.materials, images: this.reader.images,
      camera: this.camera(scene.ptr("camera")), world,
      view: { transform: view?.str("view_transform") || "Standard", exposure: view?.num("exposure") ?? 0 },
      resolution: [r?.num("xsch") || 1920, r?.num("ysch") || 1080],
      warnings: [...this.warnings],
    };
  }

  /** Objects the view layer shows, in collection order. */
  private visible(layer: Node | undefined, scene: Node): Node[] {
    const out = new Map<bigint, Node>();
    const hidden = new Set<bigint>();
    for (const b of layer?.list("object_bases") ?? []) {
      const ob = b.target("object");
      if (ob && b.num("flag") & BASE_HIDDEN) hidden.add(ob.address);
    }
    const add = (col: Node | null) => {
      for (const co of col?.list("gobject") ?? []) {
        const ob = co.ptr("ob");
        if (ob?.type === "Object" && !hidden.has(ob.block.address)) out.set(ob.block.address, ob);
      }
    };
    const walk = (lc: Node) => {
      const col = lc.ptr("collection");
      if (!col || lc.num("flag") & LAYER_EXCLUDE || col.num("flag") & HIDE_VIEWPORT) return;
      add(col);
      for (const c of lc.list("layer_collections")) walk(c);
    };
    if (layer) for (const lc of layer.list("layer_collections")) walk(lc);
    else for (const ob of this.collectionObjects(scene.ptr("master_collection"))) out.set(ob.block.address, ob);
    return [...out.values()];
  }

  private collectionObjects(col: Node | null, seen = new Set<bigint>()): Node[] {
    if (!col || seen.has(col.block.address) || col.num("flag") & HIDE_VIEWPORT) return [];
    seen.add(col.block.address);
    const own = [...col.list("gobject")].map((c) => c.ptr("ob")).filter((o): o is Node => o?.type === "Object");
    return [...own, ...[...col.list("children")].flatMap((c) => this.collectionObjects(c.ptr("collection"), seen))];
  }

  private emit(ob: Node, instance: Matrix4 | null, depth: number) {
    if (ob.num("restrictflag", "visibility_flag") & HIDE_VIEWPORT) return;
    const own = this.matrixOf(ob);
    const matrix = instance ? instance.clone().multiply(own) : own;
    const dupli = ob.num("transflag");
    const col = ob.ptr("dup_group", "instance_collection");
    if (dupli & DUPLI.collection && col && depth < 8) {
      const [x, y, z] = col.nums("dupli_ofs", "instance_offset");
      const m = matrix.clone().multiply(new Matrix4().makeTranslation(-(x || 0), -(y || 0), -(z || 0)));
      for (const child of this.collectionObjects(col)) this.emit(child, m, depth + 1);
    }
    if (dupli & (DUPLI.verts | DUPLI.faces)) this.warnings.add(`"${ob.name}" instances objects on its vertices or faces; those copies aren't shown.`);
    if ([...ob.list("constraints")].length) this.warnings.add(`"${ob.name}" has constraints; the preview shows it without them.`);

    const type = ob.num("type"), data = ob.ptr("data");
    if (UNDRAWN[type]) this.undrawn.set(UNDRAWN[type], (this.undrawn.get(UNDRAWN[type]) ?? 0) + 1);
    if (!data) return;
    if (type === OB.mesh && data.type === "Mesh") {
      const mesh = this.meshOf(ob, data);
      if (mesh !== null) this.objects.push({ kind: "mesh", name: ob.name, matrix: matrix.toArray(), mesh, materials: this.slots(ob, data) });
    } else if (type === OB.light) {
      this.objects.push({ kind: "light", name: ob.name, matrix: matrix.toArray(), light: this.light(data) });
    }
  }

  private matrixOf(ob: Node, chain = new Set<bigint>()): Matrix4 {
    const key = ob.block.address;
    const done = this.world.get(key);
    if (done) return done;
    const add = (a: number[], b: number[]) => a.map((v, i) => v + (b[i] ?? 0));
    const loc = add(ob.nums("loc"), ob.nums("dloc"));
    const scale = ob.nums("size", "scale").map((v, i) => v * (ob.nums("dscale")[i] ?? 1));
    const mode = ob.num("rotmode");
    const q = new Quaternion();
    if (mode === 0) {
      const wxyz = (v: number[]) => new Quaternion(v[1], v[2], v[3], v[0]).normalize();
      q.copy(wxyz(ob.nums("dquat"))).multiply(wxyz(ob.nums("quat")));
    } else if (mode === -1) {
      const spin = (axis: number[], angle: number) => new Quaternion().setFromAxisAngle(new Vector3(...axis).normalize(), angle);
      q.copy(spin(ob.nums("drotAxis"), ob.num("drotAngle"))).multiply(spin(ob.nums("rotAxis"), ob.num("rotAngle")));
    } else {
      // Blender's "XYZ" applies X first; three.js names the same matrix "ZYX".
      const order = (["ZYX", "YZX", "ZXY", "XZY", "YXZ", "XYZ"] as const)[mode - 1] ?? "ZYX";
      const euler = (v: number[]) => new Quaternion().setFromEuler(new Euler(v[0], v[1], v[2], order as EulerOrder));
      q.copy(euler(ob.nums("drot"))).multiply(euler(ob.nums("rot")));
    }
    const m = new Matrix4().compose(new Vector3(...loc), q, new Vector3(...scale));
    const parent = ob.ptr("parent");
    if (parent?.type === "Object" && !chain.has(key)) {
      chain.add(key);
      if (ob.num("partype") & 15) this.warnings.add(`"${ob.name}" is parented to a bone or vertex; the preview uses the parent object's transform.`);
      m.premultiply(new Matrix4().fromArray(ob.nums("parentinv"))).premultiply(this.matrixOf(parent, chain));
    }
    this.world.set(key, m);
    return m;
  }

  private slots(ob: Node, data: Node): number[] {
    const own = ob.pointers("mat"), shared = data.pointers("mat");
    const bits = ob.target("matbits");
    return Array.from({ length: Math.max(ob.num("totcol"), data.num("totcol")) }, (_, i) => {
      const fromObject = bits && i < bits.length && this.file.bytes[bits.offset + i];
      const mat = fromObject ? own[i] : shared[i];
      return mat?.type === "Material" ? this.material(mat) : -1;
    });
  }

  private material(mat: Node): number {
    const key = mat.block.address;
    let i = this.materialIndex.get(key);
    if (i === undefined) {
      i = this.materials.push(this.reader.read(mat)) - 1;
      this.materialIndex.set(key, i);
    }
    return i;
  }

  /** Mesh with the object's modifiers; objects sharing a mesh share the result when neither has modifiers. */
  private meshOf(ob: Node, me: Node): number | null {
    const mods = [...ob.list("modifiers")].filter((m) => (m.sub("modifier")?.num("mode") ?? 0) & MODIFIER_REALTIME);
    const key = `${me.block.address}:${mods.length ? ob.block.address : ""}`;
    const known = this.meshIndex.get(key);
    if (known !== undefined) return known;
    let poly = this.polyMesh(me);
    if (!poly) return null;
    let angle = me.num("flag") & 32 && this.file.version < 401 ? me.num("smoothresh") : null; // Auto Smooth, until 4.1
    for (const mod of mods) {
      const next = this.modify(poly, mod, ob);
      if (typeof next === "number") angle = next;
      else if (next) poly = next;
    }
    const i = this.meshes.push(triangulate(poly, angle)) - 1;
    this.meshIndex.set(key, i);
    return i;
  }

  /** The modified mesh, a smoothing angle (Smooth by Angle), or null when the modifier was skipped. */
  private modify(m: PolyMesh, mod: Node, ob: Node): PolyMesh | number | null {
    const skip = (kind: string) => {
      this.skippedModifiers.set(kind, (this.skippedModifiers.get(kind) ?? new Set()).add(ob.name));
      return null;
    };
    switch (mod.type) {
      case "SubsurfModifierData": {
        const levels = mod.num("levels");
        if (faceCount(m) * 4 ** levels > MAX_FACES) return skip("Subdivision (too dense)");
        return subdivide(m, levels, mod.num("subdivType") === 1);
      }
      case "MirrorModifierData": {
        const flag = mod.num("flag");
        if (mod.target("mirror_ob") || flag & (7 << 8)) return skip("Mirror (mirror object or bisect)");
        let out = m;
        for (const axis of [0, 1, 2] as const) {
          if (flag & (8 << axis)) out = mirrorModifier(out, axis, flag & (1 << 7) ? null : mod.num("tolerance"), { u: Boolean(flag & 2), v: Boolean(flag & 4) });
        }
        return out;
      }
      case "ArrayModifierData": {
        const kind = mod.num("offset_type");
        if (mod.num("fit_type") !== 0 || kind & 4 || mod.target("start_cap") || mod.target("end_cap")) return skip("Array (fit, object offset or caps)");
        const offset: [number, number, number] = [0, 0, 0];
        if (kind & 1) mod.nums("offset").forEach((v, i) => (offset[i] += v));
        if (kind & 2) relativeOffset(m, mod.nums("scale")).forEach((v, i) => (offset[i] += v));
        if (faceCount(m) * mod.num("count") > MAX_FACES) return skip("Array (too dense)");
        return arrayModifier(m, { count: mod.num("count"), offset });
      }
      case "NodesModifierData":
        if (/^(Smooth by Angle|Auto Smooth)/.test(mod.ptr("node_group")?.name ?? "")) return Math.PI / 6;
        return skip("Geometry Nodes");
      default:
        return skip(mod.type.replace(/ModifierData$/, ""));
    }
  }

  private polyMesh(me: Node): PolyMesh | null {
    const nv = me.num("totvert"), nf = me.num("totpoly"), nc = me.num("totloop"), ne = me.num("totedge");
    if (!nv || !nf || !nc) return null;
    const at = new Attributes(me);
    const legacy = legacyMesh(me);
    const positions = at.floats("point", "position", nv, 3) ?? legacy.positions();
    const cornerVerts = at.ints("corner", ".corner_vert", nc) ?? legacy.cornerVerts();
    const offsets = me.target("poly_offset_indices", "face_offset_indices");
    const faceOffsets = offsets ? new Int32Array(this.file.data(offsets)).subarray(0, nf + 1) : legacy.faceOffsets();
    if (!positions || !cornerVerts || !faceOffsets) {
      this.warnings.add(`Mesh "${me.name}" is stored in a way this reader doesn't know and isn't shown.`);
      return null;
    }
    const sharp = at.bools("face", "sharp_face", nf);
    const faceSmooth = offsets ? Uint8Array.from({ length: nf }, (_, i) => (sharp?.[i] ? 0 : 1)) : legacy.faceSmooth();

    let sharpEdges: Set<number> | null = null;
    const sharpEdge = at.bools("edge", "sharp_edge", ne), edgeVerts = at.ints("edge", ".edge_verts", ne, 2);
    if (sharpEdge && edgeVerts) {
      sharpEdges = new Set();
      for (let i = 0; i < ne; i++) if (sharpEdge[i]) sharpEdges.add(edgeKey(edgeVerts[i * 2], edgeVerts[i * 2 + 1]));
    }

    const uvLayers = at.ofType("corner", "float2");
    const wanted = me.str("default_uv_map_attribute", "active_uv_map_attribute");
    const uvName = (uvLayers.find(([n]) => n === wanted) ?? uvLayers[0])?.[0];
    return {
      positions, cornerVerts, faceOffsets, faceSmooth, sharpEdges,
      uvs: uvName !== undefined ? at.floats("corner", uvName, nc, 2) : legacy.uvs(),
      colors: this.colors(at, me, nv, cornerVerts),
      faceMaterial: (offsets ? at.ints("face", "material_index", nf) : legacy.faceMaterial()) ?? new Int32Array(nf),
    };
  }

  /** The render colour attribute, per corner and linear. */
  private colors(at: Attributes, me: Node, nv: number, cornerVerts: Int32Array): Float32Array | null {
    const wanted = me.str("default_color_attribute", "active_color_attribute");
    const nc = cornerVerts.length;
    for (const domain of ["corner", "point"] as const) for (const type of ["byteColor", "floatColor"] as const) {
      const name = at.ofType(domain, type).find(([n]) => !wanted || n === wanted)?.[0];
      if (name === undefined) continue;
      const n = domain === "corner" ? nc : nv;
      const bytes = type === "byteColor" ? expand(new Uint8Array(at.get(domain, name)!.data), n, 4, at.get(domain, name)!.single) : null;
      const src = bytes ? Float32Array.from(bytes, (v, i) => (i % 4 === 3 ? v / 255 : srgbToLinear(v / 255))) : at.floats(domain, name, n, 4)!;
      if (domain === "corner") return src;
      const out = new Float32Array(nc * 4);
      for (let c = 0; c < nc; c++) out.set(src.subarray(cornerVerts[c] * 4, cornerVerts[c] * 4 + 4), c * 4);
      return out;
    }
    return null;
  }

  private light(li: Node): BlendLight {
    const type = (["point", "sun", "spot", "", "area"] as const)[li.num("type")] || "point";
    const x = li.num("area_size");
    // Rectangle and ellipse have two sizes; square and disk repeat the first.
    const y = li.num("area_shape") === 1 || li.num("area_shape") === 5 ? li.num("area_sizey") : x;
    return {
      type, color: [li.num("r"), li.num("g"), li.num("b")],
      energy: (li.has("energy_new") ? li.num("energy_new") : li.num("energy")) * 2 ** li.num("exposure"),
      radius: li.num("radius", "area_size"), angle: li.num("spotsize"), blend: li.num("spotblend"), size: [x, y],
    };
  }

  private camera(ob: Node | null): BlendCamera | null {
    const cam = ob?.ptr("data");
    if (!ob || cam?.type !== "Camera") return null;
    return {
      matrix: this.matrixOf(ob).toArray(), lens: cam.num("lens"), sensor: cam.num("sensor_x") || 36,
      ortho: cam.num("type") === 1 ? cam.num("ortho_scale") : null,
      near: cam.num("clipsta") || 0.1, far: cam.num("clipend") || 1000, shift: [cam.num("shiftx"), cam.num("shifty")],
    };
  }
}

/** Meshes from Blender 2.8–3.5: arrays of MVert/MPoly/MLoop structs instead of named attributes. */
function legacyMesh(me: Node) {
  const layer = (field: string, type: string) => {
    for (const l of me.sub(field)?.array("layers") ?? []) {
      const items = l.array("data");
      if (items[0]?.type === type) return items;
    }
    return null;
  };
  const structs = (pointer: string, field: string, type: string) => {
    const direct = me.array(pointer);
    return direct[0]?.type === type ? direct : layer(field, type);
  };
  const polys = () => structs("mpoly", "pdata", "MPoly");
  return {
    positions: () => { const v = structs("mvert", "vdata", "MVert"); return v && Float32Array.from(v.flatMap((x) => x.nums("co"))); },
    cornerVerts: () => { const l = structs("mloop", "ldata", "MLoop"); return l && Int32Array.from(l, (x) => x.num("v")); },
    faceOffsets: () => { const p = polys(); return p && Int32Array.from([...p.map((x) => x.num("loopstart")), me.num("totloop")]); },
    faceSmooth: () => Uint8Array.from(polys() ?? [], (x) => x.num("flag") & 1),
    faceMaterial: () => Int32Array.from(polys() ?? [], (x) => x.num("mat_nr")),
    uvs: () => { const l = layer("ldata", "MLoopUV"); return l && Float32Array.from(l.flatMap((x) => x.nums("uv"))); },
  };
}
