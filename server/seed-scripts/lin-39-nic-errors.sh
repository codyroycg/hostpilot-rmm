# name: Network interface errors
# category: Network
# description: Link state, speed, duplex and MTU of each network interface, total and new (over 10 seconds) receive/transmit errors and drops, link flaps, bonding status and kernel link-down messages. Points to cabling, duplex or driver problems.
# timeout: 120
INTERVAL="${INTERVAL:-10}"
case "$INTERVAL" in ''|*[!0-9]*) INTERVAL=10 ;; esac
ifaces=""
for d in /sys/class/net/*; do
  n=${d##*/}
  case "$n" in lo|veth*|docker*|br-*|virbr*|cni*|flannel*|cali*) continue ;; esac
  ifaces="$ifaces $n"
done
st() { cat "/sys/class/net/$1/statistics/$2" 2>/dev/null || echo 0; }
echo "=== Interfaces ==="
printf '%-14s %-6s %-10s %-7s %-6s %-8s %s\n' IFACE STATE SPEED DUPLEX MTU FLAPS MAC
for i in $ifaces; do
  s=$(cat "/sys/class/net/$i/speed" 2>/dev/null); [ -z "$s" ] || [ "$s" -lt 0 ] 2>/dev/null && s="-"
  [ "$s" != "-" ] && s="${s}Mb/s"
  printf '%-14s %-6s %-10s %-7s %-6s %-8s %s\n' "$i" "$(cat "/sys/class/net/$i/operstate" 2>/dev/null)" "$s" "$(cat "/sys/class/net/$i/duplex" 2>/dev/null || echo -)" \
    "$(cat "/sys/class/net/$i/mtu" 2>/dev/null)" "$(cat "/sys/class/net/$i/carrier_changes" 2>/dev/null || echo -)" "$(cat "/sys/class/net/$i/address" 2>/dev/null)"
done
echo
keys="rx_errors tx_errors rx_dropped tx_dropped rx_crc_errors rx_frame_errors rx_fifo_errors tx_carrier_errors collisions"
before=""
for i in $ifaces; do for k in $keys; do before="$before $i.$k=$(st "$i" "$k")"; done; done
sleep "$INTERVAL"
echo "=== Error counters (total since boot, and new in the last ${INTERVAL}s) ==="
problems=0
for i in $ifaces; do
  line=""
  for k in $keys; do
    now=$(st "$i" "$k")
    old=$(printf '%s\n' $before | sed -n "s/^$i\.$k=//p")
    [ "$now" -gt 0 ] 2>/dev/null || continue
    delta=$((now - ${old:-0}))
    line="$line $k=$now"; [ "$delta" -gt 0 ] && line="$line(+$delta)" && problems=1
  done
  rx=$(st "$i" rx_packets)
  if [ -n "$line" ]; then echo "  $i:$line  (of $rx packets received)"; else echo "  $i: no errors or drops"; fi
done
[ "$problems" = 1 ] && echo && echo "Counters marked (+N) are still increasing: an active problem."
if command -v ethtool >/dev/null 2>&1; then
  echo
  echo "=== Driver counters with non-zero errors (ethtool -S) ==="
  for i in $ifaces; do
    e=$(ethtool -S "$i" 2>/dev/null | grep -iE 'err|drop|miss|crc|fifo|timeout' | awk -F: '$2+0 > 0' | head -n 12)
    [ -n "$e" ] && { echo "  $i:"; printf '%s\n' "$e" | sed 's/^ */    /'; }
  done
fi
for b in /proc/net/bonding/*; do
  [ -r "$b" ] || continue
  echo; echo "=== Bond ${b##*/} ==="
  grep -E 'Bonding Mode|Slave Interface|MII Status|Link Failure Count|Currently Active' "$b" | sed 's/^/  /'
done
echo
echo "=== Link down/up messages (kernel, last 7 days) ==="
if command -v journalctl >/dev/null 2>&1; then
  m=$(journalctl -q -k --since "7 days ago" --no-pager 2>/dev/null | grep -iE 'link is down|link down|link is up|nic link' | tail -n 10)
else m=$(dmesg 2>/dev/null | grep -iE 'link is down|link down|link is up' | tail -n 10); fi
if [ -n "$m" ]; then printf '%s\n' "$m"; else echo "None."; fi
exit 0
