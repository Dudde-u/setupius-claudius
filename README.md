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
state, and the current branch. It opens when a session starts in a GitHub repository and
refreshes every minute. `/prs` opens and refreshes it anywhere, and `r` refreshes it.

### machines-pane

A pane beside the chat with the health of the Macs you work on over ssh: a CI Mac, an
agent box. One card per host:

- **reach:** how this machine gets there. Through Tailscale, it says whether the link
  is direct on the LAN, direct over the internet, or through a relay (DERP), from
  `tailscale status --json`. Otherwise it's plain ssh.
- **ci:** for a CI queue folder (below): running (which commit, how long, how many are
  waiting) or idle, and the last verdict with its age. A run without a verdict yet
  never counts as one.
- **temp:** the hottest CPU core, the SoC, the SSD and the battery. It reads the Apple
  Silicon sensors with `/usr/bin/python3`, with no root and nothing to install. A
  fanless Mac near 100 °C under a build is normal, so it warns from 103 °C under load,
  or from 70 °C when idle.
- **load, ram, disk:** load averages against cores, memory pressure and swap, the data
  volume.
- **ssd:** SMART health, wear, TB written, media errors and unsafe shutdowns (from
  `smartctl` when it's there, else `diskutil`'s SMART status).
- **power:** AC or on battery, charge, battery health against its design capacity,
  cycles, low power mode.
- **svc:** Postgres up or down, Claude sessions there by state (`claude agents`), and
  when its Claude sign-in ends.
- **sys:** macOS version, uptime, and the clock when it's off by 5 s or more.

A host that stops answering keeps its last values, with how old they are.

- **Refresh:** every minute; SMART, battery health and Claude sessions every 30
  minutes. Every open session reads the same results (the plugin's store), and only one
  probes a host at a time, so ten sessions still mean one ssh a minute per host.
- **Read only:** the probe is a shell script sent on ssh's stdin. It writes, installs
  and starts nothing on the host.
- **Keys:** `/machines` opens it and probes now, and `r` probes now.

Set it up in `/config` → machines-pane (or `pluginConfigs` in `settings.json`):

```json
"pluginConfigs": {
  "machines-pane": {
    "options": { "hosts": "ci-mac=CI, agent-box=agents", "ciDir": ".ci" }
  }
}
```

- `hosts` are ssh host names that log in without a password prompt (`BatchMode`),
  each with an optional label after `=`.
- `ciDir` is a folder under each host's home holding `lock/`, `queue/` and
  `logs/*.log` whose last line is `local-ci: passed …` or `FAILED …`. Leave it empty
  for none.

It runs on macOS and Linux. This side needs `ssh`, plus the `tailscale` CLI for the
path (on a Mac the app's own binary works too). The hosts are macOS.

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
- **Outside a git repository** it doesn't open by itself (`/sessions` still does, and says
  so in one line). In a repository with no GitHub remote it lists the sessions without PRs.
- **Keys:** `/sessions` opens and refreshes it, `d` shows or hides finished sessions,
  `w` shows or hides worktrees, `o` lists the PRs nobody owns, and `r` refreshes it.

#### Needs a CLAUDE.md rule: the `owns:` line

Claude doesn't write an `owns:` line by itself. Without one, a card still shows the
session's state and what's running for it, but not what it owns, what comes next, or
that it's waiting on you to merge something. Add this section to a `CLAUDE.md` Claude
reads: `~/.claude/CLAUDE.md` for every project, or the project's own `CLAUDE.md` for
just that one. `setup.sh` doesn't add it for you.

````markdown
## Say what the session owns

End every report, each time you stop and hand back to the user, with one line:

owns: #161 · worktree my-branch · next: you merge #161

- Start the line with `owns:` exactly: plain text on its own line, not in a list, a
  code span or bold.
- List every open PR (`#161`) and worktree this session made or works in, including
  its subagents', separated by ` · `. Write `owns: nothing` when there are none.
- End with `· next:` and what happens next and who does it. Start it with `you` when
  it's the user's move (`you merge #161`, `you decide on the schema`); otherwise
  `waiting on CI`, `I fix the review comments`, or `nothing`.
- When another session takes over a PR or worktree, drop it from your line.
````

How the pane reads it:

- It takes the **last** line of the session's messages that starts with `owns:`
  (case and leading spaces don't matter). Anything else on the way there is ignored,
  so a line in a list or code span (`` `owns: …` ``) isn't seen.
- Every `#N` links the card to that PR. A worktree is matched through its branch, so
  the PRs and worktrees shown come from git and `gh`; the line's own text shows only
  when they find nothing.
- `next: you …` frames the card as needing you, as long as a PR it names is still
  open (or, naming none, the session still owns one). Once that PR merges, the card
  stops asking. Any other `next:` shows as a `next:` line.
- Only background sessions are read; the line goes in their messages, which is why
  it's at the end of every report.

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

### When git or `gh` can't help

Nothing is shown where PRs don't apply: outside a git repository, or in one with no
GitHub remote, pr-pane stays shut and the band has no PR words. When `gh` is missing,
logged out or failing, each mod says so in one short dim line (`gh not logged in: run
gh auth login`, `gh failed: …`), never a red error.
