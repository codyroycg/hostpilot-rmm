# name: Load and CPU pressure
# category: Troubleshooting
# description: Uptime, load averages compared with the number of CPUs, a 2-second CPU breakdown (user, system, I/O wait, steal), pressure-stall figures and the top CPU users
# timeout: 60
cores=$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo)
read -r l1 l5 l15 _ < /proc/loadavg
echo "Up since:  $(uptime -s 2>/dev/null) ($(uptime -p 2>/dev/null || uptime))"
echo "CPUs:      $cores"
echo "Load:      $l1 (1 min)  $l5 (5 min)  $l15 (15 min)"
awk -v l="$l5" -v c="$cores" 'BEGIN {
  r = l / c
  printf "Per CPU:   %.2f over 5 min -> ", r
  if (r < 0.7) print "OK"; else if (r < 1.0) print "busy"; else if (r < 2.0) print "OVERLOADED (work is queuing)"; else print "SEVERELY OVERLOADED"
}'
echo
echo "=== CPU time over 2 seconds ==="
s1=$(awk '/^cpu /{print $2,$3,$4,$5,$6,$7,$8,$9}' /proc/stat)
sleep 2
s2=$(awk '/^cpu /{print $2,$3,$4,$5,$6,$7,$8,$9}' /proc/stat)
printf '%s\n%s\n' "$s1" "$s2" | awk '
  NR==1 { for (i = 1; i <= 8; i++) a[i] = $i }
  NR==2 { t = 0; for (i = 1; i <= 8; i++) { d[i] = $i - a[i]; t += d[i] }; if (t == 0) t = 1
    printf "user %.1f%%   system %.1f%%   iowait %.1f%%   steal %.1f%%   idle %.1f%%\n", (d[1]+d[2])*100/t, (d[3]+d[6]+d[7])*100/t, d[5]*100/t, d[8]*100/t, d[4]*100/t
    if (d[5]*100/t > 20) print "High I/O wait: the CPU is waiting on disks. Try the Disk I/O activity script."
    if (d[8]*100/t > 10) print "High steal: the virtual machine host is overcommitted."
  }'
if [ -r /proc/pressure/cpu ]; then
  echo
  echo "=== Pressure stall information (share of time tasks waited) ==="
  for r in cpu memory io; do
    [ -r "/proc/pressure/$r" ] && printf '%-7s %s\n' "$r" "$(head -n 1 "/proc/pressure/$r" | sed 's/^some //')"
  done
fi
echo
echo "=== Top 15 processes by CPU ==="
ps -eo pid,user:12,pcpu,pmem,etime,comm --sort=-pcpu 2>/dev/null | head -n 16
echo
echo "Processes: $(ps -e --no-headers | wc -l)   Threads: $(ps -eLf --no-headers 2>/dev/null | wc -l)"
exit 0
