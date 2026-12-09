#!/bin/sh
# HostPilot RMM agent for pfSense / OPNsense (FreeBSD) and BusyBox-based Linux (OpenWrt, embedded devices,
# minimal Alpine). Plain POSIX sh: no bash, no base64, curl or wget. Runs as root, kept running by the
# system's service manager (set up by the installer, see INIT in config.env).
# Config: config.env next to this file (SERVER, AGENT_ID, SECRET, PLATFORM, INIT).

# (HOSTPILOT_BASE / _OS / _ROOT / _STATE / _HTTP / _LIB only exist for the automated tests)
BASE="${HOSTPILOT_BASE:-$(cd "$(dirname "$0")" && pwd)}"
SELF="$BASE/agent.sh"
OS="${HOSTPILOT_OS:-$(uname -s)}"
ROOT="${HOSTPILOT_ROOT:-}"
if [ "$OS" = FreeBSD ]; then STATE=/var/run/hostpilot; else STATE=/tmp/hostpilot; fi   # RAM: spare the flash
STATE="${HOSTPILOT_STATE:-$STATE}"

# Commands for use on the device:
#   agent.sh --update   ask the running agent to download the latest version and restart
#   agent.sh --status   show whether the agent is connected
case "$1" in
  --update)
    touch "$BASE/update-now" || exit 1
    echo "Update requested. The agent will download the latest version and restart within about 30 seconds."
    exit 0 ;;
  --status)
    if [ -r "$STATE/status" ]; then
      read -r st ts msg < "$STATE/status"
      echo "HostPilot agent: $st (last contact $(( $(date +%s) - ${ts:-0} ))s ago)${msg:+ - $msg}"
    else echo "HostPilot agent: no status yet (not running?)"; fi
    exit 0 ;;
esac

# shellcheck disable=SC1091
. "$BASE/config.env"
SERVER="${SERVER%/}"
export HOSTPILOT_SERVER="$SERVER"   # job scripts (live monitor, power…) find the server through this
PATH="$PATH:/sbin:/usr/sbin:/usr/local/sbin:/usr/local/bin"; export PATH
TAB="$(printf '\t')"
JOBDIR="$STATE/jobs"
LOG="$STATE/agent.log"
MAX_OUT=1048576
mkdir -p "$JOBDIR" && chmod 700 "$STATE"
rm -f "$JOBDIR"/* 2>/dev/null

if command -v curl >/dev/null 2>&1; then HTTP=curl; else HTTP=wget; fi
HTTP="${HOSTPILOT_HTTP:-$HTTP}"
# BusyBox wget's timeout (-T) and retry count (-t) are optional build features: only pass them when present
WT=""; WR=""
if [ "$HTTP" = wget ]; then
  case "$(wget --help 2>&1)" in *"-T SEC"*|*"--timeout"*|*"-T "*) WT=1 ;; esac
  case "$(wget --help 2>&1)" in *"-t TRIES"*|*"--tries"*) WR=1 ;; esac
fi

filehash() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -c1-12
  elif command -v sha256 >/dev/null 2>&1; then sha256 -q "$1" | cut -c1-12
  else openssl dgst -sha256 "$1" | sed 's/.*= *//' | cut -c1-12; fi
}
MY_VERSION="$(filehash "$SELF")"

log() {
  if [ -f "$LOG" ] && [ "$(wc -c < "$LOG" | tr -d ' ')" -gt 1048576 ]; then mv -f "$LOG" "$LOG.1"; fi
  echo "$(date '+%Y-%m-%dT%H:%M:%S') $*" >> "$LOG"
}

# api METHOD PATH [BODYFILE] [TIMEOUT] [CONTENT-TYPE]   (only GET and POST are needed, which wget can do)
api() {
  if [ "$HTTP" = curl ]; then
    if [ -n "$3" ]; then
      curl -sS --fail --max-time "${4:-30}" -X "$1" -H "X-Agent-Id: $AGENT_ID" -H "X-Agent-Secret: $SECRET" -H "X-Agent-Server: $SERVER" \
        -H "Content-Type: ${5:-application/json}" --data-binary "@$3" "$SERVER$2"
    else
      curl -sS --fail --max-time "${4:-30}" -X "$1" -H "X-Agent-Id: $AGENT_ID" -H "X-Agent-Secret: $SECRET" -H "X-Agent-Server: $SERVER" "$SERVER$2"
    fi
  else
    if [ -n "$3" ]; then
      wget -q -O - ${WT:+-T} ${WT:+"${4:-30}"} ${WR:+-t 1} --header "X-Agent-Id: $AGENT_ID" --header "X-Agent-Secret: $SECRET" --header "X-Agent-Server: $SERVER" \
        --header "Content-Type: ${5:-application/json}" --post-file "$3" "$SERVER$2"
    else
      wget -q -O - ${WT:+-T} ${WT:+"${4:-30}"} ${WR:+-t 1} --header "X-Agent-Id: $AGENT_ID" --header "X-Agent-Secret: $SECRET" --header "X-Agent-Server: $SERVER" "$SERVER$2"
    fi
  fi
}
download() { # URL FILE
  if [ "$HTTP" = curl ]; then curl -sS --fail --max-time 120 -o "$2" "$1"; else wget -q ${WT:+-T 120} ${WR:+-t 1} -O "$2" "$1"; fi
}

# JSON string escaping (control characters become spaces)
jesc() { printf '%s' "$1" | tr '\n\r\t' '   ' | tr -d '\000-\010\013\014\016-\037' | sed 's/\\/\\\\/g; s/"/\\"/g'; }
# OpenWrt's BusyBox has no hostname command
host_name() { if [ -r $ROOT/proc/sys/kernel/hostname ]; then cat $ROOT/proc/sys/kernel/hostname; else hostname; fi; }

# ---------------- metrics ----------------
# "<total %> <core0>,<core1>,…" over one second
cpu_stats() {
  if [ "$OS" = FreeBSD ]; then
    a="$(sysctl -n kern.cp_times)"; sleep 1; b="$(sysctl -n kern.cp_times)"
    # kern.cp_times: user nice sys intr idle, for each CPU
    printf '%s\n%s\n' "$a" "$b" | awk 'NR == 1 { for (i = 1; i <= NF; i++) A[i] = $i; next }
      { n = split($0, B, " "); tt = 0; ti = 0; out = ""
        for (c = 0; c * 5 < n; c++) { t = 0; for (j = 1; j <= 5; j++) t += B[c*5+j] - A[c*5+j]; id = B[c*5+5] - A[c*5+5]
          tt += t; ti += id; out = out (c ? "," : "") (t > 0 ? int(100 * (t - id) / t) : 0) }
        printf "%d %s\n", (tt > 0 ? int(100 * (tt - ti) / tt) : 0), out }'
  else
    a="$(grep '^cpu' $ROOT/proc/stat)"; sleep 1; b="$(grep '^cpu' $ROOT/proc/stat)"
    printf '%s\n--\n%s\n' "$a" "$b" | awk '
      $1 == "--" { second = 1; next }
      { t = 0; for (i = 2; i <= 9; i++) t += $i; idle = $5 + $6
        if (!second) { T[$1] = t; I[$1] = idle } else { dt = t - T[$1]; di = idle - I[$1]; P[$1] = dt > 0 ? int(100 * (dt - di) / dt) : 0; order[++n] = $1 } }
      END { cores = ""; for (k = 1; k <= n; k++) if (order[k] != "cpu") cores = cores (cores == "" ? "" : ",") P[order[k]]; printf "%d %s\n", P["cpu"], cores }'
  fi
}

# "<total bytes> <used %>"
mem_stats() {
  if [ "$OS" = FreeBSD ]; then
    sysctl -n hw.physmem hw.pagesize vm.stats.vm.v_free_count vm.stats.vm.v_inactive_count vm.stats.vm.v_cache_count 2>/dev/null |
      awk '{ v[NR] = $1 } END { free = (v[3] + v[4] + v[5]) * v[2]; printf "%.0f %.1f\n", v[1], (v[1] > 0 ? (1 - free / v[1]) * 100 : 0) }'
  else
    awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2; have = 1 } /^(MemFree|Buffers|Cached):/ { f += $2 }
      END { if (!have) a = f; printf "%.0f %.1f\n", t * 1024, (t > 0 ? (1 - a / t) * 100 : 0) }' $ROOT/proc/meminfo
  fi
}

# disks as JSON objects (with a trailing comma)
disks_json() {
  if [ "$OS" = FreeBSD ]; then
    df -kP -t ufs,msdosfs 2>/dev/null | awk 'NR > 1 && $2 > 0 { gsub(/"/, "", $6); printf "{\"mount\":\"%s\",\"total\":%.0f,\"free\":%.0f},", $6, $2 * 1024, $4 * 1024 }'
    command -v zpool >/dev/null 2>&1 && zpool list -Hp -o name,size,free 2>/dev/null |
      awk '{ gsub(/"/, "", $1); printf "{\"mount\":\"%s (ZFS pool)\",\"total\":%.0f,\"free\":%.0f},", $1, $2, $3 }'
  else
    awk '$3 ~ /^(ext[234]|xfs|btrfs|jffs2|ubifs|f2fs|vfat|exfat|ntfs|ntfs3|fuseblk|zfs)$/ || ($2 == "/" && $3 != "rootfs") { print $2 }' $ROOT/proc/mounts 2>/dev/null |
      sort -u | while read -r m; do
        case "$m" in /proc*|/sys*|/dev*|/run*|/rom) continue ;; esac
        # BusyBox df may wrap long device names onto two lines: read the numbers from the end
        df -k "$m" 2>/dev/null | awk -v m="$m" 'NR > 1 { l = l " " $0 } END { n = split(l, f, " "); if (n >= 5 && f[n-4] > 0) { gsub(/"/, "", m); printf "{\"mount\":\"%s\",\"total\":%.0f,\"free\":%.0f},", m, f[n-4] * 1024, f[n-2] * 1024 } }'
      done
  fi
}

# addresses as JSON strings (with a trailing comma), loopback and link-local left out
ips_json() {
  if [ "$OS" = FreeBSD ] || ! command -v ip >/dev/null 2>&1; then
    ifconfig -a 2>/dev/null | awk '$1 == "inet" { a = $2; sub(/^addr:/, "", a); if (a !~ /^127\./) printf "\"%s\",", a }
      $1 == "inet6" { a = $2; sub(/^addr:/, "", a); sub(/%.*/, "", a); sub(/\/.*/, "", a); if (a !~ /^(fe80|::1)/) printf "\"%s\",", a }'
  else
    ip addr show 2>/dev/null | awk '$1 == "inet" { split($2, a, "/"); if (a[1] !~ /^127\./) printf "\"%s\",", a[1] }
      $1 == "inet6" && / scope global/ { split($2, a, "/"); printf "\"%s\",", a[1] }'
  fi
}

# interface the default route uses (WAN): its counters are the device's internet traffic
wan_iface() {
  if [ "$OS" = FreeBSD ]; then route -n get default 2>/dev/null | awk '$1 == "interface:" { print $2 }'
  else awk 'NR > 1 && $2 == "00000000" { print $1; exit }' $ROOT/proc/net/route 2>/dev/null; fi
}

# IPv4 address of the WAN interface: on a firewall/router that is its public address (the server may sit behind it
# and only see a LAN address); the server uses it only when it is a public one
wan_ip() {
  w="$(wan_iface)"; [ -n "$w" ] || return 0
  if [ "$OS" != FreeBSD ] && command -v ip >/dev/null 2>&1; then
    ip -4 addr show dev "$w" 2>/dev/null | awk '$1 == "inet" { split($2, a, "/"); print a[1]; exit }'
  else
    ifconfig "$w" 2>/dev/null | awk '$1 == "inet" { a = $2; sub(/^addr:/, "", a); print a; exit }'
  fi
}

# 1, 5 and 15-minute load averages
load_avg() {
  if [ "$OS" = FreeBSD ]; then sysctl -n vm.loadavg 2>/dev/null | tr -d '{}' | awk '{ print $1, $2, $3 }'
  else cut -d' ' -f1-3 $ROOT/proc/loadavg 2>/dev/null; fi
}

# Will the agent start again after a restart? Checks that its start-up entry is still in place.
autostart_json() {
  ok=false; where="${BOOT_HOOK:-}"
  case "$INIT" in
    pfsense) where=/usr/local/etc/rc.d/hostpilot_agent.sh; [ -x "$where" ] && ok=true ;;
    procd) where=/etc/rc.d/S99hostpilot; ls /etc/rc.d/S*hostpilot >/dev/null 2>&1 && ok=true ;;
    systemd) where=hostpilot-agent.service; systemctl is-enabled hostpilot-agent >/dev/null 2>&1 && ok=true ;;
    openrc) where=/etc/runlevels/default/hostpilot-agent; [ -e "$where" ] && ok=true ;;
    inittab) where=/etc/inittab; grep -q hostpilot /etc/inittab 2>/dev/null && ok=true ;;
    rcd) where=/etc/init.d/S99hostpilot; [ -x "$where" ] && ok=true ;;
    nvram) where="nvram rc_startup"; nvram get rc_startup 2>/dev/null | grep -q hostpilot && ok=true ;;
    funplug|jffs|rclocal) [ -n "$where" ] && grep -q hostpilot "$ROOT$where" 2>/dev/null && ok=true ;;
    altf) # the user script must be ours (or contain our line) and still be the one Alt-F runs at power-up
      [ -n "$where" ] && grep -q hostpilot "$ROOT$where" 2>/dev/null && grep -q "^USER_SCRIPT=\"*$where\"*\$" "$ROOT/etc/misc.conf" 2>/dev/null && ok=true ;;
    *) where="" ;;
  esac
  printf '{"method":"%s","ok":%s,"where":"%s"}' "$(jesc "${INIT:-unknown}")" "$ok" "$(jesc "$where")"
}

# Network interfaces + byte counters. Prints: "net_ifaces":[...],"net_rx":N,"net_tx":N
net_info() {
  wan="$(wan_iface)"
  if [ "$OS" = FreeBSD ]; then
    # per-interface byte counters from the link-level rows of netstat (counted from the end: Address may be empty)
    netstat -ibn 2>/dev/null | awk '$3 ~ /^<Link/ { print $1, $(NF-4), $(NF-1) }' > "$JOBDIR/.netbytes"
    ifconfig -a 2>/dev/null | awk -v wan="$wan" -v bytesfile="$JOBDIR/.netbytes" '
      BEGIN { while ((getline l < bytesfile) > 0) { split(l, f, " "); RX[f[1]] = f[2]; TX[f[1]] = f[3] } }
      function flush() {
        if (n == "" || n ~ /^(lo|pflog|pfsync|enc|ipfw|usbus)[0-9]*$/) return
        kind = "ethernet"; model = ""
        if (n ~ /^(ovpn|tun|tap|wg|ipsec|gif|gre|tailscale|zt|ppp|l2tp)/) { kind = "vpn"; model = (n ~ /^ovpn/ ? "OpenVPN" : n ~ /^wg/ ? "WireGuard" : n ~ /^ipsec/ ? "IPsec" : "Tunnel") }
        else if (n ~ /^(wlan|ath|iwm|iwn|iwlwifi|rtwn|run)/) kind = "wifi"
        else if (n ~ /^(bridge|lagg|vlan|lo|carp)/ || n ~ /\./) { kind = "virtual"; model = (n ~ /^bridge/ ? "Bridge" : n ~ /^lagg/ ? "Link aggregation" : "VLAN") }
        conn = (st != "" ? (st == "active" || st == "associated") : up) ? "true" : "false"
        sp = 0
        if (conn == "true" && match(media, /[0-9.]+G?[Bb]ase/)) { s = substr(media, RSTART, RLENGTH); g = (s ~ /G/); sub(/G?[Bb]ase/, "", s); sp = s * (g ? 1000000000 : 1000000) }
        nm = n (desc != "" ? " (" desc ")" : "")
        gsub(/"/, "", nm); gsub(/"/, "", model)
        printf "{\"name\":\"%s\",\"make\":\"\",\"model\":\"%s\",\"kind\":\"%s\",\"connected\":%s,\"mac\":\"%s\",\"speed\":%.0f,\"ips\":[%s]},", nm, model, kind, conn, mac, sp, substr(ips, 1, length(ips) - 1)
        rx = RX[n] + 0; tx = TX[n] + 0; allrx += rx; alltx += tx
        if (n == wan) { wrx = rx; wtx = tx; haswan = 1 }
        if (kind == "ethernet" || kind == "wifi") { hrx += rx; htx += tx; hw++ }
      }
      /^[a-z0-9]/ { flush(); n = $1; sub(/:$/, "", n); desc = ""; mac = ""; st = ""; media = ""; ips = ""; up = ($0 ~ /[<,]UP[,>]/) }
      $1 == "description:" { desc = $0; sub(/^[ \t]*description:[ \t]*/, "", desc) }
      $1 == "ether" { mac = $2 }
      $1 == "inet" && $2 !~ /^127\./ { ips = ips "\"" $2 "\"," }
      $1 == "inet6" && $2 !~ /^(fe80|::1)/ { a = $2; sub(/%.*/, "", a); ips = ips "\"" a "\"," }
      $1 == "media:" { media = $0 }
      $1 == "status:" { st = $2 }
      END { flush(); if (haswan) { r = wrx; t = wtx } else if (hw) { r = hrx; t = htx } else { r = allrx; t = alltx }
        printf "\n%.0f %.0f\n", r, t }' > "$JOBDIR/.net"
  else
    for d in $ROOT/sys/class/net/*; do
      n="${d##*/}"
      case "$n" in lo|veth*|ifb*|teql*|gre0|gretap0|erspan0|ip6tnl0|sit0|ip6gre0|tunl0) continue ;; esac
      kind=ethernet; model=""
      if [ -d "$d/wireless" ] || [ -d "$d/phy80211" ]; then kind=wifi
      elif [ ! -e "$d/device" ]; then
        kind=virtual
        if [ -e "$d/tun_flags" ]; then kind=vpn; model="TUN/TAP tunnel"; elif [ -d "$d/bridge" ]; then model="Bridge"; fi
      fi
      case "$n" in
        tun*|tap*|wg*|ppp*|pppoe*|tailscale*|zt*|ipsec*|vti*|xfrm*|l2tp*) kind=vpn ;;
        wwan*|wwp*|3g-*|qmi*) kind=cellular ;;
      esac
      [ "$kind" = ethernet ] && [ -e "$d/device/driver" ] && model="$(basename "$(readlink "$d/device/driver")") driver"
      oper="$(cat "$d/operstate" 2>/dev/null)"; carrier="$(cat "$d/carrier" 2>/dev/null)"
      conn=false
      { [ "$oper" = up ] || { [ "$oper" = unknown ] && [ "$carrier" = 1 ]; }; } && conn=true
      mac="$(cat "$d/address" 2>/dev/null)"; [ "$mac" = "00:00:00:00:00:00" ] && mac=""
      speed="$(cat "$d/speed" 2>/dev/null)"
      case "$speed" in ''|-*|*[!0-9]*) speed=0 ;; esac
      [ "$conn" = true ] || speed=0
      if command -v ip >/dev/null 2>&1; then
        ips="$(ip addr show dev "$n" 2>/dev/null | awk '$1 == "inet" || ($1 == "inet6" && / scope global/) { split($2, a, "/"); printf "\"%s\",", a[1] }')"
      else
        ips="$(ifconfig "$n" 2>/dev/null | awk '$1 == "inet" { a = $2; sub(/^addr:/, "", a); printf "\"%s\",", a }')"
      fi
      rx="$(cat "$d/statistics/rx_bytes" 2>/dev/null || echo 0)"; tx="$(cat "$d/statistics/tx_bytes" 2>/dev/null || echo 0)"
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$n" "$kind" "$model" "$conn" "$mac" "$speed" "${ips%,}" "$rx" "$tx" "$([ "$n" = "$wan" ] && echo 1)"
    done | awk -F'\t' '{ gsub(/"/, "", $3)
        printf "{\"name\":\"%s\",\"make\":\"\",\"model\":\"%s\",\"kind\":\"%s\",\"connected\":%s,\"mac\":\"%s\",\"speed\":%.0f,\"ips\":[%s]},", $1, $3, $2, $4, $5, $6 * 1000000, $7
        allrx += $8; alltx += $9
        if ($10 == "1") { wrx = $8; wtx = $9; haswan = 1 }
        if ($2 == "ethernet" || $2 == "wifi") { hrx += $8; htx += $9; hw++ } }
      END { if (haswan) { r = wrx; t = wtx } else if (hw) { r = hrx; t = htx } else { r = allrx; t = alltx }
        printf "\n%.0f %.0f\n", r, t }' > "$JOBDIR/.net"
  fi
  ifs="$(sed -n 1p "$JOBDIR/.net")"; bytes="$(sed -n 2p "$JOBDIR/.net")"
  rm -f "$JOBDIR/.net" "$JOBDIR/.netbytes"
  printf '"net_ifaces":[%s],"net_rx":%s,"net_tx":%s' "${ifs%,}" "${bytes% *}" "${bytes#* }"
}

# status of the services the server asked us to watch (WATCH_SERVICES, space separated)
svc_status() {
  if [ "$OS" = FreeBSD ]; then
    if pgrep -x "$1" >/dev/null 2>&1 || { [ -x "/usr/local/etc/rc.d/$1" ] && service "$1" onestatus >/dev/null 2>&1; }; then echo running
    elif [ -e "/usr/local/etc/rc.d/$1" ] || [ -e "/etc/rc.d/$1" ] || command -v "$1" >/dev/null 2>&1; then echo stopped
    else echo missing; fi
  else
    if pidof "$1" >/dev/null 2>&1 || pgrep -x "$1" >/dev/null 2>&1; then echo running
    elif [ -x "/etc/init.d/$1" ]; then
      if "/etc/init.d/$1" status >/dev/null 2>&1; then echo running; else echo stopped; fi
    elif command -v "$1" >/dev/null 2>&1; then echo stopped
    else echo missing; fi
  fi
}
services_json() {
  out=""
  for s in $WATCH_SERVICES; do out="$out{\"name\":\"$(jesc "$s")\",\"display\":\"\",\"status\":\"$(svc_status "$s")\",\"start\":\"\"},"; done
  printf '[%s]' "${out%,}"
}

# ---------------- inventory ----------------
os_info() { # sets OS_NAME, OS_VER
  if [ "$OS" = FreeBSD ]; then
    if [ -r "$ROOT/etc/version" ]; then
      OS_NAME="$(cat "$ROOT/etc/platform" 2>/dev/null || echo pfSense) $(head -n 1 "$ROOT/etc/version")"
    elif command -v opnsense-version >/dev/null 2>&1; then
      OS_NAME="$(opnsense-version 2>/dev/null)"
    else OS_NAME="FreeBSD $(freebsd-version 2>/dev/null || uname -r)"; fi
    OS_VER="FreeBSD $(uname -r)"
  else
    OS_NAME=""; rel=""
    if [ -r $ROOT/etc/openwrt_release ]; then
      OS_NAME="$(. $ROOT/etc/openwrt_release; echo "${DISTRIB_DESCRIPTION:-OpenWrt}")"; rel="$(. $ROOT/etc/openwrt_release; echo "$DISTRIB_RELEASE")"
    elif [ -r $ROOT/etc/os-release ]; then
      OS_NAME="$(. $ROOT/etc/os-release; echo "${PRETTY_NAME:-${NAME:-Linux}}")"; rel="$(. $ROOT/etc/os-release; echo "$VERSION_ID")"
    fi
    bb="$(busybox 2>/dev/null | head -n 1 | awk '{ print $1, $2 }')"
    [ -n "$OS_NAME" ] || OS_NAME="${bb:-Linux} (Linux)"
    OS_VER="${rel:+$rel }(kernel $(uname -r)${bb:+, $bb})"
  fi
}

hw_info() { # sets VENDOR MODEL SERIAL CPU_MODEL CORES VIRT BOOT
  if [ "$OS" = FreeBSD ]; then
    VENDOR="$(kenv -q smbios.system.maker 2>/dev/null)"; MODEL="$(kenv -q smbios.system.product 2>/dev/null)"; SERIAL="$(kenv -q smbios.system.serial 2>/dev/null)"
    # Netgate appliances
    [ -z "$MODEL" ] && MODEL="$(sysctl -n hw.product 2>/dev/null)"
    CPU_MODEL="$(sysctl -n hw.model 2>/dev/null)"; CORES="$(sysctl -n hw.ncpu 2>/dev/null)"
    case "$(sysctl -n kern.vm_guest 2>/dev/null)" in none|'') VIRT=false ;; *) VIRT=true ;; esac
    BOOT="$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/.*[{ ]sec = \([0-9]*\).*/\1/p')"   # "{ sec = N, usec = M }"
    BOOT="${BOOT:+${BOOT}000}"
  else
    VENDOR="$(cat $ROOT/sys/class/dmi/id/sys_vendor 2>/dev/null)"; MODEL="$(cat $ROOT/sys/class/dmi/id/product_name 2>/dev/null)"
    SERIAL="$(cat $ROOT/sys/class/dmi/id/product_serial 2>/dev/null)"
    [ -z "$MODEL" ] && MODEL="$(cat $ROOT/tmp/sysinfo/model 2>/dev/null || tr -d '\000' < $ROOT/proc/device-tree/model 2>/dev/null)"
    # the value may contain colons itself ("MediaTek MT7621 ver:1 eco:3"): take everything after the first one
    CPU_MODEL="$(awk '/^(model name|cpu model|Hardware|system type|cpu)[ \t]*:/ { sub(/^[^:]*:[ \t]*/, ""); print; exit }' $ROOT/proc/cpuinfo 2>/dev/null)"
    CORES="$(grep -c '^processor' $ROOT/proc/cpuinfo 2>/dev/null)"; [ "${CORES:-0}" -gt 0 ] 2>/dev/null || CORES=1
    VIRT=false
    if grep -qiE 'kvm|qemu|vmware|virtualbox|xen|hyper-v|bochs|proxmox' $ROOT/sys/class/dmi/id/product_name $ROOT/sys/class/dmi/id/sys_vendor 2>/dev/null \
      || grep -q '^flags.* hypervisor' $ROOT/proc/cpuinfo 2>/dev/null; then VIRT=true; fi
    BOOT="$(awk '/^btime/ { printf "%.0f", $2 * 1000 }' $ROOT/proc/stat 2>/dev/null)"
  fi
}

checkin_body() {
  os_info; hw_info
  set -- $(cpu_stats); cpu_total="$1"; cpu_cores="$2"
  set -- $(mem_stats); mem_total="$1"; mem_pct="$2"
  disks="$(disks_json)"; ips="$(ips_json)"
  users="$(who 2>/dev/null | awk '{ print $1 }' | sort -u | tr '\n' ',' | sed 's/,$//')"
  cat > "$BODY" <<EOF
{"hostname":"$(jesc "$(host_name)")","cpu":${cpu_total:-0},"core_load":[${cpu_cores}],"is_virtual":${VIRT:-false},"services":$(services_json),"mem":${mem_pct:-0},"disks":[${disks%,}],"ip_addrs":[${ips%,}],
"logged_user":"$(jesc "$users")","os_name":"$(jesc "$OS_NAME")","os_version":"$(jesc "$OS_VER")","arch":"$(uname -m)",
"cpu_model":"$(jesc "$CPU_MODEL")","cpu_cores":${CORES:-1},"ram_total":${mem_total:-0},
"manufacturer":"$(jesc "$VENDOR")","model":"$(jesc "$MODEL")","serial":"$(jesc "$SERIAL")",
"boot_time":${BOOT:-0},"agent_version":"$MY_VERSION","load_avg":"$(load_avg)","wan_ip":"$(jesc "$(wan_ip)")","autostart":$(autostart_json),$(net_info)}
EOF
}

send_inventory() {
  f="$JOBDIR/.inventory"
  # name<TAB>version<TAB>publisher<TAB>size bytes<TAB>installed (epoch s)<TAB>location
  if [ "$OS" = FreeBSD ] && command -v pkg >/dev/null 2>&1; then
    pkg query "%n${TAB}%v${TAB}%m${TAB}%sb${TAB}%t${TAB}%p" 2>/dev/null > "$f"
  elif command -v opkg >/dev/null 2>&1; then
    # the status file has each package's install time (and its size, when the package declared one)
    st=""; for s in $ROOT/usr/lib/opkg/status $ROOT/var/lib/opkg/status; do [ -r "$s" ] && { st="$s"; break; }; done
    { [ -n "$st" ] && cat "$st"; echo '--LIST--'; opkg list-installed 2>/dev/null; } | awk -F': ' '
      $0 == "--LIST--" { list = 1; next }
      !list { if ($1 == "Package") p = $2; else if ($1 == "Installed-Time") T[p] = $2; else if ($1 == "Installed-Size") S[p] = $2; next }
      { split($0, a, " - "); printf "%s\t%s\t\t%s\t%s\t\n", a[1], a[2], (S[a[1]] ~ /^[0-9]+$/ ? S[a[1]] : ""), T[a[1]] }' > "$f"
  elif command -v apk >/dev/null 2>&1; then
    apk info -v 2>/dev/null | awk '{ n = split($0, p, "-"); if (n < 3) next; name = p[1]; for (i = 2; i <= n - 2; i++) name = name "-" p[i]; print name "\t" p[n-1] "-" p[n] "\t" }' > "$f"
  elif command -v dpkg-query >/dev/null 2>&1; then
    dpkg-query -W -f='${Package}\t${Version}\t${Maintainer}\t${Installed-Size}\n' 2>/dev/null | awk -F'\t' '{ printf "%s\t%s\t%s\t%s\t\t\n", $1, $2, $3, ($4 ~ /^[0-9]+$/ ? $4 * 1024 : "") }' > "$f"
  else
    : > "$f"
  fi
  api POST /api/agent/inventory-raw "$f" 120 text/plain >/dev/null && log "inventory sent ($(wc -l < "$f" | tr -d ' ') packages)"
  rm -f "$f"
}

# ---------------- jobs ----------------
# Job bodies are fetched as plain text and results sent back raw (stderr then stdout, with the stderr length in
# the URL), so nothing needs base64, which BusyBox builds and older FreeBSD may lack.
post_result() { # id exit_code stdout_file stderr_file timed_out(1/0)
  f="$JOBDIR/.result-$1"
  { [ -f "$4" ] && tail -c "$MAX_OUT" "$4"; } > "$f.err" 2>/dev/null
  eb="$(wc -c < "$f.err" | tr -d ' ')"
  { cat "$f.err"; [ -f "$3" ] && tail -c "$MAX_OUT" "$3"; } > "$f" 2>/dev/null
  api POST "/api/agent/result-raw?job_id=$1&exit_code=$2&timed_out=$5&err_bytes=$eb" "$f" 60 application/octet-stream >/dev/null
  rc=$?
  rm -f "$f" "$f.err"
  return $rc
}
post_message() { # id exit_code message
  printf '%s\n' "$3" > "$JOBDIR/.msg-$1"
  post_result "$1" "$2" /dev/null "$JOBDIR/.msg-$1" 0
  rm -f "$JOBDIR/.msg-$1"
}

uninstall() {
  post_message "$1" 0 "Agent uninstall scheduled"
  log "uninstall requested by server"
  # 1. stop it from starting again, 2. delete the files, 3. stop whatever keeps this process alive (ends it too)
  case "$INIT" in
    pfsense) rm -f /usr/local/etc/rc.d/hostpilot_agent.sh ;;
    procd) /etc/init.d/hostpilot disable 2>/dev/null; rm -f /etc/init.d/hostpilot ;;
    openrc) rc-update del hostpilot-agent default >/dev/null 2>&1; rm -f /etc/init.d/hostpilot-agent ;;
    inittab) sed -i '/hostpilot/d' /etc/inittab 2>/dev/null ;;
    systemd) systemctl disable hostpilot-agent >/dev/null 2>&1; rm -f /etc/systemd/system/hostpilot-agent.service; systemctl daemon-reload ;;
    rcd) rm -f /etc/init.d/S99hostpilot ;;
    nvram) nvram set rc_startup="$(nvram get rc_startup 2>/dev/null | grep -v hostpilot)"; nvram commit >/dev/null 2>&1 ;;
    altf)
      if [ "$BOOT_HOOK" = "$BASE/boot.sh" ]; then   # our own user script: unset it in Alt-F and save that to flash
        grep -v '^USER_SCRIPT=' /etc/misc.conf > /etc/misc.conf.hp 2>/dev/null && cat /etc/misc.conf.hp > /etc/misc.conf; rm -f /etc/misc.conf.hp
      elif [ -f "$BOOT_HOOK" ]; then
        grep -v hostpilot "$BOOT_HOOK" > "$BOOT_HOOK.hp" && cat "$BOOT_HOOK.hp" > "$BOOT_HOOK"; rm -f "$BOOT_HOOK.hp"
      fi
      loadsave_settings -ss >/dev/null 2>&1 ;;
    *)
      # fun_plug, /jffs/scripts/services-start, rc.local: drop our lines (old BusyBox may have no sed -i)
      if [ -n "$BOOT_HOOK" ] && [ -f "$BOOT_HOOK" ]; then
        grep -v hostpilot "$BOOT_HOOK" > "$BOOT_HOOK.hp" && cat "$BOOT_HOOK.hp" > "$BOOT_HOOK"; rm -f "$BOOT_HOOK.hp"
      fi ;;
  esac
  sup=""; [ -r "$BASE/supervisor.pid" ] && sup="$(cat "$BASE/supervisor.pid")"
  rm -rf "$BASE" "$STATE"
  case "$INIT" in
    pfsense) [ -r /var/run/hostpilot_agent.pid ] && kill "$(cat /var/run/hostpilot_agent.pid)" 2>/dev/null ;;   # daemon(8) -r supervisor
    procd) ubus call service delete '{"name":"hostpilot"}' >/dev/null 2>&1 ;;
    openrc) [ -r /run/hostpilot-agent.pid ] && kill "$(cat /run/hostpilot-agent.pid)" 2>/dev/null ;;
    inittab) kill -HUP 1 2>/dev/null ;;   # init drops the removed respawn line; nothing restarts us
    systemd) systemctl stop --no-block hostpilot-agent ;;
    *) [ -n "$sup" ] && kill "$sup" 2>/dev/null ;;
  esac
  exit 0
}

start_job() { # id shell timeout
  id="$1"; shell="$2"; to="$3"; stem="$JOBDIR/$1"
  case "$to" in ''|*[!0-9]*) to=300 ;; esac
  [ "$to" -gt 0 ] || to=300
  case "$shell" in
    _uninstall) uninstall "$id" ;;
    _update) force_update "$id"; return ;;
    sh) ;;
    *) post_message "$id" 127 "Shell '$shell' is not supported on this device (only sh)"; return ;;
  esac
  if ! api GET "/api/agent/job/$id/body" "" 60 > "$stem.script"; then
    rm -f "$stem.script"; log "job $id: could not fetch its script"; return
  fi
  (
    cd /tmp 2>/dev/null || cd "$JOBDIR" || exit
    sh "$stem.script" > "$stem.out" 2> "$stem.err" < /dev/null &
    jp=$!
    # watchdog: stop the job when its time is up (checks every 2 s, so it ends soon after the job does)
    (
      waited=0
      while kill -0 "$jp" 2>/dev/null; do
        if [ "$waited" -ge "$to" ]; then
          : > "$stem.timedout"; kill -TERM "$jp" 2>/dev/null; sleep 5; kill -KILL "$jp" 2>/dev/null; break
        fi
        sleep 2; waited=$((waited + 2))
      done
    ) &
    wait "$jp"; rc=$?
    echo "$rc" > "$stem.rc.tmp"; mv -f "$stem.rc.tmp" "$stem.rc"
  ) &
  log "job $id started (sh, timeout ${to}s)"
}

check_jobs() {
  for rcf in "$JOBDIR"/*.rc; do
    [ -e "$rcf" ] || continue
    id="$(basename "$rcf" .rc)"
    rc="$(cat "$rcf")"
    timed=0; [ -e "$JOBDIR/$id.timedout" ] && timed=1
    if post_result "$id" "$rc" "$JOBDIR/$id.out" "$JOBDIR/$id.err" "$timed"; then
      rm -f "$JOBDIR/$id".*
      log "job $id finished (exit $rc)"
    fi
  done
}

running_jobs() { n=0; for f in "$JOBDIR"/*.script; do [ -e "$f" ] && n=$((n + 1)); done; echo "$n"; }

self_update() {
  [ "$(running_jobs)" -eq 0 ] || return
  tmp="$SELF.new"
  if download "$SERVER/agent/posix.sh" "$tmp"; then
    if [ "$(filehash "$tmp")" = "$1" ]; then
      chmod 700 "$tmp"; mv -f "$tmp" "$SELF"
      log "updated agent $MY_VERSION -> $1, restarting"
      exit 0   # the service manager starts the new version
    fi
    log "update hash mismatch"
  fi
  rm -f "$tmp"
}

# forced update (web console or "agent.sh --update"): re-download even if the version looks current
force_update() { # [job_id]
  tmp="$SELF.new"
  rm -f "$BASE/update-now"
  log "forced update requested${1:+ (job $1)}"
  if download "$SERVER/agent/posix.sh" "$tmp" && [ -s "$tmp" ]; then
    new="$(filehash "$tmp")"
    [ -n "$1" ] && post_message "$1" 0 "Updating agent $MY_VERSION -> $new and restarting. The device reconnects within a minute."
    chmod 700 "$tmp"; mv -f "$tmp" "$SELF"
    log "forced update $MY_VERSION -> $new, restarting"
    exit 0
  fi
  rm -f "$tmp"
  log "forced update failed (download)"
  [ -n "$1" ] && post_message "$1" 1 "Update failed: could not download the agent from $SERVER"
  return 0
}

last_contact=0
set_status() {
  [ "$1" = connected ] && last_contact=$(date +%s)
  printf '%s %s %s\n' "$1" "$last_contact" "$2" > "$STATE/status" 2>/dev/null
}

# ---------------- main loop ----------------
[ -n "$HOSTPILOT_LIB" ] && return 0 2>/dev/null
# ---- moving to a new server address ----
# The server asks (Settings → Server address → move agents). The new address must answer for this device with its
# own credentials (same server, valid certificate) before config.env is changed; otherwise the agent stays put and
# tells the server why. Each address is tried at most every 15 minutes, and only while no job is running.
MOVE_TRIED=""; MOVE_AT=0
move_server() {
  mv_to="${1%/}"
  [ -n "$mv_to" ] && [ "$mv_to" != "$SERVER" ] || return 0
  case "$mv_to" in http://*|https://*) ;; *) return 0 ;; esac
  case "${mv_to#*://}" in ''|*[!A-Za-z0-9.:-]*) log "move: ignoring address $mv_to"; return 0 ;; esac
  [ "$(running_jobs)" -gt 0 ] && return 0
  mv_now=$(date +%s)
  if [ "$mv_to" = "$MOVE_TRIED" ] && [ $((mv_now - MOVE_AT)) -lt 900 ]; then return 0; fi
  MOVE_TRIED="$mv_to"; MOVE_AT=$mv_now
  log "server asked to move to $mv_to, checking it"
  mv_ans="$(SERVER="$mv_to"; api GET "/api/agent/hello?format=text" "" 20 2>&1)"
  if [ "$mv_ans" != "OK $AGENT_ID" ]; then
    mv_err="$(printf '%s' "$mv_ans" | head -n 1 | tr -d '"\\' | tr -c 'A-Za-z0-9 .,:;()/_=-' ' ' | cut -c1-200)"
    log "move to $mv_to failed: ${mv_err:-no answer}"
    printf '{"url":"%s","error":"%s"}' "$mv_to" "${mv_err:-no answer from the new address}" > "$JOBDIR/.move.json"
    api POST /api/agent/move-result "$JOBDIR/.move.json" 20 >/dev/null 2>&1
    rm -f "$JOBDIR/.move.json"
    return 0
  fi
  mv_cfg="$BASE/config.env"
  if ! ( umask 077; sed "s|^SERVER=.*|SERVER='$mv_to'|" "$mv_cfg" > "$mv_cfg.new" ) || ! grep -q "^SERVER='$mv_to'\$" "$mv_cfg.new"; then
    log "move to $mv_to: couldn't write $mv_cfg"; rm -f "$mv_cfg.new"; return 0
  fi
  cp -p "$mv_cfg" "$mv_cfg.bak" 2>/dev/null
  mv -f "$mv_cfg.new" "$mv_cfg" && chmod 600 "$mv_cfg"
  log "moved from $SERVER to $mv_to, restarting"
  exit 0 # the service manager starts the agent again, now with the new address
}
log "agent $MY_VERSION starting ($OS, $HTTP, server $SERVER)"
interval=60
last_checkin=0
failures=0
BODY="$JOBDIR/.checkin.json"
RESP="$JOBDIR/.poll"

while true; do
  [ -e "$BASE/update-now" ] && force_update
  now=$(date +%s)
  if [ $((now - last_checkin)) -ge "$interval" ]; then
    checkin_body
    if cresp=$(api POST /api/agent/checkin "$BODY" 30); then
      last_checkin=$(date +%s)
      # services to watch: "watch_services":["sshd","unbound"] (names are validated server-side)
      WATCH_SERVICES="$(printf '%s' "$cresp" | sed -n 's/.*"watch_services":\[\([^]]*\)\].*/\1/p' | tr -d '"' | tr ',' ' ')"
    else
      log "check-in failed"
    fi
    rm -f "$BODY"
  fi

  if [ "$(running_jobs)" -gt 0 ]; then wait_s=2
  else
    wait_s=$(( interval - ($(date +%s) - last_checkin) ))
    [ "$wait_s" -gt 25 ] && wait_s=25
    [ "$wait_s" -lt 1 ] && wait_s=1
  fi

  if api GET "/api/agent/poll?wait=$wait_s&format=text&nobody=1" "" $((wait_s + 30)) > "$RESP"; then
    failures=0
    set_status connected
    want_inv=0; srv_version=""; move_to=""
    while IFS="$TAB" read -r kind a b c d; do
      case "$kind" in
        VERSION) srv_version="$a" ;;
        INTERVAL) [ "$a" -ge 15 ] 2>/dev/null && interval="$a" ;;
        INV) want_inv=1 ;;
        MOVE) move_to="$a" ;;
        JOB) start_job "$a" "$b" "$c" ;;
      esac
    done < "$RESP"
    check_jobs
    [ "$want_inv" = 1 ] && send_inventory
    if [ -n "$srv_version" ] && [ "$srv_version" != "$MY_VERSION" ]; then self_update "$srv_version"; fi
    [ -n "$move_to" ] && move_server "$move_to"
  else
    failures=$((failures + 1))
    log "poll failed (attempt $failures)"
    set_status disconnected "can't reach $SERVER"
    check_jobs
    s=$((failures * 5)); [ "$s" -gt 60 ] && s=60
    sleep "$s"
  fi
done
