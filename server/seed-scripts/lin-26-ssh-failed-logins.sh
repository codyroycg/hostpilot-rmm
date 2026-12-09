# name: Failed SSH logins summary
# category: Security
# description: Summarises SSH sign-in attempts in the last 24 hours (change with HOURS): failures by source address and by user name, probes for non-existent users, successful logins, and fail2ban status if installed
# timeout: 180
HOURS="${HOURS:-24}"
case "$HOURS" in ''|*[!0-9]*) HOURS=24 ;; esac
if command -v journalctl >/dev/null 2>&1 && journalctl -n 1 -q >/dev/null 2>&1; then
  log=$(journalctl -q --no-pager --since "$HOURS hours ago" -t sshd -t sshd-session -t sshd-auth 2>/dev/null)
  [ -z "$log" ] && log=$(journalctl -q --no-pager --since "$HOURS hours ago" -u ssh -u sshd 2>/dev/null)
  src="systemd journal, last $HOURS hours"
else
  f=""; for c in /var/log/auth.log /var/log/secure; do [ -r "$c" ] && f="$c" && break; done
  if [ -z "$f" ]; then echo "No SSH log found (no journal, /var/log/auth.log or /var/log/secure)."; exit 0; fi
  log=$(grep -E 'sshd(-session)?\[' "$f" | tail -n 50000)
  src="$f (whole file, not limited to $HOURS hours)"
fi
echo "Source: $src"
failed=$(printf '%s\n' "$log" | sed -nE 's/.*Failed (password|publickey|keyboard-interactive\/pam|none) for (invalid user )?([^ ]+) from ([0-9a-fA-F:.]+).*/\3 \4/p')
invalid=$(printf '%s\n' "$log" | sed -nE 's/.*[Ii]nvalid user ([^ ]*) from ([0-9a-fA-F:.]+).*/\1 \2/p')
accepted=$(printf '%s\n' "$log" | grep -E 'Accepted (password|publickey|keyboard-interactive)')
count() { if [ -z "$1" ]; then echo 0; else printf '%s\n' "$1" | wc -l; fi; }
echo "Failed password/key attempts:      $(count "$failed")"
echo "Attempts for non-existent users:   $(count "$invalid")"
echo "Successful logins:                 $(count "$accepted")"
echo
if [ -n "$failed$invalid" ]; then
  echo "=== Top source addresses ==="
  printf '%s\n%s\n' "$failed" "$invalid" | awk 'NF==2 {print $2}' | sort | uniq -c | sort -rn | head -n 15
  echo
  echo "=== Top user names tried ==="
  printf '%s\n%s\n' "$failed" "$invalid" | awk 'NF==2 {print $1}' | sort | uniq -c | sort -rn | head -n 15
  echo
  heavy=$(printf '%s\n%s\n' "$failed" "$invalid" | awk 'NF==2 {print $2}' | sort | uniq -c | awk '$1 >= 20' | wc -l)
  [ "$heavy" -gt 0 ] && echo "WARNING: $heavy address(es) made 20 or more attempts. Consider fail2ban, key-only login or a firewall rule." && echo
fi
echo "=== Latest successful logins ==="
if [ -n "$accepted" ]; then
  printf '%s\n' "$accepted" | tail -n 15 | sed -E 's/.*Accepted ([^ ]+) for ([^ ]+) from ([^ ]+) port.*/\2 from \3 (\1)/' | sed 's/^/  /'
  echo
  echo "Logins by user and address:"
  printf '%s\n' "$accepted" | sed -nE 's/.*Accepted [^ ]+ for ([^ ]+) from ([^ ]+) .*/\1 from \2/p' | sort | uniq -c | sort -rn | head -n 10
else echo "  None."; fi
if command -v fail2ban-client >/dev/null 2>&1; then
  echo
  echo "=== fail2ban ==="
  fail2ban-client status sshd 2>/dev/null || fail2ban-client status 2>/dev/null
fi
exit 0
