import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Checks, Pr, PrSnapshot } from '../types'

const PANE = 'pr-pane'
const TITLE = 'Pull requests'
const POLL_MS = 60_000

/** Why git or gh gave no PRs, and whether PRs just don't apply in this folder. */
type Trouble = { text: string; isOffRepo: boolean }

/**
 * A run that exited non-zero, from what it wrote to stderr: not a git repository and
 * no GitHub remote mean PRs don't apply here, rather than anything being wrong.
 * The same in every mod that runs gh; keep the copies in step.
 */
export function trouble(said: string): Trouble {
  const t = said.trim()
  if (/not a git repository/i.test(t)) return { text: 'Not a git repository', isOffRepo: true }
  if (/no git remotes found|none of the git remotes/i.test(t)) return { text: 'No GitHub remote', isOffRepo: true }
  if (/gh auth login|not logged in/i.test(t)) return { text: 'gh not logged in: run gh auth login', isOffRepo: false }
  return failed(t)
}

/** `gh failed: …`, its first line cut short. */
function failed(said: string): Trouble {
  const line = (said.split('\n')[0] ?? '').replace(/^gh:\s*/, '')
  return { text: line ? `gh failed: ${line.length > 60 ? `${line.slice(0, 59)}…` : line}` : 'gh failed', isOffRepo: false }
}

/**
 * A run that rejected: `$.process.run` does when the command can't start (not
 * installed) or outlives its timeout. Without git nothing here is a repository.
 */
export function unstarted(cmd: 'git' | 'gh', err: unknown): Trouble {
  const said = err instanceof Error ? err.message : String(err)
  if (/time(d)?\s*out/i.test(said)) return { text: `${cmd} timed out`, isOffRepo: false }
  return cmd === 'git' ? { text: 'git not installed', isOffRepo: true } : { text: 'gh not installed', isOffRepo: false }
}

/** Runs gh: its output, or why there is none. */
async function runGh($: EngineInterface, args: string[]): Promise<{ stdout: string } | Trouble> {
  try {
    const r = await $.process.run(['gh', ...args], { timeoutMs: 20_000 })
    return r.exitCode === 0 ? { stdout: r.stdout } : trouble(r.stderr)
  } catch (err) {
    return unstarted('gh', err)
  }
}

/** Parses gh's JSON; output it can't read is a failure, not a crash. */
function parsed<T>(stdout: string): T | Trouble {
  try {
    return JSON.parse(stdout) as T
  } catch (err) {
    return failed(`unreadable output: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const isTrouble = (v: unknown): v is Trouble => typeof v === 'object' && v !== null && 'isOffRepo' in v

// Bump the shape tag when Pr's fields change: it drops what an older version stored.
const snapshot = atom({ plugin: 'pr-pane', key: 'snapshot' } as const, null, {
  shape: 'pr-snapshot-1',
})

type RawCheck = { conclusion?: string; state?: string; status?: string }
type RawPr = {
  number: number
  title: string
  headRefName: string
  url: string
  isDraft: boolean
  reviewDecision?: string
  updatedAt: string
  statusCheckRollup?: RawCheck[]
}

function summarise(rollup: RawCheck[] | undefined): Checks {
  if (!rollup || rollup.length === 0) return 'none'
  let pending = false
  for (const c of rollup) {
    const v = (c.conclusion || c.state || '').toUpperCase()
    if (['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(v)) return 'fail'
    if (v === '' || v === 'PENDING' || v === 'EXPECTED' || (c.status && c.status !== 'COMPLETED')) pending = true
  }
  return pending ? 'pending' : 'pass'
}

function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (s < 90) return 'just now'
  if (s < 5400) return `${Math.round(s / 60)}m ago`
  if (s < 129600) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

const CHECK_GLYPH: Record<Checks, { glyph: string; color?: string; label: string }> = {
  pass: { glyph: '✓', color: 'success', label: 'checks pass' },
  fail: { glyph: '✗', color: 'error', label: 'checks fail' },
  pending: { glyph: '…', color: 'warning', label: 'checks running' },
  none: { glyph: '·', label: 'no checks' },
}

let refreshing: Promise<void> | null = null

function refresh($: EngineInterface): Promise<void> {
    if (refreshing) return refreshing
    refreshing = (async () => {
      const now = await $.clock.now()
      let branch = ''
      let off: Trouble | null = null
      try {
        const b = await $.process.run(['git', 'branch', '--show-current'], { timeoutMs: 5000 })
        if (b.exitCode === 0) branch = b.stdout.trim() || '(detached)'
        else if (trouble(b.stderr).isOffRepo) off = trouble(b.stderr)
      } catch (err) {
        const t = unstarted('git', err)
        if (t.isOffRepo) off = t
      }
      // Off a repository gh has nothing to say (and needn't be installed): don't ask it.
      const out = off ?? (await runGh($, [
        'pr', 'list', '--state', 'open', '--limit', '30', '--json',
        'number,title,headRefName,url,isDraft,reviewDecision,updatedAt,statusCheckRollup',
      ]))
      const raw = isTrouble(out) ? out : parsed<RawPr[]>(out.stdout)
      if (isTrouble(raw)) {
        await update($, snapshot, prev => ({
          branch,
          prs: raw.isOffRepo ? [] : prev?.prs ?? [],
          fetchedAt: now,
          error: raw.text,
          isOffRepo: raw.isOffRepo,
        }))
        return
      }
      const prs: Pr[] = raw.map(p => ({
        number: p.number,
        title: p.title,
        branch: p.headRefName,
        url: p.url,
        isDraft: p.isDraft,
        checks: summarise(p.statusCheckRollup),
        review: p.reviewDecision ?? '',
        updatedAt: p.updatedAt,
      }))
      const next: PrSnapshot = { branch, prs, fetchedAt: now, error: null }
      await update($, snapshot, () => next)
    })().finally(() => {
      refreshing = null
    })
    return refreshing
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'prs', description: 'Open the pull requests pane and refresh it' })
    $.clock.every(POLL_MS, () => void refresh($))
    // Opens by itself only where there are PRs to show; /prs opens it anywhere.
    void refresh($).then(async () => {
      if (!(await read($, snapshot))?.isOffRepo) await $.ui.open({ id: PANE, title: TITLE })
    })
    return next(e)
  })

  on('command.run', { command: 'prs' }, async $ => {
    await refresh($)
    const opened = await $.ui.open({ id: PANE, title: TITLE })
    return {
      text: opened.isPlaced
        ? 'Pull requests pane opened.'
        : 'Pull requests pane is waiting for room (widen the terminal).',
    }
  })

  // Refresh right after anything that likely changed PR or branch state.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    const cmd = e.command
    if (/\bgh\s+pr\b|\bgit\s+(push|checkout|switch|merge|worktree)\b/.test(cmd)) void refresh($)
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const snap = await read($, snapshot)
    const now = await $.clock.now()

    if (snap === null) return <Text dimColor>Loading pull requests…</Text>
    if (snap.isOffRepo) return <Text dimColor wrap="truncate-end">{`${snap.error}: no pull requests here.`}</Text>

    const mine = snap.prs.find(p => p.branch === snap.branch)

    return (
      <Box flexDirection="column">
        <Box>
          <Text dimColor>branch </Text>
          <Text bold wrap="truncate-end">{snap.branch || 'unknown'}</Text>
        </Box>
        <Text dimColor>
          {mine ? `→ PR #${mine.number}` : 'no open PR for this branch'}
        </Text>
        <Text> </Text>
        {snap.error && <Text dimColor wrap="truncate-end">{snap.error}</Text>}
        {snap.prs.length === 0 && !snap.error && <Text dimColor>No open pull requests.</Text>}
        {snap.prs.map(p => {
          const c = CHECK_GLYPH[p.checks]
          const isMine = p.branch === snap.branch
          const review =
            p.review === 'APPROVED' ? ' · approved' : p.review === 'CHANGES_REQUESTED' ? ' · changes requested' : ''
          return (
            <Box flexDirection="column" marginBottom={1}>
              <Box>
                <Button key={`open-${p.number}`} plain dimColor={!isMine} onPress={() => void $.process.run(['open', p.url])}>
                  #{p.number}
                </Button>
                <Text color={c.color} dimColor={!c.color}> {c.glyph} </Text>
                {p.isDraft && <Text color="subtle">draft </Text>}
                <Text bold={isMine} wrap="truncate-end">{p.title}</Text>
              </Box>
              <Text dimColor wrap="truncate-end">
                {'   '}{p.branch} · {c.label}{review} · {ago(p.updatedAt, now)}
              </Text>
            </Box>
          )
        })}
        <Box>
          <Button key="refresh" hotkey="r" onPress={() => void refresh($)}>Refresh</Button>
          <Text dimColor> checked {ago(new Date(snap.fetchedAt).toISOString(), now)}</Text>
        </Box>
      </Box>
    )
  })
}
