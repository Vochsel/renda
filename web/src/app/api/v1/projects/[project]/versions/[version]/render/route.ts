import { api, readJson } from "@/lib/http";
import { authenticate } from "@/lib/auth";
import { rateLimit } from "@/lib/ratelimit";
import { getProject, getVersion, RenderBody, renderVersion } from "@/lib/projects";
import { clientOf, track } from "@/lib/posthog";

/** Render a version's scene. `package` takes any Renda package fields; the scene itself is filled in. */
export const POST = api(async (req, ctx: RouteContext<"/api/v1/projects/[project]/versions/[version]/render">) => {
  const { keyId, org, user } = await authenticate(req);
  await rateLimit("api_write_key", keyId);
  const { project: ref, version } = await ctx.params;
  const body = RenderBody.parse(await readJson(req));
  const project = await getProject(org.id, ref);
  const job = await renderVersion(org, user?.id ?? null, project, await getVersion(project, version), body);
  track("project_rendered", { userId: user?.id, orgId: org.id }, { project_id: project.id, job_id: job.id, cached: job.cached, client: clientOf(req) });
  return Response.json(job, { status: 201 });
});
