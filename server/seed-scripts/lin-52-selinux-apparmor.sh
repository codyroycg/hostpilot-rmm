# name: SELinux / AppArmor status
# category: Security
# description: Whether SELinux or AppArmor is enforcing, the configured mode, profile counts, and the most frequent recent denials (by program), which often explain "permission denied" errors that file permissions do not
# timeout: 120
HOURS="${HOURS:-24}"
case "$HOURS" in ''|*[!0-9]*) HOURS=24 ;; esac
found=0
if command -v getenforce >/dev/null 2>&1 || [ -d /sys/fs/selinux ]; then
  found=1
  echo "=== SELinux ==="
  echo "Current mode:    $(getenforce 2>/dev/null || cat /sys/fs/selinux/enforce 2>/dev/null)"
  echo "Configured mode: $(sed -n 's/^SELINUX=//p' /etc/selinux/config 2>/dev/null)   policy: $(sed -n 's/^SELINUXTYPE=//p' /etc/selinux/config 2>/dev/null)"
  command -v sestatus >/dev/null 2>&1 && sestatus 2>/dev/null | grep -E 'Policy MLS|Max kernel|deny_unknown' | sed 's/^/  /'
  echo
  echo "Denials in the last $HOURS h:"
  since=$(( $(date +%s) - HOURS * 3600 ))
  if [ -r /var/log/audit/audit.log ]; then
    # audit records carry an epoch timestamp: msg=audit(1700000000.123:456)
    d=$(grep -h 'avc: *denied' /var/log/audit/audit.log /var/log/audit/audit.log.1 2>/dev/null |
      awk -v s="$since" 'match($0, /audit\([0-9]+/) { if (substr($0, RSTART + 6, RLENGTH - 6) + 0 >= s) print }')
  else
    d=$(journalctl -q -k --since "$HOURS hours ago" --no-pager 2>/dev/null | grep 'avc: *denied')
  fi
  if [ -n "$d" ]; then
    echo "  total: $(printf '%s\n' "$d" | wc -l)"
    printf '%s\n' "$d" | sed -nE 's/.*denied +\{ ([^}]+) \}.*comm="([^"]+)".*tcontext=[^:]*:[^:]*:([^: ]+).*/\2 \1-> \3/p' | sort | uniq -c | sort -rn | head -n 15 | sed 's/^/  /'
    command -v audit2why >/dev/null 2>&1 && echo "  (audit2why / audit2allow can explain and fix these)"
  else echo "  none"; fi
  echo
fi
if [ -d /sys/kernel/security/apparmor ] || command -v aa-status >/dev/null 2>&1 || command -v apparmor_status >/dev/null 2>&1; then
  found=1
  echo "=== AppArmor ==="
  echo "Enabled: $(cat /sys/module/apparmor/parameters/enabled 2>/dev/null || echo unknown)"
  st=$(aa-status 2>/dev/null || apparmor_status 2>/dev/null)
  if [ -n "$st" ]; then printf '%s\n' "$st" | grep -E 'profiles are loaded|profiles are in (enforce|complain|kill|unconfined) mode|processes are (in|un)' | sed 's/^/  /'
  else echo "  (aa-status not available)"; fi
  echo
  echo "Denials in the last $HOURS h:"
  if command -v journalctl >/dev/null 2>&1; then
    d=$(journalctl -q -k --since "$HOURS hours ago" --no-pager 2>/dev/null | grep 'apparmor="DENIED"')
  else d=$(grep 'apparmor="DENIED"' /var/log/kern.log /var/log/syslog 2>/dev/null | tail -n 2000); fi
  if [ -n "$d" ]; then
    echo "  total: $(printf '%s\n' "$d" | wc -l)"
    printf '%s\n' "$d" | sed -nE 's/.*profile="([^"]+)".*operation="([^"]+)".*/\1 (\2)/p' | sort | uniq -c | sort -rn | head -n 15 | sed 's/^/  /'
  else echo "  none"; fi
  echo
fi
[ "$found" = 0 ] && echo "Neither SELinux nor AppArmor is active on this machine."
exit 0
