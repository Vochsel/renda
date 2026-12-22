"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { AutoRefresh } from "@/components/auto-refresh";
import { CopyButton } from "@/components/copy-button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader,
  AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import type { ActionError, ActionResult } from "@/lib/action-result";
import { fmtAgo, fmtBytes } from "@/lib/format";
import type { ProjectSummary, VersionDetail, VersionRender, VersionSummary } from "@/lib/projects";
import type { UploadTicket } from "@/lib/uploads";
import type { RenderSettings } from "@/lib/render-settings";
import { cn } from "@/lib/utils";
import { baseName, previewKind } from "@/lib/viewer/formats";
import { RenderDialog, type RenderEstimate } from "./render-dialog";
import { FileList, Renders, VersionViewer } from "./version-parts";

export type ProjectActions = {
  head: (slug: string) => Promise<ActionResult<number>>;
  publish: (slug: string, input: { version?: number; latest: boolean } | null) => Promise<ActionResult<void>>;
  estimate: (slug: string, version: number, entry: string, settings: RenderSettings) => Promise<ActionResult<RenderEstimate>>;
  render: (slug: string, version: number, entry: string, settings: RenderSettings) => Promise<ActionResult<string>>;
  proxyUpload: (slug: string, file: { size: number; sha256: string }) => Promise<ActionResult<UploadTicket>>;
  setProxy: (slug: string, version: number, entry: string, sha256: string) => Promise<ActionResult<void>>;
  renderProxy: (slug: string, version: number, entry: string) => Promise<ActionResult<void>>;
  remove: (slug: string) => Promise<ActionResult<void>>;
};
type Props = {
  project: ProjectSummary;
  version: VersionDetail;
  /** Showing a version chosen from the history, so don't follow new pushes. */
  pinned: boolean;
  versions: VersionSummary[];
  renders: VersionRender[];
  actions: ProjectActions;
};

const POLL_MS = 3000;

export function ProjectView({ project, version, pinned, versions, renders, actions }: Props) {
  const router = useRouter();
  const [error, setError] = useState<ActionError | null>(null);
  const [busy, start] = useTransition();
  const [entry, setEntry] = useState<string | null>(null);
  const shown = entry && version.files.some((f) => f.path === entry) ? entry : version.entry;
  // A saved proxy belongs to the version's main scene.
  const main = shown === version.entry;
  const run = (fn: () => Promise<ActionResult<unknown>>) => start(async () => {
    const r = await fn();
    setError(r.ok ? null : r.error);
    if (r.ok) router.refresh();
  });

  // Follow pushes: when the project moves on, re-render with the new version. The viewer keeps its camera.
  useEffect(() => {
    if (pinned) return;
    const t = setInterval(async () => {
      if (document.hidden) return;
      const r = await actions.head(project.slug).catch(() => null);
      if (r?.ok && r.data !== version.number) router.refresh();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [pinned, actions, project.slug, version.number, router]);

  const saveProxy = async (glb: Blob) => {
    const bytes = await glb.arrayBuffer();
    const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const ticket = unwrap(await actions.proxyUpload(project.slug, { size: bytes.byteLength, sha256 }));
    if (!ticket.exists) {
      const put = await fetch(ticket.uploadUrl, { method: "PUT", headers: ticket.uploadHeaders, body: glb });
      if (!put.ok) throw new Error(`Uploading the proxy failed (HTTP ${put.status}).`);
    }
    unwrap(await actions.setProxy(project.slug, version.number, version.entry!, sha256));
    router.refresh();
  };

  const working = version.proxy?.status === "running" || renders.some((r) => !["succeeded", "failed", "canceled"].includes(r.status));
  const canConvert = version.entry && previewKind(version.entry) !== "code";
  return (
    <div className="space-y-6">
      <AutoRefresh active={working} ms={4000} />
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto min-w-0">
          <h1 className="truncate text-xl font-semibold">{project.name}</h1>
          <p className="text-muted-foreground mt-0.5 text-sm">
            Version {version.number} · {version.message} · {fmtAgo(version.createdAt)}
            {pinned && version.number !== project.head && <> · <Link href={`/dashboard/projects/${project.slug}`} className="underline underline-offset-4">Go to latest</Link></>}
          </p>
        </div>
        {shown && (
          <RenderDialog
            scene={baseName(shown)}
            busy={busy}
            estimate={(s) => actions.estimate(project.slug, version.number, shown, s)}
            onRender={(s) => run(() => actions.render(project.slug, version.number, shown, s))}
          />
        )}
        <Publish project={project} version={version} busy={busy} onPublish={(input) => run(() => actions.publish(project.slug, input))} />
      </div>
      {error && (
        <div role="alert" className="border-destructive/40 rounded-lg border px-3 py-2 text-sm">
          <p className="text-destructive">{error.message}</p>
          {error.code === "proxy_needed" && <p className="text-muted-foreground mt-1">Press &ldquo;Save as proxy&rdquo; in the viewer, then render again.</p>}
        </div>
      )}
      {project.published && (
        <div className="bg-muted/40 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-2 text-sm">
          <span>{project.published.latest ? "Public, always the latest version" : `Public at version ${project.published.version}`}</span>
          <a href={project.published.url} className="text-muted-foreground min-w-0 flex-1 truncate font-mono text-xs hover:underline">{project.published.url}</a>
          <CopyButton text={project.published.url} />
        </div>
      )}
      <VersionViewer
        id={`${project.id}:${version.number}`}
        version={version}
        entry={shown}
        onExport={main && version.proxy?.status !== "ready" ? { label: "Save as proxy", run: saveProxy } : undefined}
      />
      {main && canConvert && (
        <p className="text-muted-foreground text-xs">
          {version.proxy?.status === "running" ? <>Blender is <Link className="underline underline-offset-4" href={`/dashboard/jobs/${version.proxy.jobId}`}>making the proxy</Link>.</>
            : version.proxy?.status === "failed" ? <>Making the proxy <Link className="underline underline-offset-4" href={`/dashboard/jobs/${version.proxy.jobId}`}>failed</Link>.</>
            : version.proxy ? null : "If the preview is missing modifiers or text, "}
          {version.proxy?.status !== "running" && version.proxy?.status !== "ready" && (
            <Button variant="link" size="xs" className="h-auto p-0 text-xs underline" disabled={busy} onClick={() => run(() => actions.renderProxy(project.slug, version.number, version.entry!))}>
              {version.proxy ? "Try again" : "have Blender make a proxy"}
            </Button>
          )}
          {!version.proxy && " (uses render credit)."}
        </p>
      )}
      <Renders renders={renders} href={(id) => `/dashboard/jobs/${id}`} />
      <div className="grid gap-6 lg:grid-cols-2">
        <section className="space-y-2">
          <h2 className="text-sm font-medium">History</h2>
          <ul className="divide-border max-h-96 divide-y overflow-auto rounded-lg border text-sm">
            {versions.map((v) => (
              <li key={v.number}>
                <Link
                  href={v.number === project.head ? `/dashboard/projects/${project.slug}` : `/dashboard/projects/${project.slug}?v=${v.number}`}
                  aria-current={v.number === version.number ? "true" : undefined}
                  className={cn("hover:bg-muted/50 flex items-center gap-3 px-3 py-2", v.number === version.number && "bg-muted")}
                >
                  <span className="text-muted-foreground w-8 text-xs tabular-nums">{v.number}</span>
                  <span className="min-w-0 flex-1 truncate">{v.message}</span>
                  <span className="text-muted-foreground text-xs">{fmtBytes(v.totalBytes)}</span>
                  <span className="text-muted-foreground w-14 text-right text-xs">{fmtAgo(v.createdAt)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
        <FileList version={version} shown={shown} onOpen={setEntry} />
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t pt-4">
        <code className="bg-muted/60 min-w-0 flex-1 truncate rounded px-2 py-1 font-mono text-xs">renda clone {project.slug}</code>
        <CopyButton text={`renda clone ${project.slug}`} />
        <Link href="/docs" className="text-muted-foreground shrink-0 text-xs hover:underline">Install the CLI</Link>
        <Remove project={project} onRemove={() => start(async () => {
          const r = await actions.remove(project.slug);
          if (r.ok) router.push("/dashboard/projects");
          else setError(r.error);
        })} />
      </div>
    </div>
  );
}

function unwrap<T>(r: ActionResult<T>): T {
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
}

function Publish({ project, version, busy, onPublish }: { project: ProjectSummary; version: VersionDetail; busy: boolean; onPublish: (input: { version?: number; latest: boolean } | null) => void }) {
  const showsThis = project.published && !project.published.latest && project.published.version === version.number;
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild><Button variant="outline" disabled={busy}>{project.published ? "Sharing" : "Publish"}</Button></AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{project.published ? "Change what's public" : `Publish ${project.name}?`}</AlertDialogTitle>
          <AlertDialogDescription>Anyone with the link can view this project and download its source files, without an account.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          {project.published && <AlertDialogAction variant="outline" onClick={() => onPublish(null)}>Unpublish</AlertDialogAction>}
          {!project.published?.latest && <AlertDialogAction variant="outline" onClick={() => onPublish({ latest: true })}>Always the latest</AlertDialogAction>}
          {!showsThis && <AlertDialogAction onClick={() => onPublish({ version: version.number, latest: false })}>Version {version.number}</AlertDialogAction>}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function Remove({ project, onRemove }: { project: ProjectSummary; onRemove: () => void }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild><Button variant="ghost" size="sm">Delete project</Button></AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {project.name}?</AlertDialogTitle>
          <AlertDialogDescription>All {project.head} versions and the public page go. This can&apos;t be undone.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onRemove}>Delete</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
