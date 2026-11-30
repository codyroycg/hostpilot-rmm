#!/bin/sh
# HostPilot RMM - agent installer for pfSense / OPNsense and BusyBox-based Linux (OpenWrt, embedded, Alpine)
# pfSense (Diagnostics > Command Prompt, or SSH option 8):  curl -fsSL '__SERVER_URL__/install/pfsense?token=__TOKEN__' | sh
# BusyBox / OpenWrt (as root):                             wget -qO- '__SERVER_URL__/install/busybox?token=__TOKEN__' | sh
set -eu

SERVER='__SERVER_URL__'
TOKEN='__TOKEN__'
PLATFORM='__PLATFORM__'
OS="$(uname -s)"

fail() { echo "HostPilot: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "please run as root."
if [ "$PLATFORM" = pfsense ] && [ "$OS" != FreeBSD ]; then fail "this is the pfSense installer, but this system is $OS. Use the BusyBox / Linux installer."; fi
if [ "$PLATFORM" = busybox ] && [ "$OS" != Linux ]; then fail "this is the BusyBox (Linux) installer, but this system is $OS. Use the pfSense installer."; fi
for c in awk sed tr cut head tail wc; do command -v "$c" >/dev/null 2>&1 || fail "missing required command: $c"; done
command -v sha256sum >/dev/null 2>&1 || command -v sha256 >/dev/null 2>&1 || command -v openssl >/dev/null 2>&1 || fail "needs sha256sum, sha256 or openssl"

if command -v curl >/dev/null 2>&1; then HTTP=curl
elif command -v wget >/dev/null 2>&1; then HTTP=wget
else fail "needs curl or wget (OpenWrt: opkg update && opkg install curl)"; fi
# BusyBox wget's timeout option (-T) is an optional build feature
WT=""; [ "$HTTP" = wget ] && case "$(wget --help 2>&1)" in *"-T "*|*"--timeout"*) WT=1 ;; esac
fetch_to() { if [ "$HTTP" = curl ]; then curl -fsSL --max-time 120 -o "$2" "$1"; else wget -q ${WT:+-T 120} -O "$2" "$1"; fi; }
post_json() { if [ "$HTTP" = curl ]; then curl -fsS --max-time 60 -X POST -H 'Content-Type: application/json' -d "$2" "$1"; else wget -q ${WT:+-T 60} -O - --header 'Content-Type: application/json' --post-data "$2" "$1"; fi; }

if [ "$OS" = FreeBSD ]; then DIR=/usr/local/hostpilot; else DIR=/opt/hostpilot; fi
echo "Installing the HostPilot agent to $DIR"
mkdir -p "$DIR"; chmod 700 "$DIR"
fetch_to "$SERVER/agent/posix.sh" "$DIR/agent.sh.new" || fail "could not download the agent from $SERVER"
[ -s "$DIR/agent.sh.new" ] || fail "downloaded agent is empty"
mv -f "$DIR/agent.sh.new" "$DIR/agent.sh"; chmod 700 "$DIR/agent.sh"

# how the agent is kept running
if [ "$OS" = FreeBSD ]; then INIT=pfsense
elif [ -f /etc/rc.common ] && [ -x /sbin/procd ]; then INIT=procd
elif [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then INIT=systemd
elif [ -x /sbin/openrc-run ] || command -v openrc-run >/dev/null 2>&1; then INIT=openrc
elif [ -f /etc/inittab ] && ls -l /sbin/init 2>/dev/null | grep -q busybox; then INIT=inittab
else INIT=wrapper; fi

existing=""
[ -f "$DIR/config.env" ] && existing="$(. "$DIR/config.env"; echo "${SERVER:-}")"
if [ -f "$DIR/config.env" ] && [ "$existing" = "$SERVER" ]; then
  echo "Keeping the existing device identity"
  sed -i.bak -e '/^PLATFORM=/d' -e '/^INIT=/d' "$DIR/config.env" && rm -f "$DIR/config.env.bak"
else
  if [ -r /proc/sys/kernel/hostname ]; then host="$(cat /proc/sys/kernel/hostname)"; else host="$(hostname)"; fi
  host="$(printf '%s' "$host" | tr -d '"\\\n\r')"
  resp="$(post_json "$SERVER/api/agent/enroll?format=text" "{\"token\":\"$TOKEN\",\"hostname\":\"$host\",\"platform\":\"$PLATFORM\"}")" || fail "enrollment failed (token expired or server unreachable)"
  case "$resp" in *AGENT_ID=*) ;; *) fail "unexpected answer from the server: $resp" ;; esac
  umask 077
  { printf "SERVER='%s'\n" "$SERVER"; printf '%s\n' "$resp"; } > "$DIR/config.env"
  echo "Enrolled: $(grep AGENT_ID "$DIR/config.env")"
fi
{ printf "PLATFORM='%s'\n" "$PLATFORM"; printf "INIT='%s'\n" "$INIT"; } >> "$DIR/config.env"
chmod 600 "$DIR/config.env"

case "$INIT" in
  pfsense)
    # pfSense starts /usr/local/etc/rc.d/*.sh at boot; daemon(8) -r restarts the agent whenever it exits (updates)
    RC=/usr/local/etc/rc.d/hostpilot_agent.sh
    cat > "$RC" <<EOF
#!/bin/sh
# HostPilot RMM agent
PID=/var/run/hostpilot_agent.pid
case "\$1" in
  stop) [ -r "\$PID" ] && kill "\$(cat "\$PID")" 2>/dev/null; rm -f "\$PID"; exit 0 ;;
  restart) "\$0" stop; sleep 1 ;;
esac
[ -r "\$PID" ] && kill -0 "\$(cat "\$PID")" 2>/dev/null && exit 0
/usr/sbin/daemon -r -f -P "\$PID" /bin/sh $DIR/agent.sh
EOF
    chmod 755 "$RC"
    # OPNsense doesn't run rc.d/*.sh by itself: start it from a boot hook
    if [ -d /usr/local/etc/rc.syshook.d ]; then
      mkdir -p /usr/local/etc/rc.syshook.d/start
      printf '#!/bin/sh\n%s start\n' "$RC" > /usr/local/etc/rc.syshook.d/start/90-hostpilot; chmod 755 /usr/local/etc/rc.syshook.d/start/90-hostpilot
    fi
    "$RC" restart ;;
  procd)
    cat > /etc/init.d/hostpilot <<EOF
#!/bin/sh /etc/rc.common
# HostPilot RMM agent
START=99
USE_PROCD=1
start_service() {
  procd_open_instance
  procd_set_param command /bin/sh $DIR/agent.sh
  procd_set_param respawn 3600 5 0
  procd_close_instance
}
EOF
    chmod 755 /etc/init.d/hostpilot
    /etc/init.d/hostpilot enable
    /etc/init.d/hostpilot restart ;;
  systemd)
    cat > /etc/systemd/system/hostpilot-agent.service <<EOF
[Unit]
Description=HostPilot RMM agent
After=network-online.target
Wants=network-online.target
[Service]
ExecStart=/bin/sh $DIR/agent.sh
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload; systemctl enable hostpilot-agent >/dev/null 2>&1; systemctl restart hostpilot-agent ;;
  openrc)
    cat > /etc/init.d/hostpilot-agent <<EOF
#!/sbin/openrc-run
name="HostPilot agent"
command="/bin/sh"
command_args="$DIR/agent.sh"
supervisor=supervise-daemon
pidfile="/run/hostpilot-agent.pid"
respawn_delay=5
respawn_max=0
depend() { need net; }
EOF
    chmod 755 /etc/init.d/hostpilot-agent
    rc-update add hostpilot-agent default >/dev/null 2>&1 || true
    rc-service hostpilot-agent restart ;;
  inittab)
    # BusyBox init: a respawn line restarts the agent whenever it exits
    grep -q "$DIR/agent.sh" /etc/inittab || echo "::respawn:/bin/sh $DIR/agent.sh" >> /etc/inittab
    kill -HUP 1
    # an agent already running from before is replaced by init with the new version
    for p in $(ps 2>/dev/null | awk -v a="$DIR/agent.sh" 'index($0, a) && !/awk/ { print $1 }'); do kill "$p" 2>/dev/null || true; done ;;
  wrapper)
    # no service manager found: a small loop keeps the agent running; /etc/rc.local starts it at boot
    cat > "$DIR/supervisor.sh" <<EOF
#!/bin/sh
echo \$\$ > $DIR/supervisor.pid
while [ -f $DIR/agent.sh ]; do /bin/sh $DIR/agent.sh; sleep 5; done
EOF
    chmod 700 "$DIR/supervisor.sh"
    [ -r "$DIR/supervisor.pid" ] && kill "$(cat "$DIR/supervisor.pid")" 2>/dev/null || true
    for p in $(ps 2>/dev/null | awk -v a="$DIR/agent.sh" 'index($0, a) && !/awk/ { print $1 }'); do kill "$p" 2>/dev/null || true; done
    nohup /bin/sh "$DIR/supervisor.sh" >/dev/null 2>&1 &
    if [ -f /etc/rc.local ]; then
      grep -q hostpilot /etc/rc.local || sed -i "/^exit 0/i nohup /bin/sh $DIR/supervisor.sh >/dev/null 2>\&1 \& # hostpilot" /etc/rc.local
      grep -q hostpilot /etc/rc.local || echo "nohup /bin/sh $DIR/supervisor.sh >/dev/null 2>&1 & # hostpilot" >> /etc/rc.local
    else
      echo "Note: no service manager or /etc/rc.local found, so the agent won't start again after a reboot by itself."
      echo "      Add this to your startup script:  nohup /bin/sh $DIR/supervisor.sh >/dev/null 2>&1 &"
    fi ;;
esac
echo "HostPilot agent installed and running ($INIT). It should appear in the console within a minute."
