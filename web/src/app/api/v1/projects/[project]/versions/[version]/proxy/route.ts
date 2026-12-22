import { api, readJson } from "@/lib/http";
import { authenticate } from "@/lib/auth";
import { rateLimit } from "@/lib/ratelimit";
import { getProject, getVersion, ProxyBody, renderProxy, setProxy } from "@/lib/projects";

export const maxDuration = 300;

/** Give a version a GLB proxy: `{sha256}` of an uploaded one, or `{render: true}` to have Blender make it (uses credit). */
export const POST = api(async (req, ctx: RouteContext<"/api/v1/projects/[project]/versions/[version]/proxy">) => {
  const { keyId, org, user } = await authenticate(req);
  await rateLimit("api_write_key", keyId);
  const { project: ref, version } = await ctx.params;
  const body = ProxyBody.parse(await readJson(req));
  const project = await getProject(org.id, ref);
  const v = await getVersion(project, version);
  if ("sha256" in body) return Response.json({ proxy: await setProxy(org, project, v, body.sha256, body.entry) }, { status: 201 });
  return Response.json({ job: await renderProxy(org, user?.id ?? null, project, v, body) }, { status: 201 });
});
