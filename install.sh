#!/bin/sh
# Install the renda CLI from GitHub, without npx or the npm registry package.
#
#   curl -fsSL https://raw.githubusercontent.com/Vochsel/renda/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/Vochsel/renda/main/install.sh | sh -s -- --python
#
# Clones the repo to ~/.local/share/renda, builds the CLI there and puts a `renda` command in ~/.local/bin.
# No sudo. Run it again to update.
set -eu

usage() {
  cat <<'USAGE'
Usage: install.sh [--python] [--ref <branch|tag|commit>] [--uninstall]

  (default)     Node CLI (cli/): push, clone and render against a Renda server. Needs git, Node 20+.
  --python      Python CLI (core/): render on this machine or your own Modal account. Needs git, uv.
  --ref <ref>   install this branch, tag or full commit (default: main)
  --uninstall   remove the command and the clone; keeps ~/.config/renda (your sign-in)

Environment: RENDA_HOME (clone, default ~/.local/share/renda), RENDA_BIN_DIR (default ~/.local/bin),
RENDA_REPO (git URL, for forks), RENDA_REF (same as --ref).
USAGE
}

say() { printf '%s\n' "$*" >&2; }
die() { say "renda install: $*"; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required. $2"; }

MARKER="# Written by renda's install.sh"
is_ours() { [ -f "$1" ] && grep -qF "$MARKER" "$1"; }

fetch_source() {
  if [ -d "$SRC/.git" ]; then
    say "Updating $SRC ($REF)"
    git -C "$SRC" remote set-url origin "$REPO"
  else
    [ ! -e "$SRC" ] || [ -z "$(ls -A "$SRC")" ] || die "$SRC exists and isn't a renda clone. Move it, or set RENDA_HOME."
    say "Cloning $REPO ($REF) to $SRC"
    git init -q "$SRC"
    git -C "$SRC" remote add origin "$REPO"
    # Only what the CLIs need: the web app and the test scenes are most of the repo's size.
    git -C "$SRC" sparse-checkout set cli mcp spec skills core worker
  fi
  git -C "$SRC" fetch -q --depth 1 --filter=blob:none origin "$REF" || die "couldn't fetch $REF from $REPO"
  git -C "$SRC" checkout -q --detach FETCH_HEAD || die "couldn't check out $REF. If you edited files in $SRC, undo or move them first."
}

run_pnpm() {
  version=$(sed -n 's/.*"packageManager": *"pnpm@\([^"+]*\).*/\1/p' "$SRC/package.json")
  if command -v npm >/dev/null 2>&1; then
    (cd "$SRC" && CI=true npm exec --yes -- "pnpm@$version" "$@" </dev/null >&2)
  else
    (cd "$SRC" && CI=true pnpm "$@" </dev/null >&2)
  fi
}

install_node() {
  need node "Install Node 20 or newer: https://nodejs.org"
  major=$(node -p 'process.versions.node.split(".")[0]')
  [ "$major" -ge 20 ] || die "Node 20 or newer is required, found $(node -v)."
  command -v npm >/dev/null 2>&1 || need pnpm "Install npm (it comes with Node) or pnpm: https://pnpm.io"
  if [ -e "$BIN" ] || [ -L "$BIN" ]; then
    is_ours "$BIN" || die "$BIN already exists and wasn't installed by this script. If it's the Python CLI, run \`uv tool uninstall renda\` first, or set RENDA_BIN_DIR to keep both."
  fi
  fetch_source
  say "Building"
  run_pnpm install --frozen-lockfile --silent --filter "@rendahq/cli..." || die "installing dependencies failed"
  run_pnpm --silent --filter "@rendahq/cli..." build || die "the build failed"
  mkdir -p "$BIN_DIR"
  entry=$(printf '%s' "$SRC/cli/dist/bin.js" | sed "s/'/'\\\\''/g")
  # Write then rename, so an interrupted update never leaves half a command behind.
  printf '#!/bin/sh\n%s\nexec node '\''%s'\'' "$@"\n' "$MARKER" "$entry" >"$BIN.tmp"
  chmod 755 "$BIN.tmp"
  mv -f "$BIN.tmp" "$BIN"
  "$BIN" --version >/dev/null || die "$BIN was installed but doesn't run"
}

install_python() {
  need uv "Install it: curl -LsSf https://astral.sh/uv/install.sh | sh"
  fetch_source
  if is_ours "$BIN"; then rm -f "$BIN"; fi
  # Editable, because --modal runs worker/selfhost.py from the clone.
  UV_TOOL_BIN_DIR="$BIN_DIR" uv tool install --quiet --reinstall-package renda -e "$SRC/core" || die "uv couldn't install $SRC/core"
}

uninstall() {
  if is_ours "$BIN"; then
    rm -f "$BIN"
  elif command -v uv >/dev/null 2>&1 && uv tool list --show-paths 2>/dev/null | grep -qF "($BIN)"; then
    uv tool uninstall --quiet renda
  fi
  if [ -d "$SRC/.git" ] && [ -f "$SRC/cli/package.json" ]; then rm -rf "$SRC"; fi
  say "Removed renda. Your sign-in is still in ~/.config/renda."
}

main() {
  flavour=node
  REF=${RENDA_REF:-main}
  REPO=${RENDA_REPO:-https://github.com/Vochsel/renda.git}
  while [ $# -gt 0 ]; do
    case $1 in
      --python) flavour=python ;;
      --ref) [ $# -ge 2 ] || die "--ref needs a value"; REF=$2; shift ;;
      --uninstall) flavour=uninstall ;;
      -h|--help) usage; exit 0 ;;
      *) usage >&2; die "unknown option $1" ;;
    esac
    shift
  done
  [ -n "${HOME:-}" ] || die "HOME isn't set"
  SRC=${RENDA_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/renda}
  BIN_DIR=${RENDA_BIN_DIR:-$HOME/.local/bin}
  BIN=$BIN_DIR/renda

  if [ "$flavour" = uninstall ]; then uninstall; exit 0; fi
  need git "Install git: https://git-scm.com/downloads"
  "install_$flavour"

  say "Installed $BIN"
  found=$(command -v renda || true)
  if [ -z "$found" ]; then
    say "$BIN_DIR isn't on your PATH. Add this to your shell profile, then open a new terminal:"
    say "  export PATH=\"$BIN_DIR:\$PATH\""
  elif [ "$found" != "$BIN" ]; then
    say "Note: \`renda\` runs $found, which comes first on your PATH."
  fi
  say "Next: renda --help"
}

# Last line on purpose: a download that stops halfway defines functions and runs nothing.
main "$@"
