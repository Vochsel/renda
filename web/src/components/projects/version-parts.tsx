"use client";

import { fmtBytes } from "@/lib/format";
import type { VersionDetail, VersionRender } from "@/lib/projects";
import { isSceneFile, proxyPathFor } from "@/lib/viewer/formats";
import { SceneViewer, type SceneViewerProps } from "./scene-viewer";

const PROXY_LABEL = { upload: "Saved from the browser", render: "Made by Blender, with every modifier applied", file: "Pushed with the scene" };

export function VersionViewer({ id, version, entry, onExport }: { id: string; version: VersionDetail; entry: string | null; onExport?: SceneViewerProps["onExport"] }) {
  if (!entry) {
    return <p className="text-muted-foreground rounded-lg border border-dashed p-8 text-center text-sm">This version has no 3D scene to show.</p>;
  }
  const own = entry === version.entry && version.proxy?.status === "ready" ? version.proxy : null;
  const beside = version.files.find((f) => f.path === proxyPathFor(entry));
  const proxy = own ? { file: { path: proxyPathFor(entry), url: own.url, size: own.size }, label: PROXY_LABEL[own.source], version: own.sha256 }
    : beside ? { file: beside, label: PROXY_LABEL.file, version: beside.sha256 } : null;
  return <SceneViewer className="h-[min(70vh,36rem)]" files={version.files} entry={entry} version={id} proxy={proxy} onExport={onExport} />;
}

export function Renders({ renders, href }: { renders: VersionRender[]; href?: (jobId: string) => string }) {
  if (!renders.length) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-medium">Renders of this version</h2>
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {renders.map((r) => {
          const image = r.thumbUrl ?? (r.contentType?.startsWith("image/") ? r.url : null);
          return (
            <li key={r.id}>
              <a href={href ? href(r.id) : r.url ?? undefined} className="bg-muted/40 hover:border-ring grid aspect-video place-items-center overflow-hidden rounded-lg border text-xs">
                {/* eslint-disable-next-line @next/next/no-img-element -- presigned R2 URL */}
                {image ? <img src={image} alt={r.name ?? "Render"} className="h-full w-full object-contain" />
                  : <span className="text-muted-foreground">{r.status === "succeeded" ? (r.url ? "Open" : "Expired") : r.status === "rendering" ? `${Math.round(r.progress * 100)}%` : r.status}</span>}
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function FileList({ version, shown, onOpen }: { version: VersionDetail; shown: string | null; onOpen: (path: string) => void }) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-medium">{version.fileCount === 1 ? "1 file" : `${version.fileCount} files`}, {fmtBytes(version.totalBytes)}</h2>
      <ul className="divide-border max-h-96 divide-y overflow-auto rounded-lg border text-sm">
        {version.files.map((f) => (
          <li key={f.path} className="flex items-center gap-3 px-3 py-2">
            <span className="min-w-0 flex-1 truncate font-mono text-xs" title={f.path}>{f.path}</span>
            {isSceneFile(f.path) && (f.path === shown ? <span className="text-xs">Showing</span> : <button type="button" className="text-xs underline underline-offset-4" onClick={() => onOpen(f.path)}>Show</button>)}
            <a href={f.url} download className="text-muted-foreground text-xs hover:underline">{fmtBytes(f.size)}</a>
          </li>
        ))}
      </ul>
    </section>
  );
}
