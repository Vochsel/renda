# Renda agent skills

Skills that teach agents to render 3D scenes and videos with Renda, bundled as a
Claude Code plugin together with the `@rendahq/mcp` server.

| Skill | Use it for |
|---|---|
| `renda` | Entry point: rendering any 3D file, MCP vs CLI, draft→final workflow, reading results |
| `renda-onboarding` | Zero to first render: one-command setup, anonymous trial + claim link, email signup, buying credit, billing link |
| `renda-package` | Writing `.renda.json` packages: camera, lighting, materials, engines, per-format quirks |
| `renda-video` | Turntables, animations, HyperFrames compositions, 3D inside HyperFrames |
| `renda-projects` | Hosting scene files git-style: push, clone, versions, live viewer page, publishing |
| `renda-cost` | Billing model, estimates, keeping renders cheap |

## Install

**The CLI these skills drive**, from GitHub (there's no hosted service or published package right now):

```sh
curl -fsSL https://raw.githubusercontent.com/Vochsel/renda/main/install.sh | sh -s -- --python   # local rendering (needs uv)
curl -fsSL https://raw.githubusercontent.com/Vochsel/renda/main/install.sh | sh                  # or the client for a Renda server: push, clone, MCP (needs Node 20+)
```

Or with git: `git clone https://github.com/Vochsel/renda.git && uv tool install -e ./renda/core`.

**skills.sh** (any agent the `skills` CLI supports):

```sh
npx skills add vochsel/renda                 # all skills
npx skills add vochsel/renda -s renda -a cursor
```

**Claude Code plugin** (skills + MCP server). The repo root has `.claude-plugin/marketplace.json`
pointing at this directory, which is the plugin root (`.claude-plugin/plugin.json`, `.mcp.json`):

```sh
/plugin marketplace add vochsel/renda
/plugin install renda@renda
```

**Skills only, by hand**: copy the folders into `~/.claude/skills/` (user) or `.claude/skills/` (project):
`cp -r skills/renda* ~/.claude/skills/`.

**MCP**: needs a hosted `web/` deployment, which isn't running right now (see `mcp/README.md`).

## Layout

```
skills/
  .claude-plugin/plugin.json   plugin manifest (skills: "./", mcpServers: ./.mcp.json)
  .mcp.json                    runs npx -y @rendahq/mcp
  renda/SKILL.md
  renda-onboarding/SKILL.md
  renda-package/SKILL.md + references/
  renda-video/SKILL.md
  renda-projects/SKILL.md
  renda-cost/SKILL.md
```
