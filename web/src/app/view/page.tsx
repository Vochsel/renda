import type { Metadata } from "next";
import { SiteHeader } from "@/components/site-header";
import { LocalViewer } from "@/components/projects/local-viewer";

export const metadata: Metadata = {
  title: "View a 3D file",
  description: "Open .blend, USD, glTF, FBX, three.js and splat files in your browser. Files stay on your computer.",
};

export default function ViewPage() {
  return (
    <div className="flex h-dvh flex-col">
      <SiteHeader />
      <main className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col gap-3 px-4 py-4">
        <LocalViewer />
      </main>
    </div>
  );
}
