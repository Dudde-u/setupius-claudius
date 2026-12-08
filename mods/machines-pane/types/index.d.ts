/** How this machine reaches a host. */
export type Reach = {
  /** 'tailscale' when ssh's hostname is a tailnet name or address, else 'direct'. */
  via: 'tailscale' | 'direct'
  /** For Tailscale: 'lan' (a private address), 'internet' (a public one), 'relay' (DERP), or '' (unknown). */
  path: 'lan' | 'internet' | 'relay' | ''
  /** The peer address in use (an ip:port), or the relay's region. */
  detail: string
}

/** One host as last probed. The probe's fields stay raw key/value text so a partial answer still draws. */
export type HostSnap = {
  alias: string
  label: string
  /** The last probe answered. */
  ok: boolean
  /** Why the last probe failed, or null. */
  error: string | null
  /** When it was last tried, and when it last answered (ms since the epoch; 0 for never). */
  triedAt: number
  seenAt: number
  /** How long the ssh round trip took, ms. */
  rttMs: number
  reach: Reach | null
  /** The fast probe's fields (every minute) and the slow one's (SMART, battery health, sessions). */
  fast: Record<string, string>
  slow: Record<string, string>
  slowAt: number
  /** This machine's clock minus the host's, seconds, at the last answer. */
  skewS: number
}

export type MachinesSnapshot = {
  hosts: HostSnap[]
  /** A setup problem (no hosts configured), or null. */
  note: string | null
}

declare module 'claude-code' {
  interface PluginState {
    'machines-pane': {
      snapshot: Shaped<MachinesSnapshot | null>
    }
  }
}
