# name: Out-of-memory kills
# category: Troubleshooting
# description: Which processes the kernel (or systemd-oomd) killed for lack of memory in the last 7 days (change with DAYS), how often, plus current memory, swap and overcommit settings
# timeout: 120
DAYS="${DAYS:-7}"
case "$DAYS" in ''|*[!0-9]*) DAYS=7 ;; esac
if command -v journalctl >/dev/null 2>&1 && journalctl -n 1 -q >/dev/null 2>&1; then
  k=$(journalctl -q -k --since "$DAYS days ago" --no-pager -o short-iso 2>/dev/null | grep -iE 'out of memory|oom-kill|oom_reaper|killed process|memory cgroup out of memory')
  oomd=$(journalctl -q -u systemd-oomd --since "$DAYS days ago" --no-pager -o short-iso 2>/dev/null | grep -i 'killed')
  src="journal, last $DAYS days"
else
  k=$(dmesg -T 2>/dev/null | grep -iE 'out of memory|oom-kill|killed process')
  oomd=""
  src="dmesg (since boot)"
fi
echo "Source: $src"
n=$(printf '%s\n' "$k" | grep -ciE 'killed process')
echo "Kernel OOM kills: $n"
echo
if [ "$n" -gt 0 ]; then
  echo "=== Killed processes (count) ==="
  printf '%s\n' "$k" | sed -nE 's/.*Killed process [0-9]+ \(([^)]+)\).*/\1/p' | sort | uniq -c | sort -rn
  echo
  echo "=== Latest kills ==="
  printf '%s\n' "$k" | grep -iE 'killed process' | tail -n 10 | sed -E 's/(total-vm|anon-rss|file-rss|shmem-rss):/ \1:/g' | cut -c1-220
  echo
  cg=$(printf '%s\n' "$k" | grep -ci 'memory cgroup out of memory')
  [ "$cg" -gt 0 ] && echo "$cg of these hit a memory limit of a container/cgroup (not the whole machine)." && echo
fi
if [ -n "$oomd" ]; then
  echo "=== systemd-oomd kills ==="
  printf '%s\n' "$oomd" | tail -n 10 | cut -c1-220
  echo
fi
echo "=== Memory now ==="
free -h
echo
echo "vm.overcommit_memory = $(cat /proc/sys/vm/overcommit_memory 2>/dev/null) (0 = heuristic, 1 = always, 2 = strict)"
echo "vm.panic_on_oom      = $(cat /proc/sys/vm/panic_on_oom 2>/dev/null)"
[ "$n" -gt 0 ] && echo && echo "Tip: add memory or swap, limit the biggest process, or check it for a memory leak (Memory and swap usage script)."
exit 0
