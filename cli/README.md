# @rendahq/cli

> **Self-hosting for now.** There's no hosted Renda service at the moment, and `@rendahq/cli`, `@rendahq/mcp`
> and the `renda` PyPI package aren't published. This package is the client for a hosted `web/` deployment. To render, install the Python CLI from GitHub:
> `git clone https://github.com/Vochsel/renda.git && uv tool install -e ./renda/core`, then see
> [llms.txt](https://github.com/Vochsel/renda/blob/main/llms.txt).

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/Vochsel/renda/main/install.sh | sh
```

Needs git and Node 20+; no npx, npm package or sudo. It clones the repo to `~/.local/share/renda`, builds this CLI
and puts `renda` in `~/.local/bin`. Run it again to update; `| sh -s -- --uninstall` removes it. Or with git (use this on Windows):

```bash
npm install -g pnpm
git clone https://github.com/Vochsel/renda.git && cd renda
pnpm install --filter "@rendahq/cli..."
pnpm --filter "@rendahq/cli..." build
npm install -g ./cli
```

Then point it at your server: `export RENDA_API_URL=https://your-renda.example.com`.

## Use

Render 3D files and scenes in the [Renda](https://renda.vochsel.com) cloud from your terminal or agent.
Installs as `renda` (and `rendahq`).

```bash
renda init                             # trial workspace (no signup) → MCP server + skills for Claude Code / Cursor / Codex
renda render model.glb                 # uploads, renders, downloads to ./renders
```

| | |
|---|---|
| `init [--agent claude-code\|cursor\|codex\|all] [--yes] [--trial] [--remote]` | auth (trial if none), MCP config, skills, AGENTS.md note (with `--yes` or consent) |
| `mcp` · `mcp add\|remove [--agent …] [--remote]` | run the stdio MCP server, or (un)install it |
| `trial` · `claim` | anonymous trial workspace ($0 credit, 1920px max, 7 days unless claimed) and its claim link |
| `signup <email>` · `verify <code>` · `login` · `logout` | accounts (email code, or browser device flow) |
| `whoami` · `balance` · `usage` · `billing [--amount N] [--portal]` | account, prepaid credit, spend, checkout link to buy credit ($5–$1000) |
| `render <file\|pkg> [--res WxH] [--quality …] [--engine …] [--frames a-b] [--format …] [-o dir] [--no-wait] [--max-minutes N] [--local]` | cloud render; `--local` hands off to the Python CLI in `core/` (Blender/Mitsuba on this machine) |
| `estimate <file\|pkg>` · `jobs [id] [--cancel] [--download dir]` | cost before rendering; job status/outputs |
| `push [dir] [-m msg] [--watch]` · `clone <project\|link>` · `pull [--mine\|--theirs]` · `status` · `log` · `diff [N] [M]` · `checkout <N>` | host scene folders git-style (below) |
| `publish [--latest] [--off]` · `render` (no file) · `proxy` · `projects [delete <project>]` | public page, renders and GLB proxy of a pushed version; list or delete projects |
| `validate <pkg>` · `new <file>` | package tools |
| `video <hyperframes-dir> [--var key=value …] [--vars json] [--quality draft\|looks\|delivery]` | HyperFrames video; `--var clipUrl=./robot.glb` renders a turntable first and drops it into the composition, `--var clipUrl=job:<id>` reuses a render |

## Hosting scenes

Renda can be the remote for a folder of scene files: `.blend`, USD, glTF, textures, three.js code, anything.

```bash
cd robot-arm
renda push -m "Blocked out"      # uploads the folder, prints a link with a live 3D viewer
renda push --watch               # push on every save; open pages update by themselves
renda log                        # 3 · 2 · 1
renda checkout 1 && renda push   # go back
renda publish                    # a public page that anyone can view and clone
renda clone https://…/p/robot-arm-x7k2p
```

Files are stored by content hash, so a push uploads only what changed. A version is a complete snapshot and never
changes. It isn't git, though: there are no branches or merges. If someone else pushed first, `renda pull` brings
their files in, and stops if you both changed the same one until you pass `--mine` or `--theirs`. Dotfiles, `renders/`,
`node_modules/` and Blender backups are skipped; `.rendaignore` (`.gitignore` syntax) skips more.

## Output and credentials

When stdout isn't a TTY (or with `--json`) every command prints one JSON object:
`{"status": "ok", …, "next": [...]}` or `{"status": "error", "reason", "message", "hint", "next"}`.
Exit codes: 0 ok, 1 error, 2 usage, 3 auth needed, 4 payment required. API keys are never printed.

Credentials: `~/.config/renda/credentials.json` (shared with the Python CLI and `@rendahq/mcp`),
or `RENDA_API_KEY`. API: `RENDA_API_URL` (default `https://renda.vochsel.com`).
