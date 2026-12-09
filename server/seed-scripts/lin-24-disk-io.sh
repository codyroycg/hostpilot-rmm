# name: Disk I/O activity and latency
# category: Troubleshooting
# description: Measures each disk for 5 seconds (change with INTERVAL): reads and writes per second, throughput, average latency and % busy, then lists the processes doing the most disk I/O. Uses iostat/iotop when installed, /proc otherwise.
# timeout: 120
INTERVAL="${INTERVAL:-5}"
case "$INTERVAL" in ''|*[!0-9]*) INTERVAL=5 ;; esac
disks=""
for d in /sys/block/*; do
  n=${d##*/}
  case "$n" in loop*|ram*|fd*|sr*|zram*) continue ;; esac
  disks="$disks $n"
done
snap() { awk -v list="$disks" 'BEGIN { split(list, a, " "); for (i in a) want[a[i]] = 1 } ($3 in want) { print $3, $4, $6, $7, $8, $10, $11, $13 }' /proc/diskstats; }
echo "=== Per-disk activity over ${INTERVAL}s ==="
a=$(snap); sleep "$INTERVAL"; b=$(snap)
printf '%s\n---\n%s\n' "$a" "$b" | awk -v t="$INTERVAL" '
  $0 == "---" { s = 1; next }
  !s { r[$1]=$2; rs[$1]=$3; rt[$1]=$4; w[$1]=$5; ws[$1]=$6; wt[$1]=$7; io[$1]=$8; next }
  {
    if (!hdr) { printf "%-10s %8s %8s %10s %10s %9s %6s\n", "DISK", "READ/s", "WRITE/s", "READ MB/s", "WRITE MB/s", "AVG ms", "BUSY"; hdr = 1 }
    dr = $2 - r[$1]; dw = $5 - w[$1]; ops = dr + dw
    lat = ops > 0 ? (($4 - rt[$1]) + ($7 - wt[$1])) / ops : 0
    util = ($8 - io[$1]) / (t * 10); if (util > 100) util = 100
    printf "%-10s %8.1f %8.1f %10.2f %10.2f %9.1f %5.0f%%\n", $1, dr/t, dw/t, ($3-rs[$1])*512/1048576/t, ($6-ws[$1])*512/1048576/t, lat, util
    if (util > 80) busy = busy " " $1
    if (lat > 50 && ops > 10) slow = slow " " $1
  }
  END {
    if (busy != "") print "\nBusy disks (over 80%):" busy
    if (slow != "") print "Slow disks (over 50 ms per request):" slow
  }'
echo
if command -v iostat >/dev/null 2>&1; then
  echo "=== iostat (extended, ${INTERVAL}s sample) ==="
  iostat -dxy "$INTERVAL" 1 2>/dev/null | grep -v -E '^(loop|ram|zram)' || iostat -dx 2>/dev/null
  echo
fi
echo "=== Processes doing the most I/O ==="
if command -v iotop >/dev/null 2>&1; then
  iotop -b -o -n 2 -d 2 -qqq 2>/dev/null | tail -n 15
else
  iosnap() { for p in /proc/[0-9]*; do [ -r "$p/io" ] || continue; awk -v p="${p#/proc/}" '/^read_bytes/ {r=$2} /^write_bytes/ {w=$2} END {print p, r, w}' "$p/io" 2>/dev/null; done; }
  x=$(iosnap); sleep "$INTERVAL"; y=$(iosnap)
  printf '%s\n---\n%s\n' "$x" "$y" | awk -v t="$INTERVAL" '$0=="---" {s=1; next} !s {r[$1]=$2; w[$1]=$3; next} ($1 in r) { dr=$2-r[$1]; dw=$3-w[$1]; if (dr+dw > 0) printf "%.0f %.0f %s\n", dr+dw, dr, $1 }' |
    sort -rn | head -n 10 | while read -r tot rd pid; do
      printf '%9.2f MB/s total  %9.2f MB/s read  pid %-7s %s\n' "$(echo "$tot $INTERVAL" | awk '{print $1/1048576/$2}')" "$(echo "$rd $INTERVAL" | awk '{print $1/1048576/$2}')" "$pid" "$(cat "/proc/$pid/comm" 2>/dev/null)"
    done
  echo "(install iotop or sysstat for more detail)"
fi
exit 0
