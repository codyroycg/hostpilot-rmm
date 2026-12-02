#!/bin/sh
# HostPilot RMM - agent installer for pfSense / OPNsense and BusyBox-based Linux (OpenWrt, NAS firmware such as
# Alt-F, embedded devices, Alpine)
# pfSense (Diagnostics > Command Prompt, or SSH option 8):  curl -fsSL '__SERVER_URL__/install/pfsense?token=__TOKEN__' | sh
# BusyBox / OpenWrt (as root):                             wget -qO- '__SERVER_URL__/install/busybox?token=__TOKEN__' | sh
set -eu

SERVER='__SERVER_URL__'
TOKEN='__TOKEN__'
PLATFORM='__PLATFORM__'
OS="$(uname -s)"
R="${HOSTPILOT_ROOT:-}"   # automated tests only: a folder standing in for /

fail() { echo "HostPilot: $*" >&2; exit 1; }
[ -n "$R" ] || [ "$(id -u)" = 0 ] || fail "please run as root."
if [ "$PLATFORM" = pfsense ] && [ "$OS" != FreeBSD ]; then fail "this is the pfSense installer, but this system is $OS. Use the BusyBox / Linux installer."; fi
if [ "$PLATFORM" = busybox ] && [ "$OS" != Linux ]; then fail "this is the BusyBox (Linux) installer, but this system is $OS. Use the pfSense installer."; fi
for c in awk sed tr cut head tail wc grep; do command -v "$c" >/dev/null 2>&1 || fail "missing required command: $c"; done
command -v sha256sum >/dev/null 2>&1 || command -v sha256 >/dev/null 2>&1 || command -v openssl >/dev/null 2>&1 || fail "needs sha256sum, sha256 or openssl"

if command -v curl >/dev/null 2>&1; then HTTP=curl
elif command -v wget >/dev/null 2>&1; then HTTP=wget
else fail "needs curl or wget (OpenWrt: opkg update && opkg install curl)"; fi
# BusyBox wget's timeout option (-T) is an optional build feature
WT=""; if [ "$HTTP" = wget ]; then case "$(wget --help 2>&1)" in *"-T "*|*"--timeout"*) WT=1 ;; esac; fi
fetch_to() { if [ "$HTTP" = curl ]; then curl -fsSL --max-time 120 -o "$2" "$1"; else wget -q ${WT:+-T 120} -O "$2" "$1"; fi; }
post_json() { if [ "$HTTP" = curl ]; then curl -fsS --max-time 60 -X POST -H 'Content-Type: application/json' -d "$2" "$1"; else wget -q ${WT:+-T 60} -O - --header 'Content-Type: application/json' --post-data "$2" "$1"; fi; }

# ---------------- where the agent can live ----------------
# Many NAS and router firmwares (Alt-F, stock D-Link, Asuswrt, DD-WRT…) run from a RAM disk: anything written outside
# their hard disk or flash partition is gone after a restart. Find out, and use persistent storage instead.
MOUNTS="$R/proc/mounts"
mount_of() { # path -> "device mountpoint type" of the filesystem it is on
  awk -v p="$1" '{ m = $2; if (m == "/" || p == m || index(p, m "/") == 1) { if (length(m) > best) { best = length(m); r = $1 " " $2 " " $3 } } }
    END { print r }' "$MOUNTS" 2>/dev/null
}
volatile() { # path is on a RAM filesystem?
  set -- $(mount_of "$1") '' '' ''
  case "$3" in rootfs|tmpfs|ramfs) return 0 ;; esac
  case "$1" in /dev/ram*|none|rootfs) return 0 ;; esac
  return 1
}
storage_dir() { # a mounted hard disk / flash partition to install on
  disks="$(awk '$1 ~ /^\/dev\/(sd|md|hd|mmcblk|mtdblock|ubi|nvme|mapper)/ && $3 !~ /^(tmpfs|ramfs|squashfs|iso9660|swap|vfat|msdos|exfat|ntfs|ntfs3|fuseblk)$/ { print $2 }' "$MOUNTS" 2>/dev/null)"
  for mp in $disks; do [ -d "$R$mp/Alt-F" ] && { echo "$mp"; return 0; }; done   # Alt-F: the disk with its package folder
  for mp in /mnt/HD/HD_a2 /mnt/HD_a2 /jffs; do                                     # stock D-Link volume 1, Asuswrt /jffs
    for d in $disks; do [ "$d" = "$mp" ] && [ -w "$R$mp" ] && { echo "$mp"; return 0; }; done
  done
  for mp in $disks; do [ "$mp" != / ] && [ -w "$R$mp" ] && { echo "$mp"; return 0; }; done
  return 1
}
ALTF=""; if [ -e "$R/etc/Alt-F" ] || [ -x "$R/usr/sbin/loadsave_settings" ]; then ALTF=1; fi

if [ "$OS" = FreeBSD ]; then DIR=/usr/local/hostpilot
else
  DIR=/opt/hostpilot
  if [ -n "$ALTF" ] || volatile /opt; then
    PDIR="$(storage_dir)" || fail "this device keeps its system files in RAM (they are reset at every restart) and no hard disk or flash partition was found to install on. Mount a disk first."
    DIR="${PDIR%/}/hostpilot"
    echo "This device's system files live in RAM, so the agent goes on persistent storage: $DIR"
  fi
fi
D="$R$DIR"
echo "Installing the HostPilot agent to $DIR"
mkdir -p "$D"; chmod 700 "$D"
fetch_to "$SERVER/agent/posix.sh" "$D/agent.sh.new" || fail "could not download the agent from $SERVER"
[ -s "$D/agent.sh.new" ] || fail "downloaded agent is empty"
mv -f "$D/agent.sh.new" "$D/agent.sh"; chmod 700 "$D/agent.sh"

# ---------------- how it starts at boot and stays running ----------------
BOOT_HOOK=""
if [ "$OS" = FreeBSD ]; then INIT=pfsense
elif [ -n "$ALTF" ]; then INIT=altf
elif volatile /etc; then
  # RAM firmware: only its own boot hook on persistent storage survives a restart
  case "$DIR" in
    /mnt/HD_a2/*|/mnt/HD/HD_a2/*) INIT=funplug; BOOT_HOOK="${DIR%/hostpilot}/fun_plug" ;;
    /jffs/*) INIT=jffs; BOOT_HOOK=/jffs/scripts/services-start ;;
    *) if command -v nvram >/dev/null 2>&1; then INIT=nvram; else INIT=none; fi ;;
  esac
elif [ -f "$R/etc/rc.common" ] && [ -x "$R/sbin/procd" ]; then INIT=procd
elif [ -d "$R/run/systemd/system" ] && command -v systemctl >/dev/null 2>&1; then INIT=systemd
elif [ -x "$R/sbin/openrc-run" ] || command -v openrc-run >/dev/null 2>&1; then INIT=openrc
elif [ -f "$R/etc/inittab" ] && grep -q '^[^#]*::' "$R/etc/inittab"; then INIT=inittab   # BusyBox init syntax
elif [ -f "$R/etc/init.d/rcS" ] && grep -q 'S\[' "$R/etc/init.d/rcS"; then INIT=rcd    # runs /etc/init.d/S??* at boot
elif [ -f "$R/etc/rc.local" ]; then INIT=rclocal; BOOT_HOOK=/etc/rc.local
else INIT=none; fi

# ---------------- identity ----------------
existing=""
[ -f "$D/config.env" ] && existing="$(. "$D/config.env"; echo "${SERVER:-}")"
if [ -f "$D/config.env" ] && [ "$existing" = "$SERVER" ]; then
  echo "Keeping the existing device identity"
  grep -v -e '^PLATFORM=' -e '^INIT=' -e '^BOOT_HOOK=' "$D/config.env" > "$D/config.env.new"; mv -f "$D/config.env.new" "$D/config.env"
else
  if [ -r "$R/proc/sys/kernel/hostname" ]; then host="$(cat "$R/proc/sys/kernel/hostname")"; else host="$(hostname)"; fi
  host="$(printf '%s' "$host" | tr -d '"\\\n\r')"
  resp="$(post_json "$SERVER/api/agent/enroll?format=text" "{\"token\":\"$TOKEN\",\"hostname\":\"$host\",\"platform\":\"$PLATFORM\"}")" || fail "enrollment failed (token expired or server unreachable)"
  case "$resp" in *AGENT_ID=*) ;; *) fail "unexpected answer from the server: $resp" ;; esac
  umask 077
  { printf "SERVER='%s'\n" "$SERVER"; printf '%s\n' "$resp"; } > "$D/config.env"
  echo "Enrolled: $(grep AGENT_ID "$D/config.env")"
fi

# ---------------- start-up ----------------
# supervisor: restarts the agent whenever it exits (it exits to update itself)
write_supervisor() {
  cat > "$D/supervisor.sh" <<EOF
#!/bin/sh
echo \$\$ > $DIR/supervisor.pid
while [ -f $DIR/agent.sh ]; do /bin/sh $DIR/agent.sh; sleep 5; done
EOF
  chmod 700 "$D/supervisor.sh"
}
stop_old() {
  if [ -r "$D/supervisor.pid" ]; then kill "$(cat "$D/supervisor.pid")" 2>/dev/null || true; fi
  for p in $(ps 2>/dev/null | awk -v a="$DIR/agent.sh" 'index($0, a) && !/awk/ { print $1 }'); do kill "$p" 2>/dev/null || true; done
}
start_supervisor() {
  if command -v nohup >/dev/null 2>&1; then nohup /bin/sh "$D/supervisor.sh" </dev/null >/dev/null 2>&1 &
  else /bin/sh -c "trap '' HUP; exec /bin/sh $D/supervisor.sh" </dev/null >/dev/null 2>&1 & fi
}
# the line a boot script runs: waits (up to 10 min) for the disk with the agent to be mounted, then starts it
BOOT_LINE="(i=0; while [ ! -f $DIR/agent.sh ] && [ \$i -lt 120 ]; do sleep 5; i=\$((i+1)); done; /bin/sh $DIR/supervisor.sh) </dev/null >/dev/null 2>&1 & # hostpilot"
add_boot_line() { # file: put BOOT_LINE right after its #! line (before any "exit"), replacing an older one
  f="$R$1"
  mkdir -p "$(dirname "$f")"
  [ -s "$f" ] || printf '#!/bin/sh\n' > "$f"
  awk -v l="$BOOT_LINE" '/# hostpilot$/ { next } NR == 1 && /^#!/ { print; print l; done = 1; next } !done { print l; done = 1 } { print } END { if (!done) print l }' "$f" > "$f.hp"
  cat "$f.hp" > "$f"; rm -f "$f.hp"
  chmod 755 "$f"
}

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
  altf)
    # Alt-F: Services > User > "Script to execute on power-up" (USER_SCRIPT in /etc/misc.conf, kept in flash).
    # An existing user script gets our line added; otherwise boot.sh next to the agent becomes the user script.
    write_supervisor
    us="$(sed -n 's/^USER_SCRIPT="*\([^"]*\)"*$/\1/p' "$R/etc/misc.conf" 2>/dev/null | tail -n 1)"
    if [ -n "$us" ] && [ -f "$R$us" ] && [ "$us" != "$DIR/boot.sh" ]; then BOOT_HOOK="$us"
    else
      BOOT_HOOK="$DIR/boot.sh"
      { grep -v '^USER_SCRIPT=' "$R/etc/misc.conf" 2>/dev/null || true; echo "USER_SCRIPT=\"$BOOT_HOOK\""; } > "$R/etc/misc.conf.hp"
      cat "$R/etc/misc.conf.hp" > "$R/etc/misc.conf"; rm -f "$R/etc/misc.conf.hp"
    fi
    add_boot_line "$BOOT_HOOK"
    # keep the setting over restarts: save Alt-F's settings to flash (the web UI's "Save settings")
    if command -v loadsave_settings >/dev/null 2>&1 && loadsave_settings -ss >/dev/null 2>&1; then echo "Saved the start-up setting to flash."
    else echo "Note: couldn't save the settings to flash. In the Alt-F web page, check Services > User > user script ($BOOT_HOOK) and save the settings."; fi
    stop_old; start_supervisor ;;
  funplug|jffs)
    # stock D-Link NAS firmware runs <volume 1>/fun_plug at boot; Asuswrt-Merlin runs /jffs/scripts/services-start
    write_supervisor; add_boot_line "$BOOT_HOOK"
    if [ "$INIT" = jffs ] && command -v nvram >/dev/null 2>&1; then nvram set jffs2_scripts=1; nvram commit >/dev/null 2>&1 || true; fi
    stop_old; start_supervisor ;;
  nvram)
    # DD-WRT / Tomato: the startup commands stored in nvram
    write_supervisor; BOOT_HOOK="nvram rc_startup"
    cur="$(nvram get rc_startup 2>/dev/null | grep -v hostpilot || true)"
    nvram set rc_startup="$(printf '%s\n%s' "$cur" "$BOOT_LINE" | sed '/^$/d')"
    nvram commit >/dev/null 2>&1 || true
    stop_old; start_supervisor ;;
  procd)
    cat > "$R/etc/init.d/hostpilot" <<EOF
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
    chmod 755 "$R/etc/init.d/hostpilot"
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
    grep -q "$DIR/agent.sh" "$R/etc/inittab" || echo "::respawn:/bin/sh $DIR/agent.sh" >> "$R/etc/inittab"
    kill -HUP 1
    # an agent already running from before is replaced by init with the new version
    for p in $(ps 2>/dev/null | awk -v a="$DIR/agent.sh" 'index($0, a) && !/awk/ { print $1 }'); do kill "$p" 2>/dev/null || true; done ;;
  rcd)
    # Buildroot-style /etc/init.d/rcS runs every /etc/init.d/S??* script with "start" at boot
    write_supervisor
    cat > "$R/etc/init.d/S99hostpilot" <<EOF
#!/bin/sh
# HostPilot RMM agent
case "\$1" in
  stop) [ -r $DIR/supervisor.pid ] && kill "\$(cat $DIR/supervisor.pid)" 2>/dev/null; exit 0 ;;
  start|'') $BOOT_LINE ;;
esac
EOF
    chmod 755 "$R/etc/init.d/S99hostpilot"; BOOT_HOOK=/etc/init.d/S99hostpilot
    stop_old; start_supervisor ;;
  rclocal|none)
    write_supervisor; stop_old; start_supervisor
    [ "$INIT" = rclocal ] && add_boot_line /etc/rc.local ;;
esac

{ printf "PLATFORM='%s'\n" "$PLATFORM"; printf "INIT='%s'\n" "$INIT"; printf "BOOT_HOOK='%s'\n" "$BOOT_HOOK"; } >> "$D/config.env"
chmod 600 "$D/config.env"

if [ "$INIT" = none ]; then
  echo "WARNING: no way to start programs at boot was found on this device, so the agent will NOT come back after a restart."
  echo "         Add this line to a script your device runs at start-up:"
  echo "         $BOOT_LINE"
fi
echo "HostPilot agent installed and running (start-up: $INIT${BOOT_HOOK:+, $BOOT_HOOK}). It should appear in the console within a minute."
