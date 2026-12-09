# HostPilot task: live performance samples every 2 s until the server answers "stop" (macOS)
#__ARGS__
#__INCLUDE:_server.sh__
url="$HP$A_url"
total=$(sysctl -n hw.memsize)
net_bytes() { netstat -ibn 2>/dev/null | awk '$1 ~ /^en[0-9]+$/ && $3 ~ /^<Link/ { r += $7; t += $10 } END { printf "%.0f %.0f", r, t }'; }
# one line per interface for the Network tab (raw counters; the server works out the rates):
# "if<TAB>name<TAB>up<TAB>speed bit/s<TAB>rxB<TAB>txB<TAB>rxPkt<TAB>txPkt<TAB>rxErr<TAB>txErr<TAB>rxDrop<TAB>txDrop<TAB>description"
# Status and link speed come from ifconfig; counters from the <Link> rows of netstat (counted from the end,
# because interfaces without a MAC address have no Address column).
if_lines() {
  { ifconfig 2>/dev/null | awk '
      /^[a-z]/ { n = $1; sub(/:$/, "", n); up[n] = ($0 ~ /<UP[,>]/) ? 1 : 0; st[n] = ""; sp[n] = 0 }
      /^[ \t]+status:/ { st[n] = $2 }
      /^[ \t]+media:/ && match($0, /[0-9]+base/) { v = substr($0, RSTART, RLENGTH - 4) + 0; if (v > 0) sp[n] = v * 1000000 }
      END { for (n in up) print "S", n, (up[n] && (st[n] == "" || st[n] == "active") ? 1 : 0), sp[n] }'
    netstat -ibn 2>/dev/null | awk '$3 ~ /^<Link/ { print "C", $1, $(NF-4), $(NF-1), $(NF-6), $(NF-3), $(NF-5), $(NF-2) }'
  } | awk '
    $1 == "S" { up[$2] = $3; sp[$2] = $4; next }
    $1 == "C" && !($2 in seen) { seen[$2] = 1; c[$2] = $3 "\t" $4 "\t" $5 "\t" $6 "\t" $7 "\t" $8 "\t-\t-"; order[++k] = $2 }
    END { for (i = 1; i <= k; i++) { n = order[i]
      if (n ~ /^(lo|gif|stf|anpi|awdl|llw|ap)[0-9]*$/) continue
      printf "if\t%s\t%d\t%.0f\t%s\t\n", n, up[n] + 0, sp[n] + 0, c[n] } }'
}

read -r prev_rx prev_tx <<< "$(net_bytes)"; prev_t=$(date +%s)
fails=0; end=$(( $(date +%s) + 3300 ))
while [ "$(date +%s)" -lt "$end" ] && [ "$fails" -lt 5 ]; do
  # top samples CPU over ~1 s; together with the sleep this gives a sample about every 2 s
  cpu=$(top -l 2 -n 0 -s 1 2>/dev/null | awk '/^CPU usage/ { u = $3; s = $5 } END { gsub(/%/, "", u); gsub(/%/, "", s); printf "%.1f", u + s }')
  mem=$(vm_stat | awk -v total="$total" '/page size of/ { ps = $8 } /Pages active/ { a = $3 } /Pages wired down/ { w = $4 } /Pages occupied by compressor/ { c = $5 }
    END { gsub(/\./, "", a); gsub(/\./, "", w); gsub(/\./, "", c); printf "%.1f", (a + w + c) * ps / total * 100 }')
  disk=$(df -kP 2>/dev/null | awk 'NR > 1 && $1 ~ /^\/dev\/disk/ && $6 !~ /^\/System\/Volumes\/(VM|Preboot|Update|xarts|iSCPreboot|Hardware|Recovery)/ { p = $3 / $2 * 100; if (p > m) m = p } END { printf "%.1f", m + 0 }')
  read -r rx tx <<< "$(net_bytes)"; now=$(date +%s)
  rates=$(awk -v r1="$prev_rx" -v r2="$rx" -v t1="$prev_tx" -v t2="$tx" -v a="$prev_t" -v b="$now" 'BEGIN { s = b - a; if (s > 0 && r2 >= r1 && t2 >= t1) printf "%.0f %.0f", (r2 - r1) / s, (t2 - t1) / s }')
  prev_rx=$rx; prev_tx=$tx; prev_t=$now
  [ -n "$rates" ] || rates="- -"
  body="$cpu $mem $disk $rates
$(if_lines)"
  if r=$(curl -fsS -m 10 -X POST -H 'Content-Type: text/plain' --data-binary "$body" "$url" 2>/dev/null); then
    fails=0; [ "$r" = "stop" ] && break
  else fails=$((fails + 1)); fi
  sleep 1
done
echo "Live monitoring ended"
