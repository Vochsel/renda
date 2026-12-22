/** The browser .blend reader against what Blender itself evaluates (testdata/generate_blend_fixtures.py). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readBlendScene, type BlendScene } from "@/lib/viewer/blend/scene";
import { BlendError, BlendFile } from "@/lib/viewer/blend/file";

const DIR = join(__dirname, "../../testdata/scenes");
const load = (name: string) => readBlendScene(new Uint8Array(readFileSync(join(DIR, name))));

type Reference = { name: string; matrix: number[]; triangles: number; min: number[]; max: number[]; area: number };

function measure(scene: BlendScene) {
  return scene.objects.flatMap((o) => {
    if (o.kind !== "mesh") return [];
    const p = scene.meshes[o.mesh].positions, m = o.matrix;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    let area = 0;
    for (let i = 0; i < p.length; i += 3) for (let r = 0; r < 3; r++) {
      const v = m[r] * p[i] + m[4 + r] * p[i + 1] + m[8 + r] * p[i + 2] + m[12 + r];
      min[r] = Math.min(min[r], v);
      max[r] = Math.max(max[r], v);
    }
    for (let i = 0; i < p.length; i += 9) {
      const a = [0, 1, 2].map((k) => p[i + 3 + k] - p[i + k]), b = [0, 1, 2].map((k) => p[i + 6 + k] - p[i + k]);
      area += Math.hypot(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]) / 2;
    }
    return [{ name: o.name, matrix: m, triangles: p.length / 9, min, max, area }];
  });
}
const close = (a: number[], b: number[], digits: number) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], digits));

describe.each(["4.2", "4.5", "5.3"])("Blender %s", (v) => {
  it("matches Blender's evaluated meshes: transforms, instances, modifiers, visibility", async () => {
    const ours = measure(await load(`blend/features-${v}.blend`));
    const ref = (JSON.parse(readFileSync(join(DIR, `blend/features-${v}.json`), "utf8")).meshes as Reference[]);
    const byPlace = (a: { name: string; min: number[] }, b: { name: string; min: number[] }) => a.name.localeCompare(b.name) || a.min[1] - b.min[1];
    ours.sort(byPlace);
    ref.sort(byPlace);
    expect(ours.map((o) => o.name)).toEqual(ref.map((r) => r.name)); // nothing hidden or excluded, every instance once
    ours.forEach((o, i) => {
      close(o.matrix, ref[i].matrix, 4);
      if (o.name === "Solidified") return; // reported as skipped, below
      expect(o.triangles, o.name).toBe(ref[i].triangles);
      close(o.min, ref[i].min, 3);
      close(o.max, ref[i].max, 3);
      expect(o.area, o.name).toBeCloseTo(ref[i].area, 3);
    });
  });

  it("reads materials, packed and external images, camera, lights and world", async () => {
    const s = await load(`blend/features-${v}.blend`);
    const mat = (n: string) => s.materials.find((m) => m.name === n)!;
    expect(mat("Gold")).toMatchObject({ metallic: 1 });
    close(mat("Red").color, [0.8, 0.05, 0.05], 5);
    expect(mat("Glass").opacity).toBeCloseTo(0.4);
    expect(mat("Glow").emissionStrength).toBe(2);
    const packed = s.images[mat("Packed").maps.color!.image], external = s.images[mat("External").maps.color!.image];
    expect([...packed.bytes!.subarray(1, 4)]).toEqual([80, 78, 71]); // PNG
    expect(external.bytes).toBeNull();
    expect(external.path).toMatch(/^\/\/textures.external\.png$/);
    expect(s.camera).toMatchObject({ lens: 42, ortho: null });
    expect(s.objects.flatMap((o) => (o.kind === "light" ? [o.light.type] : [])).sort()).toEqual(["area", "point", "spot", "sun"]);
    close(s.world!, [0.05, 0.06, 0.08], 5);
    const tex = s.objects.find((o) => o.name === "Textured")!;
    expect(tex.kind === "mesh" && s.meshes[tex.mesh].groups.length).toBe(2);
  });

  it("says what it doesn't show", async () => {
    const { warnings } = await load(`blend/features-${v}.blend`);
    expect(warnings).toEqual(expect.arrayContaining([
      "Solidify modifier not applied on Solidified.", "1 text object isn't drawn in the source preview.",
    ]));
    expect(warnings).toHaveLength(2);
  });
});

it("refuses files that aren't usable .blends with a readable reason", async () => {
  const bytes = await BlendFile.open(new Uint8Array(readFileSync(join(DIR, "blend/features-4.5.blend"))));
  await expect(readBlendScene(new TextEncoder().encode("solid not a blend file"))).rejects.toThrow(BlendError);
  await expect(readBlendScene(bytes.bytes.slice(0, 200_000))).rejects.toThrow(/truncated/);
});
