# name: Find large files
# category: Troubleshooting
# description: Lists the largest files (default 500 MB or bigger under /, top 30, staying on one filesystem) and deleted files still holding disk space because a process has them open. Change SEARCH_PATH, MIN_SIZE_MB and TOP. Report only.
# timeout: 900
SEARCH_PATH="${SEARCH_PATH:-/}"
MIN_SIZE_MB="${MIN_SIZE_MB:-500}"
TOP="${TOP:-30}"
case "$MIN_SIZE_MB" in ''|*[!0-9]*|0) MIN_SIZE_MB=500 ;; esac
case "$TOP" in ''|*[!0-9]*) TOP=30 ;; esac
if [ ! -d "$SEARCH_PATH" ]; then echo "Not a directory: $SEARCH_PATH"; exit 1; fi
echo "Files of ${MIN_SIZE_MB} MB or more under $SEARCH_PATH (this filesystem only):"
echo
find "$SEARCH_PATH" -xdev -type f -size +"$((MIN_SIZE_MB - 1))"M -printf '%s\t%TY-%Tm-%Td\t%p\n' 2>/dev/null |
  sort -rn | head -n "$TOP" | awk -F'\t' '{ printf "%8.2f GB  %s  %s\n", $1/1073741824, $2, $3 }'
echo
df -h "$SEARCH_PATH" | tail -n 1 | awk '{ print "Filesystem " $1 ": " $3 " used of " $2 " (" $5 "), " $4 " free" }'
echo
echo "=== Deleted files still using space (held open by a process) ==="
for fd in /proc/[0-9]*/fd/*; do
  t=$(readlink "$fd" 2>/dev/null) || continue
  case "$t" in *"(deleted)") ;; *) continue ;; esac
  sz=$(stat -L -c %s "$fd" 2>/dev/null) || continue
  [ "$sz" -ge 10485760 ] || continue
  pid=${fd#/proc/}; pid=${pid%%/*}
  printf '%s\t%s\t%s\t%s\n' "$sz" "$pid" "$(cat "/proc/$pid/comm" 2>/dev/null)" "$t"
done | sort -rn | head -n 15 | awk -F'\t' '{ printf "%8.2f GB  pid %-7s %-15s %s\n", $1/1073741824, $2, $3, $4 }'
echo "(Only files of 10 MB or more are listed. Restarting the process releases the space.)"
exit 0
