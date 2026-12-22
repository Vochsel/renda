import { api, readJson } from "@/lib/http";
import { authenticate } from "@/lib/auth";
import { rateLimit } from "@/lib/ratelimit";
import { PublishBody, publishProject, serializeProject, unpublishProject } from "@/lib/projects";
import { clientOf, track } from "@/lib/posthog";

type Ctx = RouteContext<"/api/v1/projects/[project]/publish">;

/** Make one version (default: the latest) public at a stable link. Anyone with the link can view and download its files. */
export const POST = api(async (req, ctx: Ctx) => {
  const { keyId, org, user } = await authenticate(req);
  await rateLimit("api_write_key", keyId);
  const project = await publishProject(org.id, (await ctx.params).project, PublishBody.parse(await readJson(req)));
  track("project_published", { userId: user?.id, orgId: org.id }, { project_id: project.id, latest: project.publishLatest, client: clientOf(req) });
  return Response.json(serializeProject(project));
});

export const DELETE = api(async (req, ctx: Ctx) => {
  const { keyId, org } = await authenticate(req);
  await rateLimit("api_write_key", keyId);
  return Response.json(serializeProject(await unpublishProject(org.id, (await ctx.params).project)));
});
