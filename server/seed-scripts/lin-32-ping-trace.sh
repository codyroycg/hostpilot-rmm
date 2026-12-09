# name: Ping and trace route
# category: Network
# description: Pings a target (default 1.1.1.1; set TARGET and COUNT) and shows loss and response times, then traces the route with mtr, traceroute or tracepath, whichever is installed
# timeout: 240
TARGET="${TARGET:-1.1.1.1}"
COUNT="${COUNT:-10}"
case "$COUNT" in ''|*[!0-9]*) COUNT=10 ;; esac
echo "Target: $TARGET"
echo
echo "=== Ping ($COUNT packets) ==="
out=$(ping -c "$COUNT" -i 0.5 -W 2 "$TARGET" 2>&1); rc=$?
printf '%s\n' "$out" | grep -E 'bytes from' | head -n 5
[ "$COUNT" -gt 5 ] && printf '%s\n' "$out" | grep -qE 'bytes from' && echo "  ..."
printf '%s\n' "$out" | grep -E 'transmitted|rtt|round-trip|unknown|not known|failure|unreachable' | tail -n 3
echo
echo "=== Route ==="
if command -v mtr >/dev/null 2>&1; then
  mtr --report --report-cycles 5 -n "$TARGET" 2>&1
elif command -v traceroute >/dev/null 2>&1; then
  traceroute -n -w 2 -q 2 -m 30 "$TARGET" 2>&1
elif command -v tracepath >/dev/null 2>&1; then
  tracepath -n -m 30 "$TARGET" 2>&1
else
  echo "No trace tool installed (mtr, traceroute or tracepath)."
fi
echo
if [ "$rc" = 0 ]; then echo "Result: $TARGET is reachable."; else echo "Result: no replies from $TARGET (it may also simply block ping)."; fi
exit 0
