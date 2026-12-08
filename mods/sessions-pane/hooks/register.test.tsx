import { expect, mock, test } from 'claude-code/testing'

// The shape of the real jobs on 2026-11-21: a session with no worktreePath of its own
// whose PR is only in `children` (ec922f6f), one whose four PRs are only reachable
// through its subagents' worktrees and whose own worktreeBranch is stale (f5597e51),
// a job folder with no state.json yet, and a session on another repo. Plus a finished
// session whose `next: you merge #150` is out of date (#150 merged), and a working
// session that has gone quiet.
const MAIN = '/r/app'
const WT = `${MAIN}/.claude/worktrees`
const WORKTREES = [
  `worktree ${MAIN}\nHEAD 1\nbranch refs/heads/main\n`,
  `worktree ${WT}/merge-batches\nHEAD 2\nbranch refs/heads/sync-batch-2\nlocked\n`,
  `worktree ${WT}/agent-aaa\nHEAD 3\nbranch refs/heads/fix-login-redirect\nlocked claude agent\n`,
  `worktree ${WT}/next-phase-skill\nHEAD 4\nbranch refs/heads/next-phase-skill\n`,
  `worktree ${WT}/old-thing\nHEAD 5\nbranch refs/heads/old-thing\n`,
].join('\n')
// The batch worktree's local branch is pushed under another name, so #165 is reachable
// only through the upstream; next-phase-skill tracks origin/main, which is no PR's head.
const REFS = 'main main\nsync-batch-2 fixes-batch-2\nnext-phase-skill main\nfix-login-redirect fix-login-redirect\n'
const PRS = JSON.stringify([
  { number: 165, title: 'fixes batch 2', headRefName: 'fixes-batch-2', url: 'u165', isDraft: false },
  { number: 133, title: 'login redirect', headRefName: 'fix-login-redirect', url: 'u133', isDraft: false },
  { number: 161, title: 'next-phase skill', headRefName: 'next-phase-skill', url: 'u161', isDraft: false },
  { number: 164, title: 'cache ttl', headRefName: 'fix-cache-ttl', url: 'u164', isDraft: false },
  { number: 170, title: 'orphan', headRefName: 'nobody', url: 'u170', isDraft: true },
])
const HOME = '/h'
const JOBS = `${HOME}/.claude/jobs`
const STATES: Record<string, object> = {
  f5597e51: {
    name: 'merge batches pr-165 migrations',
    state: 'working',
    detail: "I'll check each PR myself",
    updatedAt: '2026-11-21T18:00:00Z',
    cwd: MAIN,
    worktreePath: `${WT}/merge-batches`,
    worktreeBranch: 'worktree-merge-batches',
    children: [{ id: '169', kind: 'pr' }],
    fan: [
      // No PR number here: #133 is reachable only through this agent's worktree.
      { id: 'aaa', kind: 'agent', label: 'review e6f5bc6' },
      { id: 'bbb', kind: 'agent', label: '#164 cache option (a)' },
      { id: 'ccc', kind: 'shell', label: 'make ci', doneAt: 1 },
    ],
  },
  ec922f6f: {
    name: 'Contents of plan.md',
    state: 'done',
    detail: 'ready to merge',
    updatedAt: '2026-11-21T17:00:00Z',
    cwd: MAIN,
    children: [{ id: '161', kind: 'pr' }],
  },
  d0d0d0d0: { name: 'stale finished', state: 'done', detail: 'merged', updatedAt: '2026-11-21T16:00:00Z', cwd: MAIN },
  q1q1q1q1: { name: 'slow one', state: 'working', detail: 'thinking', updatedAt: '2026-11-21T17:30:00Z', cwd: MAIN },
  other: { name: 'elsewhere', state: 'working', cwd: '/r/other', children: [{ id: '170', kind: 'pr' }] },
}
const say = (...texts: string[]) => texts.map(text => JSON.stringify({ state: 'done', text })).join('\n')
const TIMELINES: Record<string, string> = {
  ec922f6f: say('', 'Ready.\n\nowns: #161 · worktree next-phase-skill · next: you merge #161\nresult: #161 ready'),
  d0d0d0d0: say('Merged.\n\nowns: #150 · worktree gone · next: you merge #150\nresult: #150 ready'),
}

const PANE = {
  plugin: 'sessions-pane',
  component: 'Pane',
  requestId: 'sessions-pane',
  props: { title: 'Sessions', isFocused: false, bodyColumns: 50, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const

const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
const jobOf = (path: string) => path.slice(JOBS.length + 1).split('/')[0] ?? ''

type Ui = { findAll: (q: { type?: string }) => Promise<{ type: string; text: string }[]> }
/** The pane's words as drawn, in order: every Text's and Button's own text. */
async function page(ui: Ui): Promise<string> {
  return (await ui.findAll({}))
    .filter(n => n.type === 'Text' || n.type === 'Button')
    .map(n => n.text)
    .join('\n')
}

test('each PR lands on the session that owns it, and what needs the user comes first', async ($, on) => {
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: Date.parse('2026-11-21T18:01:00Z') }))
  on('clock.every', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: HOME }))
  on('process.run', (_, e) => {
    const argv = e.argv as readonly string[]
    if (argv[0] !== 'git') return ok(PRS)
    return argv[1] === 'for-each-ref' ? ok(REFS) : ok(WORKTREES)
  })
  on('fs.list', () => ({
    value: ['f5597e51', 'ec922f6f', 'eb33f2a3', 'other', 'd0d0d0d0', 'q1q1q1q1'].map(name => ({
      name,
      kind: 'dir' as const,
      size: 0,
      mtimeMs: 0,
      isLink: false,
    })),
  }))
  on('fs.stat', (_, e) => {
    const t = TIMELINES[jobOf(String(e.path))]
    if (!t) throw new Error('ENOENT')
    return { value: { kind: 'file' as const, size: t.length, mtimeMs: 0, isLink: false } }
  })
  on('fs.read', (_, e) => {
    const path = String(e.path)
    const job = jobOf(path)
    if (path.endsWith('/timeline.jsonl') && TIMELINES[job]) return { value: TIMELINES[job] }
    if (path.endsWith('/state.json') && STATES[job]) return { value: JSON.stringify(STATES[job]) }
    throw new Error('ENOENT')
  })

  await $.command.run({ command: 'sessions', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const joined = await page(ui)

    // The stale `next: you merge #150` does not count: #150 is no longer open.
    expect(joined).toMatch(/◆ 1 needs you/)
    expect(joined).toMatch(/● 2 working/)
    expect(joined).toMatch(/○ 1 done/)

    // ec922f6f first (its next step is the user's and #161 is open), then the working
    // sessions newest first, then the done one folded to a line. Cards go by name: the
    // job id is left out.
    const at = (s: string) => joined.indexOf(s)
    expect(at('Contents of plan.md')).toBeGreaterThan(-1)
    expect(at('merge batches pr-165')).toBeGreaterThan(at('Contents of plan.md'))
    expect(at('slow one')).toBeGreaterThan(at('merge batches pr-165'))
    expect(joined).not.toMatch(/ec922f6f|f5597e51|q1q1q1q1/)
    expect(at('stale finished')).toBeGreaterThan(at('slow one'))

    const ec = joined.slice(at('Contents of plan.md'), at('merge batches pr-165'))
    expect(ec).toMatch(/needs you/)
    expect(ec).toMatch(/→ you merge #161/)
    expect(ec).toMatch(/owns #161 next-phase skill/)
    expect(ec).toMatch(/worktree next-phase-skill/)
    // What it did is left out of a card that needs you: the → line says what's asked.
    expect(ec).not.toMatch(/ready to merge/)

    // f5597e51 owns #133 through its agent's worktree, #165 through its branch's
    // upstream and #164 by its running agent's label.
    const f5 = joined.slice(at('merge batches pr-165'), at('slow one'))
    expect(f5).toMatch(/owns #133 login redirect/)
    expect(f5).toMatch(/owns #165 fixes batch 2/)
    expect(f5).toMatch(/owns #164 cache ttl/)
    expect(f5).toMatch(/worktree merge-batches \(sync-batch-2\) \+1 agent worktree · 2 agents running/)
    expect(f5).toMatch(/doing: I'll check each PR myself/)
    expect(f5).not.toMatch(/quiet/)
    expect(joined.slice(at('slow one'), at('stale finished'))).toMatch(/quiet/)

    // The other repo's session and the job with no state are left out; #170 is nobody's.
    expect(joined).not.toMatch(/elsewhere|eb33f2a3/)
    // #170 is nobody's: folded to its number, listed with its title on request.
    const free = joined.slice(at('1 open PR no session owns'))
    expect(free).toMatch(/^1 open PR no session owns\n: #170\n/)
    expect(free).not.toMatch(/#16[145]|#133|orphan/)
    await ui.press({ key: 'toggle-free' })
    expect(await page(ui)).toMatch(/#170 draft orphan/)
    await ui.press({ key: 'toggle-free' })
    // Worktrees no session uses are counted, and listed on request.
    expect(joined).toMatch(/Worktrees no session uses\n 1/)
    expect(joined).not.toMatch(/old-thing/)
    await ui.press({ key: 'toggle-trees' })
    expect(await page(ui)).toMatch(/old-thing/)

    // The done session opens in full on request, its out-of-date next step plain.
    expect(joined).not.toMatch(/next: you merge #150/)
    await ui.press({ key: 'toggle-done' })
    const full = await page(ui)
    expect(full).toMatch(/next: you merge #150/)
    expect(full).not.toMatch(/→ you merge #150/)
    // No grey: nothing is dimmed or `subtle`, and only the card that needs you is
    // framed.
    const all = (await ui.findAll({})) as unknown as { props: Record<string, unknown> }[]
    expect(all.filter(x => x.props.dimColor || x.props.color === 'subtle' || x.props.borderColor === 'subtle')).toEqual([])
    expect(all.filter(x => x.props.borderStyle === 'round').length).toBe(1)
    await ui.press({ key: 'toggle-done' })
    await ui.press({ key: 'toggle-trees' })
    await ui.unmount()
  }
})

test('a blocked session needs the user, and a narrow pane drops the card borders', async ($, on) => {
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: Date.parse('2026-11-21T18:01:00Z') }))
  on('env.get', () => ({ value: HOME }))
  on('process.run', (_, e) => ((e.argv as readonly string[])[0] === 'git' ? ok(WORKTREES) : ok('[]')))
  on('fs.list', () => ({ value: [{ name: 'q1q1q1q1', kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false }] }))
  on('fs.stat', () => {
    throw new Error('ENOENT')
  })
  on('fs.read', () => ({ value: JSON.stringify({ ...STATES.q1q1q1q1, state: 'blocked' }) }))

  await $.command.run({ command: 'sessions', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  const first = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const words = await page(first)
  expect(words).toMatch(/◆ 1 needs you/)
  expect(words).toMatch(/→ waiting for your answer/)
  // Counts of nothing are left out, not greyed.
  expect(words).not.toMatch(/working|○ 0|0 done/)
  await first.unmount()
  for (const [columns, bordered] of [
    [30, false],
    [50, true],
  ] as const) {
    const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: columns }, surface: 'terminal' })
    const boxes = (await ui.findAll({ type: 'Box' })) as unknown as { props: Record<string, unknown> }[]
    expect(boxes.some(b => b.props.borderStyle === 'round')).toBe(bordered)
    await ui.unmount()
  }
})

test('a blocked session with a subagent running is working; a stale fan entry is not', async ($, on) => {
  // The shape of real loop sessions: blocked, with an agent in fan
  // and in flight, and a next: that is partly the user's.
  const agent = { id: 'zzz', kind: 'agent', label: 'review the login fix' }
  const jobs: Record<string, object> = {
    l1l1l1l1: {
      ...STATES.q1q1q1q1, name: 'loop one', state: 'blocked', fan: [agent],
      inFlight: { tasks: 2, kinds: ['local_agent', 'session_cron'] },
    },
    s2s2s2s2: {
      ...STATES.q1q1q1q1, name: 'stuck one', state: 'blocked', fan: [agent],
      inFlight: { tasks: 0, kinds: [] },
    },
  }
  const timeline = say('Batch 3 is up.\n\nowns: nothing · next: you merge #42; I wait on the review agent')
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: Date.parse('2026-11-21T17:31:00Z') }))
  on('env.get', () => ({ value: HOME }))
  on('process.run', (_, e) => ((e.argv as readonly string[])[0] === 'git' ? ok(WORKTREES) : ok('[]')))
  on('fs.list', () => ({
    value: Object.keys(jobs).map(name => ({ name, kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false })),
  }))
  on('fs.stat', () => ({ value: { kind: 'file' as const, size: timeline.length, mtimeMs: 0, isLink: false } }))
  on('fs.read', (_, e) => {
    const path = String(e.path)
    if (path.endsWith('/timeline.jsonl')) return { value: timeline }
    return { value: JSON.stringify(jobs[jobOf(path)]) }
  })

  await $.command.run({ command: 'sessions', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 80 }, surface: 'terminal' })
  const words = await page(ui)
  expect(words).toMatch(/◆ 1 needs you/)
  expect(words).toMatch(/● 1 working/)
  // The stuck one (no agent in flight) comes first and needs you; the loop is working,
  // its next: kept in view as plain text.
  const at = (s: string) => words.indexOf(s)
  expect(at('loop one')).toBeGreaterThan(at('stuck one'))
  const stuck = words.slice(at('stuck one'), at('loop one'))
  expect(stuck).toMatch(/needs you/)
  expect(stuck).toMatch(/→ you merge #42/)
  const loop = words.slice(at('loop one'))
  expect(loop).toMatch(/working/)
  expect(loop).not.toMatch(/needs you|→/)
  expect(loop).toMatch(/1 agent running/)
  expect(loop).toMatch(/next: you merge #42; I wait on the review agent/)
  await ui.unmount()
})

test('a change of state shows on the quick tick, without git or gh', async ($, on) => {
  const clock = mock.clock(on, { now: Date.parse('2026-11-21T18:01:00Z') })
  const state: Record<string, unknown> = { ...STATES.ec922f6f, state: 'blocked' }
  let timeline = say('Which one?\n\nowns: nothing · next: you pick 1 or 2')
  let gh = 0
  let tails = 0
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: HOME }))
  on('process.run', (_, e) => {
    const argv = e.argv as readonly string[]
    if (argv[0] !== 'git') return (gh++, ok(PRS))
    return argv[1] === 'for-each-ref' ? ok(REFS) : ok(WORKTREES)
  })
  on('fs.list', () => ({ value: [{ name: 'ec922f6f', kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false }] }))
  on('fs.stat', () => ({ value: { kind: 'file' as const, size: timeline.length, mtimeMs: 5, isLink: false } }))
  on('fs.read', (_, e) => {
    if (String(e.path).endsWith('/timeline.jsonl')) return (tails++, { value: timeline })
    return { value: JSON.stringify(state) }
  })

  await $.session.start({ cwd: MAIN, surface: "terminal", isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await page(ui)).toMatch(/◆ 1 needs you/)
  const ghAtStart = gh
  const tailsAtStart = tails
  expect(ghAtStart).toBeGreaterThan(0)

  // Nothing changed: the quick tick neither asks gh nor reads the timeline again.
  await clock.advance(3_000)
  expect(gh).toBe(ghAtStart)
  expect(tails).toBe(tailsAtStart)

  // The session takes its answer and works on: the next quick tick shows it.
  Object.assign(state, { state: 'working', updatedAt: '2026-11-21T18:01:05Z' })
  await clock.advance(3_000)
  const words = await page(ui)
  expect(words).toMatch(/● 1 working/)
  expect(words).not.toMatch(/needs you/)
  expect(gh).toBe(ghAtStart)

  // It finishes with a next step that isn't yours, while #161 is still open: the grown
  // timeline is read again, and the session is done, not waiting on you.
  timeline = say('Which one?\n\nowns: nothing · next: you pick 1 or 2', 'Done.\n\nowns: #161 · next: waiting on make ci')
  Object.assign(state, { state: 'done', updatedAt: '2026-11-21T18:01:08Z' })
  await clock.advance(3_000)
  const after = await page(ui)
  expect(after).toMatch(/○ 1 done/)
  expect(after).not.toMatch(/needs you/)
  expect(tails).toBe(tailsAtStart + 1)

  // The slow tick still asks git and gh.
  await clock.advance(60_000)
  expect(gh).toBeGreaterThan(ghAtStart)
  await ui.unmount()
})

test('a gh failure still lists the sessions', async ($, on) => {
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: Date.parse('2026-11-21T18:01:00Z') }))
  on('env.get', () => ({ value: HOME }))
  on('process.run', (_, e) =>
    (e.argv as readonly string[])[0] === 'git'
      ? ok(WORKTREES)
      : { value: { exitCode: 1, stdout: '', stderr: 'gh: not logged in', isStdoutTruncated: false, isStderrTruncated: false } },
  )
  on('fs.list', () => ({ value: [{ name: 'ec922f6f', kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false }] }))
  on('fs.stat', () => {
    throw new Error('ENOENT')
  })
  on('fs.read', () => ({ value: JSON.stringify(STATES.ec922f6f) }))

  await $.command.run({ command: 'sessions', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /not logged in/ }))?.text).toBe('PRs left out: gh not logged in: run gh auth login')
  expect(await page(ui)).toMatch(/○ Contents of plan\.md · /)
  await ui.unmount()
})

test('outside a git repository: one dim line; no GitHub remote: sessions, no error', async ($, on) => {
  let inRepo = false
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: Date.parse('2026-11-21T18:01:00Z') }))
  on('env.get', () => ({ value: HOME }))
  on('process.run', (_, e) => {
    const say = (stderr: string) => ({ value: { exitCode: 1, stdout: '', stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    if ((e.argv as readonly string[])[0] === 'git') return inRepo ? ok(WORKTREES) : say('fatal: not a git repository')
    return say(inRepo ? 'no git remotes found' : 'failed to run git: fatal: not a git repository')
  })
  on('fs.list', () => ({ value: [{ name: 'ec922f6f', kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false }] }))
  on('fs.stat', () => {
    throw new Error('ENOENT')
  })
  on('fs.read', () => ({ value: JSON.stringify(STATES.ec922f6f) }))

  const run = () => $.command.run({ command: 'sessions', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  await run()
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await page(ui)).toBe('Not a git repository: no sessions to show here.')
  await ui.unmount()

  inRepo = true
  await run()
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await page(ui)).toMatch(/○ Contents of plan\.md · /)
  expect(await page(ui)).not.toMatch(/remote|PRs left out|git repository/)
  await ui.unmount()
})

test('the pane opens by itself only in a git repository', async ($, on) => {
  const opened: string[] = []
  let inRepo = false
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  const clock = mock.clock(on, { now: Date.parse('2026-11-21T18:01:00Z') })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: HOME }))
  on('process.run', (_, e) => {
    if ((e.argv as readonly string[])[0] !== 'git') throw new Error('spawn gh ENOENT')
    return inRepo ? ok(WORKTREES) : { value: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.list', () => ({ value: [] }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(opened).toEqual([])

  inRepo = true
  await $.session.start({ cwd: MAIN, surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(opened).toEqual(['sessions-pane'])
})
