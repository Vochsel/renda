"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { FileSet, type ViewerFile } from "@/lib/viewer/files";
import { baseName, extOf } from "@/lib/viewer/formats";
import type { FromSandbox, SandboxFile, ToSandbox } from "@/lib/viewer/sandbox";
import { ExportButton, Overlay, Warnings, type SceneViewerProps } from "./scene-viewer";

/** What a page could load; a .blend sitting next to the script isn't sent in. */
const TYPES: Record<string, string> = {
  js: "text/javascript", mjs: "text/javascript", json: "application/json", glb: "model/gltf-binary", gltf: "model/gltf+json", bin: "application/octet-stream",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", avif: "image/avif", gif: "image/gif", svg: "image/svg+xml",
  hdr: "application/octet-stream", exr: "application/octet-stream", ktx2: "image/ktx2", obj: "text/plain", mtl: "text/plain", fbx: "application/octet-stream",
  stl: "model/stl", ply: "application/octet-stream", dae: "text/xml", usdz: "model/vnd.usdz+zip", glsl: "text/plain", vert: "text/plain", frag: "text/plain",
  wgsl: "text/plain", txt: "text/plain", css: "text/css", mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", mp4: "video/mp4", webm: "video/webm",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf",
};

/** Runs a project's own three.js code in the sandboxed page at /embed/scene (see lib/viewer/sandbox.ts). Remount to reload. */
export function CodeScene({ files, entry, toolbar, onExport }: { files: ViewerFile[]; entry: string; toolbar: React.ReactNode; onExport: SceneViewerProps["onExport"] }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const pending = useRef<{ resolve: (b: Blob) => void; reject: (e: Error) => void } | null>(null);
  const [status, setStatus] = useState<Parameters<typeof Overlay>[0]["status"]>({ state: "loading", message: "Loading" });
  const [missing, setMissing] = useState<string[]>([]);
  const send = (m: ToSandbox, transfer: Transferable[] = []) => frame.current?.contentWindow?.postMessage(m, "*", transfer);

  const receive = useEffectEvent(async (m: FromSandbox) => {
    if (m.type === "ready") {
      try {
        const set = new FileSet(files);
        const usable = files.filter((f) => TYPES[extOf(f.path)]);
        const loaded: SandboxFile[] = await Promise.all(usable.map(async (f) => ({ path: f.path, bytes: (await set.bytes(f)).slice().buffer as ArrayBuffer, type: TYPES[extOf(f.path)] })));
        send({ type: "run", entry, files: loaded }, loaded.map((f) => f.bytes));
      } catch (e) {
        setStatus({ state: "error", message: (e as Error).message });
      }
    } else if (m.type === "running") setStatus((s) => (s.state === "error" ? s : { state: "ready" }));
    else if (m.type === "error") setStatus({ state: "error", message: `The scene's code stopped: ${m.message}` });
    else if (m.type === "missing") setMissing((prev) => (prev.includes(m.path) ? prev : [...prev, m.path]));
    else if (m.type === "exported") pending.current?.resolve(new Blob([m.glb], { type: "model/gltf-binary" }));
    else if (m.type === "export-failed") pending.current?.reject(new Error(m.message));
  });

  useEffect(() => {
    // The frame's origin is opaque ("null"), so identify it by its window.
    const listen = (e: MessageEvent<FromSandbox>) => {
      if (e.source && e.source === frame.current?.contentWindow) void receive(e.data);
    };
    addEventListener("message", listen);
    // Set the address only once someone is listening for "ready".
    if (frame.current) frame.current.src = "/embed/scene";
    return () => removeEventListener("message", listen);
  }, []);

  const glb = () => new Promise<Blob>((resolve, reject) => {
    pending.current = { resolve, reject };
    send({ type: "export" });
  });

  return (
    <>
      <iframe ref={frame} title={`${baseName(entry)}, running`} sandbox="allow-scripts" className="absolute inset-0 h-full w-full border-0" data-viewer={status.state} />
      {status.state !== "ready" && <Overlay status={status} />}
      <div className="absolute inset-x-2 top-2 flex flex-wrap items-center gap-1.5">
        {toolbar}
        {onExport && status.state === "ready" && <ExportButton {...onExport} glb={glb} />}
      </div>
      <div className="pointer-events-none absolute inset-x-2 bottom-2 flex items-end justify-between gap-3 text-xs">
        <p className="bg-background/80 text-muted-foreground rounded-md px-2 py-1">{baseName(entry)} · running live in a sandbox</p>
        <Warnings items={missing.map((p) => `${p} isn't in this project.`)} />
      </div>
    </>
  );
}
