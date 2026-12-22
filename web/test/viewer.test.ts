import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FileSet, normalizePath } from "@/lib/viewer/files";
import { defaultEntry, isSceneFile, isSelfContained, previewKind, proxyPathFor } from "@/lib/viewer/formats";
import { SANDBOX_CSP } from "@/lib/viewer/sandbox";
import { SITE_THREE_VERSION } from "@/lib/viewer/three-version";

const file = (path: string) => ({ path, url: `https://r2.example/${path}?sig`, size: 1 });

describe("which file is the scene", () => {
  it("prefers the shallowest, most source-like file and ignores proxies and modules", () => {
    expect(defaultEntry(["out/a.blend", "shot.glb", "shot.proxy.glb", "readme.md"])).toBe("shot.glb");
    expect(defaultEntry(["shot.proxy.glb", "shot.usda", "shot.blend", "tex/a.png"])).toBe("shot.blend");
    expect(defaultEntry(["package.json", "lib/util.js", "main.js"])).toBe("main.js");
    expect(defaultEntry(["package.json", "util.js", "a.png"])).toBeNull();
    expect(defaultEntry(["Game.uproject", "Content/Map.umap"])).toBe("Game.uproject");
  });
  it("knows what the browser opens", () => {
    expect(previewKind("a/scene.json")).toBe("threejs");
    expect(previewKind("package.json")).toBeNull();
    expect(previewKind("x.uproject")).toBeNull();
    expect(isSceneFile("x.uproject")).toBe(true);
    expect(proxyPathFor("a/b.v2.blend")).toBe("a/b.v2.proxy.glb");
  });
  it("knows when a render needs more than the one file", () => {
    expect(isSelfContained("a.blend", ["a.blend", "a.proxy.glb", "notes.md"])).toBe(true);
    expect(isSelfContained("a.blend", ["a.blend", "tex/wood.png"])).toBe(false);
    expect(isSelfContained("a.glb", ["a.glb", "tex/wood.png"])).toBe(true);
    expect(isSelfContained("main.js", ["main.js"])).toBe(false);
  });
});

describe("FileSet", () => {
  const set = new FileSet([file("shots/scene.gltf"), file("shots/scene.bin"), file("textures/Oak Wood.png")]);
  it("maps a loader's relative requests to signed URLs", () => {
    const base = set.baseUrl("shots/");
    expect(set.resolve(`${base}scene.bin`)).toBe(file("shots/scene.bin").url);
    expect(set.resolve(`${base}../textures/oak%20wood.png`)).toBe(file("textures/Oak Wood.png").url);
  });
  it("finds absolute and foreign paths by name, and never lets a scene fetch another site", () => {
    expect(set.resolve("C:\\work\\textures\\Oak Wood.png")).toBe(file("textures/Oak Wood.png").url);
    expect(set.resolve("https://evil.example/track.png")).toMatch(/^data:/);
    expect([...set.missing]).toEqual(["track.png"]);
  });
  it("keeps paths inside the project", () => expect(normalizePath("../../a/./b\\..\\c.png")).toBe("a/c.png"));
});

describe("code scene sandbox", () => {
  it("is isolated by its own headers", () => {
    expect(SANDBOX_CSP).toContain("sandbox allow-scripts;");
    expect(SANDBOX_CSP).not.toContain("allow-same-origin");
    expect(SANDBOX_CSP).toContain("connect-src blob: data:;");
  });
  it("loads the three.js version the app is built with", () => {
    expect(JSON.parse(readFileSync("package.json", "utf8")).dependencies.three).toBe(SITE_THREE_VERSION);
  });
});
