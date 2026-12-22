import { parsePackage } from "@rendahq/spec";
import { expect, it } from "vitest";
import { DEFAULT_SETTINGS, RenderSettings, settingsPackage } from "@/lib/render-settings";

const pkg = (s: Partial<RenderSettings>) => parsePackage({
  version: 1, assets: { a: { uri: `asset://${"a".repeat(64)}`, format: "blend", path: "a.blend" } }, scene: { root: "a" },
  ...settingsPackage(RenderSettings.parse({ ...DEFAULT_SETTINGS, ...s })),
});

it("turns the Render dialog's choices into a valid package", () => {
  expect(pkg({ quality: "final", transparent: true })).toMatchObject({ render: { quality: "final", resolution: [1920, 1080] }, output: { format: "png", transparent: true } });
  expect(pkg({ kind: "turntable" })).toMatchObject({ animation: { frames: [1, 96], fps: 24, turntable: { revolutions: 1 } }, output: { format: "mp4" } });
  expect(pkg({ kind: "turntable", transparent: true }).output).toMatchObject({ format: "webm", transparent: true });
});

it("leaves camera and lighting to the scene", () => {
  expect(settingsPackage(DEFAULT_SETTINGS)).not.toHaveProperty("camera");
  expect(settingsPackage(DEFAULT_SETTINGS)).not.toHaveProperty("environment");
});

it("refuses settings the dialog doesn't offer", () => {
  expect(RenderSettings.safeParse({ ...DEFAULT_SETTINGS, resolution: [100000, 1] }).success).toBe(false);
  expect(RenderSettings.safeParse({ ...DEFAULT_SETTINGS, engine: "x" }).success).toBe(false);
});
