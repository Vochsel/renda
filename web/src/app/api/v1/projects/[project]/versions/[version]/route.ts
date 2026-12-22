import { api } from "@/lib/http";
import { authenticate } from "@/lib/auth";
import { getProject, getVersion, listRenders, serializeProject, versionDetail } from "@/lib/projects";

/** `{version}` is a number, `head` or `published`. Files come with download URLs. */
export const GET = api(async (req, ctx: RouteContext<"/api/v1/projects/[project]/versions/[version]">) => {
  const { org } = await authenticate(req);
  const { project: ref, version } = await ctx.params;
  const project = await getProject(org.id, ref);
  const v = await getVersion(project, version);
  const [detail, renders] = await Promise.all([versionDetail(project, v), listRenders(org.id, v)]);
  return Response.json({ project: serializeProject(project), version: detail, renders });
});
