/** Public identity of the deployment. Change here when the domain / repo / npm scope changes. */
export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://renda.vochsel.com").replace(/\/$/, "");
/** GitHub repo slug used by `npx skills add` and `/plugin marketplace add`. (Repo not created yet.) */
export const GITHUB_REPO = "vochsel/renda";
/** The CLI install script at the repo root, served by GitHub. */
export const INSTALL_SCRIPT_URL = "https://raw.githubusercontent.com/Vochsel/renda/main/install.sh";
export const NPM_SCOPE = "@rendahq";
