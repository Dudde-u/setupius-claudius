import { expect, mock, test } from 'claude-code/testing'

const PRS = "[{\"headRefName\":\"feature-dark-mode\",\"isDraft\":true,\"number\":62,\"reviewDecision\":\"\",\"statusCheckRollup\":[],\"title\":\"Dark mode: a calmer palette for the editor, and a darker border\",\"updatedAt\":\"2026-11-16T12:45:50Z\",\"url\":\"https://github.com/o/r/pull/62\"}]"

const PANE = {
  plugin: 'pr-pane',
  component: 'Pane',
  requestId: 'pr-pane',
  props: { title: 'Pull requests', isFocused: false, bodyColumns: 50, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

test('lists open PRs and marks the current branch', async ($, on) => {
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: Date.parse('2026-11-18T12:00:00Z') }))
  on('clock.every', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    const argv = e.argv as readonly string[]
    if (argv[0] === 'git') return { value: { exitCode: 0, stdout: 'feature-dark-mode\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    return { value: { exitCode: 0, stdout: PRS, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'prs', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /PR #62/ }))?.text).toBe('→ PR #62')
    expect((await ui.find({ type: 'Text', text: /Dark mode/ }))?.text).toBe('Dark mode: a calmer palette for the editor, and a darker border')
    expect((await ui.find({ type: 'Text', text: /no checks/ }))?.text).toMatch(/feature-dark-mode · no checks/)
    await ui.unmount()
  }
})

test('a gh failure is one short line, not a blank pane', async ($, on) => {
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: Date.parse('2026-11-18T12:00:00Z') }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => (e.argv as readonly string[])[0] === 'git'
    ? { value: { exitCode: 0, stdout: 'main\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    : { value: { exitCode: 1, stdout: '', stderr: 'gh: not logged in', isStdoutTruncated: false, isStderrTruncated: false } })
  await $.command.run({ command: 'prs', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /not logged/ }))?.text).toBe('gh not logged in: run gh auth login')
  await ui.unmount()
})

test('outside a git repository the pane stays shut, and /prs shows one line', async ($, on) => {
  const opened: string[] = []
  let ghRuns = 0
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', (_, e) => { opened.push(e.id); return { value: { isPlaced: true } } })
  const clock = mock.clock(on, { now: Date.parse('2026-11-18T12:00:00Z') })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => (e.argv as readonly string[])[0] === 'git'
    ? { value: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git', isStdoutTruncated: false, isStderrTruncated: false } }
    : (() => {
        ghRuns++
        throw new Error('spawn gh ENOENT')
      })())
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle() // the session's first refresh, and what it opens
  expect(opened).toEqual([])
  await $.command.run({ command: 'prs', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await page(ui)).toBe('Not a git repository: no pull requests here.')
  expect(ghRuns).toBe(0)
  await ui.unmount()
})

async function page(ui: { find: (q: { type: string }) => Promise<{ text?: string } | undefined> }) {
  return (await ui.find({ type: 'Text' }))?.text
}


test('inside a repository the pane opens by itself', async ($, on) => {
  const opened: string[] = []
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', (_, e) => { opened.push(e.id); return { value: { isPlaced: true } } })
  const clock = mock.clock(on, { now: Date.parse('2026-11-18T12:00:00Z') })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => (e.argv as readonly string[])[0] === 'git'
    ? { value: { exitCode: 0, stdout: 'main\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    : { value: { exitCode: 0, stdout: PRS, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle() // the session's first refresh, and what it opens
  expect(opened).toEqual(['pr-pane'])
})

test('gh missing inside a repository is one short line', async ($, on) => {
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: Date.parse('2026-11-18T12:00:00Z') }))
  on('process.run', (_, e) => {
    if ((e.argv as readonly string[])[0] === 'git') return { value: { exitCode: 0, stdout: 'main\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    throw new Error('spawn gh ENOENT')
  })
  await $.command.run({ command: 'prs', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /gh not/ }))?.text).toBe('gh not installed')
  await ui.unmount()
})
