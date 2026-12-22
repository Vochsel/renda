import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireAccount } from "@/lib/auth";
import { ApiError } from "@/lib/errors";
import { getProject, getVersion, listRenders, listVersions, serializeProject, serializeVersion, versionDetail } from "@/lib/projects";
import { ProjectList } from "@/components/projects/project-list";
import { ProjectView } from "@/components/projects/project-view";
import { deleteProjectAction, estimateAction, headVersion, proxyUploadAction, publishAction, renderAction, renderProxyAction, setProxyAction } from "../actions";

const actions = {
  head: headVersion, publish: publishAction, render: renderAction, estimate: estimateAction, proxyUpload: proxyUploadAction, setProxy: setProxyAction,
  renderProxy: renderProxyAction, remove: deleteProjectAction,
};

export async function generateMetadata({ params }: PageProps<"/dashboard/projects/[slug]">): Promise<Metadata> {
  return { title: (await params).slug };
}

/** The project and the version asked for (`null` before the first push); an unknown one is a 404. */
async function load(orgId: string, slug: string, ref: string) {
  try {
    const project = await getProject(orgId, slug);
    return { project, version: project.head ? await getVersion(project, ref) : null };
  } catch (e) {
    if (e instanceof ApiError && e.code === "not_found") notFound();
    throw e;
  }
}

export default async function ProjectPage({ params, searchParams }: PageProps<"/dashboard/projects/[slug]">) {
  const { org } = await requireAccount();
  const { v } = await searchParams;
  const pinned = typeof v === "string";
  const { project, version } = await load(org.id, (await params).slug, pinned ? v : "head");
  if (!version) {
    return (
      <div className="space-y-6">
        <h1 className="text-xl font-semibold">{project.name}</h1>
        <ProjectList projects={[]} />
      </div>
    );
  }
  const [detail, versions, renders] = await Promise.all([versionDetail(project, version), listVersions(project), listRenders(org.id, version)]);
  return <ProjectView project={serializeProject(project)} version={detail} pinned={pinned} versions={versions.map(serializeVersion)} renders={renders} actions={actions} />;
}
