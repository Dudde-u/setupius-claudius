import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import type { HostSnap, MachinesSnapshot, Reach } from '../types'
import { parseFields, PROBE } from './probe'

// The health of a few Macs reached over ssh, one card each. Works from macOS and Linux:
// this side needs only `ssh` and, for the path, the `tailscale` CLI.
//
// Every open session loads this mod, so the probes are shared: each host's last answer
// is kept in the plugin's store (one file per machine, read by every session), and a
// session probes a host only when nobody has for a minute. The heavy parts (smartctl,
// battery health, the host's Claude sessions) run every half hour.

const PANE = 'machines-pane'
const TITLE = 'Machines'
const TICK_MS = 15_000
const FAST_MS = 60_000
const SLOW_MS = 30 * 60_000
// Another session's claim on a probe lasts this long before anyone else may try.
const CLAIM_MS = 50_000

const snapshot = atom({ plugin: 'machines-pane', key: 'snapshot' } as const, null, {
  shape: 'machines-snapshot-1',
})

type Host = { alias: string; label: string }

/** `a=CI, b` into hosts; an alias may only be an ssh host name, so nothing odd reaches argv. */
export function parseHosts(raw: string): Host[] {
  return raw
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => {
      const at = part.indexOf('=')
      const alias = (at < 0 ? part : part.slice(0, at)).trim()
      const label = at < 0 ? '' : part.slice(at + 1).trim()
      return { alias, label }
    })
    .filter(h => /^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(h.alias))
}

/** A folder under the host's home, as one safe shell word ('' for none). */
export function safeDir(raw: string): string {
  const d = raw.trim().replace(/^~\//, '').replace(/^\/+/, '')
  return /^[A-Za-z0-9._/-]+$/.test(d) && !d.split('/').includes('..') ? d : ''
}

// ---- how this machine reaches a host ------------------------------------------------

const TAILSCALE = [
  'tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
]

type Peer = {
  DNSName?: string
  HostName?: string
  TailscaleIPs?: string[]
  CurAddr?: string
  Relay?: string
  Online?: boolean
}

function isPrivate(addr: string): boolean {
  const host = addr.replace(/^\[/, '').replace(/\](:\d+)?$/, '').replace(/:\d+$/, '')
  if (/^(10\.|192\.168\.|169\.254\.)/.test(host)) return true
  const m = /^172\.(\d+)\./.exec(host)
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true
  return /^(fd|fe80)/i.test(host)
}

function isTailnet(hostname: string): boolean {
  if (/\.ts\.net\.?$/i.test(hostname)) return true
  const m = /^100\.(\d+)\./.exec(hostname)
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127
}

/** The path to `hostname` from `tailscale status --json`'s peers. */
export function reachOf(hostname: string, peers: Peer[] | null): Reach {
  if (!isTailnet(hostname)) return { via: 'direct', path: '', detail: hostname }
  const name = hostname.toLowerCase().replace(/\.$/, '')
  const peer = (peers ?? []).find(
    p =>
      (p.DNSName ?? '').toLowerCase().replace(/\.$/, '') === name ||
      (p.TailscaleIPs ?? []).includes(name),
  )
  if (!peer) return { via: 'tailscale', path: '', detail: '' }
  if (peer.CurAddr) {
    return { via: 'tailscale', path: isPrivate(peer.CurAddr) ? 'lan' : 'internet', detail: peer.CurAddr }
  }
  return { via: 'tailscale', path: peer.Relay ? 'relay' : '', detail: peer.Relay ?? '' }
}

async function tailscalePeers($: EngineInterface): Promise<Peer[] | null> {
  for (const bin of TAILSCALE) {
    try {
      const r = await $.process.run([bin, 'status', '--json'], { timeoutMs: 5000 })
      if (r.exitCode !== 0) continue
      const j = JSON.parse(r.stdout) as { Peer?: Record<string, Peer> }
      return Object.values(j.Peer ?? {})
    } catch {
      // not at this path; try the next
    }
  }
  return null
}

async function sshHostname($: EngineInterface, alias: string): Promise<string> {
  try {
    const r = await $.process.run(['ssh', '-G', alias], { timeoutMs: 5000 })
    const line = r.stdout.split('\n').find(l => l.startsWith('hostname '))
    return line ? line.slice('hostname '.length).trim() : alias
  } catch {
    return alias
  }
}

// ---- probing, shared through the store -----------------------------------------------

const hostKey = (alias: string) => `host:${alias}`
const claimKey = (alias: string) => `claim:${alias}`

function blank(h: Host): HostSnap {
  return {
    alias: h.alias,
    label: h.label,
    ok: false,
    error: null,
    triedAt: 0,
    seenAt: 0,
    rttMs: 0,
    reach: null,
    fast: {},
    slow: {},
    slowAt: 0,
    skewS: 0,
  }
}

function sshError(stderr: string, code: number): string {
  const line = stderr
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !/^Warning: Permanently added/.test(l))
    .pop()
  return (line || `ssh exited ${code}`).slice(0, 140)
}

async function probe($: EngineInterface, h: Host, ciDir: string, prev: HostSnap): Promise<HostSnap> {
  const now = await $.clock.now()
  const slow = now - prev.slowAt >= SLOW_MS
  const next: HostSnap = { ...prev, alias: h.alias, label: h.label, triedAt: now }
  try {
    const r = await $.process.run(
      [
        'ssh',
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=8',
        '-o', 'ServerAliveInterval=5',
        '-o', 'ServerAliveCountMax=2',
        h.alias,
        `sh -s -- ${slow ? 'slow' : 'fast'} ${ciDir || "''"}`,
      ],
      { stdin: PROBE, timeoutMs: slow ? 60_000 : 30_000 },
    )
    const after = await $.clock.now()
    const f = parseFields(r.stdout)
    if (f.done !== '1') {
      // A slow probe that reached the host but didn't finish still counts as tried, so
      // the next probes are fast ones instead of the same slow one every minute.
      const reached = slow && f.now !== undefined
      return { ...next, ok: false, error: sshError(r.stderr, r.exitCode), slowAt: reached ? now : prev.slowAt }
    }
    const remoteNow = Number(f.now) * 1000
    const SLOW_KEYS = /^(smart_|batt_cycles|batt_max|batt_design|agents|signin)/
    const fast: Record<string, string> = {}
    const slowF: Record<string, string> = {}
    for (const [k, v] of Object.entries(f)) (SLOW_KEYS.test(k) ? slowF : fast)[k] = v
    const reach = reachOf(await sshHostname($, h.alias), await tailscalePeers($))
    return {
      ...next,
      ok: true,
      error: null,
      seenAt: after,
      rttMs: after - now,
      reach,
      fast,
      slow: slow ? slowF : prev.slow,
      slowAt: slow ? after : prev.slowAt,
      skewS: Number.isFinite(remoteNow) ? Math.round(((now + after) / 2 - remoteNow) / 1000) : 0,
    }
  } catch (err) {
    return { ...next, ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 140) }
  }
}

async function stored($: EngineInterface, h: Host): Promise<HostSnap> {
  const v = (await $.store.get(hostKey(h.alias))) as HostSnap | undefined
  return v && typeof v === 'object' && v.alias === h.alias ? { ...blank(h), ...v, label: h.label } : blank(h)
}

let ticking: Promise<void> | null = null
let drawn = ''

/** Probe what's due (unless another session is on it), then redraw from the store. */
function tick($: EngineInterface, options: PluginOptions, force = false): Promise<void> {
  if (ticking) return ticking
  ticking = (async () => {
    const hosts = parseHosts(String(options.hosts ?? ''))
    const ciDir = safeDir(String(options.ciDir ?? ''))
    await Promise.all(
      hosts.map(async h => {
        const prev = await stored($, h)
        const now = await $.clock.now()
        if (!force && now - prev.triedAt < FAST_MS) return
        const claim = Number((await $.store.get(claimKey(h.alias))) ?? 0)
        if (!force && now - claim < CLAIM_MS) return
        await $.store.set(claimKey(h.alias), now)
        const fresh = await probe($, h, ciDir, prev)
        await $.store.set(hostKey(h.alias), fresh)
      }),
    )
    const snaps = await Promise.all(hosts.map(h => stored($, h)))
    const snap: MachinesSnapshot = {
      hosts: snaps,
      note: hosts.length
        ? null
        : 'No hosts set. In /config → machines-pane, set Hosts, e.g. "ci-mac=CI, agent-box=agents".',
    }
    const json = JSON.stringify(snap)
    if (json === drawn) return
    drawn = json
    await update($, snapshot, () => snap)
  })()
    .catch(() => {
      // keep what is drawn; the next tick tries again
    })
    .finally(() => {
      ticking = null
    })
  return ticking
}

// ---- drawing --------------------------------------------------------------------------

function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 90) return 'just now'
  if (s < 5400) return `${Math.round(s / 60)}m ago`
  if (s < 129600) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

function span(s: number): string {
  if (s < 5400) return `${Math.max(1, Math.round(s / 60))}m`
  if (s < 129600) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}

function gb(kb: number): string {
  const g = kb / 1048576
  return g >= 100 ? `${Math.round(g)} GB` : `${g.toFixed(1)} GB`
}

type Tone = 'ok' | 'warn' | 'bad'
type Line = { label: string; text: string; tone: Tone; pct?: number }

const COLOR: Record<Tone, string | undefined> = { ok: undefined, warn: 'warning', bad: 'error' }
const worst = (a: Tone, b: Tone): Tone => (a === 'bad' || b === 'bad' ? 'bad' : a === 'warn' || b === 'warn' ? 'warn' : 'ok')

/** Each line of a host's card, with how worried to be about it. Exported for the tests. */
export function linesOf(h: HostSnap, now: number): Line[] {
  const f = h.fast
  const s = h.slow
  const out: Line[] = []
  const num = (v: string | undefined) => (v === undefined || v === '' ? NaN : Number(v.replace(/,/g, '')))

  // reach
  if (h.reach) {
    const r = h.reach
    const path =
      r.via === 'direct'
        ? `ssh direct (${r.detail}), not Tailscale`
        : r.path === 'lan'
          ? `Tailscale · direct on LAN ${r.detail.replace(/:\d+$/, '')}`
          : r.path === 'internet'
            ? `Tailscale · direct over internet ${r.detail}`
            : r.path === 'relay'
              ? `Tailscale · via relay ${r.detail}`
              : 'Tailscale · path unknown'
    const lan = f.lan && r.path !== 'lan' ? ` · its LAN ${f.lan}` : ''
    out.push({ label: 'reach', text: `${path} · ${h.rttMs} ms${lan}`, tone: r.path === 'relay' ? 'warn' : 'ok' })
  }

  // CI
  if (f.ci === 'yes') {
    const queued = Math.max(0, num(f.ci_queue) - (f.ci_lock ? 1 : 0))
    const q = queued > 0 ? ` · ${queued} waiting` : ''
    let text = ''
    let tone: Tone = 'ok'
    if (f.ci_lock) {
      const lockAt = num(f.ci_lock) * 1000
      const newest = (f.ci_newest ?? '').split(' ')[1] ?? ''
      const sha = /^[0-9a-f]{7,}/.exec(newest)?.[0].slice(0, 9) ?? ''
      text = `running${sha ? ` ${sha}` : ''} · ${span((now - lockAt) / 1000)}${q}`
      if (now - lockAt > 45 * 60_000) tone = 'warn'
    } else {
      text = `idle${q}`
    }
    if (f.ci_last) {
      const at = num(f.ci_last.split(' ')[0]) * 1000
      const v = f.ci_last
        .slice(f.ci_last.indexOf(' ') + 1)
        .replace(/^local-ci: /, '')
        .replace(/ on \S+.*$/, '')
      text += ` · last ${v} ${ago(at, now)}`
      if (!/^passed/.test(v)) tone = worst(tone, 'warn')
    }
    out.push({ label: 'ci', text, tone })
  }

  // temperatures
  const temps: string[] = []
  let tTone: Tone = 'ok'
  const cpu = num(f.temp_cpu)
  if (!Number.isNaN(cpu)) {
    // A fanless M1 sits near 100 °C under a full build, by design. Under load, worry
    // from 103 °C; idle, from 70 °C (something's stuck, or the stack is cooking it).
    const idle = !f.ci_lock && num((f.load ?? '').trim().split(/\s+/)[0]) < 1.5
    const t: Tone = idle ? (cpu >= 90 ? 'bad' : cpu >= 70 ? 'warn' : 'ok') : cpu >= 108 ? 'bad' : cpu >= 103 ? 'warn' : 'ok'
    tTone = worst(tTone, t)
    temps.push(`CPU ${cpu}°${t !== 'ok' && idle ? ' (idle!)' : ''}`)
  }
  const soc = num(f.temp_soc)
  if (!Number.isNaN(soc)) temps.push(`SoC ${soc}°`)
  const ssdT = num(f.temp_ssd)
  if (!Number.isNaN(ssdT)) {
    tTone = worst(tTone, ssdT >= 70 ? 'warn' : 'ok')
    temps.push(`SSD ${ssdT}°`)
  }
  const bT = num(f.temp_batt)
  if (!Number.isNaN(bT)) {
    tTone = worst(tTone, bT >= 45 ? 'bad' : bT >= 38 ? 'warn' : 'ok')
    temps.push(`battery ${bT}°`)
  }
  const limit = num(f.speedlimit)
  if (!Number.isNaN(limit) && limit < 100) {
    tTone = worst(tTone, 'warn')
    temps.push(`throttled to ${limit}%`)
  }
  if (temps.length) out.push({ label: 'temp', text: temps.join(' · '), tone: tTone })

  // load
  const load = (f.load ?? '').trim().split(/\s+/).map(Number)
  const ncpu = num(f.ncpu)
  if (load.length >= 3 && !load.some(Number.isNaN)) {
    const over = !Number.isNaN(ncpu) && (load[1] ?? 0) > ncpu * 1.5
    out.push({
      label: 'load',
      text: `${load.map(x => x.toFixed(1)).join(' ')}${Number.isNaN(ncpu) ? '' : ` / ${ncpu} cores`}`,
      tone: over ? 'warn' : 'ok',
    })
  }

  // RAM
  const free = num(f.memfree)
  const mem = num(f.mem)
  if (!Number.isNaN(free)) {
    const used = 100 - free
    const swap = f.swap ? ` · swap ${f.swap.replace(/\.\d+M$/, 'M')}` : ''
    const total = Number.isNaN(mem) ? '' : ` of ${Math.round(mem / 2 ** 30)} GB`
    out.push({
      label: 'ram',
      text: `${used}% used${total}${swap}`,
      tone: used >= 90 ? 'bad' : used >= 80 ? 'warn' : 'ok',
      pct: used,
    })
  }

  // disk
  const [size = NaN, usedKb = NaN, availKb = NaN] = (f.disk ?? '').split(/\s+/).map(Number)
  if (size > 0 && !Number.isNaN(usedKb) && !Number.isNaN(availKb)) {
    const pct = Math.round((usedKb / size) * 100)
    out.push({
      label: 'disk',
      text: `${pct}% used · ${gb(availKb)} free of ${gb(size)}`,
      tone: pct >= 90 ? 'bad' : pct >= 80 ? 'warn' : 'ok',
      pct,
    })
  }

  // SSD health
  const ssd: string[] = []
  let sTone: Tone = 'ok'
  if (s.smart_health) {
    if (!/PASSED/i.test(s.smart_health)) sTone = 'bad'
    ssd.push(`SMART ${s.smart_health}`)
  } else if (s.smart_status) {
    if (!/Verified/i.test(s.smart_status)) sTone = 'bad'
    ssd.push(`SMART ${s.smart_status}`)
  }
  const wear = num(s.smart_used)
  if (!Number.isNaN(wear)) {
    sTone = worst(sTone, wear >= 90 ? 'bad' : wear >= 70 ? 'warn' : 'ok')
    ssd.push(`${wear}% worn`)
  }
  if (s.smart_written) ssd.push(`${s.smart_written} written`)
  const spare = num(s.smart_spare)
  const spareMin = num(s.smart_spare_min)
  if (!Number.isNaN(spare) && !Number.isNaN(spareMin) && spare <= spareMin) {
    sTone = 'bad'
    ssd.push(`spare ${spare}% (limit ${spareMin}%)`)
  }
  const errs = num(s.smart_errors)
  if (!Number.isNaN(errs) && errs > 0) {
    sTone = 'bad'
    ssd.push(`${errs} media errors`)
  }
  if (s.smart_unsafe) ssd.push(`${s.smart_unsafe} unsafe shutdowns`)
  if (ssd.length) out.push({ label: 'ssd', text: ssd.join(' · '), tone: sTone })

  // power and battery
  const pw: string[] = []
  let pTone: Tone = 'ok'
  if (f.power) {
    const onBattery = /Battery/i.test(f.power)
    if (onBattery) pTone = 'warn'
    pw.push(onBattery ? 'ON BATTERY' : 'AC')
  }
  if (f.batt) {
    const pct = num(f.batt.split('%')[0])
    if (!Number.isNaN(pct) && pct < 20) pTone = 'bad'
    pw.push(f.batt)
  }
  const bmax = num(s.batt_max)
  const bdes = num(s.batt_design)
  if (!Number.isNaN(bmax) && bdes > 0) {
    const health = Math.round((bmax / bdes) * 100)
    if (health < 70) pTone = worst(pTone, 'warn')
    pw.push(`health ${health}%`)
  }
  if (s.batt_cycles) pw.push(`${s.batt_cycles} cycles`)
  if (f.lowpower === '1') {
    pTone = worst(pTone, 'warn')
    pw.push('low power mode')
  }
  if (pw.length) out.push({ label: 'power', text: pw.join(' · '), tone: pTone })

  // services
  const svc: string[] = []
  let vTone: Tone = 'ok'
  if (f.pg) {
    if (f.pg !== 'up') vTone = 'warn'
    svc.push(`postgres ${f.pg}`)
  }
  if (s.agents !== undefined && (s.agents || s.signin)) {
    const parts = s.agents
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(p => p.split(':'))
      .map(([state, n]) => `${n} ${state}`)
    svc.push(`claude: ${parts.length ? parts.join(', ') : 'no sessions'}`)
  }
  if (s.signin) {
    const end = /\((\d{4}-\d{2}-\d{2})T/.exec(s.signin)?.[1] ?? s.signin
    const first = /between (\d{4}-\d{2}-\d{2})/.exec(s.signin)?.[1] ?? end
    const days = (Date.parse(first) - now) / 86_400_000
    if (!Number.isNaN(days) && days < 3) vTone = worst(vTone, 'warn')
    svc.push(`sign-in ends ${first === end ? end : `${first}..${end.slice(5)}`}`)
  }
  if (svc.length) out.push({ label: 'svc', text: svc.join(' · '), tone: vTone })

  // system
  const sys: string[] = []
  let yTone: Tone = 'ok'
  if (f.os) sys.push(`macOS ${f.os}`)
  const boot = num(f.boot)
  if (!Number.isNaN(boot) && boot > 0) sys.push(`up ${span((Number(f.now) - boot) || 0)}`)
  if (Math.abs(h.skewS) >= 5) {
    yTone = 'warn'
    sys.push(`clock off by ${h.skewS > 0 ? '-' : '+'}${Math.abs(h.skewS)}s`)
  }
  if (sys.length) out.push({ label: 'sys', text: sys.join(' · '), tone: yTone })

  return out
}

// The rows of a card, grouped under a heading each, and what each row is called there.
const GROUPS = [
  { title: 'NETWORK', labels: ['reach', 'ci'] },
  { title: 'VITALS', labels: ['temp', 'load', 'ram', 'disk'] },
  { title: 'HARDWARE', labels: ['ssd', 'power'] },
  { title: 'SYSTEM', labels: ['svc', 'sys'] },
]
const NAME: Record<string, string> = {
  reach: 'link',
  ci: 'CI',
  temp: 'temp',
  load: 'load',
  ram: 'memory',
  disk: 'disk',
  ssd: 'SSD',
  power: 'power',
  svc: 'services',
  sys: 'system',
}
const LABEL_W = 10

/** A ten-cell bar for a percentage. */
export function bar(pct: number): string {
  const n = Math.max(0, Math.min(10, Math.round(pct / 10)))
  return '█'.repeat(n) + '░'.repeat(10 - n)
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'machines', description: 'Open the machines pane and probe every host now' })
    void tick($, options)
    $.clock.every(TICK_MS, () => void tick($, options))
    void $.ui.open({ id: PANE, title: TITLE })
    return next(e)
  })

  on('command.run', { command: 'machines' }, async $ => {
    await tick($, options, true)
    const opened = await $.ui.open({ id: PANE, title: TITLE })
    return {
      text: opened.isPlaced ? 'Machines pane opened and refreshed.' : 'Machines pane is waiting for room (widen the terminal).',
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const snap = await read($, snapshot)
    const now = await $.clock.now()
    if (snap === null) return <Text dimColor>Probing machines…</Text>
    if (snap.note) return <Text wrap="wrap">{snap.note}</Text>

    // One line's value: its parts with dim dots between, wrapping at a part, not mid-word.
    const value = (key: string, l: Line) => {
      const parts = l.text.split(' · ')
      return (
        <Box key={key} flexDirection="row" flexWrap="wrap" flexShrink={1}>
          {l.pct !== undefined ? (
            <Text key="bar" color={l.tone === 'ok' ? 'success' : COLOR[l.tone]}>{`${bar(l.pct)} `}</Text>
          ) : null}
          {parts.flatMap((p, i) => [
            i > 0 ? (
              <Text key={`d${i}`} dimColor>
                {' · '}
              </Text>
            ) : null,
            <Text key={`p${i}`} color={COLOR[l.tone]}>
              {p}
            </Text>,
          ])}
        </Box>
      )
    }

    const card = (host: HostSnap) => {
      const lines = linesOf(host, now)
      const down = !host.ok
      const tone: Tone = down ? 'bad' : lines.reduce<Tone>((t, l) => worst(t, l.tone), 'ok')
      const glyph = down ? '✕' : tone === 'ok' ? '●' : '◆'
      const flagged = lines.filter(l => l.tone !== 'ok').map(l => NAME[l.label] ?? l.label)
      const status = down
        ? host.seenAt
          ? `unreachable · last seen ${ago(host.seenAt, now)}`
          : host.triedAt
            ? 'unreachable'
            : 'probing…'
        : tone === 'ok'
          ? 'all fine'
          : `${tone === 'warn' ? 'check' : 'problem'}: ${flagged.join(', ')}`
      const accent = down ? 'error' : tone === 'ok' ? 'success' : COLOR[tone]
      const byLabel = new Map(lines.map(l => [l.label, l]))
      const groups = GROUPS.map(g => ({ ...g, lines: g.labels.flatMap(k => byLabel.get(k) ?? []) })).filter(
        g => g.lines.length,
      )
      return (
        <Box
          key={`h-${host.alias}`}
          flexDirection="column"
          borderStyle="round"
          borderColor={tone === 'ok' ? undefined : accent}
          borderDimColor={tone === 'ok'}
          paddingX={1}
          marginBottom={1}
        >
          <Box key="head" flexDirection="row" justifyContent="space-between" columnGap={2}>
            <Box key="name" flexDirection="row" flexShrink={0}>
              <Text key="g" color={accent}>{`${glyph} `}</Text>
              <Text key="a" weight="bold">{host.alias}</Text>
              {host.label ? <Text key="l" dimColor>{` · ${host.label}`}</Text> : null}
            </Box>
            <Text key="s" color={accent} wrap="truncate-end">
              {status}
            </Text>
          </Box>
          {down && host.error ? (
            <Text key="err" color="error" wrap="wrap">
              {host.error}
            </Text>
          ) : null}
          {down && host.seenAt ? (
            <Text key="asof" dimColor>{`as of ${ago(host.seenAt, now)}:`}</Text>
          ) : null}
          {groups.map(g => (
            <Box key={`g-${g.title}`} flexDirection="column" marginTop={1}>
              <Text key="t" dimColor weight="bold">
                {g.title}
              </Text>
              {g.lines.map(l => (
                <Box key={`l-${l.label}`} flexDirection="row">
                  <Box key="k" width={LABEL_W} flexShrink={0}>
                    <Text dimColor={l.tone === 'ok'} color={COLOR[l.tone]}>
                      {NAME[l.label] ?? l.label}
                    </Text>
                  </Box>
                  {value('v', l)}
                </Box>
              ))}
            </Box>
          ))}
        </Box>
      )
    }

    const newest = Math.max(0, ...snap.hosts.map(x => x.triedAt))
    return (
      <Box flexDirection="column">
        {snap.hosts.map(card)}
        <Box key="foot" flexDirection="row" columnGap={2}>
          <Button key="refresh" plain hotkey="r" onPress={() => void tick($, options, true)}>
            Refresh now
          </Button>
          {newest ? <Text key="when" dimColor>{`probed ${ago(newest, now)}`}</Text> : null}
        </Box>
      </Box>
    )
  })
}
