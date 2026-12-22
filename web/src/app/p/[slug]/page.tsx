import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { SiteHeader } from "@/components/site-header";
import { PublicProject } from "@/components/projects/public-project";
import { ApiError } from "@/lib/errors";
import { publicDetail } from "@/lib/projects";

// Shared by the metadata and the page within one request.
const load = cache(async (slug: string) => {
  try {
    return await publicDetail(slug);
  } catch (e) {
    if (e instanceof ApiError && e.code === "not_found") notFound();
    throw e;
  }
});

export async function generateMetadata({ params }: PageProps<"/p/[slug]">): Promise<Metadata> {
  const { project } = await load((await params).slug);
  // Shared by link: search engines shouldn't list it.
  return { title: project.name, robots: { index: false } };
}

/** A published project. Public: anyone with the link. */
export default async function PublicProjectPage({ params }: PageProps<"/p/[slug]">) {
  const detail = await load((await params).slug);
  return (
    <>
      <SiteHeader />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6"><PublicProject {...detail} /></main>
    </>
  );
}
