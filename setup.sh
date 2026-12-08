#!/usr/bin/env bash
# Turn this repo's mods on (or off) in Claude Code.
#
# It lists each chosen mod's folder, as an absolute path into this clone, in
# CLAUDE_CODE_PLUGIN_DIRS under "env" in Claude Code's settings.json. Nothing is
# copied, so `git pull` updates the mods. Other settings and other mod folders
# already listed are kept, and running it twice changes nothing.
#
#   ./setup.sh                    ask about each mod
#   ./setup.sh --all              every mod, no questions
#   ./setup.sh usage-band pr-pane just these
#   ./setup.sh --remove pr-pane   take mods back out
#   ./setup.sh --list             show the mods and which are on
#   ./setup.sh --dry-run ...      show the change, write nothing
#   ./setup.sh --no-deps ...      skip the gh check (install and login)
#
# pr-pane and sessions-pane need the GitHub CLI (gh), logged in. On a terminal
# the script offers to install it and to run `gh auth login`; it asks first.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
MODS_DIR="$REPO/mods"
SETTINGS="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"

usage() { sed -n '2,19s/^# \{0,1\}//p' "$0"; }

all_mods() {
  local d
  for d in "$MODS_DIR"/*/; do
    [ -f "$d.claude-plugin/plugin.json" ] && basename "$d"
  done
}

describe() {
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("description",""))' \
    "$MODS_DIR/$1/.claude-plugin/plugin.json" 2>/dev/null || true
}

# What a mod needs beyond Claude Code.
needs_gh() { case "$1" in pr-pane|sessions-pane) return 0 ;; *) return 1 ;; esac; }

ask() { # ask "question" -> 0 for yes (Enter = yes); only on a terminal
  [ -t 0 ] || return 1
  local a; read -r -p "$1 [Y/n] " a
  case "$a" in [nN]*) return 1 ;; *) return 0 ;; esac
}

# How to install gh here, or nothing when we can't tell.
gh_install_cmd() {
  if command -v brew >/dev/null; then echo "brew install gh"
  elif command -v apt-get >/dev/null; then echo "sudo apt-get install -y gh"
  elif command -v dnf >/dev/null; then echo "sudo dnf install -y gh"
  elif command -v pacman >/dev/null; then echo "sudo pacman -S --noconfirm github-cli"
  fi
}

# Check what the chosen mods need. On a terminal, offer to install gh and log in;
# otherwise say exactly what to run. Never fails the setup.
check_deps() {
  local m gh_mods=() cmd
  for m in "$@"; do if needs_gh "$m"; then gh_mods+=("$m"); fi; done
  command -v claude >/dev/null || echo "Note: claude isn't on PATH; install Claude Code: https://claude.com/claude-code"
  [ ${#gh_mods[@]} -gt 0 ] || return 0
  if ! command -v gh >/dev/null; then
    cmd="$(gh_install_cmd)"
    echo "${gh_mods[*]} need the GitHub CLI (gh), which isn't installed."
    if [ $dry = 0 ] && [ -n "$cmd" ] && ask "Install it now ($cmd)?"; then
      $cmd || echo "That didn't work; see https://cli.github.com for other ways."
    elif [ -n "$cmd" ]; then
      echo "  Install it: $cmd   (or see https://cli.github.com)"
    else
      echo "  Install it: https://cli.github.com"
    fi
    command -v gh >/dev/null || { echo "  Then log in: gh auth login"; return 0; }
  fi
  if gh auth status >/dev/null 2>&1; then
    echo "gh is installed and logged in."
  else
    echo "${gh_mods[*]} need gh logged in to GitHub."
    if [ $dry = 0 ] && ask "Log in now (gh auth login)?"; then
      gh auth login || echo "  Not logged in; run gh auth login when you're ready."
    else
      echo "  Log in: gh auth login"
    fi
  fi
}

mode=add dry=0 all=0 list=0 deps=1
picked=()
while [ $# -gt 0 ]; do
  case "$1" in
    --all) all=1 ;;
    --remove) mode=remove ;;
    --dry-run|-n) dry=1 ;;
    --list) list=1 ;;
    --no-deps) deps=0 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "setup.sh: unknown option $1" >&2; usage >&2; exit 2 ;;
    *) m="${1%/}"; picked+=("${m##*/}") ;;
  esac
  shift
done

command -v python3 >/dev/null || { echo "setup.sh: needs python3 to edit settings.json" >&2; exit 1; }

available=()
while IFS= read -r m; do available+=("$m"); done < <(all_mods)
[ ${#available[@]} -gt 0 ] || { echo "setup.sh: no mods found in $MODS_DIR" >&2; exit 1; }

# The mod folders settings.json lists now, one per line.
current_dirs() {
  python3 - "$SETTINGS" <<'PY'
import json, os, sys
p = sys.argv[1]
if os.path.exists(p) and os.path.getsize(p) > 0:
    v = (json.load(open(p)).get("env") or {}).get("CLAUDE_CODE_PLUGIN_DIRS", "")
    for d in v.split(":"):
        if d:
            print(d)
PY
}
is_on() { current_dirs | grep -qxF "$MODS_DIR/$1"; }

if [ $list = 1 ]; then
  for m in "${available[@]}"; do
    if is_on "$m"; then s=on; else s=off; fi
    printf '  %-14s %-3s  %s\n' "$m" "$s" "$(describe "$m")"
  done
  exit 0
fi

for m in ${picked[@]+"${picked[@]}"}; do
  printf '%s\n' "${available[@]}" | grep -qxF "$m" || {
    echo "setup.sh: no mod called '$m' (have: ${available[*]})" >&2; exit 2; }
done

if [ $all = 1 ]; then
  picked=("${available[@]}")
elif [ ${#picked[@]} -eq 0 ]; then
  [ $mode = add ] || { echo "setup.sh: --remove needs mod names" >&2; exit 2; }
  [ -t 0 ] || { echo "setup.sh: not a terminal; name the mods or pass --all" >&2; exit 2; }
  echo "Which mods? (Enter = yes)"
  for m in "${available[@]}"; do
    printf '  %s: %s\n' "$m" "$(describe "$m")"
    read -r -p "  turn on $m? [Y/n] " a
    case "$a" in [nN]*) ;; *) picked+=("$m") ;; esac
  done
  [ ${#picked[@]} -gt 0 ] || { echo "Nothing chosen."; exit 0; }
fi

dirs=()
for m in "${picked[@]}"; do dirs+=("$MODS_DIR/$m"); done

had_settings=0; [ -f "$SETTINGS" ] && had_settings=1

# Merge into settings.json. Prints what changed; exit 3 means nothing to do.
set +e
python3 - "$SETTINGS" "$mode" "$dry" "${dirs[@]}" <<'PY'
import json, os, shutil, sys, tempfile
path, mode, dry, dirs = sys.argv[1], sys.argv[2], sys.argv[3] == "1", sys.argv[4:]
data = {}
if os.path.exists(path) and os.path.getsize(path) > 0:
    try:
        data = json.load(open(path))
    except json.JSONDecodeError as e:
        sys.exit(f"setup.sh: {path} isn't valid JSON ({e}); fix it first")
env = data.get("env")
if env is None:
    env = data["env"] = {}
old = [d for d in env.get("CLAUDE_CODE_PLUGIN_DIRS", "").split(":") if d]
names = {os.path.basename(d) for d in dirs}
if mode == "add":
    # Another folder with the same mod name (an older copy) is replaced, not doubled.
    new = [d for d in old if d in dirs or os.path.basename(d.rstrip("/")) not in names]
    new += [d for d in dirs if d not in new]
else:
    new = [d for d in old if d not in dirs]
if new == old:
    sys.exit(3)
for d in new:
    if d not in old:
        print(f"  + {d}")
for d in old:
    if d not in new:
        print(f"  - {d}")
if dry:
    sys.exit(0)
if new:
    env["CLAUDE_CODE_PLUGIN_DIRS"] = ":".join(new)
else:
    env.pop("CLAUDE_CODE_PLUGIN_DIRS", None)
    if not env:
        del data["env"]
os.makedirs(os.path.dirname(path), exist_ok=True)
if os.path.exists(path):
    shutil.copy2(path, path + ".bak")
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".settings.")
with os.fdopen(fd, "w") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
if os.path.exists(path):
    shutil.copymode(path, tmp)
os.replace(tmp, path)
PY
rc=$?
set -e
case $rc in
  0) ;;
  3) echo "Nothing to change: $SETTINGS already has that." ;;
  *) exit $rc ;;
esac

if [ $rc = 0 ] && [ $dry = 1 ]; then
  echo "Dry run: $SETTINGS not changed."
elif [ $rc = 0 ]; then
  [ $had_settings = 1 ] && echo "Backed up the old settings to $SETTINGS.bak"
  echo "Updated $SETTINGS"
fi

[ $mode = add ] && [ $deps = 1 ] && check_deps "${picked[@]}"
[ $rc = 0 ] && [ $dry = 0 ] && echo "Start a new Claude session to load the change."
exit 0
