# name: Listening services and exposure
# category: Network
# description: Every TCP/UDP port this machine listens on, the program, user and systemd unit behind it, and whether it is reachable from the network or only locally
# timeout: 60
if ! command -v ss >/dev/null 2>&1; then
  echo "ss (iproute2) is not installed; falling back to netstat."
  netstat -tulnp 2>/dev/null || echo "netstat is not installed either."
  exit 0
fi
printf '%-5s %-6s %-14s %-8s %-18s %-10s %s\n' PROTO PORT REACH PID PROGRAM USER UNIT
ss -tulnp 2>/dev/null | awk 'NR > 1 {
  proto = $1; local = $5; proc = (NF >= 7) ? $7 : ""
  port = local; sub(/.*:/, "", port)
  addr = local; sub(/:[^:]*$/, "", addr); gsub(/[\[\]]/, "", addr); sub(/%.*/, "", addr)
  if (addr ~ /^127\./ || addr == "::1") reach = "local only"
  else if (addr == "0.0.0.0" || addr == "*" || addr == "::") reach = "all networks"
  else reach = addr
  name = "-"; pid = "-"
  if (match(proc, /"[^"]+"/)) name = substr(proc, RSTART + 1, RLENGTH - 2)
  if (match(proc, /pid=[0-9]+/)) pid = substr(proc, RSTART + 4, RLENGTH - 4)
  print proto "|" port "|" reach "|" pid "|" name
}' | sort -t'|' -k1,1 -k2,2n -u | while IFS='|' read -r proto port reach pid name; do
  user="-"; unit="-"
  if [ "$pid" != "-" ] && [ -d "/proc/$pid" ]; then
    user=$(ps -o user= -p "$pid" 2>/dev/null)
    unit=$(sed -n 's|.*/\([^/]*\.service\).*|\1|p' "/proc/$pid/cgroup" 2>/dev/null | head -n 1)
    [ -z "$unit" ] && unit="-"
  fi
  printf '%-5s %-6s %-14s %-8s %-18s %-10s %s\n' "$proto" "$port" "$reach" "$pid" "$name" "$user" "$unit"
done
echo
open=$(ss -tln 2>/dev/null | awk 'NR > 1 { a = $4; sub(/:[^:]*$/, "", a); gsub(/[\[\]]/, "", a); if (a == "0.0.0.0" || a == "*" || a == "::") { p = $4; sub(/.*:/, "", p); print p } }' | sort -un | tr '\n' ' ')
echo "TCP ports open to the network: ${open:-none}"
echo "Check these against the firewall (Firewall status script) and close anything that does not need to be reachable."
exit 0
