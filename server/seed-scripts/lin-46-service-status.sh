# name: Service status and logs (restart with ACTION)
# category: Troubleshooting
# description: Set SERVICE (e.g. nginx) to see its status, uptime, restarts, memory and last 50 log lines (LOG_LINES). Changes nothing unless ACTION is set to restart, start, stop, reload, enable or disable. Without SERVICE it lists running and failed services.
# timeout: 180
SERVICE="${SERVICE:-}"
ACTION="${ACTION:-status}"
LOG_LINES="${LOG_LINES:-50}"
case "$LOG_LINES" in ''|*[!0-9]*) LOG_LINES=50 ;; esac
ACTION=$(printf '%s' "$ACTION" | tr '[:upper:]' '[:lower:]')
if ! command -v systemctl >/dev/null 2>&1; then echo "This machine does not use systemd."; exit 0; fi
if [ -z "$SERVICE" ]; then
  echo "No SERVICE set. Add a SERVICE parameter (for example nginx or sshd) to inspect one service."
  echo
  echo "=== Failed services ==="
  systemctl --failed --no-pager --no-legend | sed 's/^/  /'
  [ -z "$(systemctl --failed --no-legend 2>/dev/null)" ] && echo "  none"
  echo
  echo "=== Running services ==="
  systemctl list-units --type=service --state=running --no-pager --no-legend | awk '{print "  " $1}'
  exit 0
fi
case "$SERVICE" in *.*) ;; *) SERVICE="$SERVICE.service" ;; esac
if ! systemctl cat "$SERVICE" >/dev/null 2>&1; then
  echo "Service '$SERVICE' was not found. Similar names:"
  systemctl list-unit-files --type=service --no-pager --no-legend 2>/dev/null | awk '{print $1}' | grep -i "${SERVICE%.service}" | head -n 10 | sed 's/^/  /'
  exit 1
fi
case "$ACTION" in
  status) ;;
  restart|start|stop|reload|enable|disable)
    echo "Running: systemctl $ACTION $SERVICE"
    if systemctl "$ACTION" "$SERVICE"; then echo "Done."; else echo "systemctl $ACTION failed (exit $?)."; rc=1; fi
    sleep 2
    echo ;;
  *) echo "Unknown ACTION '$ACTION'. Use status, restart, start, stop, reload, enable or disable."; exit 1 ;;
esac
echo "=== $SERVICE ==="
systemctl show "$SERVICE" -p Description -p ActiveState -p SubState -p UnitFileState -p MainPID -p ActiveEnterTimestamp -p NRestarts -p MemoryCurrent -p FragmentPath 2>/dev/null |
  awk -F= '{ v = $2; if ($1 == "MemoryCurrent" && v ~ /^[0-9]+$/) v = sprintf("%.1f MB", v/1048576); printf "  %-22s %s\n", $1, v }'
echo
systemctl status "$SERVICE" --no-pager -l -n 0 2>/dev/null | sed -n '1,12p'
echo
echo "=== Last $LOG_LINES log lines ==="
journalctl -q -u "$SERVICE" -n "$LOG_LINES" --no-pager -o short-iso 2>/dev/null | cut -c1-250
exit "${rc:-0}"
