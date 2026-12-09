# name: Login history
# category: Security
# description: Recent logins with source address and duration, failed login attempts (btmp), each account's last login, and who used sudo in the last 7 days (program names only, no arguments)
# timeout: 120
COUNT="${COUNT:-30}"
case "$COUNT" in ''|*[!0-9]*) COUNT=30 ;; esac
echo "=== Last $COUNT logins ==="
if command -v last >/dev/null 2>&1; then last -a -n "$COUNT" 2>/dev/null | grep -vE '^(reboot|shutdown)|^$|^wtmp begins'
elif command -v wtmpdb >/dev/null 2>&1; then wtmpdb last -n "$COUNT" 2>/dev/null
else echo "  last / wtmpdb not available"; fi
echo
echo "=== Failed logins (last 15) ==="
if command -v lastb >/dev/null 2>&1 && [ -r /var/log/btmp ]; then
  lastb -a -n 15 2>/dev/null | grep -vE '^$|^btmp begins'
  echo
  echo "Failed logins by source (all of btmp, top 10):"
  lastb -a 2>/dev/null | awk 'NF > 3 && $1 != "btmp" {print $NF}' | sort | uniq -c | sort -rn | head -n 10
else echo "  not recorded (no /var/log/btmp)"; fi
echo
echo "=== Last login per account (accounts that have logged in) ==="
if command -v lastlog >/dev/null 2>&1; then lastlog 2>/dev/null | grep -v 'Never logged in'
elif command -v lastlog2 >/dev/null 2>&1; then lastlog2 2>/dev/null
else echo "  lastlog not available"; fi
echo
echo "=== sudo use in the last 7 days ==="
if command -v journalctl >/dev/null 2>&1; then
  s=$(journalctl -q -t sudo --since "7 days ago" --no-pager 2>/dev/null | grep 'COMMAND=')
else
  s=$(grep -h 'sudo:.*COMMAND=' /var/log/auth.log /var/log/secure 2>/dev/null)
fi
if [ -z "$s" ]; then echo "  none recorded"; else
  echo "By user:"
  printf '%s\n' "$s" | sed -nE 's/.*sudo(\[[0-9]+\])?: +([^ ]+) : .*/\2/p' | sort | uniq -c | sort -rn | sed 's/^/  /'
  echo "Latest 15 (program only):"
  printf '%s\n' "$s" | tail -n 15 | sed -nE 's/^([A-Za-z]{3} +[0-9]+ [0-9:]+) [^ ]+ sudo(\[[0-9]+\])?: +([^ ]+) : .*USER=([^ ;]+) ; COMMAND=([^ ]+).*/  \1  \3 -> \4: \5/p'
  ns=$(printf '%s\n' "$s" | grep -c 'incorrect password\|NOT in sudoers\|authentication failure')
  [ "$ns" -gt 0 ] && echo "  $ns refused sudo attempt(s)."
fi
exit 0
