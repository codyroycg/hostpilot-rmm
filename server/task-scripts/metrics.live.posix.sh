# HostPilot task: live performance samples every 2 s until the server answers "stop" (pfSense / BusyBox, POSIX sh)
# Sends "cpu mem disk rx tx core0,core1,… MHz MHz0,MHz1,…" — traffic is the WAN (default route) interface.
#__ARGS__
#__INCLUDE:_server.sh__
url="$HP$A_url"
OS="$(uname -s)"
WT=""; case "$(wget --help 2>&1)" in *"-T "*|*"--timeout"*) WT=1 ;; esac   # optional in BusyBox builds
post() {
  if command -v curl >/dev/null 2>&1; then curl -fsS -m 10 -X POST -H 'Content-Type: text/plain' --data-binary "$1" "$url" 2>/dev/null
  else wget -q ${WT:+-T 10} -O - --header 'Content-Type: text/plain' --post-data "$1" "$url" 2>/dev/null; fi
}

# if_lines: one line per interface for the Network tab (raw counters; the server works out the rates):
# "if<TAB>name<TAB>up<TAB>speed bit/s<TAB>rxB<TAB>txB<TAB>rxPkt<TAB>txPkt<TAB>rxErr<TAB>txErr<TAB>rxDrop<TAB>txDrop<TAB>description"
if [ "$OS" = FreeBSD ]; then
  # status, speed and pfSense's interface name (WAN, LAN, …) from ifconfig; counters from netstat's <Link> rows,
  # counted from the end because interfaces without a MAC address have no Address column
  if_lines() {
    { ifconfig 2>/dev/null | awk '
        /^[a-z]/ { n = $1; sub(/:$/, "", n); up[n] = ($0 ~ /<UP[,>]/) ? 1 : 0; st[n] = ""; sp[n] = 0; ds[n] = "" }
        /^[ \t]+status:/ { st[n] = $2 }
        /^[ \t]+description:/ { d = $0; sub(/^[ \t]+description:[ \t]*/, "", d); gsub(/\t/, " ", d); ds[n] = d }
        /^[ \t]+media:/ && match($0, /[0-9]+base/) { v = substr($0, RSTART, RLENGTH - 4) + 0; if (v > 0) sp[n] = v * 1000000 }
        END { for (n in up) printf "S\t%s\t%d\t%.0f\t%s\n", n, (up[n] && (st[n] == "" || st[n] == "active") ? 1 : 0), sp[n], ds[n] }'
      netstat -ibn 2>/dev/null | awk '$3 ~ /^<Link/ { printf "C\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", $1, $(NF-4), $(NF-1), $(NF-7), $(NF-3), $(NF-6), $(NF-2), $(NF-5), "-" }'
    } | awk -F'\t' '
      $1 == "S" { up[$2] = $3; sp[$2] = $4; ds[$2] = $5; next }
      $1 == "C" && !($2 in seen) { seen[$2] = 1; c[$2] = $3 "\t" $4 "\t" $5 "\t" $6 "\t" $7 "\t" $8 "\t" $9 "\t" $10; order[++k] = $2 }
      END { for (i = 1; i <= k; i++) { n = order[i]
        if (n ~ /^(lo|enc|pflog|pfsync|gif|stf|ipfw)[0-9]*$/) continue
        printf "if\t%s\t%d\t%.0f\t%s\t%s\n", n, up[n] + 0, sp[n] + 0, c[n], ds[n] } }'
  }
else
  if_lines() {
    for d in /sys/class/net/*; do
      n="${d##*/}"
      case "$n" in lo|veth*|'*') continue ;; esac
      st=""; read -r st 2>/dev/null < "$d/operstate"
      c=0; read -r c 2>/dev/null < "$d/carrier"
      up=0; if [ "$st" = up ] || { [ "$st" = unknown ] && [ "$c" = 1 ]; }; then up=1; fi
      sp=0; read -r sp 2>/dev/null < "$d/speed"; case "$sp" in ''|-*|*[!0-9]*) sp=0 ;; esac
      vals=""
      for k in rx_bytes tx_bytes rx_packets tx_packets rx_errors tx_errors rx_dropped tx_dropped; do
        v=-; read -r v 2>/dev/null < "$d/statistics/$k"; vals="$vals$TAB${v:--}"
      done
      printf 'if\t%s\t%s\t%s000000%s\t\n' "$n" "$up" "$sp" "$vals"   # Mbit/s + 000000: no 32-bit overflow
    done
  }
fi
TAB="$(printf '\t')"

if [ "$OS" = FreeBSD ]; then
  stathz="$(sysctl -n kern.clockrate | sed -n 's/.*stathz = \([0-9]*\).*/\1/p')"; [ -n "$stathz" ] || stathz=127
  ncpu="$(sysctl -n hw.ncpu)"
  wan="$(route -n get default 2>/dev/null | awk '$1 == "interface:" { print $2 }')"
  # one line: "<cp_times…> | <rx> <tx>"
  sample() { printf '%s | %s\n' "$(sysctl -n kern.cp_times)" "$(netstat -ibn -I "$wan" 2>/dev/null | awk '$3 ~ /^<Link/ { print $(NF-4), $(NF-1); exit }')"; }
  mem() { sysctl -n hw.physmem hw.pagesize vm.stats.vm.v_free_count vm.stats.vm.v_inactive_count vm.stats.vm.v_cache_count 2>/dev/null |
    awk '{ v[NR] = $1 } END { printf "%.1f", (v[1] > 0 ? (1 - (v[3] + v[4] + v[5]) * v[2] / v[1]) * 100 : 0) }'; }
  disk() { { df -kP -t ufs 2>/dev/null | awk 'NR > 1 && $2 > 0 { print $3 / $2 * 100 }'; zpool list -Hp -o capacity 2>/dev/null; } | awk '{ v = $1 + 0; if (v > m) m = v } END { printf "%.1f", m + 0 }'; }
  freqs() { i=0; l=""; while [ "$i" -lt "$ncpu" ]; do f="$(sysctl -n dev.cpu.$i.freq 2>/dev/null)"; l="$l${l:+,}${f:-0}"; i=$((i + 1)); done
    echo "$l" | awk -F, '{ for (i = 1; i <= NF; i++) if ($i > 0) { s += $i; n++ } } END { if (n) printf "%.0f %s", s / n, $0; else print "- -" }'; }
else
  wan="$(awk 'NR > 1 && $2 == "00000000" { print $1; exit }' /proc/net/route 2>/dev/null)"
  sample() {
    rx=0; tx=0
    [ -n "$wan" ] && { rx="$(cat /sys/class/net/$wan/statistics/rx_bytes 2>/dev/null || echo 0)"; tx="$(cat /sys/class/net/$wan/statistics/tx_bytes 2>/dev/null || echo 0)"; }
    printf '%s | %s %s | %s\n' "$(grep '^cpu' /proc/stat | tr '\n' ' ')" "$rx" "$tx" "$(cut -d' ' -f1 /proc/uptime)"
  }
  mem() { awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2; h = 1 } /^(MemFree|Buffers|Cached):/ { f += $2 } END { if (!h) a = f; printf "%.1f", (t > 0 ? (1 - a / t) * 100 : 0) }' /proc/meminfo; }
  disk() { awk '$3 ~ /^(ext[234]|xfs|btrfs|jffs2|ubifs|f2fs|vfat|exfat)$/ || ($2 == "/" && $3 != "rootfs") { print $2 }' /proc/mounts | sort -u |
    while read -r m; do df -k "$m" 2>/dev/null | awk 'NR > 1 { l = l " " $0 } END { n = split(l, f, " "); if (n >= 5 && f[n-4] > 0) print f[n-3] / f[n-4] * 100 }'; done |
    awk '{ v = $1 + 0; if (v > m) m = v } END { printf "%.1f", m + 0 }'; }
  freqs() { l=""; for c in $(grep '^cpu[0-9]' /proc/stat | cut -d' ' -f1); do f=0; read -r f 2>/dev/null < "/sys/devices/system/cpu/$c/cpufreq/scaling_cur_freq" || f=0; l="$l${l:+,}$((f / 1000))"; done
    echo "$l" | awk -F, '{ for (i = 1; i <= NF; i++) if ($i > 0) { s += $i; n++ } } END { if (n) printf "%.0f %s", s / n, $0; else print "- -" }'; }
fi

# turns two samples into "cpu rx tx cores"
rates() {
  printf '%s\n%s\n' "$1" "$2" | awk -v os="$OS" -v hz="${stathz:-0}" -v ncpu="${ncpu:-1}" -F' [|] ' '
    NR == 1 { a = $1; an = $2; at = $3; next }
    { b = $1; bn = $2; bt = $3
      na = split(a, A, " "); nb = split(b, B, " "); split(an, AN, " "); split(bn, BN, " ")
      cores = ""; tt = 0; ti = 0
      if (os == "FreeBSD") {
        for (c = 0; c * 5 < nb; c++) { t = 0; for (j = 1; j <= 5; j++) t += B[c*5+j] - A[c*5+j]; id = B[c*5+5] - A[c*5+5]
          tt += t; ti += id; cores = cores (c ? "," : "") (t > 0 ? int(100 * (t - id) / t) : 0) }
        secs = (hz > 0 && ncpu > 0) ? tt / (hz * ncpu) : 2
      } else {
        # Linux: "cpu u n s i w q sq st …" lines flattened; each starts with a "cpu" word
        k = 0
        for (i = 1; i <= nb; i++) if (B[i] ~ /^cpu/) {
          t = 0; for (j = 1; j <= 8; j++) t += B[i+j] - A[i+j]; id = (B[i+4] - A[i+4]) + (B[i+5] - A[i+5])
          p = t > 0 ? int(100 * (t - id) / t) : 0
          if (B[i] == "cpu") { tt = t; ti = id } else cores = cores (k++ ? "," : "") p
        }
        secs = bt - at
      }
      cpu = tt > 0 ? 100 * (tt - ti) / tt : 0
      if (secs <= 0) secs = 2
      rx = BN[1] - AN[1]; tx = BN[2] - AN[2]
      printf "%.0f %s %s %s\n", cpu, (rx >= 0 ? sprintf("%.0f", rx / secs) : "-"), (tx >= 0 ? sprintf("%.0f", tx / secs) : "-"), (cores == "" ? "-" : cores) }'
}

prev="$(sample)"
fails=0
end=$(( $(date +%s) + 3300 ))
while [ "$(date +%s)" -lt "$end" ] && [ "$fails" -lt 5 ]; do
  sleep 2
  cur="$(sample)"
  set -- $(rates "$prev" "$cur")
  prev="$cur"
  m="$(mem)"; d="$(disk)"; f="$(freqs)"   # every field must be there, or the ones after it shift
  line="${1:-0} ${m:-0} ${d:-0} ${2:--} ${3:--} ${4:--} ${f:-- -}"
  line="$line
$(if_lines)"
  if r="$(post "$line")"; then fails=0; [ "$r" = stop ] && break; else fails=$((fails + 1)); fi
done
echo "Live monitoring ended"
