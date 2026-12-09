#!/usr/bin/env bash
# HostPilot RMM agent for Linux (bash + curl). Runs as root under systemd (hostpilot-agent.service).
# Config: config.env next to this file (SERVER, AGENT_ID, SECRET).

BASE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SELF="$BASE/agent.sh"

# Commands for use on the device:
#   sudo /opt/hostpilot/agent.sh --update   ask the running agent to download the latest version and restart
#   sudo /opt/hostpilot/agent.sh --status   show whether the agent is connected
case "$1" in
  --update)
    touch "$BASE/update-now" || exit 1
    echo "Update requested. The agent will download the latest version and restart within about 30 seconds."
    exit 0 ;;
  --status)
    if ! systemctl is-active --quiet hostpilot-agent 2>/dev/null; then echo "HostPilot agent: not running"; exit 3; fi
    if [ -r "$BASE/status" ]; then
      read -r st ts msg < "$BASE/status"
      echo "HostPilot agent: $st (last contact $(( $(date +%s) - ${ts:-0} ))s ago)${msg:+ - $msg}"
    else echo "HostPilot agent: running"; fi
    exit 0 ;;
esac

# shellcheck disable=SC1091
source "$BASE/config.env"
SERVER="${SERVER%/}"
# inherited by job processes (file transfers / terminal need to know where the server is)
export HOSTPILOT_SERVER="$SERVER"
MY_VERSION="$(sha256sum "$SELF" | cut -c1-12)"
JOBDIR="$BASE/jobs"
LOG="$BASE/agent.log"
MAX_OUT=1048576

mkdir -p "$JOBDIR"
rm -f "$JOBDIR"/* 2>/dev/null

log() {
  if [ -f "$LOG" ] && [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt 5242880 ]; then mv -f "$LOG" "$LOG.1"; fi
  echo "$(date '+%Y-%m-%dT%H:%M:%S') $*" >> "$LOG"
}

# api METHOD PATH [BODYFILE] [TIMEOUT]
api() {
  local args=(-sS --fail --max-time "${4:-30}" -X "$1" -H "X-Agent-Id: $AGENT_ID" -H "X-Agent-Secret: $SECRET" -H "X-Agent-Server: $SERVER")
  if [ -n "$3" ]; then args+=(-H 'Content-Type: application/json' --data-binary "@$3"); fi
  curl "${args[@]}" "$SERVER$2"
}

jesc() {
  local s="$1"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//$'\n'/ }"; s="${s//$'\r'/}"; s="${s//$'\t'/ }"
  printf '%s' "$s"
}

b64() { base64 | tr -d '\n'; }

# prints "<total %> <core0>,<core1>,..." from two /proc/stat samples one second apart
cpu_stats() {
  local s1 s2
  s1="$(grep '^cpu' /proc/stat)"; sleep 1; s2="$(grep '^cpu' /proc/stat)"
  printf '%s\n--\n%s\n' "$s1" "$s2" | awk '
    $1 == "--" { second = 1; next }
    { t = 0; for (i = 2; i <= 9; i++) t += $i; idle = $5 + $6
      if (!second) { T[$1] = t; I[$1] = idle } else { dt = t - T[$1]; di = idle - I[$1]; P[$1] = dt > 0 ? int(100 * (dt - di) / dt) : 0; order[++n] = $1 } }
    END { cores = ""; for (k = 1; k <= n; k++) if (order[k] != "cpu") cores = cores (cores == "" ? "" : ",") P[order[k]]; printf "%d %s\n", P["cpu"], cores }'
}

# desktop/laptop/server chassis number (SMBIOS) and whether this is a virtual machine
chassis_type() { cat /sys/class/dmi/id/chassis_type 2>/dev/null || echo 0; }
is_virtual() {
  if command -v systemd-detect-virt >/dev/null 2>&1; then
    case "$(systemd-detect-virt 2>/dev/null)" in none|"") echo false ;; *) echo true ;; esac
  else
    grep -qiE 'kvm|qemu|vmware|virtualbox|xen|hyper-v|bochs|proxmox' /sys/class/dmi/id/product_name /sys/class/dmi/id/sys_vendor 2>/dev/null && echo true || echo false
  fi
}

# status of the services the server asked us to watch (WATCH_SERVICES, space separated)
services_json() {
  local out="" s st en
  for s in $WATCH_SERVICES; do
    st="$(systemctl is-active "$s" 2>/dev/null)"; en="$(systemctl is-enabled "$s" 2>/dev/null)"
    if [ -z "$st" ] || { [ "$st" = inactive ] && [ -z "$en" ]; }; then st=missing; fi
    case "$st" in active) st=running ;; inactive|failed) st=stopped ;; esac
    out+="{\"name\":\"$(jesc "$s")\",\"display\":\"\",\"status\":\"$(jesc "$st")\",\"start\":\"$(jesc "$en")\"},"
  done
  printf '[%s]' "${out%,}"
}

# Network interfaces (incl. VPN/tunnel devices) + byte counters. Prints a JSON fragment:
#   "net_ifaces":[...],"net_rx":N,"net_tx":N
net_info() {
  local d n kind make model oper carrier conn mac speed ips rx tx out="" all_rx=0 all_tx=0 hw_rx=0 hw_tx=0 hw=0 dlink k v
  for d in /sys/class/net/*; do
    n="${d##*/}"
    case "$n" in lo|veth*) continue ;; esac
    kind=other; make=""; model=""
    if [ -e "$d/device" ]; then
      kind=ethernet
      if command -v udevadm >/dev/null 2>&1; then
        while IFS='=' read -r k v; do
          case "$k" in
            ID_VENDOR_FROM_DATABASE) make="$v" ;;
            ID_MODEL_FROM_DATABASE) model="$v" ;;
          esac
        done < <(udevadm info -q property -p "$d" 2>/dev/null)
      fi
      if [ -z "$model" ]; then
        dlink="$(readlink -f "$d/device/driver" 2>/dev/null)"; model="${dlink##*/}"
        [ -n "$model" ] && model="$model driver"
      fi
      [ -d "$d/wireless" ] || [ -d "$d/phy80211" ] && kind=wifi
      case "$(readlink -f "$d/device" 2>/dev/null)" in *bluetooth*|*/bnep*) kind=bluetooth ;; esac
      case "$n" in wwan*|wwp*) kind=cellular ;; esac
    else
      kind=virtual
      if [ -e "$d/tun_flags" ]; then
        kind=vpn; model="TUN/TAP tunnel"
      elif command -v ip >/dev/null 2>&1 && ip -d link show dev "$n" 2>/dev/null | grep -qw wireguard; then
        kind=vpn; make="WireGuard"; model="WireGuard tunnel"
      elif [ -d "$d/bridge" ]; then
        model="Bridge"
      fi
    fi
    case "$n" in
      tun*|tap*|wg*|ppp*|tailscale*|zt*|nordlynx*|proton*|mullvad*|ipsec*|vti*|gpd*|cscotun*) kind=vpn ;;
    esac
    case "$n" in tailscale*) make="Tailscale" ;; zt*) make="ZeroTier" ;; esac
    oper="$(cat "$d/operstate" 2>/dev/null)"; carrier="$(cat "$d/carrier" 2>/dev/null)"
    conn=false
    if [ "$oper" = up ] || { [ "$oper" = unknown ] && [ "$carrier" = 1 ]; }; then conn=true; fi
    mac="$(cat "$d/address" 2>/dev/null)"
    [ "$mac" = "00:00:00:00:00:00" ] && mac=""
    speed="$(cat "$d/speed" 2>/dev/null)"
    if [ "$conn" = true ] && [ "${speed:-0}" -gt 0 ] 2>/dev/null; then speed=$((speed * 1000000)); else speed=0; fi
    ips=""
    if command -v ip >/dev/null 2>&1; then
      ips=$(ip -o addr show dev "$n" scope global 2>/dev/null | awk '{split($4,a,"/"); printf "\"%s\",", a[1]}')
    fi
    rx="$(cat "$d/statistics/rx_bytes" 2>/dev/null || echo 0)"; tx="$(cat "$d/statistics/tx_bytes" 2>/dev/null || echo 0)"
    all_rx=$((all_rx + rx)); all_tx=$((all_tx + tx))
    if [ -e "$d/device" ] && [ "$kind" != vpn ]; then hw_rx=$((hw_rx + rx)); hw_tx=$((hw_tx + tx)); hw=$((hw + 1)); fi
    out+="{\"name\":\"$(jesc "$n")\",\"make\":\"$(jesc "$make")\",\"model\":\"$(jesc "$model")\",\"kind\":\"$kind\",\"connected\":$conn,\"mac\":\"$(jesc "$mac")\",\"speed\":$speed,\"ips\":[${ips%,}]},"
  done
  # traffic = physical interfaces (VPN traffic would otherwise be counted twice); fall back to all
  if [ "$hw" -gt 0 ]; then all_rx=$hw_rx; all_tx=$hw_tx; fi
  printf '"net_ifaces":[%s],"net_rx":%s,"net_tx":%s' "${out%,}" "$all_rx" "$all_tx"
}

checkin_body() {
  local f="$1"
  local mem_total mem_avail mem_pct os_name os_ver cpu_model cores ips disks users btime
  mem_total=$(awk '/^MemTotal:/{print $2}' /proc/meminfo)
  mem_avail=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
  mem_pct=$(awk -v t="$mem_total" -v a="$mem_avail" 'BEGIN{ if (t>0) printf "%.1f", (1-a/t)*100; else print 0 }')
  os_name="Linux"; os_ver="$(uname -r)"
  if [ -r /etc/os-release ]; then
    os_name="$(. /etc/os-release; echo "${PRETTY_NAME:-${NAME:-Linux}}")"
    os_ver="$(. /etc/os-release; echo "${VERSION_ID:-}") (kernel $(uname -r))"
  fi
  cpu_model="$(awk -F': ' '/^model name/{print $2; exit}' /proc/cpuinfo)"
  [ -z "$cpu_model" ] && cpu_model="$(awk -F': ' '/^(Hardware|Model|cpu model)/{print $2; exit}' /proc/cpuinfo)"
  cores="$(nproc 2>/dev/null || echo 1)"
  if command -v ip >/dev/null 2>&1; then
    ips=$(ip -o addr show scope global 2>/dev/null | awk '{split($4,a,"/"); printf "\"%s\",", a[1]}')
  else
    ips=$(hostname -I 2>/dev/null | tr ' ' '\n' | awk 'NF{printf "\"%s\",", $1}')
  fi
  disks=$(df -Pk -x tmpfs -x devtmpfs -x squashfs -x overlay -x efivarfs -x fuse.snapfuse 2>/dev/null |
    awk 'NR>1 && $2>0 && $6 !~ /^\/(snap|run|sys|proc|dev)/ {gsub(/"/,"",$6); printf "{\"mount\":\"%s\",\"total\":%.0f,\"free\":%.0f},", $6, $2*1024, $4*1024}')
  users=$(who 2>/dev/null | awk '{print $1}' | sort -u | paste -sd, -)
  btime=$(awk '/^btime/{printf "%.0f", $2*1000}' /proc/stat)
  local vendor model serial
  vendor="$(cat /sys/class/dmi/id/sys_vendor 2>/dev/null)"
  model="$(cat /sys/class/dmi/id/product_name 2>/dev/null)"
  serial="$(cat /sys/class/dmi/id/product_serial 2>/dev/null)"
  local cpu_total cpu_cores
  read -r cpu_total cpu_cores <<< "$(cpu_stats)"
  cat > "$f" <<EOF
{"hostname":"$(jesc "$(hostname)")","cpu":${cpu_total:-0},"core_load":[${cpu_cores}],"chassis":[$(chassis_type)],"is_virtual":$(is_virtual),"services":$(services_json),"mem":${mem_pct:-0},"disks":[${disks%,}],"ip_addrs":[${ips%,}],
"logged_user":"$(jesc "$users")","os_name":"$(jesc "$os_name")","os_version":"$(jesc "$os_ver")","arch":"$(uname -m)",
"cpu_model":"$(jesc "$cpu_model")","cpu_cores":${cores:-1},"ram_total":$(( ${mem_total:-0} * 1024 )),
"manufacturer":"$(jesc "$vendor")","model":"$(jesc "$model")","serial":"$(jesc "$serial")",
"boot_time":${btime:-0},"agent_version":"$MY_VERSION","load_avg":"$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)",$(net_info)}
EOF
}

send_inventory() {
  local f="$JOBDIR/.inventory.json" list
  # name<TAB>version<TAB>publisher<TAB>size bytes<TAB>installed (epoch s)<TAB>location
  if command -v dpkg-query >/dev/null 2>&1; then
    # installed = when the package's file list was last written (its install / last upgrade)
    list=$( { stat -c '%n %Y' /var/lib/dpkg/info/*.list 2>/dev/null | sed 's|^/var/lib/dpkg/info/||; s|\.list | |; s|:[^ ]* | |'; echo '--'
      dpkg-query -W -f='${Package}\t${Version}\t${Maintainer}\t${Installed-Size}\n' 2>/dev/null; } |
      awk -F'\t' '$0 == "--" { body = 1; next } !body { split($0, p, " "); T[p[1]] = p[2]; next }
        { printf "%s\t%s\t%s\t%s\t%s\t\n", $1, $2, $3, ($4 ~ /^[0-9]+$/ ? $4 * 1024 : ""), T[$1] }')
  elif command -v rpm >/dev/null 2>&1; then
    list=$(rpm -qa --qf '%{NAME}\t%{VERSION}-%{RELEASE}\t%{VENDOR}\t%{SIZE}\t%{INSTALLTIME}\t\n' 2>/dev/null)
  elif command -v apk >/dev/null 2>&1; then
    list=$(apk info -v 2>/dev/null | sed -E 's/^(.+)-([^-]+-r[0-9]+)$/\1\t\2\t/')
  elif command -v pacman >/dev/null 2>&1; then
    list=$(pacman -Q 2>/dev/null | awk '{print $1"\t"$2"\t"}')
  fi
  printf '{"software_b64":"%s"}' "$(printf '%s' "$list" | b64)" > "$f"
  api POST /api/agent/inventory "$f" 120 >/dev/null && log "inventory sent"
  rm -f "$f"
}

post_result() { # id exit_code stdout_file stderr_file timed_out(true/false)
  local f="$JOBDIR/.result-$1.json"
  printf '{"job_id":"%s","exit_code":%d,"timed_out":%s,"stdout_b64":"%s","stderr_b64":"%s"}' \
    "$1" "$2" "$5" "$( [ -f "$3" ] && tail -c "$MAX_OUT" "$3" | b64)" "$( [ -f "$4" ] && tail -c "$MAX_OUT" "$4" | b64)" > "$f"
  api POST /api/agent/result "$f" 60 >/dev/null
  local rc=$?
  rm -f "$f"
  return $rc
}

post_message() { # id exit_code message
  local o="$JOBDIR/.msg-$1"
  printf '%s\n' "$3" > "$o"
  post_result "$1" "$2" /dev/null "$o" false
  rm -f "$o"
}

uninstall() {
  post_message "$1" 0 "Agent uninstall scheduled"
  log "uninstall requested by server"
  remove_tray; rm -rf "$TRAY_STATE"
  # Runs inline: systemd kills the whole cgroup when the service stops, so no background helpers.
  systemctl disable hostpilot-agent >/dev/null 2>&1
  rm -f /etc/systemd/system/hostpilot-agent.service
  systemctl daemon-reload
  rm -rf "$BASE"
  systemctl stop --no-block hostpilot-agent
  exit 0
}

start_job() { # id shell timeout base64body
  local id="$1" shell="$2" to="$3" stem="$JOBDIR/$1" cmd
  [ "$to" -gt 0 ] 2>/dev/null || to=300
  printf '%s' "$4" | base64 -d > "$stem.script" 2>/dev/null
  case "$shell" in
    bash) cmd=(bash "$stem.script") ;;
    sh) cmd=(sh "$stem.script") ;;
    python)
      if command -v python3 >/dev/null 2>&1; then cmd=(python3 "$stem.script")
      else rm -f "$stem.script"; post_message "$id" 127 "python3 is not installed on this device"; return; fi ;;
    _uninstall) uninstall "$id" ;;
    _update) rm -f "$stem.script"; force_update "$id"; return ;;
    *) rm -f "$stem.script"; post_message "$id" 127 "Shell '$shell' is not supported on Linux"; return ;;
  esac
  (
    cd /tmp || exit
    timeout -k 10 "$to" "${cmd[@]}" > "$stem.out" 2> "$stem.err" < /dev/null
    echo $? > "$stem.rc.tmp"
    mv -f "$stem.rc.tmp" "$stem.rc"
  ) &
  log "job $id started ($shell, timeout ${to}s)"
}

check_jobs() {
  local rcf id rc timed
  for rcf in "$JOBDIR"/*.rc; do
    [ -e "$rcf" ] || continue
    id="$(basename "$rcf" .rc)"
    rc="$(cat "$rcf")"
    timed=false
    if [ "$rc" = "124" ] || [ "$rc" = "137" ]; then timed=true; fi
    if post_result "$id" "$rc" "$JOBDIR/$id.out" "$JOBDIR/$id.err" "$timed"; then
      rm -f "$JOBDIR/$id".*
      log "job $id finished (exit $rc)"
    fi
  done
}

running_jobs() { find "$JOBDIR" -maxdepth 1 -name '*.script' 2>/dev/null | wc -l; }

self_update() {
  [ "$(running_jobs)" -eq 0 ] || return
  local tmp="$SELF.new"
  if curl -sS --fail --max-time 60 -o "$tmp" "$SERVER/agent/linux.sh"; then
    if [ "$(sha256sum "$tmp" | cut -c1-12)" = "$1" ]; then
      chmod 700 "$tmp"; mv -f "$tmp" "$SELF"
      log "updated agent $MY_VERSION -> $1, restarting"
      exit 0
    fi
    log "update hash mismatch"; rm -f "$tmp"
  fi
}

# forced update (web console or "agent.sh --update"): re-download even if the version looks current
force_update() { # [job_id]
  local tmp="$SELF.new" new
  rm -f "$BASE/update-now"
  log "forced update requested${1:+ (job $1)}"
  if curl -sS --fail --max-time 60 -o "$tmp" "$SERVER/agent/linux.sh" && [ -s "$tmp" ]; then
    new="$(sha256sum "$tmp" | cut -c1-12)"
    [ -n "$1" ] && post_message "$1" 0 "Updating agent $MY_VERSION -> $new and restarting. The device reconnects within a minute."
    chmod 700 "$tmp"; mv -f "$tmp" "$SELF"
    log "forced update $MY_VERSION -> $new, restarting"
    exit 0 # systemd restarts the service
  fi
  rm -f "$tmp"
  log "forced update failed (download)"
  [ -n "$1" ] && post_message "$1" 1 "Update failed: could not download the agent from $SERVER"
  return 0
}

# status for "agent.sh --status" (state, last-contact epoch, message) and for the desktop tray icon:
# /var/lib/hostpilot-tray/status.json is readable by every user; requests/ (sticky, world-writable) takes
# "update-now" requests from the icon. The chat token there only grants access to this device's chat.
TRAY_STATE=/var/lib/hostpilot-tray
TRAY_DIR=/opt/hostpilot-tray
TRAY_PY="$TRAY_DIR/hostpilot-tray.py"
TRAY_DESKTOP=/etc/xdg/autostart/hostpilot-tray.desktop
CHAT_TOKEN=""
mkdir -p "$TRAY_STATE/requests" 2>/dev/null && chmod 755 "$TRAY_STATE" && chmod 1777 "$TRAY_STATE/requests"
last_contact=0
set_status() {
  [ "$1" = connected ] && last_contact=$(date +%s)
  printf '%s %s %s\n' "$1" "$last_contact" "$2" > "$BASE/status" 2>/dev/null
  printf '{"state":"%s","heartbeat":%s000,"last_contact":%s000,"server":"%s","version":"%s","message":"%s","chat_token":"%s"}\n' \
    "$1" "$(date +%s)" "$last_contact" "$(jesc "$SERVER")" "$MY_VERSION" "$(jesc "$2")" "$CHAT_TOKEN" > "$TRAY_STATE/status.json.tmp" 2>/dev/null &&
    chmod 644 "$TRAY_STATE/status.json.tmp" && mv -f "$TRAY_STATE/status.json.tmp" "$TRAY_STATE/status.json"
}

# ---------------- desktop tray icon ----------------
# Each folder is checked on its own: Ubuntu 25.10+ has no X11 sessions (no /usr/share/xsessions), and
# "ls a b" fails when either is missing.
has_desktop() {
  local f
  for f in /usr/share/wayland-sessions/*.desktop /usr/share/xsessions/*.desktop; do [ -e "$f" ] && return 0; done
  return 1
}
remove_tray() {
  pkill -f "$TRAY_PY" 2>/dev/null
  rm -rf "$TRAY_DIR" "$TRAY_DESKTOP"
}
# start the icon in graphical sessions that are already logged in (new logins use the autostart entry).
# systemd-run keeps it out of the agent's cgroup, so agent restarts/updates don't kill it.
start_tray_sessions() {
  command -v loginctl >/dev/null 2>&1 || return 0
  local sid uid user type p envs v
  for sid in $(loginctl list-sessions --no-legend 2>/dev/null | awk '{print $1}'); do
    type="$(loginctl show-session "$sid" -p Type --value 2>/dev/null)"
    case "$type" in x11|wayland) ;; *) continue ;; esac
    # only people who signed in (class "user"), not the login screen (class "greeter", e.g. gdm-greeter)
    [ "$(loginctl show-session "$sid" -p Class --value 2>/dev/null)" = user ] || continue
    uid="$(loginctl show-session "$sid" -p User --value 2>/dev/null)"; user="$(loginctl show-session "$sid" -p Name --value 2>/dev/null)"
    [ -n "$uid" ] && [ "$uid" -ge 1000 ] 2>/dev/null || continue
    # copy the display variables from one of the user's GUI processes
    envs=""
    for p in $(pgrep -u "$uid" 2>/dev/null); do
      if tr '\0' '\n' < "/proc/$p/environ" 2>/dev/null | grep -qE '^(DISPLAY|WAYLAND_DISPLAY)='; then
        for v in $(tr '\0' '\n' < "/proc/$p/environ" | grep -E '^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|XDG_CURRENT_DESKTOP|XDG_SESSION_TYPE|HOME|LANG)='); do
          envs="$envs --setenv=$v"
        done
        break
      fi
    done
    [ -n "$envs" ] || { log "tray: no display found for $user's session yet (the icon starts at their next sign-in)"; continue; }
    if systemd-run --quiet --collect --uid="$uid" --gid="$(id -g "$uid")" --setenv=USER="$user" $envs \
      --unit="hostpilot-tray-$uid-$(date +%s)" /usr/bin/python3 "$TRAY_PY" >/dev/null 2>&1; then log "tray started for $user"
    else log "tray: couldn't start the icon for $user (systemd-run failed)"; fi
  done
}
# What the icon needs: python3 with PyGObject, the GTK 3 introspection data, and an AppIndicator library.
# GNOME (Ubuntu's default desktop) and KDE only show AppIndicator icons; the old XEmbed tray (Gtk.StatusIcon)
# is invisible there, and always on Wayland (Ubuntu 25.10 has no X11 session at all). Desktop installs often
# lack the GTK 3 / AppIndicator Python bindings, so the agent installs them once.
# The checks only look for the libraries (gi.require_version); importing Gtk as root without a display can fail.
gi_has() { python3 -c "import gi, sys; gi.require_version(sys.argv[1], sys.argv[2])" "$1" "$2" >/dev/null 2>&1; }
has_gtk() { gi_has Gtk 3.0; }
has_indicator() { gi_has AyatanaAppIndicator3 0.1 || gi_has AppIndicator3 0.1; }
pkg_try() { # install the first package of a list that works
  local p
  for p in "$@"; do
    case "$PM" in
      apt) timeout 600 apt-get -o DPkg::Lock::Timeout=180 install -y -q "$p" >/dev/null 2>&1 && return 0
           [ -z "$APT_UPDATED" ] && { APT_UPDATED=1; timeout 600 apt-get -o DPkg::Lock::Timeout=180 update -q >/dev/null 2>&1; timeout 600 apt-get -o DPkg::Lock::Timeout=180 install -y -q "$p" >/dev/null 2>&1 && return 0; } ;;
      dnf) timeout 600 dnf install -y -q "$p" >/dev/null 2>&1 && return 0 ;;
      zypper) timeout 600 zypper -n -q install "$p" >/dev/null 2>&1 && return 0 ;;
      pacman) timeout 600 pacman -S --noconfirm --needed "$p" >/dev/null 2>&1 && return 0 ;;
    esac
  done
  return 1
}
install_tray_deps() {
  has_gtk && has_indicator && return 0
  [ -n "$TRAY_DEPS_TRIED" ] && return 1
  TRAY_DEPS_TRIED=1
  export DEBIAN_FRONTEND=noninteractive
  PM=""
  for p in apt-get:apt dnf:dnf zypper:zypper pacman:pacman; do command -v "${p%%:*}" >/dev/null 2>&1 && { PM="${p#*:}"; break; }; done
  [ -n "$PM" ] || { log "tray: no supported package manager to install the icon's libraries"; return 1; }
  log "tray: installing the libraries the icon needs ($PM)"
  if ! has_gtk; then
    case "$PM" in
      apt) pkg_try python3-gi; pkg_try gir1.2-gtk-3.0 ;;
      dnf) pkg_try python3-gobject; pkg_try gtk3 ;;
      zypper) pkg_try python3-gobject python3-gobject-Gdk; pkg_try typelib-1_0-Gtk-3_0 ;;
      pacman) pkg_try python-gobject; pkg_try gtk3 ;;
    esac
  fi
  if ! has_indicator; then
    case "$PM" in
      apt) pkg_try gir1.2-ayatanaappindicator3-0.1 gir1.2-appindicator3-0.1 ;;
      dnf) pkg_try libayatana-appindicator-gtk3 libappindicator-gtk3 ;;
      zypper) pkg_try typelib-1_0-AyatanaAppIndicator3-0_1 typelib-1_0-AppIndicator3-0_1 ;;
      pacman) pkg_try libayatana-appindicator ;;
    esac
  fi
  command -v notify-send >/dev/null 2>&1 || case "$PM" in apt) pkg_try libnotify-bin ;; dnf|zypper|pacman) pkg_try libnotify ;; esac
  has_gtk || { log "tray: GTK 3 for Python still missing after install (python3-gi / gir1.2-gtk-3.0)"; return 1; }
  has_indicator || { log "tray: AppIndicator library still missing; the icon won't show on GNOME/KDE"; return 1; }
  log "tray: libraries installed"
  return 0
}
install_tray() { # <version>; empty = icon disabled on the server
  local v="$1"
  if [ -z "$v" ]; then [ -e "$TRAY_PY" ] && { remove_tray; log "tray icon removed (disabled on server)"; }; return 0; fi
  has_desktop || { log "tray icon skipped: no graphical desktop installed"; return 0; }
  command -v python3 >/dev/null 2>&1 || { log "tray icon skipped: python3 is not installed"; return 0; }
  local changed=0
  if ! has_gtk || ! has_indicator; then
    install_tray_deps
    # icons already running fell back to the invisible old-style tray (or couldn't start): restart them
    pkill -f "$TRAY_PY" 2>/dev/null; changed=1
  fi
  has_gtk || { log "tray icon skipped: python3 with GTK 3 (python3-gi, gir1.2-gtk-3.0) is not installed"; return 0; }
  if [ "$(sha256sum "$TRAY_PY" 2>/dev/null | cut -c1-12)" != "$v" ]; then
    mkdir -p "$TRAY_DIR" && chmod 755 "$TRAY_DIR"
    curl -fsS --max-time 60 -o "$TRAY_PY.new" "$SERVER/agent/tray-linux.py" || { rm -f "$TRAY_PY.new"; return 0; }
    [ "$(sha256sum "$TRAY_PY.new" | cut -c1-12)" = "$v" ] || { rm -f "$TRAY_PY.new"; log "tray hash mismatch"; return 0; }
    chmod 755 "$TRAY_PY.new"; mv -f "$TRAY_PY.new" "$TRAY_PY"
    pkill -f "$TRAY_PY" 2>/dev/null
    changed=1; log "tray icon installed ($v)"
  fi
  if [ ! -f "$TRAY_DESKTOP" ]; then
    mkdir -p /etc/xdg/autostart
    printf '[Desktop Entry]\nType=Application\nName=HostPilot\nComment=HostPilot agent status and IT support chat\nExec=/usr/bin/python3 %s\nIcon=preferences-system\nX-GNOME-Autostart-enabled=true\nNoDisplay=true\n' "$TRAY_PY" > "$TRAY_DESKTOP"
    chmod 644 "$TRAY_DESKTOP"; changed=1
  fi
  if [ "$changed" = 1 ] || [ -z "$TRAY_STARTED" ]; then start_tray_sessions; TRAY_STARTED=1; fi
}
TRAY_SEEN="-"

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
log "agent $MY_VERSION starting (server $SERVER)"
interval=60
last_checkin=0
failures=0
body="$JOBDIR/.checkin.json"

while true; do
  [ -e "$BASE/update-now" ] && force_update
  [ -e "$TRAY_STATE/requests/update-now" ] && { rm -f "$TRAY_STATE/requests/update-now"; force_update; }
  now=$(date +%s)
  if [ $((now - last_checkin)) -ge "$interval" ]; then
    checkin_body "$body"
    if cresp=$(api POST /api/agent/checkin "$body" 30); then
      last_checkin=$(date +%s)
      # services to watch: "watch_services":["sshd","nginx"] (names are validated server-side)
      WATCH_SERVICES="$(printf '%s' "$cresp" | sed -n 's/.*"watch_services":\[\([^]]*\)\].*/\1/p' | tr -d '"' | tr ',' ' ')"
    fi
    rm -f "$body"
  fi

  if [ "$(running_jobs)" -gt 0 ]; then wait_s=2
  else
    wait_s=$(( interval - ($(date +%s) - last_checkin) ))
    [ "$wait_s" -gt 25 ] && wait_s=25
    [ "$wait_s" -lt 1 ] && wait_s=1
  fi

  if resp=$(api GET "/api/agent/poll?wait=$wait_s&format=text" "" $((wait_s + 30))); then
    failures=0
    set_status connected
    want_inv=0; srv_version=""; move_to=""; tray_v="-"
    while IFS=$'\t' read -r kind a b c d; do
      case "$kind" in
        VERSION) srv_version="$a" ;;
        TRAY) tray_v="$a" ;;
        CHAT) CHAT_TOKEN="$a" ;;
        INTERVAL) [ "$a" -ge 15 ] 2>/dev/null && interval="$a" ;;
        INV) want_inv=1 ;;
        MOVE) move_to="$a" ;;
        JOB) start_job "$a" "$b" "$c" "$d" ;;
      esac
    done <<< "$resp"
    check_jobs
    [ "$want_inv" = 1 ] && send_inventory
    if [ "$tray_v" != "-" ] && [ "$tray_v" != "$TRAY_SEEN" ]; then TRAY_SEEN="$tray_v"; install_tray "$tray_v"; fi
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
