---
name: renda-projects
description: Use Renda as a remote for 3D scene files, git-style: push a folder of .blend, USD, glTF, textures or three.js code, get a link with a live 3D viewer in the browser, keep every version, compare and restore versions, clone and pull elsewhere, publish a public page, and render a chosen version. Use this skill whenever the user wants to host, share, version, back up, sync, publish or "send a link to" a scene or 3D project, asks for git or version control for .blend or other binary scene files, wants a live preview that follows their saves, or gives a Renda /p/ or /dashboard/projects/ link to open or clone.
---

# Hosted scene projects

A project is a folder of source files stored on a Renda server. Every push is a complete, immutable
version. Files are stored by content hash, so pushing a 2 GB folder after changing one texture uploads one
texture. Each project has a page where the scene opens in the browser, and can have a public page.

> Projects need a running deployment of `web/`. There is no hosted Renda service at the moment, so ask the
> user which server to use and set `RENDA_API_URL`. The Python CLI in `core/` has no project commands; use
> the Node CLI or the MCP tools. Install the Node CLI (git and Node 20+, no npx) with
> `curl -fsSL https://raw.githubusercontent.com/Vochsel/renda/main/install.sh | sh`.

## Which interface

| Task | CLI | MCP |
|---|---|---|
| Save a folder as the next version (creates the project) | `renda push -m "…"` | `renda_push` |
| Keep pushing on every save | `renda push --watch` | — |
| Get a project, or a public link | `renda clone <slug or link>` | `renda_clone` |
| What changed here | `renda status`, `renda diff` | `renda_project_status` |
| Get newer versions | `renda pull` | `renda_pull` |
| History, compare | `renda log`, `renda diff 3 5` | `renda_project_log`, `renda_project_diff` |
| Put an old version back | `renda checkout 3`, then `renda push` | `renda_checkout`, then `renda_push` |
| Write a text file without a folder | — | `renda_write_project_files` |
| Files, proxy and renders of a version | — | `renda_get_project_version` |
| Render a version | `renda render` (no file) | `renda_render_project` |
| Make a GLB proxy | `renda proxy` | `renda_make_proxy` |
| Public page | `renda publish` | `renda_publish_project` |

Over remote MCP there is no filesystem, so the folder tools are missing: use `renda_write_project_files`
for text, and ask the user to run `renda push` for binaries.

## Habits that matter

- **Give the user the link.** Every push returns `project.url`. That page is the point of pushing.
- **Write a real message.** Binary files have no readable diff, so the message is the history.
- **Never pick a side for the user.** Binary scenes can't be merged. When a pull reports `pull_conflict`,
  show the listed files and ask whose to keep before using `--mine`/`--theirs` (`resolve`).
- **Ask before publishing.** The public page lets anyone with the link download the source files, not just
  look at them.
- **Check what's in the folder before the first push.** Dotfiles, `renders/`, `node_modules/` and Blender
  backups are left out. Put anything else that shouldn't be uploaded in `.rendaignore` (`.gitignore` syntax).

## Preview: source or proxy

The page reads the source file itself, in the browser: `.blend` (Blender 2.8 to 5.x), USD, glTF, FBX, OBJ, STL,
PLY, DAE, 3MF, splats, three.js JSON and code scenes. It's fast, but approximate for `.blend`: only simple
modifiers are applied, and geometry nodes, text and animation are not. The page lists what it left out.

Make a **proxy** when that matters. Blender opens the scene, applies everything and saves a GLB with the version.
You can also export one yourself and push it next to the scene as `<scene>.proxy.glb` (`Level.umap` →
`Level.proxy.glb`), which is how files the browser can't read (Unreal, Maya) get a preview.

## Rendering

Renders use the source file, with the project's textures, buffers, material libraries and linked scenes laid out
next to it as they were pushed. Relative paths work, so nothing has to be packed. A `.blend` with absolute paths
(`C:\work\oak.png`) finds its textures by name, as long as they are in the project.

Code scenes and formats no renderer opens (Unreal, Maya) answer `proxy_needed`: give the version a proxy first.

## Code scenes

A `scene.js` in the project runs live in a sandbox that can't call other sites or see the page around it. Files in
the project load by relative path, as they would from a web server:

```js
export default function ({ THREE, scene, camera, renderer, controls }) {
  const cube = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: "tomato" }));
  scene.add(cube, new THREE.HemisphereLight());
  return (time, delta) => { cube.rotation.y = time; };   // seconds
}
```

An ordinary three.js script that creates its own renderer works too.
