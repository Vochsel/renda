import { readBlendScene, type BlendScene } from "./scene";

/** Parses .blend files off the main thread, so a large file doesn't freeze the page while it opens. */
export type BlendReply = { ok: true; scene: BlendScene } | { ok: false; error: string };

addEventListener("message", async (e: MessageEvent<ArrayBuffer>) => {
  const reply = (r: BlendReply, transfer: Transferable[] = []) => (postMessage as (m: unknown, t: Transferable[]) => void)(r, transfer);
  try {
    const scene = await readBlendScene(new Uint8Array(e.data));
    const buffers = new Set<Transferable>();
    for (const m of scene.meshes) for (const a of [m.positions, m.normals, m.uvs, m.colors]) if (a) buffers.add(a.buffer as ArrayBuffer);
    for (const i of scene.images) if (i.bytes) buffers.add(i.bytes.buffer as ArrayBuffer);
    reply({ ok: true, scene }, [...buffers]);
  } catch (err) {
    reply({ ok: false, error: (err as Error).message });
  }
});
