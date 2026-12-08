import { expect, test } from 'claude-code/testing'
import type { UsageUnit } from 'claude-code'
import { alerts, billing, burnRate, burnText, contextFill, effortLabel, modelName, timeLeft, tokens, voiceOf } from './register'

const NOW = Date.parse('2026-11-18T12:00:00Z')
const PRS = JSON.stringify([
  {
    headRefName: 'feature-dark-mode',
    isDraft: true,
    number: 62,
    url: 'https://github.com/o/r/pull/62',
    statusCheckRollup: [{ conclusion: 'FAILURE' }],
    title: 'Dark mode: a calmer palette for the editor, and a darker border',
  },
  { headRefName: 'other', isDraft: false, number: 70, url: 'https://github.com/o/r/pull/70', statusCheckRollup: [], title: 'Other' },
])
const BAND = {
  plugin: 'usage-band',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 24, bodyColumns: 140, scroll: { offset: 0, bodyRows: 23 }, view: {} },
} as const
const RUN = { isStdoutTruncated: false, isStderrTruncated: false }
const BASE = { window: 1_000_000, limits: [] as { kind: string; percentUsed: number; resetsAt?: string }[] }

// The drawn tree as rough text, one line per column Box child, for eyeballing widths.
type El = { type?: string; props?: Record<string, unknown>; children?: unknown }
function text(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  const el = node as El
  if (!el || typeof el !== 'object') return ''
  if (el.type === 'Button') return `[${(el.props?.label as string) ?? text(el.children)}]`
  const kids = Array.isArray(el.children) ? el.children : el.children === undefined ? [] : [el.children]
  if (el.type === 'Box') {
    if (el.props?.flexDirection === 'column') return kids.map(text).filter(Boolean).join('\n')
    return kids.map(text).filter(Boolean).join(' '.repeat(Number(el.props?.columnGap ?? 0)))
  }
  return kids.map(text).join('')
}

test('labels', async () => {
  expect(modelName('claude-opus-5-5')).toBe('Opus 5.5')
  expect(modelName('claude-opus-5-5[1m]')).toBe('Opus 5.5 (1M)')
  expect(modelName('claude-haiku-5-5-20261001')).toBe('Haiku 5.5')
  expect(effortLabel({ setting: null, sent: null })).toBe('auto')
  expect(effortLabel({ setting: 'auto', sent: 'medium' })).toBe('auto (medium)')
  expect(effortLabel({ setting: 'high', sent: 'high' })).toBe('high')
  expect(effortLabel({ setting: 'xhigh', sent: 'high' })).toBe('xhigh (sent high)')
  expect(tokens(84_000)).toBe('84k')
  expect(tokens(1_000_000)).toBe('1M')
  expect(timeLeft('2026-11-18T14:14:00Z', NOW)).toBe('2h 14m')
  expect(timeLeft('2026-11-18T12:45:00Z', NOW)).toBe('45m')
  expect(timeLeft('2026-11-21T17:00:00Z', NOW)).toBe('3d 5h')
  expect(timeLeft('2026-11-18T11:00:00Z', NOW)).toBe('under a minute')
  expect(billing(BASE)?.label).toBe('API billing')
  expect(billing({ ...BASE, limits: [{ kind: 'five_hour', percentUsed: 40 }] })).toBeNull()
  expect(billing({ ...BASE, limits: [{ kind: 'seven_day_opus', percentUsed: 100 }] })?.label).toBe('on extra usage')
})

test('context is measured against the auto-compact window, not the model window', async () => {
  const u = { ...BASE, tokens: 180_000, percent: 18 }
  expect(contextFill(u, null).pct).toBe(18)
  expect(contextFill(u, { tokens: 200_000, isModelLimit: false }).pct).toBe(90)
  const a = alerts(u, { tokens: 200_000, isModelLimit: false }, NOW)
  expect(a.map(x => x.text)).toEqual(['Context 90% full, auto-compacts at 200k: /compact at a good break'])
})

test('alerts: spent first, then nearly spent; nothing when all is well', async () => {
  const limits = [
    { kind: 'five_hour', percentUsed: 92, resetsAt: '2026-11-18T14:14:00Z' },
    { kind: 'seven_day_opus', percentUsed: 100, resetsAt: '2026-11-21T17:00:00Z' },
    { kind: 'seven_day', percentUsed: 40 },
  ]
  expect(alerts({ ...BASE, tokens: 10_000, limits }, null, NOW)).toEqual([
    { key: 'a-seven_day_opus', tone: 'error', text: 'Week (Opus) limit used up: extra usage is paying for replies, resets in 3d 5h' },
    { key: 'a-five_hour', tone: 'warning', text: '5-hour limit 92% used, resets in 2h 14m' },
  ])
  expect(alerts({ ...BASE, tokens: 10_000, limits: [{ kind: 'five_hour', percentUsed: 50 }] }, null, NOW)).toEqual([])
})

type Opts = { voice?: unknown; home?: string; files?: Record<string, string>; window?: { tokens: number }; gh?: number; ghSaid?: string; noGit?: boolean; noGh?: boolean; ghRuns?: string[][]; opened?: string[]; breakdownMisses?: number; limits?: { kind: string; percentUsed: number; resetsAt?: string }[] }

async function boot($: any, on: any, opts: Opts = {}) {
  on('command.register', (_: unknown, e: { name: string }) => ({ value: { command: e.name } }))
  on('clock.now', () => ({ value: NOW }))
  on('command.run', () => ({ text: '' }))
  on('clock.every', () => ({ value: undefined }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: 'claude-opus-5-5[1m]' }))
  on('env.get', (_: unknown, e: { name: string }) => ({ value: e.name === 'HOME' ? opts.home : undefined }))
  on('config.list', () => ({ value: [] }))
  if (opts.voice !== undefined) on('settings.read', () => ({ value: opts.voice }))
  on('fs.read', (_: unknown, e: { path: string }) => ({
    value: opts.files?.[e.path] ?? '{"modelSettings":{"claude-opus-5-5":{"effortLevel":"high"}}}',
  }))
  let misses = opts.breakdownMisses ?? 0
  on('session.usage', (_: unknown, e: { breakdown?: string } | undefined) => {
    const hasBreakdown = !!e?.breakdown && misses-- <= 0
    return {
      value: {
        startedAt: NOW,
        context: {
          window: 1_000_000,
          ...(hasBreakdown ? { breakdown: { rawMaxTokens: opts.window?.tokens ?? 200_000, autocompactSource: 'settings' } } : {}),
        },
        rateLimits: [],
        cost: { usd: 0 },
      },
    }
  })
  on('session.measure', (_: unknown, e: { changed: unknown }) => ({ changed: e.changed }))
  on('process.run', (_: unknown, e: { argv: string[] }) => {
    if (e.argv[0] === 'open') {
      opts.opened?.push(e.argv[1]!)
      return { value: { exitCode: 0, stdout: '', stderr: '', ...RUN } }
    }
    if (e.argv[0] === 'git') {
      return opts.noGit
        ? { value: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git', ...RUN } }
        : { value: { exitCode: 0, stdout: 'feature-dark-mode\n', stderr: '', ...RUN } }
    }
    opts.ghRuns?.push(e.argv)
    if (opts.noGh) throw new Error('spawn gh ENOENT')
    return { value: { exitCode: opts.gh ?? 0, stdout: opts.gh ? '' : PRS, stderr: opts.gh ? (opts.ghSaid ?? 'gh: offline') : '', ...RUN } }
  })
  on('turn.step', async function* (_: unknown, e: { turnId: string; index: number }) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 1 })) void _
}

const BUSY = {
  context: { tokens: 120_000, window: 1_000_000, percent: 12 },
  rateLimits: [
    { kind: 'seven_day', percentUsed: 61, resetsAt: '2026-11-21T14:00:00Z' },
    { kind: 'five_hour', percentUsed: 92.5, resetsAt: '2026-11-18T14:14:00Z' },
  ],
  cost: { usd: 3.4219 },
  changed: ['context', 'rateLimits', 'cost'] as UsageUnit[],
}

test('band: alert first, meters, model row, head PR opens', async ($, on) => {
  const opened: string[] = []
  await boot($, on, { opened })
  await $.session.measure(BUSY)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /^◆/ }))?.text).toBe('◆ 5-hour limit 93% used, resets in 2h 14m')
    expect((await ui.find({ type: 'Text', text: /^Opus 5\.5 \(1M\)$/ }))?.text).toBe('Opus 5.5 (1M)')
    expect((await ui.find({ type: 'Text', text: /^effort / }))?.text).toBe('effort high')
    expect((await ui.find({ type: 'Text', text: /^≈ / }))?.text).toBe('≈ $3.42')
    // 120k of a 200k auto-compact window, not 12% of the 1M model window.
    expect((await ui.find({ type: 'Text', text: /^60%$/ }))?.text).toBe('60%')
    expect((await ui.find({ type: 'Text', text: /120k of 200k/ }))?.text).toMatch(/^Context \S+ 60% 120k of 200k   5-hour /)
    expect((await ui.find({ type: 'Text', text: /checks/ }))?.text).toBe(' · checks failed')
    expect((await ui.find({ type: 'Text', text: /more open PR/ }))?.text).toBe('+1 more open PR')
    // Nothing is said when nothing needs saying.
    expect(await ui.find({ type: 'Text', text: /PLAN|NONE|SIGNAL|billing/ })).toBeUndefined()
    await ui.press({ key: 'open-head-pr' })
    await ui.unmount()
  }
  expect(opened).toContain('https://github.com/o/r/pull/62')
})

test('band: a gh failure says so; effort from per-model settings', async ($, on) => {
  await boot($, on, { gh: 1 })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^effort / }))?.text).toBe('effort high')
  expect((await ui.find({ type: 'Text', text: /^API billing$/ }))?.text).toBe('API billing')
  expect((await ui.find({ type: 'Text', text: /^PRs: / }))?.text).toBe('PRs: gh failed: offline')
  await ui.unmount()
})

test('the auto-compact window is read again when the first read finds none', async ($, on) => {
  await boot($, on, { breakdownMisses: 1 })
  await $.session.measure(BUSY)
  await $.session.measure(BUSY) // the first measure's reload is not awaited; the second sees it
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^60%$/ }))?.text).toBe('60%')
  await ui.unmount()
})

test('a command that moves the auto-compact window (say /config) moves the meter', async ($, on) => {
  const window = { tokens: 200_000 }
  await boot($, on, { window })
  await $.session.measure(BUSY)
  window.tokens = 400_000
  await $.command.run({ command: 'config', args: '', origin: 'user' } as never)
  await $.session.measure(BUSY) // lets the unawaited reload settle
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^30%$/ }))?.text).toBe('30%')
  await ui.unmount()
})

test('the model row fits its column: the PR count, then the title, the cost, then voice give way', async ($, on) => {
  await boot($, on, { voice: { voice: { enabled: true, mode: 'hold' } } })
  await $.session.measure({
    ...BUSY,
    rateLimits: [...BUSY.rateLimits, { kind: 'seven_day_opus', percentUsed: 80, resetsAt: '2026-11-20T10:00:00Z' }, { kind: 'seven_day_sonnet', percentUsed: 20 }],
  })
  for (const bodyColumns of [60, 70, 80, 100, 120, 140]) {
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal', props: { ...BAND.props, bodyColumns } })
    const lines = text(await ui.drawn()).split('\n')
    await ui.unmount()
    const modelRow = lines[lines.length - 1]!
    expect([bodyColumns, modelRow.length <= bodyColumns]).toEqual([bodyColumns, true])
    expect(modelRow).toContain('PR #62')
  }
})

test('layout by width: three rows with an alert, bars from 90 columns, titles from 120', async ($, on) => {
  await boot($, on)
  await $.session.measure(BUSY)
  const at = async (bodyColumns: number) => {
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal', props: { ...BAND.props, bodyColumns } })
    const lines = text(await ui.drawn()).split('\n')
    await ui.unmount()
    return lines
  }
  const narrow = await at(80)
  expect(narrow).toEqual([
    '─'.repeat(80),
    '◆ 5-hour limit 93% used, resets in 2h 14m',
    // 61% three days and 22 hours in is a pace that runs out before the reset.
    '◆ Week limit 61% used at 16%/day: runs out in 2d 12h, 13h 54m before it resets',
    'Context 60%   5-hour 93% resets in 2h 14m   Week 61% 16%/day',
    'Opus 5.5 (1M)   effort high   ≈ $3.42   [PR #62 draft] · checks failed',
  ])
  expect((await at(100))[4]).toBe('Opus 5.5 (1M)   effort high   ≈ $3.42   [PR #62 draft] · checks failed   +1 more open PR')
  expect((await at(100))[3]).toBe('Context ████░░ 60%   5-hour ██████ 93% resets in 2h 14m   Week ████░░ 61% 16%/day')
  const wide = await at(140)
  expect(wide[0]).toBe('─'.repeat(140))
  expect(wide[4]).toBe('Opus 5.5 (1M)   effort high   ≈ $3.42   [PR #62 draft] Dark mode: a calmer palette for the edi… · checks failed   +1 more open PR')
})

test('weekly burn rate: the pace since the week opened, and where it leaves the limit', async () => {
  const at = (h: number) => NOW + h * 3_600_000
  // Opened 3 days ago (resets in 4 days), 30% used: 10%/day, ~70% at the reset.
  const steady = { kind: 'seven_day', percentUsed: 30, resetsAt: new Date(at(96)).toISOString() }
  const b = burnRate(steady, NOW)!
  expect([Math.round(b.perDay * 10) / 10, Math.round(b.atReset), b.runsOutIn]).toEqual([10, 70, undefined])
  expect(burnText(b, NOW)).toBe('10%/day, ~70% by reset')
  // 60% in 2 days: 30%/day runs out in 1d 8h, with 3d 16h of the week still to go.
  const fast = { kind: 'seven_day', percentUsed: 60, resetsAt: new Date(at(120)).toISOString() }
  expect(burnText(burnRate(fast, NOW)!, NOW)).toBe('30%/day, out in 1d 8h')
  expect(alerts({ ...BASE, limits: [fast] }, null, NOW)).toEqual([
    { key: 'a-seven_day', tone: 'warning', text: 'Week limit 60% used at 30%/day: runs out in 1d 8h, 3d 16h before it resets' },
  ])
  // Not a weekly limit, no reset time, or under half a day in: no pace.
  expect(burnRate({ kind: 'five_hour', percentUsed: 50, resetsAt: new Date(at(2)).toISOString() }, NOW)).toBeNull()
  expect(burnRate({ kind: 'seven_day', percentUsed: 30 }, NOW)).toBeNull()
  expect(burnRate({ kind: 'seven_day', percentUsed: 5, resetsAt: new Date(at(7 * 24 - 6)).toISOString() }, NOW)).toBeNull()
  // A slow week says nothing above the meters.
  expect(alerts({ ...BASE, limits: [steady] }, null, NOW)).toEqual([])
})

test('voice: on or off, and how it listens', async () => {
  expect(voiceOf({ enabled: true, mode: 'tap' }, undefined)).toEqual({ enabled: true, mode: 'tap' })
  expect(voiceOf({ enabled: true }, undefined)).toEqual({ enabled: true, mode: 'hold' })
  expect(voiceOf({ enabled: false, mode: 'tap' }, true)).toEqual({ enabled: false, mode: 'tap' })
  expect(voiceOf(undefined, true)).toEqual({ enabled: true, mode: 'hold' })
  expect(voiceOf(undefined, undefined)).toEqual({ enabled: false, mode: 'hold' })
})

test('band: the voice chip says how voice listens, nothing when it is off', async ($, on) => {
  await boot($, on, { voice: { voice: { enabled: true, mode: 'tap' } } })
  await $.session.measure(BUSY)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^voice / }))?.text).toBe('voice tap')
  // The week meter carries its pace where there's room.
  expect((await ui.find({ type: 'Text', text: /^ resets in 3d/ }))?.text).toBe(' resets in 3d 2h · 16%/day, out in 2d 12h')
  await ui.unmount()
  const narrow = await $.ui.mount({ ...BAND, surface: 'terminal', props: { ...BAND.props, bodyColumns: 60 } })
  const lines = text(await narrow.drawn()).split('\n')
  expect(lines[lines.length - 1]!.length).toBeLessThanOrEqual(60)
  await narrow.unmount()
})

test('band: no voice chip when voice is off', async ($, on) => {
  await boot($, on, { voice: { voice: { enabled: false, mode: 'tap' }, voiceEnabled: false } })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^voice/ })).toBeUndefined()
  await ui.unmount()
})

test('a runaway week ranks last: context near full keeps its row', async () => {
  const limits = [
    { kind: 'five_hour', percentUsed: 92, resetsAt: '2026-11-18T14:14:00Z' },
    { kind: 'seven_day', percentUsed: 60, resetsAt: new Date(NOW + 120 * 3_600_000).toISOString() },
    { kind: 'seven_day_opus', percentUsed: 70, resetsAt: new Date(NOW + 120 * 3_600_000).toISOString() },
  ]
  expect(alerts({ ...BASE, tokens: 180_000, limits }, { tokens: 200_000, isModelLimit: false }, NOW).map(a => a.key)).toEqual(['a-five_hour', 'a-ctx'])
  // With nothing else to say, one weekly pace row, not one per weekly limit.
  expect(alerts({ ...BASE, limits: limits.slice(1) }, null, NOW).map(a => a.key)).toEqual(['a-seven_day'])
})

test('voice falls back to the user settings file when the merged settings leave it out', async ($, on) => {
  await boot($, on, { voice: {}, home: '/h', files: { '/h/.claude/settings.json': '{"voice":{"enabled":true,"mode":"hold"}}' } })
  await $.command.run({ command: 'voice', args: '', origin: 'user' } as never)
  await $.session.measure(BUSY)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^voice / }))?.text).toBe('voice hold')
  await ui.unmount()
})

test('band: no PR words at all outside a git repository', async ($, on) => {
  // No repository and no gh: a new clone started in a home folder.
  const ghRuns: string[][] = []
  await boot($, on, { noGit: true, noGh: true, ghRuns })
  expect(ghRuns).toEqual([])
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^effort / }))?.text).toBe('effort high')
  expect(await ui.find({ type: 'Text', text: /PRs|\bgit\b|\bgh\b/ })).toBeUndefined()
  await ui.unmount()
})

test('band: gh logged out is one short line', async ($, on) => {
  await boot($, on, { gh: 4, ghSaid: 'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate GH_TOKEN' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^PRs: / }))?.text).toBe('PRs: gh not logged in: run gh auth login')
  await ui.unmount()
})

test('band: gh missing in a repository is one short line', async ($, on) => {
  await boot($, on, { noGh: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^PRs: / }))?.text).toBe('PRs: gh not installed')
  await ui.unmount()
})
