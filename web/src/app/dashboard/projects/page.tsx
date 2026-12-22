import type { Metadata } from "next";
import Link from "next/link";
import { requireAccount } from "@/lib/auth";
import { listProjects, serializeProject, storageLimit, storageUsed } from "@/lib/projects";
import { ProjectList } from "@/components/projects/project-list";

export const metadata: Metadata = { title: "Projects" };

export default async function ProjectsPage() {
  const { org } = await requireAccount();
  const [rows, usedBytes] = await Promise.all([listProjects(org.id), storageUsed(org.id)]);
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Projects</h1>
        <p className="text-muted-foreground mt-1 text-sm">
          Scene files with their history. Push from the command line or an agent, and see every version in the browser. To look at a file without uploading it, use the <Link href="/view" className="underline underline-offset-4">viewer</Link>.
        </p>
      </div>
      <ProjectList projects={rows.map(serializeProject)} storage={{ usedBytes, limitBytes: storageLimit(org) }} />
    </div>
  );
}
