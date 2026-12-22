"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { Box, Camera, Grid3x3, Maximize, Pause, Play, Save, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ViewerFile } from "@/lib/viewer/files";
import { baseName, previewKind } from "@/lib/viewer/formats";
import type { SceneStats, Stage, StageOptions } from "@/lib/viewer/stage";
import { CodeScene } from "./code-scene";

export type SceneViewerProps = {
  files: ViewerFile[];
  /** Project path of the scene to open. */
  entry: string;
  /** Identifies the content. URLs are re-signed on every load, so this, not the URLs, decides when to reload. */
  version: string;
  /** A lighter GLB of the same scene, with everything the browser can't evaluate already applied. */
  proxy?: { file: ViewerFile; label: string; version: string } | null;
  /** Offered as a button once the source is open. Receives the scene as a binary glTF. */
  onExport?: { label: string; run: (glb: Blob) => Promise<void> };
  className?: string;
};

type Status = { state: "loading"; message: string } | { state: "ready" } | { state: "error"; message: string };

/** Realtime preview of a project's scene: the source file read in the browser, or its proxy. */
export function SceneViewer({ files, entry, version, proxy, onExport, className }: SceneViewerProps) {
  const kind = previewKind(entry);
  const [choice, setChoice] = useState<"source" | "proxy" | null>(null);
  // Source first: it's what was pushed. Formats the browser can't read start on the proxy.
  const mode = kind === null ? "proxy" : choice === "proxy" && proxy ? "proxy" : "source";
  const file = mode === "proxy" ? proxy?.file : files.find((f) => f.path === entry);
  const toggle = proxy && kind !== null && (
    <div role="group" aria-label="What to show" className="bg-muted flex rounded-lg p-0.5">
      {(["source", "proxy"] as const).map((m) => (
        <Button key={m} size="xs" variant={mode === m ? "outline" : "ghost"} aria-pressed={mode === m} title={m === "proxy" ? proxy.label : `${baseName(entry)}, read in your browser`} onClick={() => setChoice(m)}>
          {m === "source" ? "Source" : "Proxy"}
        </Button>
      ))}
    </div>
  );
  const frame = cn("bg-muted/30 relative isolate overflow-hidden rounded-lg border", className);

  if (!file) {
    return (
      <div className={cn(frame, "grid place-items-center p-6 text-center")}>
        <p className="text-muted-foreground max-w-sm text-sm">
          Browsers can&apos;t open {baseName(entry)} directly. Push a <span className="font-mono text-xs">.proxy.glb</span> next to it to preview it here.
        </p>
      </div>
    );
  }
  if (mode === "source" && kind === "code") {
    return <div className={frame}><CodeScene key={`${version}:${entry}`} files={files} entry={entry} toolbar={toggle} onExport={onExport} /></div>;
  }
  return <div className={frame}><StageView files={mode === "proxy" ? [file] : files} file={file} version={mode === "proxy" ? `proxy:${proxy?.version}` : version} toolbar={toggle} onExport={mode === "source" ? onExport : undefined} /></div>;
}

function StageView({ files, file, version, toolbar, onExport }: { files: ViewerFile[]; file: ViewerFile; version: string; toolbar: React.ReactNode; onExport: SceneViewerProps["onExport"] }) {
  const host = useRef<HTMLDivElement>(null);
  const stage = useRef<Stage | null>(null);
  const shownPath = useRef<string | null>(null);
  const [status, setStatus] = useState<Status>({ state: "loading", message: "Loading" });
  const [info, setInfo] = useState<{ stats: SceneStats; about: string | null; warnings: string[]; camera: boolean; lights: boolean; animated: boolean; splats: boolean } | null>(null);
  const [options, setOptions] = useState<StageOptions>({ lighting: "studio", wireframe: false, grid: false, playing: true });
  const set = (o: Partial<StageOptions>) => {
    setOptions((prev) => ({ ...prev, ...o }));
    stage.current?.set(o);
  };

  const open = useEffectEvent(async (signal: AbortSignal) => {
    if (!host.current) return;
    if (!document.createElement("canvas").getContext("webgl2")) return setStatus({ state: "error", message: "This browser can't show 3D (WebGL2 is off)." });
    setStatus({ state: "loading", message: "Loading" });
    try {
      const [{ Stage }, { loadScene }] = await Promise.all([import("@/lib/viewer/stage"), import("@/lib/viewer/load")]);
      signal.throwIfAborted();
      const s = (stage.current ??= new Stage(host.current));
      const loaded = await loadScene(file, files, s.renderer, {
        signal,
        onProgress: (m, f) => !signal.aborted && setStatus({ state: "loading", message: f ? `${m} ${Math.round(f * 100)}%` : m }),
      });
      const same = shownPath.current === file.path;
      const next: Partial<StageOptions> = same ? {} : { lighting: loaded.hasLights && loaded.authoredLighting ? "scene" : "studio", wireframe: false };
      s.set(next);
      const stats = await s.show(loaded, same);
      signal.throwIfAborted();
      setOptions((prev) => ({ ...prev, ...next }));
      shownPath.current = file.path;
      setInfo({ stats, about: loaded.about, warnings: loaded.warnings, camera: Boolean(loaded.camera), lights: loaded.hasLights, animated: loaded.animations.length > 0, splats: loaded.splats });
      setStatus({ state: "ready" });
    } catch (e) {
      if (!signal.aborted) setStatus({ state: "error", message: (e as Error).message || "This file couldn't be opened." });
    }
  });

  useEffect(() => {
    const abort = new AbortController();
    // Off the effect itself: opening starts by setting state.
    queueMicrotask(() => void open(abort.signal));
    return () => abort.abort();
  }, [version, file.path]);
  useEffect(() => () => {
    stage.current?.dispose();
    stage.current = null;
    shownPath.current = null;
  }, []);

  const exporter = useCallback(() => {
    if (!stage.current) throw new Error("The viewer isn't ready.");
    return stage.current.exportGlb();
  }, []);

  return (
    <>
      <div ref={host} className="absolute inset-0" data-viewer={status.state} />
      {status.state !== "ready" && <Overlay status={status} dim={info !== null} />}
      <div className="absolute inset-x-2 top-2 flex flex-wrap items-center gap-1.5">
        {toolbar}
        {info && status.state === "ready" && (
          <>
            <Tool label="Frame all" onClick={() => stage.current?.frame()}><Maximize /></Tool>
            {info.camera && <Tool label="Scene camera" onClick={() => stage.current?.useSceneCamera()}><Camera /></Tool>}
            {info.lights && <Tool label="Scene lights" pressed={options.lighting === "scene"} onClick={() => set({ lighting: options.lighting === "scene" ? "studio" : "scene" })}><Sun /></Tool>}
            {!info.splats && <Tool label="Wireframe" pressed={options.wireframe} onClick={() => set({ wireframe: !options.wireframe })}><Box /></Tool>}
            <Tool label="Grid" pressed={options.grid} onClick={() => set({ grid: !options.grid })}><Grid3x3 /></Tool>
            {info.animated && <Tool label={options.playing ? "Pause" : "Play"} onClick={() => set({ playing: !options.playing })}>{options.playing ? <Pause /> : <Play />}</Tool>}
            {onExport && !info.splats && <ExportButton {...onExport} glb={exporter} />}
          </>
        )}
      </div>
      {info && status.state === "ready" && (
        <div className="pointer-events-none absolute inset-x-2 bottom-2 flex items-end justify-between gap-3 text-xs">
          <p className="bg-background/80 text-muted-foreground rounded-md px-2 py-1 tabular-nums">
            {[
              baseName(file.path),
              info.about,
              !info.splats && `${info.stats.triangles.toLocaleString("en")} triangles`,
              info.stats.size.map((n) => Number(n.toPrecision(3)).toLocaleString("en")).join(" × "),
            ].filter(Boolean).join(" · ")}
          </p>
          <Warnings items={info.warnings} />
        </div>
      )}
    </>
  );
}

export function Overlay({ status, dim }: { status: Status; dim?: boolean }) {
  if (status.state === "ready") return null;
  return (
    <div role="status" className={cn("absolute inset-0 grid place-items-center p-6 text-center", dim && "bg-background/60")}>
      <p className={cn("max-w-md text-sm break-words", status.state === "error" ? "text-destructive" : "text-muted-foreground")}>
        {status.state === "loading" ? `${status.message}…` : status.message}
      </p>
    </div>
  );
}

export function Warnings({ items }: { items: string[] }) {
  if (!items.length) return null;
  return (
    <details className="bg-background/90 pointer-events-auto max-w-sm rounded-md border px-2 py-1">
      <summary className="cursor-pointer">{items.length === 1 ? "1 note" : `${items.length} notes`} on this preview</summary>
      <ul className="text-muted-foreground mt-1 max-h-40 list-disc space-y-1 overflow-auto pl-4">
        {items.map((w) => <li key={w}>{w}</li>)}
      </ul>
    </details>
  );
}

function Tool({ label, pressed, onClick, children }: { label: string; pressed?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <Button size="icon-sm" variant={pressed ? "default" : "outline"} title={label} aria-label={label} aria-pressed={pressed} onClick={onClick}>
      {children}
    </Button>
  );
}

export function ExportButton({ label, run, glb }: { label: string; run: (glb: Blob) => Promise<void>; glb: () => Promise<Blob> }) {
  const [state, setState] = useState<"idle" | "busy" | string>("idle");
  const go = async () => {
    setState("busy");
    try {
      await run(await glb());
      setState("idle");
    } catch (e) {
      setState((e as Error).message || "That didn't work.");
    }
  };
  return (
    <>
      <Button size="sm" variant="outline" disabled={state === "busy"} onClick={go}><Save />{state === "busy" ? "Working…" : label}</Button>
      {state !== "idle" && state !== "busy" && <span role="alert" className="text-destructive bg-background/80 rounded px-1.5 text-xs">{state}</span>}
    </>
  );
}
