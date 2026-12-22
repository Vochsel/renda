/**
 * Install / onboarding snippets shared by the landing page, /docs and /llms.txt.
 * Keep commands here so every surface stays in sync.
 */
import { SITE_URL, GITHUB_REPO, INSTALL_SCRIPT_URL, NPM_SCOPE } from "./site";

export const CLI_PACKAGE = `${NPM_SCOPE}/cli`;
export const MCP_PACKAGE = `${NPM_SCOPE}/mcp`;

export const installSnippets = {
  /** Installs `renda` from GitHub: git + Node 20, no npx or npm package. */
  sh: [
    `curl -fsSL ${INSTALL_SCRIPT_URL} | sh`,
    `renda init                         # trial or sign in, MCP + skills for your agent`,
    `renda render chair.blend --res 1920x1080`,
  ],
  /** The same by hand; the one to use on Windows, where install.sh does not run. */
  git: [
    `git clone https://github.com/${GITHUB_REPO}.git`,
    `cd renda`,
    `npm install -g pnpm`,
    `pnpm install --filter "${NPM_SCOPE}/cli..."`,
    `pnpm --filter "${NPM_SCOPE}/cli..." build`,
    `npm install -g ./cli               # adds the renda command`,
  ],
  /** Node path: no install needed. */
  npx: [
    `npx ${CLI_PACKAGE} init            # trial or sign in, MCP + skills for your agent`,
    `npx ${CLI_PACKAGE} render chair.blend --res 1920x1080`,
  ],
  /** Python path: same commands, plus local rendering. */
  uvx: [
    `uvx renda trial                    # workspace + API key, no signup (buy credit to render)`,
    `uvx renda render chair.blend --cloud --res 1920x1080`,
  ],
  /** Paste this into any agent. */
  agentPrompt: `set up renda — ${SITE_URL}/llms.txt`,
  mcp: {
    claudeCode: `claude mcp add renda -- npx -y ${MCP_PACKAGE}`,
    remoteUrl: `${SITE_URL}/api/mcp`,
    json: {
      mcpServers: { renda: { command: "npx", args: ["-y", MCP_PACKAGE] } },
    },
  },
  skills: `npx skills add ${GITHUB_REPO}`,
  plugin: [`/plugin marketplace add ${GITHUB_REPO}`, `/plugin install renda@renda`],
} as const;

export type InstallSnippets = typeof installSnippets;
