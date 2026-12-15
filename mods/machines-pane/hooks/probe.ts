// The script each host runs, sent on ssh's stdin to `sh -s -- <fast|slow> <ci folder>`.
// It only reads: nothing is written, installed, started or stopped on the host. Each
// field is on its own, so a missing tool (smartctl, python3, pg_isready) leaves a blank
// rather than failing the probe. Every line is `key=value`.
//
// Temperatures come from the Apple Silicon HID sensors through /usr/bin/python3 and
// ctypes: no root and nothing to install. python3 is only run when the Command Line
// Tools are there, since the stub would otherwise pop up an install dialog.
//
// No `${` in here: this is a template literal.
export const PROBE = String.raw`
mode="$1"; cidir="$2"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
k() { printf '%s=%s\n' "$1" "$(printf '%s' "$2" | tr '\n' ' ')"; }
# Run a command for at most $1 seconds, with nothing on stdin (macOS has no timeout(1);
# perl's alarm outlives the exec). Without this, a command that hangs on the host
# (claude does over ssh when it can't reach the keychain) eats the whole probe, and is
# left running there after ssh gives up.
lim() { t="$1"; shift; perl -e 'alarm shift; exec @ARGV or exit 127' "$t" "$@" </dev/null; }
k now "$(date +%s)"
k os "$(sw_vers -productVersion 2>/dev/null)"
k ncpu "$(sysctl -n hw.ncpu 2>/dev/null)"
k mem "$(sysctl -n hw.memsize 2>/dev/null)"
k load "$(sysctl -n vm.loadavg 2>/dev/null | tr -d '{}')"
k boot "$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/^{ *sec = \([0-9]*\).*/\1/p')"
k swap "$(sysctl -n vm.swapusage 2>/dev/null | sed -n 's/.*used = \([0-9.]*M\).*/\1/p')"
k memfree "$(memory_pressure -Q 2>/dev/null | sed -n 's/.*percentage: \([0-9]*\)%.*/\1/p')"
k power "$(pmset -g batt 2>/dev/null | sed -n "s/.*drawing from '\(.*\)'.*/\1/p")"
k batt "$(pmset -g batt 2>/dev/null | sed -n 's/.*InternalBattery[^	]*	\([^;]*\); *\([^;]*\);.*/\1 \2/p')"
k lowpower "$(pmset -g 2>/dev/null | awk '/lowpowermode/{print $2}')"
k speedlimit "$(pmset -g therm 2>/dev/null | awk -F= '/CPU_Speed_Limit/{gsub(/ /,"",$2); print $2}')"
d=/System/Volumes/Data; [ -d "$d" ] || d=/
k disk "$(df -kP "$d" 2>/dev/null | awk 'NR==2{print $2, $3, $4}')"
k lan "$(ipconfig getifaddr en0 2>/dev/null)"
pgurl=""
if [ -n "$cidir" ] && [ -f "$HOME/$cidir/env" ]; then
  pgurl="$(sed -n 's/^ *\(export \)\{0,1\}TEST_PG_URL=["'\'']\{0,1\}\([^"'\'' ]*\).*/\2/p' "$HOME/$cidir/env" | tail -n 1)"
fi
pg="$(command -v pg_isready)"
[ -n "$pg" ] || pg="$(ls /opt/homebrew/opt/postgresql@*/bin/pg_isready 2>/dev/null | tail -n 1)"
if [ -n "$pg" ]; then
  if [ -n "$pgurl" ]; then "$pg" -q -t 3 -d "$pgurl/postgres" >/dev/null 2>&1; else "$pg" -q -t 3 -h 127.0.0.1 -p 5432 >/dev/null 2>&1; fi
  case $? in 0) k pg up ;; 1) k pg starting ;; *) k pg down ;; esac
fi
if xcode-select -p >/dev/null 2>&1 && [ -x /usr/bin/python3 ]; then
/usr/bin/python3 - <<'PY' 2>/dev/null
import ctypes, ctypes.util
cf = ctypes.CDLL(ctypes.util.find_library('CoreFoundation'))
io = ctypes.CDLL(ctypes.util.find_library('IOKit'))
V = ctypes.c_void_p
cf.CFNumberCreate.restype = V; cf.CFNumberCreate.argtypes = [V, ctypes.c_int, V]
cf.CFStringCreateWithCString.restype = V; cf.CFStringCreateWithCString.argtypes = [V, ctypes.c_char_p, ctypes.c_uint32]
cf.CFDictionaryCreate.restype = V; cf.CFDictionaryCreate.argtypes = [V, V, V, ctypes.c_long, V, V]
cf.CFArrayGetCount.restype = ctypes.c_long; cf.CFArrayGetCount.argtypes = [V]
cf.CFArrayGetValueAtIndex.restype = V; cf.CFArrayGetValueAtIndex.argtypes = [V, ctypes.c_long]
cf.CFStringGetCString.restype = ctypes.c_bool; cf.CFStringGetCString.argtypes = [V, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
io.IOHIDEventSystemClientCreate.restype = V; io.IOHIDEventSystemClientCreate.argtypes = [V]
io.IOHIDEventSystemClientSetMatching.argtypes = [V, V]
io.IOHIDEventSystemClientCopyServices.restype = V; io.IOHIDEventSystemClientCopyServices.argtypes = [V]
io.IOHIDServiceClientCopyProperty.restype = V; io.IOHIDServiceClientCopyProperty.argtypes = [V, V]
io.IOHIDServiceClientCopyEvent.restype = V; io.IOHIDServiceClientCopyEvent.argtypes = [V, ctypes.c_int64, ctypes.c_int32, ctypes.c_int64]
io.IOHIDEventGetFloatValue.restype = ctypes.c_double; io.IOHIDEventGetFloatValue.argtypes = [V, ctypes.c_int32]
UTF8 = 0x08000100
def s(x): return cf.CFStringCreateWithCString(None, x.encode(), UTF8)
def n(x):
    v = ctypes.c_int32(x); return cf.CFNumberCreate(None, 3, ctypes.byref(v))
kcb = V.in_dll(cf, 'kCFTypeDictionaryKeyCallBacks'); vcb = V.in_dll(cf, 'kCFTypeDictionaryValueCallBacks')
keys = (V * 2)(s('PrimaryUsagePage'), s('PrimaryUsage')); vals = (V * 2)(n(0xff00), n(5))
match = cf.CFDictionaryCreate(None, keys, vals, 2, ctypes.addressof(kcb), ctypes.addressof(vcb))
cl = io.IOHIDEventSystemClientCreate(None)
io.IOHIDEventSystemClientSetMatching(cl, match)
svcs = io.IOHIDEventSystemClientCopyServices(cl)
prod = s('Product'); buf = ctypes.create_string_buffer(256)
top = {}
def keep(k, v): top[k] = max(top.get(k, v), v)
for i in range(cf.CFArrayGetCount(svcs) if svcs else 0):
    sv = cf.CFArrayGetValueAtIndex(svcs, i)
    name = io.IOHIDServiceClientCopyProperty(sv, prod)
    label = buf.value.decode() if name and cf.CFStringGetCString(name, buf, 256, UTF8) else ''
    ev = io.IOHIDServiceClientCopyEvent(sv, 15, 0, 0)
    if not ev: continue
    t = io.IOHIDEventGetFloatValue(ev, 15 << 16)
    if not 0 < t < 150: continue
    if label.startswith(('pACC', 'eACC')) or 'tdie' in label: keep('cpu', t)
    elif label.startswith(('SOC', 'PMGR SOC')): keep('soc', t)
    elif label.startswith('NAND'): keep('ssd', t)
    elif label.startswith('gas gauge'): keep('batt', t)
for k in ('cpu', 'soc', 'ssd', 'batt'):
    if k in top: print('temp_%s=%.0f' % (k, top[k]))
PY
fi
if [ -n "$cidir" ] && [ -d "$HOME/$cidir" ]; then
  ci="$HOME/$cidir"
  k ci yes
  [ -d "$ci/lock" ] && k ci_lock "$(stat -f %m "$ci/lock" 2>/dev/null)"
  k ci_queue "$(ls "$ci/queue" 2>/dev/null | wc -l | tr -d ' ')"
  newest="$(ls -t "$ci/logs" 2>/dev/null | grep '\.log$' | head -n 1)"
  [ -n "$newest" ] && k ci_newest "$(stat -f %m "$ci/logs/$newest" 2>/dev/null) $newest"
  for f in $(ls -t "$ci/logs" 2>/dev/null | grep '\.log$' | head -n 8); do
    v="$(grep -E '^local-ci: (passed|FAILED|TIMED OUT|Air problem)' "$ci/logs/$f" 2>/dev/null | tail -n 1)"
    if [ -n "$v" ]; then k ci_last "$(stat -f %m "$ci/logs/$f" 2>/dev/null) $v"; break; fi
  done
fi
if [ "$mode" = slow ]; then
  sc="$(command -v smartctl)"
  if [ -n "$sc" ]; then
    "$sc" -a disk0 2>/dev/null | sed -n \
      -e 's/^SMART overall-health self-assessment test result: *\(.*\)/smart_health=\1/p' \
      -e 's/^Percentage Used: *\([0-9]*\)%.*/smart_used=\1/p' \
      -e 's/^Available Spare: *\([0-9]*\)%.*/smart_spare=\1/p' \
      -e 's/^Available Spare Threshold: *\([0-9]*\)%.*/smart_spare_min=\1/p' \
      -e 's/^Data Units Written:.*\[\(.*\)\].*/smart_written=\1/p' \
      -e 's/^Media and Data Integrity Errors: *\(.*\)/smart_errors=\1/p' \
      -e 's/^Unsafe Shutdowns: *\(.*\)/smart_unsafe=\1/p' \
      -e 's/^Power On Hours: *\(.*\)/smart_hours=\1/p'
  else
    k smart_status "$(diskutil info disk0 2>/dev/null | sed -n 's/^ *SMART Status: *//p')"
  fi
  ioreg -rn AppleSmartBattery 2>/dev/null | sed -n \
    -e 's/^ *"CycleCount" = \([0-9]*\)$/batt_cycles=\1/p' \
    -e 's/^ *"AppleRawMaxCapacity" = \([0-9]*\)$/batt_max=\1/p' \
    -e 's/^ *"DesignCapacity" = \([0-9]*\)$/batt_design=\1/p'
  if command -v claude >/dev/null 2>&1; then
    a="$(lim 10 claude agents --json 2>/dev/null)"
    if [ -n "$a" ]; then
      k agents "$(printf '%s' "$a" | grep -o '"state": *"[a-z_]*"' | sed 's/.*"\([a-z_]*\)"$/\1/' | sort | uniq -c | awk '{printf "%s:%s ", $2, $1}')"
    fi
    k signin "$(lim 10 claude auth status --text 2>/dev/null | sed -n 's/^Sign-in ends: *//p')"
  fi
fi
k done 1
`

/** `key=value` lines into a record; a later key wins. */
export function parseFields(out: string): Record<string, string> {
  const f: Record<string, string> = {}
  for (const line of out.split('\n')) {
    const at = line.indexOf('=')
    if (at > 0) f[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  return f
}
