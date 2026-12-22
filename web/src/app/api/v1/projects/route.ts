import { api, readJson } from "@/lib/http";
import { authenticate } from "@/lib/auth";
import { rateLimit } from "@/lib/ratelimit";
import { createProject, CreateProjectBody, listProjects, serializeProject, storageLimit, storageUsed } from "@/lib/projects";
import { clientOf, track } from "@/lib/posthog";

export const GET = api(async (req) => {
  const { org } = await authenticate(req);
  const [rows, usedBytes] = await Promise.all([listProjects(org.id), storageUsed(org.id)]);
  return Response.json({ projects: rows.map(serializeProject), storage: { usedBytes, limitBytes: storageLimit(org) } });
});

export const POST = api(async (req) => {
  const { keyId, org, user } = await authenticate(req);
  await rateLimit("api_write_key", keyId);
  const project = await createProject(org.id, CreateProjectBody.parse(await readJson(req)));
  track("project_created", { userId: user?.id, orgId: org.id }, { project_id: project.id, client: clientOf(req) });
  return Response.json(serializeProject(project), { status: 201 });
});
