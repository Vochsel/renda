import { api } from "@/lib/http";
import { getPublished, publicDetail } from "@/lib/projects";

/** A published project, no key needed: what /p/<slug> shows and `renda clone <link>` downloads. `?only=version` is a cheap poll. */
export const GET = api(async (req, ctx: RouteContext<"/api/v1/public/projects/[slug]">) => {
  const { slug } = await ctx.params;
  if (new URL(req.url).searchParams.get("only") === "version") {
    return Response.json({ number: (await getPublished(slug)).version.number });
  }
  return Response.json(await publicDetail(slug));
});
