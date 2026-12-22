/** The Render dialog's choices, shared by the dialog and the server action that turns them into a package. */
import { z } from "zod";
import { ENGINES, RESOLUTIONS } from "./playground";

const FPS = 24;
export const TURNTABLE_SECONDS = 4;

export const RenderSettings = z.object({
  kind: z.enum(["still", "turntable"]),
  resolution: z.tuple([z.number().int().min(16).max(8192), z.number().int().min(16).max(8192)]),
  quality: z.enum(["draft", "standard", "final"]),
  engine: z.enum(ENGINES),
  transparent: z.boolean(),
});
export type RenderSettings = z.infer<typeof RenderSettings>;

export const DEFAULT_SETTINGS: RenderSettings = { kind: "still", resolution: RESOLUTIONS[1].value, quality: "standard", engine: "auto", transparent: false };

/** Camera and lighting are left out, so a scene that has its own keeps them. */
export function settingsPackage(s: RenderSettings): Record<string, unknown> {
  const render = { engine: s.engine, resolution: s.resolution, quality: s.quality };
  if (s.kind === "still") return { render, output: { format: "png", transparent: s.transparent } };
  return {
    render,
    animation: { frames: [1, TURNTABLE_SECONDS * FPS], fps: FPS, turntable: { revolutions: 1 } },
    output: { format: s.transparent ? "webm" : "mp4", transparent: s.transparent },
  };
}
