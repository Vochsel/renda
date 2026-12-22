"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { baseName, defaultEntry, isSceneFile, proxyPathFor } from "@/lib/viewer/formats";
import type { ViewerFile } from "@/lib/viewer/files";
import { SceneViewer } from "./scene-viewer";

type Opened = { id: number; files: ViewerFile[]; entry: string };

/** Drop a scene (or its whole folder) and look at it. Nothing leaves the browser. */
export function LocalViewer() {
  const [opened, setOpened] = useState<Opened | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const count = useRef(0);
  const filePicker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);

  useEffect(() => () => opened?.files.forEach((f) => URL.revokeObjectURL(f.url)), [opened?.id]); // eslint-disable-line react-hooks/exhaustive-deps -- a new drop, not a new entry

  const open = (picked: { path: string; file: File }[]) => {
    const entry = defaultEntry(picked.map((p) => p.path));
    if (!entry) return setProblem(picked.length ? "None of those files is a 3D scene this viewer knows." : null);
    setProblem(null);
    setOpened({ id: ++count.current, entry, files: picked.map(({ path, file }) => ({ path, size: file.size, url: URL.createObjectURL(file) })) });
  };
  const fromInput = (list: FileList | null) => open([...(list ?? [])].map((file) => ({ file, path: file.webkitRelativePath.split("/").slice(1).join("/") || file.name })));
  const scenes = opened?.files.map((f) => f.path).filter(isSceneFile) ?? [];
  const proxy = opened?.files.find((f) => f.path === proxyPathFor(opened.entry));

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-3"
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={async (e) => {
        e.preventDefault();
        setOver(false);
        open(await dropped(e.dataTransfer));
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="mr-auto text-lg font-semibold">View a 3D file</h1>
        {scenes.length > 1 && opened && (
          <select aria-label="Scene" className="border-input bg-background h-8 max-w-60 rounded-lg border px-2 text-sm" value={opened.entry} onChange={(e) => setOpened({ ...opened, entry: e.target.value })}>
            {scenes.map((s) => <option key={s}>{s}</option>)}
          </select>
        )}
        <Button variant="outline" onClick={() => filePicker.current?.click()}>Open files</Button>
        <Button variant="outline" onClick={() => folderPicker.current?.click()}>Open folder</Button>
        <input ref={filePicker} type="file" multiple hidden aria-label="Files" onChange={(e) => fromInput(e.target.files)} />
        <input ref={(el) => { folderPicker.current = el; el?.setAttribute("webkitdirectory", ""); }} type="file" hidden aria-label="Folder" onChange={(e) => fromInput(e.target.files)} />
      </div>
      {problem && <p role="alert" className="text-destructive text-sm">{problem}</p>}
      {opened ? (
        <SceneViewer
          className={cn("min-h-80 flex-1", over && "border-ring")}
          files={opened.files}
          entry={opened.entry}
          version={String(opened.id)}
          proxy={proxy ? { file: proxy, label: baseName(proxy.path), version: String(opened.id) } : null}
          onExport={{ label: "Save GLB", run: async (glb) => save(glb, `${baseName(opened.entry).replace(/\.[^.]+$/, "")}.glb`) }}
        />
      ) : (
        <button type="button" onClick={() => filePicker.current?.click()} className={cn("text-muted-foreground hover:bg-muted/40 grid min-h-80 flex-1 place-items-center rounded-lg border border-dashed p-6 text-center text-sm", over && "border-ring bg-muted/40")}>
          <span className="max-w-md">
            Drop a scene here, with its textures if it has any.
            <br />
            Blender, USD, glTF, FBX, OBJ, STL, PLY, 3MF, COLLADA, three.js scenes and scripts, and Gaussian splats. Files stay on your computer.
          </span>
        </button>
      )}
    </div>
  );
}

function save(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Every file in a drop, folders included. */
async function dropped(data: DataTransfer): Promise<{ path: string; file: File }[]> {
  // Entries must be taken before the first await; the DataTransfer empties afterwards.
  const entries = [...data.items].map((i) => i.webkitGetAsEntry()).filter((e) => e !== null);
  const out: { path: string; file: File }[] = [];
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.name.startsWith(".")) return;
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push({ path: entry.fullPath.replace(/^\//, ""), file });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    // readEntries returns at most 100 at a time.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      for (const e of batch) await walk(e);
    }
  };
  for (const e of entries) await walk(e);
  return out;
}
