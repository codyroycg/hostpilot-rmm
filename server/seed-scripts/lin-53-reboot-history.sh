# name: Reboot and crash history
# category: Troubleshooting
# description: Current uptime, the last reboots and shutdowns, whether each recent boot ended cleanly or by a crash / power loss (from the journal), kernel panics and crash dumps (kdump, pstore)
# timeout: 120
echo "Up since: $(uptime -s 2>/dev/null)  ($(uptime -p 2>/dev/null))"
echo
echo "=== Reboots and shutdowns (wtmp) ==="
if command -v last >/dev/null 2>&1; then last -x -F reboot shutdown 2>/dev/null | grep -vE '^$|^wtmp begins' | head -n 15
elif command -v wtmpdb >/dev/null 2>&1; then wtmpdb last 2>/dev/null | grep -E 'reboot|shutdown' | head -n 15
else echo "  not available"; fi
echo
if command -v journalctl >/dev/null 2>&1 && [ "$(journalctl --list-boots --no-pager 2>/dev/null | wc -l)" -gt 1 ]; then
  echo "=== How previous boots ended (persistent journal) ==="
  journalctl --list-boots --no-pager 2>/dev/null | tail -n 11 | head -n 10 | while read -r idx _id rest; do
    [ "$idx" -lt 0 ] 2>/dev/null || continue
    tail_log=$(journalctl -q -b "$idx" -n 400 --no-pager 2>/dev/null)
    last_ts=$(journalctl -q -b "$idx" -n 1 --no-pager -o short-iso 2>/dev/null | awk '{print $1}')
    if printf '%s\n' "$tail_log" | grep -qE 'Reached target (System )?(Shutdown|Power-Off|Reboot|Final Step)|systemd-shutdown|Shutting down\.|Journal stopped|reboot: (Restarting|Power down)'; then how="clean shutdown/reboot"
    elif printf '%s\n' "$tail_log" | grep -qiE 'kernel panic|Oops|BUG:|watchdog: BUG|hard LOCKUP'; then how="CRASH (kernel panic/oops in the log)"
    else how="UNCLEAN end: crash, hang or power loss"; fi
    printf '  boot %-4s last entry %-26s %s\n' "$idx" "$last_ts" "$how"
  done
else
  echo "(The journal keeps only the current boot, so earlier shutdowns cannot be checked. Create /var/log/journal to keep history.)"
fi
echo
echo "=== Kernel panics and crash dumps ==="
any=0
for d in /var/crash /var/lib/systemd/pstore /sys/fs/pstore /var/lib/kdump; do
  [ -d "$d" ] || continue
  n=$(find "$d" -mindepth 1 -maxdepth 2 2>/dev/null | wc -l)
  [ "$n" -gt 0 ] && { echo "  $d: $n item(s), newest $(ls -1t "$d" 2>/dev/null | head -n 1)"; any=1; }
done
[ "$any" = 0 ] && echo "  no crash dumps found"
if command -v kdumpctl >/dev/null 2>&1; then echo "  kdump: $(kdumpctl status 2>&1 | tail -n 1)"
elif command -v kdump-config >/dev/null 2>&1; then echo "  kdump: $(kdump-config status 2>&1 | tail -n 1)"; fi
mce=$(journalctl -q -k --since "30 days ago" --no-pager 2>/dev/null | grep -ciE 'mce:|machine check|hardware error')
[ "${mce:-0}" -gt 0 ] && echo "  $mce hardware error (machine check) message(s) in the last 30 days: possible CPU/RAM fault."
exit 0
