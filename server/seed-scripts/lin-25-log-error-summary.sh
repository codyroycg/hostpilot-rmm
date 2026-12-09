# name: Log errors summary
# category: Troubleshooting
# description: Groups error-level log messages from the last 24 hours (change with HOURS) by program and by message, so repeating problems stand out; includes kernel errors. Uses the systemd journal, or syslog files when there is no journal.
# timeout: 180
HOURS="${HOURS:-24}"
case "$HOURS" in ''|*[!0-9]*) HOURS=24 ;; esac
if command -v journalctl >/dev/null 2>&1 && journalctl -n 1 -q >/dev/null 2>&1; then
  since="$HOURS hours ago"
  echo "=== Messages by severity (last $HOURS h) ==="
  for p in 0:emerg 1:alert 2:crit 3:err 4:warning; do
    lvl=${p%%:*}; name=${p#*:}
    printf '%-8s %s\n' "$name" "$(journalctl -q -p "$lvl..$lvl" --since "$since" --no-pager 2>/dev/null | wc -l)"
  done
  errs=$(journalctl -q -p 0..3 --since "$since" --no-pager -o short-iso 2>/dev/null)
  echo
  if [ -z "$errs" ]; then echo "No error-level messages in the last $HOURS hours."; exit 0; fi
  echo "=== Errors by program (top 15) ==="
  printf '%s\n' "$errs" | awk '{ id = $3; sub(/\[[0-9]+\]:?$/, "", id); sub(/:$/, "", id); print id }' | sort | uniq -c | sort -rn | head -n 15
  echo
  echo "=== Most repeated error messages (top 20, numbers replaced by N) ==="
  printf '%s\n' "$errs" | cut -d' ' -f3- | sed -E 's/\[[0-9]+\]//; s/[0-9a-f]{8,}/X/g; s/[0-9]+/N/g' | cut -c1-160 | sort | uniq -c | sort -rn | head -n 20
  echo
  echo "=== Kernel errors (last 15) ==="
  k=$(journalctl -q -k -p 0..3 --since "$since" --no-pager -o short-iso 2>/dev/null | tail -n 15)
  if [ -n "$k" ]; then printf '%s\n' "$k"; else echo "None."; fi
  echo
  echo "=== Latest 15 errors ==="
  printf '%s\n' "$errs" | tail -n 15 | cut -c1-220
else
  echo "No systemd journal; reading syslog files (time filter not applied, last 5000 lines)."
  for f in /var/log/syslog /var/log/messages; do
    [ -r "$f" ] || continue
    echo
    echo "=== $f: lines mentioning error/fail/crit, by program ==="
    tail -n 5000 "$f" | grep -iE 'error|fail|crit|panic' | awk '{ id = $5; sub(/\[[0-9]+\]:?$/, "", id); sub(/:$/, "", id); print id }' | sort | uniq -c | sort -rn | head -n 15
    echo
    echo "=== latest 15 ==="
    tail -n 5000 "$f" | grep -iE 'error|fail|crit|panic' | tail -n 15 | cut -c1-220
  done
  if command -v dmesg >/dev/null 2>&1; then echo; echo "=== Kernel errors (dmesg) ==="; dmesg --level=emerg,alert,crit,err 2>/dev/null | tail -n 15; fi
fi
exit 0
