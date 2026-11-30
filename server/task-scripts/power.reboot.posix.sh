# HostPilot task: restart or shut down now or after a delay (pfSense / BusyBox, POSIX sh)
# mode: restart | shutdown
#__ARGS__
mins="$A_delay"; case "$mins" in ''|*[!0-9]*) mins=0 ;; esac
if [ "$(uname -s)" = FreeBSD ]; then
  # pfSense's own scripts stop services cleanly first
  if [ "$A_mode" = shutdown ]; then cmd="/etc/rc.halt"; [ -x "$cmd" ] || cmd="shutdown -p now"; verb="Shutdown"
  else cmd="/etc/rc.reboot"; [ -x "$cmd" ] || cmd="shutdown -r now"; verb="Restart"; fi
else
  if [ "$A_mode" = shutdown ]; then cmd="poweroff"; verb="Shutdown"; else cmd="reboot"; verb="Restart"; fi
fi
msg="$A_message"
[ -n "$msg" ] || msg="This device will $(echo "$verb" | tr 'A-Z' 'a-z') in $mins minute(s). (HostPilot)"
command -v wall >/dev/null 2>&1 && [ "$mins" -gt 0 ] && printf '%s\n' "$msg" | wall 2>/dev/null
# act after this script ends, so the agent can report back first; the PID file lets "cancel" stop it
wait_s=$((mins * 60)); [ "$wait_s" -gt 0 ] || wait_s=5
if command -v nohup >/dev/null 2>&1; then nohup sh -c "sleep $wait_s; $cmd" >/dev/null 2>&1 &
else sh -c "trap '' HUP; sleep $wait_s; $cmd" >/dev/null 2>&1 & fi
echo $! > /tmp/hostpilot-power.pid
if [ "$mins" -gt 0 ]; then echo "$verb scheduled in $mins minute(s)."; else echo "${verb}ing now."; fi
