# HostPilot task: live performance samples every 2 s until the server answers "stop"
#__ARGS__
#__INCLUDE:_server.sh__
url="$HP$A_url"

# network bytes: physical interfaces (VPN traffic would otherwise be counted twice); fall back to all but lo/veth
net_bytes() {
  local d n r=0 t=0 hr=0 ht=0 hw=0 x y
  for d in /sys/class/net/*; do
    n="${d##*/}"
    case "$n" in lo|veth*) continue ;; esac
    x="$(cat "$d/statistics/rx_bytes" 2>/dev/null || echo 0)"; y="$(cat "$d/statistics/tx_bytes" 2>/dev/null || echo 0)"
    r=$((r + x)); t=$((t + y))
    case "$n" in tun*|tap*|wg*|ppp*|tailscale*|zt*) continue ;; esac
    if [ -e "$d/device" ]; then hr=$((hr + x)); ht=$((ht + y)); hw=$((hw + 1)); fi
  done
  if [ "$hw" -gt 0 ]; then echo "$hr $ht"; else echo "$r $t"; fi
}

# one line per interface for the Network tab (raw counters; the server works out the rates):
# "if<TAB>name<TAB>up<TAB>speed bit/s<TAB>rxB<TAB>txB<TAB>rxPkt<TAB>txPkt<TAB>rxErr<TAB>txErr<TAB>rxDrop<TAB>txDrop<TAB>description"
# Docker veth pairs are left out (a busy host has dozens of them).
if_lines() {
  local d n st c up sp k v vals
  for d in /sys/class/net/*; do
    n="${d##*/}"
    case "$n" in lo|veth*) continue ;; esac
    st=""; read -r st 2>/dev/null < "$d/operstate"
    c=0; read -r c 2>/dev/null < "$d/carrier"
    up=0; { [ "$st" = up ] || { [ "$st" = unknown ] && [ "$c" = 1 ]; }; } && up=1
    sp=0; read -r sp 2>/dev/null < "$d/speed"; case "$sp" in ''|-*|*[!0-9]*) sp=0 ;; esac
    vals=""
    for k in rx_bytes tx_bytes rx_packets tx_packets rx_errors tx_errors rx_dropped tx_dropped; do
      v=-; read -r v 2>/dev/null < "$d/statistics/$k"; vals="$vals"$'\t'"${v:--}"
    done
    printf 'if\t%s\t%s\t%s%s\t\n' "$n" "$up" "$((sp * 1000000))" "$vals"
  done
}

# per logical CPU: "cpuN total idle"
core_stats() { awk '/^cpu[0-9]+ /{ printf "%s %.0f %.0f\n", $1, $2+$3+$4+$5+$6+$7+$8+$9, $5+$6 }' /proc/stat; }

# "<average MHz> <MHz cpu0>,<MHz cpu1>,…" for the online CPUs (same order as the load list); "- -" when unknown
cpu_freqs() {
  local id f list="" sum=0 n=0
  for id in $(awk '/^cpu[0-9]+ /{ print substr($1, 4) }' /proc/stat); do
    f=0
    read -r f 2>/dev/null < "/sys/devices/system/cpu/cpu$id/cpufreq/scaling_cur_freq" || f=0
    case "$f" in ''|*[!0-9]*) f=0 ;; esac
    f=$((f / 1000)); list="$list${list:+,}$f"
    if [ "$f" -gt 0 ]; then sum=$((sum + f)); n=$((n + 1)); fi
  done
  if [ "$n" -gt 0 ]; then echo "$((sum / n)) $list"; return; fi
  # no cpufreq (many VMs): /proc/cpuinfo reports MHz per CPU on x86
  awk -F: '/^cpu MHz/ { v = $2 + 0; l = l (c++ ? "," : "") sprintf("%.0f", v); s += v }
    END { if (c) printf "%.0f %s\n", s / c, l; else print "- -" }' /proc/cpuinfo
}

read -r _ u n s i w q sq st _ < /proc/stat
prev_total=$((u+n+s+i+w+q+sq+st)); prev_idle=$((i+w))
prev_cores="$(core_stats)"
read -r prev_rx prev_tx < <(net_bytes)
prev_ns=$(date +%s%N)
fails=0
end=$(( $(date +%s) + 3300 ))
while [ "$(date +%s)" -lt "$end" ] && [ "$fails" -lt 5 ]; do
  sleep 2
  read -r _ u n s i w q sq st _ < /proc/stat
  total=$((u+n+s+i+w+q+sq+st)); idle=$((i+w))
  dt=$((total-prev_total)); di=$((idle-prev_idle))
  prev_total=$total; prev_idle=$idle
  cpu=$(awk -v t="$dt" -v i="$di" 'BEGIN{ if (t>0) printf "%.1f", (1-i/t)*100; else print 0 }')
  cur_cores="$(core_stats)"
  cores=$(printf '%s\n--\n%s\n' "$prev_cores" "$cur_cores" | awk '$1=="--"{ cur=1; next }
    !cur { t[$1]=$2; i[$1]=$3; next }
    { dt=$2-t[$1]; di=$3-i[$1]; printf "%s%.0f", (n++ ? "," : ""), (dt>0 ? (1-di/dt)*100 : 0) }')
  prev_cores=$cur_cores
  [ -n "$cores" ] || cores="-"
  mem=$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{ if (t>0) printf "%.1f", (1-a/t)*100; else print 0 }' /proc/meminfo)
  disk=$(df -P -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null | awk 'NR>1 && $2>0 { p=$3/$2*100; if (p>m) m=p } END{ printf "%.1f", m+0 }')
  read -r rx tx < <(net_bytes)
  now_ns=$(date +%s%N)
  rates=$(awk -v r1="$prev_rx" -v r2="$rx" -v t1="$prev_tx" -v t2="$tx" -v a="$prev_ns" -v b="$now_ns" \
    'BEGIN{ s=(b-a)/1e9; if (s>0 && r2>=r1 && t2>=t1) printf "%.0f %.0f", (r2-r1)/s, (t2-t1)/s }')
  prev_rx=$rx; prev_tx=$tx; prev_ns=$now_ns
  [ -n "$rates" ] || rates="- -"
  freqs="$(cpu_freqs)"; [ -n "$freqs" ] || freqs="- -"
  body="$cpu $mem $disk $rates $cores $freqs
$(if_lines)"
  if r=$(curl -fsS -m 10 -X POST -H 'Content-Type: text/plain' --data-binary "$body" "$url" 2>/dev/null); then
    fails=0
    [ "$r" = "stop" ] && break
  else
    fails=$((fails+1))
  fi
done
echo "Live monitoring ended"
