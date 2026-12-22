import type { Node } from "./file";

/** An image a material uses: packed bytes, or a path to look up next to the .blend. */
export type BlendImage = { name: string; path: string; bytes: Uint8Array | null; srgb: boolean };
export type BlendTexture = { image: number; repeat: [number, number]; offset: [number, number]; rotation: number; clamp: boolean };
export type BlendMaterial = {
  name: string;
  /** Linear RGB. */
  color: [number, number, number];
  metallic: number;
  roughness: number;
  opacity: number;
  transmission: number;
  ior: number;
  emission: [number, number, number];
  emissionStrength: number;
  normalScale: number;
  vertexColor: boolean;
  maps: Partial<Record<"color" | "metallic" | "roughness" | "opacity" | "emission" | "normal", BlendTexture>>;
};

type Link = { from: Node; socket: Node };
type Tree = { nodes: Node[]; into: Map<bigint, Link> };

const rgb = (v: number[]): [number, number, number] => [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0];
const socketName = (s: Node) => s.str("name");

function readTree(owner: Node): Tree | null {
  const nt = owner.ptr("nodetree");
  if (!nt) return null;
  const into = new Map<bigint, Link>();
  for (const l of nt.list("links")) {
    const from = l.ptr("fromnode"), socket = l.ptr("fromsock"), to = l.target("tosock");
    if (from && socket && to) into.set(to.address, { from, socket });
  }
  return { nodes: [...nt.list("nodes")], into };
}

function input(node: Node, ...names: string[]): Node | null {
  const sockets = [...node.list("inputs")];
  for (const n of names) {
    const s = sockets.find((x) => socketName(x) === n);
    if (s) return s;
  }
  return null;
}

const value = (s: Node | null, fallback: number) => {
  const v = s?.ptr("default_value");
  return v?.has("value") ? v.num("value") : fallback;
};
const values = (s: Node | null, fallback: number[]) => {
  const v = s?.ptr("default_value")?.nums("value");
  return v?.length ? v : fallback;
};

export class MaterialReader {
  readonly images: BlendImage[] = [];
  private readonly imageIndex = new Map<bigint, number>();

  constructor(private readonly warn: (message: string) => void) {}

  private image(img: Node): number {
    const known = this.imageIndex.get(img.block.address);
    if (known !== undefined) return known;
    const packed = img.ptr("packedfile") ?? [...img.list("packedfiles")][0]?.ptr("packedfile") ?? null;
    const data = packed?.target("data");
    const space = img.sub("colorspace_settings")?.str("name") ?? "sRGB";
    const i = this.images.push({
      name: img.name,
      path: img.str("name", "filepath"),
      bytes: data ? new Uint8Array(img.file.data(data)).subarray(0, packed!.num("size")) : null,
      srgb: !/non-color|raw|linear/i.test(space),
    }) - 1;
    this.imageIndex.set(img.block.address, i);
    return i;
  }

  /** Follow colour-ish links back to an image texture. */
  private texture(tree: Tree, socket: Node | null, depth = 0): BlendTexture | "vertexColor" | null {
    const link = socket && tree.into.get(socket.block.address);
    if (!link || depth > 12) return null;
    const { from } = link;
    const kind = from.str("idname");
    if (kind === "ShaderNodeTexImage") {
      const img = from.ptr("id");
      if (!img) return null;
      return { image: this.image(img), clamp: (from.ptr("storage")?.num("extension") ?? 0) !== 0, ...this.mapping(tree, from) };
    }
    if (kind === "ShaderNodeVertexColor" || kind === "ShaderNodeAttribute") return "vertexColor";
    // Colour corrections, mixes, reroutes, separate/combine: the first linked input that leads to an image.
    for (const s of from.list("inputs")) {
      const t = this.texture(tree, s, depth + 1);
      if (t) return t;
    }
    return null;
  }

  private mapping(tree: Tree, tex: Node): Pick<BlendTexture, "repeat" | "offset" | "rotation"> {
    const map = tree.into.get(input(tex, "Vector")?.block.address ?? 0n)?.from;
    if (map?.str("idname") !== "ShaderNodeMapping") return { repeat: [1, 1], offset: [0, 0], rotation: 0 };
    const s = values(input(map, "Scale"), [1, 1, 1]), l = values(input(map, "Location"), [0, 0, 0]);
    return { repeat: [s[0], s[1]], offset: [l[0], l[1]], rotation: values(input(map, "Rotation"), [0, 0, 0])[2] };
  }

  read(mat: Node): BlendMaterial {
    const m: BlendMaterial = {
      name: mat.name, color: [mat.num("r"), mat.num("g"), mat.num("b")], metallic: mat.num("metallic"),
      roughness: mat.has("roughness") ? mat.num("roughness") : 0.5, opacity: 1, transmission: 0, ior: 1.5,
      emission: [0, 0, 0], emissionStrength: 0, normalScale: 1, vertexColor: false, maps: {},
    };
    // `use_nodes` is always on since 5.0, where the flag is no longer kept up to date.
    const tree = mat.num("use_nodes") || mat.file.version >= 500 ? readTree(mat) : null;
    if (!tree) return m;
    const output = tree.nodes.filter((n) => n.str("idname") === "ShaderNodeOutputMaterial")
      .sort((a, b) => (b.num("flag") & 64) - (a.num("flag") & 64))[0]; // NODE_DO_OUTPUT: the active output
    const surface = output && input(output, "Surface");
    const shader = surface && this.shader(tree, surface);
    if (!shader) {
      if (surface && tree.into.has(surface.block.address)) this.warn(`Material "${m.name}" uses a shader setup the preview can't read; showing its viewport colour.`);
      return m;
    }
    this.apply(tree, shader, m);
    return m;
  }

  /** The shader node that best stands for the surface: through mixes and adds, principled first. */
  private shader(tree: Tree, socket: Node, depth = 0): Node | null {
    const from = tree.into.get(socket.block.address)?.from;
    if (!from || depth > 12) return null;
    if (/^ShaderNode(BsdfPrincipled|BsdfDiffuse|BsdfAnisotropic|BsdfGlossy|BsdfGlass|BsdfRefraction|BsdfTransparent|Emission)$/.test(from.str("idname"))) return from;
    const found = [...from.list("inputs")].map((s) => this.shader(tree, s, depth + 1)).filter((n): n is Node => n !== null);
    return found.find((n) => n.str("idname") === "ShaderNodeBsdfPrincipled") ?? found.find((n) => n.str("idname") !== "ShaderNodeBsdfTransparent") ?? found[0] ?? null;
  }

  private apply(tree: Tree, sh: Node, m: BlendMaterial) {
    const kind = sh.str("idname");
    const map = (slot: keyof BlendMaterial["maps"], socket: Node | null) => {
      const t = this.texture(tree, socket);
      if (t === "vertexColor") {
        if (slot === "color") m.vertexColor = true;
      } else if (t) m.maps[slot] = t;
      return t !== null;
    };
    const color = input(sh, "Base Color", "Color");
    const base = rgb(values(color, [0.8, 0.8, 0.8]));
    if (kind === "ShaderNodeEmission") {
      m.color = [0, 0, 0];
      m.emission = map("emission", color) ? [1, 1, 1] : base;
      m.emissionStrength = value(input(sh, "Strength"), 1);
      return;
    }
    m.color = map("color", color) ? [1, 1, 1] : base;
    if (color && tree.into.has(color.block.address) && !m.maps.color && !m.vertexColor) {
      this.warn(`Material "${m.name}" has a procedural colour; the preview shows a flat one.`);
      m.color = base;
    }
    m.metallic = kind === "ShaderNodeBsdfPrincipled" ? value(input(sh, "Metallic"), 0) : /Glossy|Anisotropic/.test(kind) ? 1 : 0;
    m.roughness = kind === "ShaderNodeBsdfDiffuse" ? 1 : value(input(sh, "Roughness"), 0.5);
    if (map("metallic", input(sh, "Metallic"))) m.metallic = 1;
    if (kind !== "ShaderNodeBsdfDiffuse" && map("roughness", input(sh, "Roughness"))) m.roughness = 1;
    m.ior = value(input(sh, "IOR"), 1.5);
    m.transmission = /Glass|Refraction/.test(kind) ? 1 : value(input(sh, "Transmission Weight", "Transmission"), 0);
    if (kind === "ShaderNodeBsdfTransparent") m.opacity = 0;
    const alpha = input(sh, "Alpha");
    m.opacity = map("opacity", alpha) ? 1 : kind === "ShaderNodeBsdfTransparent" ? 0 : value(alpha, 1);
    const emission = input(sh, "Emission Color", "Emission");
    if (emission) {
      m.emissionStrength = value(input(sh, "Emission Strength"), 1);
      if (m.emissionStrength > 0) m.emission = map("emission", emission) ? [1, 1, 1] : rgb(values(emission, [0, 0, 0]));
    }
    const normal = tree.into.get(input(sh, "Normal")?.block.address ?? 0n)?.from;
    if (normal?.str("idname") === "ShaderNodeNormalMap" && map("normal", input(normal, "Color"))) {
      m.normalScale = value(input(normal, "Strength"), 1);
    }
  }

  /** World background as one linear colour (an HDRI background is reported, not loaded). */
  world(world: Node | null): [number, number, number] | null {
    if (!world) return null;
    const flat: [number, number, number] = [world.num("horr"), world.num("horg"), world.num("horb")];
    const tree = world.num("use_nodes") || world.file.version >= 500 ? readTree(world) : null;
    const bg = tree?.nodes.find((n) => n.str("idname") === "ShaderNodeBackground");
    if (!tree || !bg) return flat;
    const color = input(bg, "Color");
    if (color && tree.into.has(color.block.address)) {
      this.warn("The world background uses a texture; the preview lights the scene with a neutral studio instead.");
      return null;
    }
    const s = value(input(bg, "Strength"), 1);
    return rgb(values(color, [0.05, 0.05, 0.05]).map((c) => c * s));
  }
}
