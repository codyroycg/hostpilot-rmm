# name: Zombie and stuck processes
# category: Troubleshooting
# description: Lists zombie (defunct) processes with the parent that should clean them up, processes stuck in uninterruptible I/O wait (D state, often a hung disk or NFS mount) and recent kernel "hung task" warnings. Report only.
# timeout: 60
echo "=== Zombie processes ==="
z=$(ps -eo stat=,pid=,ppid=,user=,etime=,comm= 2>/dev/null | awk '$1 ~ /^Z/')
if [ -n "$z" ]; then
  printf '%-8s %-8s %-12s %-12s %s\n' PID PPID USER AGE COMMAND
  printf '%s\n' "$z" | awk '{ printf "%-8s %-8s %-12s %-12s %s\n", $2, $3, $4, $5, $6 }'
  echo
  echo "Parents (a zombie disappears when its parent reaps it or exits):"
  printf '%s\n' "$z" | awk '{print $3}' | sort | uniq -c | while read -r n ppid; do
    echo "  $n zombie(s) of PID $ppid: $(ps -o user=,etime=,args= -p "$ppid" 2>/dev/null | cut -c1-150)"
  done
else
  echo "None."
fi
echo
echo "=== Processes stuck in I/O wait (D state) ==="
d=$(ps -eo stat,pid,user,wchan:30,etime,args 2>/dev/null | awk 'NR > 1 && $1 ~ /^D/')
if [ -n "$d" ]; then
  printf '%s\n' "$d" | cut -c1-200
  echo
  echo "Processes in D state cannot be killed until the I/O they wait for completes. Check disks and network mounts."
else
  echo "None."
fi
echo
echo "=== Kernel hung-task warnings (last 7 days) ==="
if command -v journalctl >/dev/null 2>&1; then
  h=$(journalctl -q -k --since "7 days ago" --no-pager 2>/dev/null | grep -E 'blocked for more than|hung_task' | tail -n 10)
else
  h=$(dmesg 2>/dev/null | grep -E 'blocked for more than|hung_task' | tail -n 10)
fi
if [ -n "$h" ]; then printf '%s\n' "$h"; else echo "None."; fi
exit 0
