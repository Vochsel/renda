"use server";

import { revalidatePath } from "next/cache";
import { parsePackage } from "@rendahq/spec";
import { toActionResult } from "@/lib/action-result";
import { requireAccount } from "@/lib/auth";
import { estimatePriorities } from "@/lib/estimate";
import {
  deleteProject, getProject, getVersion, publishProject, registerUploads, renderProxy, renderVersion, setProxy, unpublishProject, versionPackage,
} from "@/lib/projects";
import { rateLimit } from "@/lib/ratelimit";
import { RenderSettings, settingsPackage } from "@/lib/render-settings";

/** The project page's buttons: the same library calls as /api/v1/projects, authenticated by the session. */
const act = <T>(fn: (a: Awaited<ReturnType<typeof requireAccount>>) => Promise<T>) => toActionResult("projects", async () => {
  const account = await requireAccount();
  await rateLimit("api_write_key", `session:${account.user.id}`);
  return fn(account);
});

/** Latest version number; polled so an open page follows pushes. */
export async function headVersion(slug: string) {
  return toActionResult("projects", async () => (await getProject((await requireAccount()).org.id, String(slug))).head);
}

export async function publishAction(slug: string, input: { version?: number; latest: boolean } | null) {
  return act(async ({ org }) => {
    await (input ? publishProject(org.id, slug, input) : unpublishProject(org.id, slug));
    revalidatePath(`/dashboard/projects/${slug}`);
  });
}

/** What a render with these settings would cost and take. Never reads the files. */
export async function estimateAction(slug: string, version: number, entry: string, settings: RenderSettings) {
  return toActionResult("projects", async () => {
    const { org } = await requireAccount();
    const project = await getProject(org.id, slug);
    const pkg = await versionPackage(project, await getVersion(project, version), { entry, package: settingsPackage(RenderSettings.parse(settings)) });
    const { standard } = estimatePriorities(parsePackage(pkg));
    return { costUsd: standard.estCostUsd, seconds: standard.estWallSeconds };
  });
}

export async function renderAction(slug: string, version: number, entry: string, settings: RenderSettings) {
  return act(async ({ org, user }) => {
    const project = await getProject(org.id, slug);
    const job = await renderVersion(org, user.id, project, await getVersion(project, version), { entry, package: settingsPackage(RenderSettings.parse(settings)), priority: "standard" });
    revalidatePath(`/dashboard/projects/${slug}`);
    return job.id;
  });
}

/** Step 1 of saving the open scene as a proxy: where to PUT it. */
export async function proxyUploadAction(slug: string, file: { size: number; sha256: string }) {
  return act(async ({ org }) => {
    await getProject(org.id, slug);
    const [ticket] = await registerUploads(org.id, [{ ...file, filename: "scene.proxy.glb", contentType: "model/gltf-binary" }]);
    return ticket;
  });
}

export async function setProxyAction(slug: string, version: number, entry: string, sha256: string) {
  return act(async ({ org }) => {
    const project = await getProject(org.id, slug);
    await setProxy(org, project, await getVersion(project, version), sha256, entry);
    revalidatePath(`/dashboard/projects/${slug}`);
  });
}

export async function renderProxyAction(slug: string, version: number, entry: string) {
  return act(async ({ org, user }) => {
    const project = await getProject(org.id, slug);
    await renderProxy(org, user.id, project, await getVersion(project, version), { entry });
    revalidatePath(`/dashboard/projects/${slug}`);
  });
}

export async function deleteProjectAction(slug: string) {
  return act(async ({ org }) => {
    await deleteProject(org.id, slug);
    revalidatePath("/dashboard/projects");
  });
}
