import { z } from "zod";
import { api, readJson } from "@/lib/http";
import { authenticate } from "@/lib/auth";
import { rateLimit } from "@/lib/ratelimit";
import { deleteProject, getProject, renameProject, serializeProject } from "@/lib/projects";
import { clientOf, track } from "@/lib/posthog";

type Ctx = RouteContext<"/api/v1/projects/[project]">;

/** `{project}` is the slug or the prj_ id everywhere. */
export const GET = api(async (req, ctx: Ctx) => {
  const { org } = await authenticate(req);
  return Response.json(serializeProject(await getProject(org.id, (await ctx.params).project)));
});

export const PATCH = api(async (req, ctx: Ctx) => {
  const { keyId, org } = await authenticate(req);
  await rateLimit("api_write_key", keyId);
  const { name } = z.object({ name: z.string().trim().min(1).max(100) }).parse(await readJson(req));
  return Response.json(serializeProject(await renameProject(org.id, (await ctx.params).project, name)));
});

/** Deletes every version and the public page; can't be undone. */
export const DELETE = api(async (req, ctx: Ctx) => {
  const { keyId, org, user } = await authenticate(req);
  await rateLimit("api_write_key", keyId);
  const out = await deleteProject(org.id, (await ctx.params).project);
  track("project_deleted", { userId: user?.id, orgId: org.id }, { project_id: out.id, client: clientOf(req) });
  return Response.json(out);
});
