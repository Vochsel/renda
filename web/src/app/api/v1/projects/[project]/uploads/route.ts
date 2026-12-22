import { api, readJson } from "@/lib/http";
import { authenticate } from "@/lib/auth";
import { rateLimit } from "@/lib/ratelimit";
import { getProject, registerUploads, UploadsBody } from "@/lib/projects";

/** Like POST /api/v1/uploads for up to 200 files at once. PUT only those that come back with an `uploadUrl`. */
export const POST = api(async (req, ctx: RouteContext<"/api/v1/projects/[project]/uploads">) => {
  const { keyId, org } = await authenticate(req);
  await rateLimit("api_write_key", keyId);
  await getProject(org.id, (await ctx.params).project);
  const { files } = UploadsBody.parse(await readJson(req));
  return Response.json({ uploads: await registerUploads(org.id, files) });
});
