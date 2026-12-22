import { api, readJson } from "@/lib/http";
import { authenticate } from "@/lib/auth";
import { rateLimit } from "@/lib/ratelimit";
import { CommitBody, commitVersion, getProject, listVersions, serializeVersion } from "@/lib/projects";
import { clientOf, track } from "@/lib/posthog";

type Ctx = RouteContext<"/api/v1/projects/[project]/versions">;

/** Hashes new uploads before committing; big pushes answer 503 `verifying` and continue on the next call. */
export const maxDuration = 300;

export const GET = api(async (req, ctx: Ctx) => {
  const { org } = await authenticate(req);
  const project = await getProject(org.id, (await ctx.params).project);
  const q = new URL(req.url).searchParams;
  const rows = await listVersions(project, { limit: Number(q.get("limit")) || undefined, before: Number(q.get("before")) || undefined });
  return Response.json({ head: project.head, versions: rows.map(serializeVersion) });
});

export const POST = api(async (req, ctx: Ctx) => {
  const { keyId, org, user } = await authenticate(req);
  await rateLimit("api_write_key", keyId);
  const project = await getProject(org.id, (await ctx.params).project);
  const version = await commitVersion(org, user?.id ?? null, project, CommitBody.parse(await readJson(req)));
  track("project_pushed", { userId: user?.id, orgId: org.id }, { project_id: project.id, version: version.number, files: version.fileCount, bytes: version.totalBytes, client: clientOf(req) });
  return Response.json(serializeVersion(version), { status: 201 });
});
