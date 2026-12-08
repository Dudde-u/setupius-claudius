import { expect, test } from 'claude-code/testing'

import type { HostSnap } from '../types'
import { linesOf, parseHosts, reachOf, safeDir } from './register'

// Made-up hosts on a made-up tailnet: what a probe of an M1 mid-CI-run looks like.
const NOW = Date.parse('2026-12-08T20:00:00Z')
const NOW_S = String(NOW / 1000)
const FAST = [
  `now=${NOW_S}`,
  'os=15.6.1',
  'ncpu=8',
  'mem=8589934592',
  'load= 9.69 4.84 3.03',
  `boot=${NOW / 1000 - 18 * 86400}`,
  'swap=465.06M',
  'memfree=74',
  'power=AC Power',
  'batt=100% charged',
  'lowpower=0',
  'disk=239362496 33171540 185031864',
  'lan=192.168.1.20',
  'pg=up',
  'temp_cpu=98',
  'temp_soc=84',
  'temp_ssd=47',
  'temp_batt=30',
  'ci=yes',
  `ci_lock=${NOW / 1000 - 120}`,
  'ci_queue=2',
  `ci_newest=${NOW / 1000 - 5} aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.s0.log`,
  `ci_last=${NOW / 1000 - 3600} local-ci: passed bbbbbbbbb in 1m50s on some-mac (frontend tests, backend tests)`,
].join('\n')
const SLOW = [
  'smart_health=PASSED',
  'smart_used=3',
  'smart_spare=100',
  'smart_spare_min=99',
  'smart_written=37.8 TB',
  'smart_errors=0',
  'smart_unsafe=49',
  'batt_cycles=648',
  'batt_max=3587',
  'batt_design=4382',
  'agents=blocked:1 working:2 ',
  'signin=between 2026-12-24 and 2026-12-27 (2026-12-27T05:01:16.570Z)',
].join('\n')
const PEERS = JSON.stringify({
  Peer: {
    a: { DNSName: 'ci-mac.example.ts.net.', CurAddr: '192.168.1.20:41641', Relay: 'fra', Online: true },
    b: { DNSName: 'agent-box.example.ts.net.', CurAddr: '', Relay: 'fra', Online: true },
  },
})

const fields = (s: string) => Object.fromEntries(s.split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]))
function snap(over: Partial<HostSnap> = {}): HostSnap {
  return {
    alias: 'ci-mac',
    label: 'CI',
    ok: true,
    error: null,
    triedAt: NOW,
    seenAt: NOW,
    rttMs: 120,
    reach: { via: 'tailscale', path: 'lan', detail: '192.168.1.20:41641' },
    fast: fields(FAST),
    slow: fields(SLOW),
    slowAt: NOW,
    skewS: 0,
    ...over,
  }
}
const line = (h: HostSnap, label: string) => linesOf(h, NOW).find(l => l.label === label)

test('hosts and the CI folder take only safe words', () => {
  expect(parseHosts('ci-mac=CI, agent-box = agents , bad;rm, ,x')).toEqual([
    { alias: 'ci-mac', label: 'CI' },
    { alias: 'agent-box', label: 'agents' },
    { alias: 'x', label: '' },
  ])
  expect(safeDir('~/.ci')).toBe('.ci')
  expect(safeDir('.ci; rm -rf ~')).toBe('')
  expect(safeDir('../etc')).toBe('')
})

test('the path: LAN, internet, relay, unknown, and not Tailscale at all', () => {
  const peers = JSON.parse(PEERS).Peer
  const list = Object.values(peers) as never[]
  expect(reachOf('ci-mac.example.ts.net', list)).toEqual({ via: 'tailscale', path: 'lan', detail: '192.168.1.20:41641' })
  expect(reachOf('agent-box.example.ts.net', list)).toEqual({ via: 'tailscale', path: 'relay', detail: 'fra' })
  expect(reachOf('ci-mac.example.ts.net', [{ DNSName: 'ci-mac.example.ts.net.', CurAddr: '203.0.113.9:41641' }] as never[]).path).toBe('internet')
  expect(reachOf('ci-mac.example.ts.net', null)).toEqual({ via: 'tailscale', path: '', detail: '' })
  expect(reachOf('ci-mac.local', list).via).toBe('direct')
})

test('a running CI shows its sha and the last verdict, not a verdict for the run', () => {
  const ci = line(snap(), 'ci')
  expect(ci?.text).toMatch(/^running aaaaaaaaa · 2m · 1 waiting · last passed bbbbbbbbb in 1m50s 60m ago$/)
  expect(ci?.tone).toBe('ok')
  const failed = snap({ fast: { ...fields(FAST), ci_lock: '', ci_last: `${NOW / 1000 - 60} local-ci: FAILED at backend tests after 3m13s on some-mac (log: x)` } })
  delete failed.fast.ci_lock
  expect(line(failed, 'ci')?.text).toBe('idle · 2 waiting · last FAILED at backend tests after 3m13s just now')
  expect(line(failed, 'ci')?.tone).toBe('warn')
})

test('98 °C under a build is normal; 75 °C idle is not', () => {
  expect(line(snap(), 'temp')).toEqual({ label: 'temp', text: 'CPU 98° · SoC 84° · SSD 47° · battery 30°', tone: 'ok' })
  const idle = snap({ fast: { ...fields(FAST), load: ' 0.3 0.4 0.5', temp_cpu: '75' } })
  delete idle.fast.ci_lock
  expect(line(idle, 'temp')?.tone).toBe('warn')
  expect(line(idle, 'temp')?.text).toMatch(/CPU 75° \(idle!\)/)
  expect(line(snap({ fast: { ...fields(FAST), temp_cpu: '104' } }), 'temp')?.tone).toBe('warn')
})

test('the health lines', () => {
  const h = snap()
  expect(line(h, 'reach')?.text).toBe('Tailscale · direct on LAN 192.168.1.20 · 120 ms')
  expect(line(h, 'ram')?.text).toBe('26% used of 8 GB · swap 465M')
  expect(line(h, 'disk')?.text).toBe('14% used · 176 GB free of 228 GB')
  expect(line(h, 'ssd')?.text).toBe('SMART PASSED · 3% worn · 37.8 TB written · 49 unsafe shutdowns')
  expect(line(h, 'power')?.text).toBe('AC · 100% charged · health 82% · 648 cycles')
  expect(line(h, 'svc')?.text).toBe('postgres up · claude: 1 blocked, 2 working · sign-in ends 2026-12-24..12-27')
  expect(line(h, 'sys')?.text).toBe('macOS 15.6.1 · up 18d')
  const worn = snap({ slow: { ...fields(SLOW), smart_used: '75' } })
  expect(line(worn, 'ssd')?.tone).toBe('warn')
  const onBattery = snap({ fast: { ...fields(FAST), power: 'Battery Power', batt: '64% discharging' } })
  expect(line(onBattery, 'power')).toMatchObject({ text: 'ON BATTERY · 64% discharging · health 82% · 648 cycles', tone: 'warn' })
  expect(line(snap({ skewS: 12 }), 'sys')).toMatchObject({ text: 'macOS 15.6.1 · up 18d · clock off by -12s', tone: 'warn' })
})

test('a partial answer still draws what it has', () => {
  const h = snap({ fast: { now: NOW_S, load: ' 1.0 1.0 1.0', ncpu: '8' }, slow: {}, reach: null })
  expect(linesOf(h, NOW).map(l => l.label)).toEqual(['load'])
})

// ---- the pane, end to end ----

const PANE = {
  plugin: 'machines-pane',
  component: 'Pane',
  requestId: 'machines-pane',
  props: { title: 'Machines', isFocused: false, bodyColumns: 70, placement: 'dock', scroll: { offset: 0, bodyRows: 80 }, view: {} },
} as const
const run = (stdout: string, exitCode = 0, stderr = '') => ({
  value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
})
type Ui = { findAll: (q: { type?: string }) => Promise<{ type: string; text: string }[]> }
async function page(ui: Ui): Promise<string> {
  return (await ui.findAll({}))
    .filter(n => n.type === 'Text' || n.type === 'Button')
    .map(n => n.text)
    .join('\n')
    .replace(/\n · \n/g, ' · ')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function engine(on: any, store: Map<string, unknown>, ssh: (host: string) => ReturnType<typeof run>, calls: string[]) {
  on('command.register', (_: unknown, e: { name: string }) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: undefined }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('store.get', (_: unknown, e: { key: string }) => ({ value: store.get(e.key) }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => {
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('process.run', (_: unknown, e: { argv: readonly string[] }) => {
    const argv = e.argv
    if (argv[0] === 'ssh' && argv[1] === '-G') return run(`user me\nhostname ${argv[2]}.example.ts.net\nport 22\n`)
    if (argv[0] === 'ssh') {
      const host = argv[argv.length - 2] ?? ''
      calls.push(`${host} ${argv[argv.length - 1]}`)
      return ssh(host)
    }
    if (/tailscale/i.test(argv[0] ?? '')) return run(PEERS)
    throw new Error('ENOENT')
  })
}

test('one host down keeps its last values; the other draws in full', { options: { hosts: 'ci-mac=CI, agent-box=agents', ciDir: '.ci' } }, async ($, on) => {
  const store = new Map<string, unknown>()
  // agent-box answered 20 minutes ago, and doesn't now.
  store.set('host:agent-box', snap({ alias: 'agent-box', label: 'agents', triedAt: NOW - 20 * 60_000, seenAt: NOW - 20 * 60_000 }))
  const calls: string[] = []
  engine(on, store, host => (host === 'ci-mac' ? run(`${FAST}\n${SLOW}\ndone=1\n`) : run('', 255, 'ssh: connect to host agent-box port 22: Operation timed out')), calls)

  await $.command.run({ command: 'machines', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  // ci-mac had no slow probe yet, so it got one; the CI folder went along as one word.
  expect(calls).toContain('ci-mac sh -s -- slow .ci')

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const text = await page(ui)
    expect(text).toMatch(/ci-mac\n · CI/)
    expect(text).toMatch(/NETWORK[\s\S]*VITALS[\s\S]*HARDWARE[\s\S]*SYSTEM/)
    expect(text).toMatch(/memory\n███░░░░░░░ \n26% used of 8 GB/)
    expect(text).toMatch(/Tailscale · direct on LAN 192\.168\.1\.20/)
    expect(text).toMatch(/CPU 98°/)
    expect(text).toMatch(/agent-box\n · agents/)
    expect(text).toMatch(/unreachable · last seen 20m ago/)
    expect(text).toMatch(/Operation timed out/)
    expect(text).toMatch(/as of 20m ago:/)
    // its old values are still there
    expect(text.slice(text.indexOf('agent-box'))).toMatch(/SMART PASSED/)
    await ui.unmount()
  }
})

test('a host another session probed a moment ago is not probed again', { options: { hosts: 'ci-mac', ciDir: '' } }, async ($, on) => {
  const store = new Map<string, unknown>([['host:ci-mac', snap({ label: '', triedAt: NOW - 10_000 })]])
  const calls: string[] = []
  engine(on, store, () => run(`${FAST}\ndone=1\n`), calls)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(calls).toEqual([])
  expect(await page(ui)).toMatch(/ci-mac\nall fine/)
  await ui.unmount()
})

test('a probe another session has claimed is left to it', { options: { hosts: 'ci-mac', ciDir: '' } }, async ($, on) => {
  const store = new Map<string, unknown>([
    ['host:ci-mac', snap({ label: '', triedAt: NOW - 5 * 60_000 })],
    ['claim:ci-mac', NOW - 5_000],
  ])
  const calls: string[] = []
  engine(on, store, () => run(`${FAST}\ndone=1\n`), calls)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(calls).toEqual([])
})

test('no hosts set says where to set them', async ($, on) => {
  engine(on, new Map(), () => run(''), [])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await page(ui)).toMatch(/No hosts set\. In \/config → machines-pane/)
  await ui.unmount()
})
