# @rendahq/cli

> **Self-hosting for now.** There's no hosted Renda service at the moment, and `@rendahq/cli`, `@rendahq/mcp`
> and the `renda` PyPI package aren't published. This package is the client for a hosted `web/` deployment. To render, install the Python CLI from GitHub:
> `git clone https://github.com/Vochsel/renda.git && uv tool install -e ./renda/core`, then see
> [llms.txt](https://github.com/Vochsel/renda/blob/main/llms.txt).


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
| `validate <pkg>` · `new <file>` | package tools |
| `video <hyperframes-dir> [--var key=value …] [--vars json] [--quality draft\|looks\|delivery]` | HyperFrames video; `--var clipUrl=./robot.glb` renders a turntable first and drops it into the composition, `--var clipUrl=job:<id>` reuses a render |

When stdout isn't a TTY (or with `--json`) every command prints one JSON object:
`{"status": "ok", …, "next": [...]}` or `{"status": "error", "reason", "message", "hint", "next"}`.
Exit codes: 0 ok, 1 error, 2 usage, 3 auth needed, 4 payment required. API keys are never printed.

Credentials: `~/.config/renda/credentials.json` (shared with the Python CLI and `@rendahq/mcp`),
or `RENDA_API_KEY`. API: `RENDA_API_URL` (default `https://renda.vochsel.com`).
