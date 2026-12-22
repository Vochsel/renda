import Link from "next/link";
import { Code } from "@/components/code";
import { fmtAgo, fmtBytes } from "@/lib/format";
import { installSnippets } from "@/lib/install-snippets";
import type { ProjectSummary } from "@/lib/projects";

export function ProjectList({ projects, storage }: { projects: ProjectSummary[]; storage?: { usedBytes: number; limitBytes: number } }) {
  return (
    <>
      {projects.length > 0 && (
        <ul className="divide-border divide-y rounded-lg border text-sm">
          {projects.map((p) => (
            <li key={p.id} className="flex items-center gap-3 px-3 py-2.5">
              <Link href={`/dashboard/projects/${p.slug}`} className="min-w-0 flex-1 truncate font-medium hover:underline">{p.name}</Link>
              {p.published && <a href={p.published.url} className="text-muted-foreground text-xs hover:underline">Public</a>}
              <span className="text-muted-foreground w-20 text-right text-xs tabular-nums">{p.head ? `Version ${p.head}` : "Empty"}</span>
              <span className="text-muted-foreground w-16 text-right text-xs">{fmtAgo(p.updatedAt)}</span>
            </li>
          ))}
        </ul>
      )}
      <section className="space-y-2">
        <h2 className="text-sm font-medium">{projects.length ? "Push another folder" : "Push your first scene"}</h2>
        <Code>{`${projects.length ? "" : `${installSnippets.sh[0]}\n`}cd my-scene\nrenda push -m "First version"     # add --watch to push on every save`}</Code>
        {storage && <p className="text-muted-foreground text-xs">Using {fmtBytes(storage.usedBytes)} of {fmtBytes(storage.limitBytes)}. Files shared between versions count once.</p>}
      </section>
    </>
  );
}
