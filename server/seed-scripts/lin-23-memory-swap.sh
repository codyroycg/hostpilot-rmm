# name: Memory and swap usage
# category: Troubleshooting
# description: Memory and swap use with what is really available, the biggest memory and swap users, swap devices, swappiness and huge pages; warns when available memory is below 10%
# timeout: 60
free -h
echo
awk '
  /^MemTotal:/ {t=$2} /^MemAvailable:/ {a=$2} /^Buffers:/ {b=$2} /^Cached:/ {c=$2} /^SwapTotal:/ {st=$2} /^SwapFree:/ {sf=$2}
  /^Shmem:/ {sh=$2} /^SReclaimable:/ {sr=$2} /^Dirty:/ {d=$2} /^HugePages_Total:/ {ht=$2} /^Hugepagesize:/ {hs=$2}
  END {
    printf "Total memory:      %8.1f GB\n", t/1048576
    printf "Available:         %8.1f GB (%.0f%%)\n", a/1048576, (t ? a*100/t : 0)
    printf "Page cache:        %8.1f GB (freed automatically when needed)\n", (b+c+sr)/1048576
    printf "Shared / tmpfs:    %8.1f GB\n", sh/1048576
    printf "Dirty (unwritten): %8.1f MB\n", d/1024
    if (st > 0) printf "Swap used:         %8.1f GB of %.1f GB (%.0f%%)\n", (st-sf)/1048576, st/1048576, (st-sf)*100/st
    else print "Swap:              none configured"
    if (ht > 0) printf "Huge pages:        %d x %d kB reserved\n", ht, hs
    if (t && a*100/t < 10) print "\nWARNING: less than 10% of memory is available."
  }' /proc/meminfo
echo "Swappiness:        $(cat /proc/sys/vm/swappiness 2>/dev/null)"
echo
if command -v swapon >/dev/null 2>&1 && [ -n "$(swapon --show 2>/dev/null)" ]; then
  echo "=== Swap devices ==="; swapon --show; echo
fi
echo "=== Top 15 processes by memory (resident) ==="
ps -eo pid,user:12,rss,pmem,etime,comm --sort=-rss 2>/dev/null | head -n 16 | awk 'NR==1 {printf "%-8s %-12s %10s %5s %12s %s\n", "PID", "USER", "RSS_MB", "%MEM", "ELAPSED", "COMMAND"; next} {printf "%-8s %-12s %10.1f %5s %12s %s\n", $1, $2, $3/1024, $4, $5, $6}'
echo
echo "=== Top 10 processes by swap ==="
out=$(for f in /proc/[0-9]*/status; do awk '/^Name:/ {n=$2} /^Pid:/ {p=$2} /^VmSwap:/ { if ($2 > 0) print $2, p, n }' "$f" 2>/dev/null; done | sort -rn | head -n 10)
if [ -n "$out" ]; then printf '%s\n' "$out" | awk '{printf "%8.1f MB  pid %-8s %s\n", $1/1024, $2, $3}'; else echo "Nothing is swapped out."; fi
exit 0
