# setupius-claudius

My Claude Code setup: mods (Claude Code plugins that change its interface) kept under
version control.

## Quick start

```
git clone https://github.com/Dudde-u/setupius-claudius ~/setupius-claudius
~/setupius-claudius/setup.sh
```

The script asks which mods to turn on. Then start a new Claude session. It needs
`python3` (macOS and most Linux have it).

pr-pane and sessions-pane also need the GitHub CLI (`gh`), logged in. The script checks.
On a terminal it offers to install `gh` (with brew, apt, dnf or pacman, whichever you
have) and to run `gh auth login`, asking before each; say no, or run it without a
terminal, and it prints the commands to run yourself. `--no-deps` skips the check.

`setup.sh` lists each mod's folder in this clone in `CLAUDE_CODE_PLUGIN_DIRS`, under
`env` in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`). Nothing is
copied, so `git pull` updates the mods. Your other settings and other mod folders stay
as they are, an older copy of the same mod is swapped for this one, the old file is
kept as `settings.json.bak`, and running it twice changes nothing.

```
./setup.sh                      ask about each mod
./setup.sh --all                every mod, no questions
./setup.sh usage-band pr-pane   just these
./setup.sh --remove pr-pane     take mods back out
./setup.sh --list               show the mods and which are on
./setup.sh --dry-run --all      show the change, write nothing (installs nothing)
./setup.sh --no-deps pr-pane    skip the gh check
```

## Mods

Each folder under `mods/` is one mod. `setup.sh` turns them on; by hand, add the
folder's absolute path to `CLAUDE_CODE_PLUGIN_DIRS` (paths joined by `:`) in the `env`
of `~/.claude/settings.json`. Interactive sessions reload a mod when a turn ends.
Claude Code lays its own API types in `<mod>/.claude-plugin/types/` when it loads a
mod (git ignores them), and each mod's `tsconfig.json` extends those types.

Check a mod with:

```
claude plugin validate mods/<name>
claude plugin test mods/<name>
npx -y -p typescript@5 tsc -p mods/<name> --noEmit   # once the types are laid
```

### pr-pane

A pane beside the chat with the repo's open PRs (from `gh`), their checks and review
state, and the current branch. It opens when a session starts and refreshes every
minute. `/prs` opens and refreshes it, and `r` refreshes it.

### sessions-pane

A pane beside the chat with each background session working on this repo: its state,
the PRs and worktrees it owns, the subagents and commands running for it, and the open
PRs and worktrees no session owns. A session's last `owns:` line tells the pane what
it owns and what comes next.

Each card is one header line (`name · state · how long ago`), then `→ what it needs
from you` when it's waiting on you, `doing: …` while it works, and what it owns, each
on its own line: `owns #161 title`, `worktree next-phase-skill`, or `owns nothing`.
Only the card that needs you is framed. The open PRs nobody owns fold to one line
(`3 open PRs no session owns: #431 #398 #196`).

- **Refresh:** session states every 3 seconds; worktrees and PRs (git, `gh`) every minute.
- **Keys:** `/sessions` opens and refreshes it, `d` shows or hides finished sessions,
  `w` shows or hides worktrees, `o` lists the PRs nobody owns, and `r` refreshes it.

### usage-band

A band above the prompt. What needs you comes first, then the figures:

```
────────────────────────────────────────────────────────────────────────────────
◆ 5-hour limit 93% used, resets in 2h 14m
◆ Week limit 61% used at 16%/day: runs out in 2d 10h, 18h before it resets
Context ████░░ 60%   5-hour ██████ 93% resets in 2h 14m   Week ████░░ 61% 16%/day
Opus 5.5 (1M)   effort high   voice tap   ≈ $3.42   PR #62 draft · checks failed
```

- **Warnings** appear only when they apply: a plan limit spent (extra usage is paying)
  or 90% used, context 85% full, and last a week whose pace runs it out at least an
  hour before it resets (at most two rows).
- **Weekly burn rate:** the Week meter shows its pace since the week opened (a week
  before the reset), `16%/day`, at every width; from 120 columns, where that pace
  leaves it: `~73% by reset`, or `out in 2d 10h`. Hidden for the first 12 hours.
- **Context** is measured against the auto-compact window (`autoCompactWindow`, the
  number `/context` uses), not the model's whole window. It is re-read after every
  slash command.
- **Meters** wrap like text. They show bars from 90 columns, and token counts and reset
  times from 120 (sooner for a limit that is filling up).
- **The model row** shows model, effort, voice (`voice tap` or `voice hold`, as set
  with `/voice`; nothing when it's off), billing when it isn't the plan, an estimated
  cost and this branch's PR with its checks. `p` opens the PR. When the row would be
  too wide it drops the other-PR count, then the PR title, then the cost, then voice.
- **Colour** comes from the theme only, and only on what needs you. `/usage-band`
  hides or shows the band.
