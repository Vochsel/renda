"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { CopyButton } from "@/components/copy-button";
import { fmtAgo } from "@/lib/format";
import type { publicDetail } from "@/lib/projects";
import { FileList, Renders, VersionViewer } from "./version-parts";

const POLL_MS = 5000;

export function PublicProject({ project, version, renders }: Awaited<ReturnType<typeof publicDetail>>) {
  const router = useRouter();
  const [entry, setEntry] = useState<string | null>(null);
  const shown = entry && version.files.some((f) => f.path === entry) ? entry : version.entry;

  // Published as "always the latest", or republished: move along with it.
  useEffect(() => {
    const t = setInterval(async () => {
      if (document.hidden) return;
      const res = await fetch(`/api/v1/public/projects/${project.slug}?only=version`).catch(() => null);
      if (res?.ok && ((await res.json()) as { number: number }).number !== version.number) router.refresh();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [project.slug, version.number, router]);

  const clone = `renda clone ${project.url}`;
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">{project.name}</h1>
        <p className="text-muted-foreground mt-0.5 text-sm">Version {version.number} · {version.message} · {fmtAgo(version.createdAt)}</p>
      </div>
      <VersionViewer id={`${project.slug}:${version.number}`} version={version} entry={shown} />
      <Renders renders={renders} />
      <FileList version={version} shown={shown} onOpen={setEntry} />
      <div className="flex items-center gap-3">
        <code className="bg-muted/60 min-w-0 flex-1 truncate rounded px-2 py-1 font-mono text-xs">{clone}</code>
        <CopyButton text={clone} />
        <Link href="/docs" className="text-muted-foreground shrink-0 text-xs hover:underline">Install the CLI</Link>
      </div>
    </div>
  );
}
