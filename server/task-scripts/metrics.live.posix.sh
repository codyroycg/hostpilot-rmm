# HostPilot task: live performance samples every 2 s until the server answers "stop" (pfSense / BusyBox, POSIX sh)
# Sends "cpu mem disk rx tx core0,core1,… MHz MHz0,MHz1,…" — traffic is the WAN (default route) interface.
#__ARGS__
#__INCLUDE:_server.sh__
url="$HP$A_url"
OS="$(uname -s)"
WT=""; case "$(wget --help 2>&1)" in *"-T "*|*"--timeout"*) WT=1 ;; esac   # optional in BusyBox builds
post() {
  if command -v curl >/dev/null 2>&1; then curl -fsS -m 10 -X POST -H 'Content-Type: text/plain' --data "$1" "$url" 2>/dev/null
  else wget -q ${WT:+-T 10} -O - --header 'Content-Type: text/plain' --post-data "$1" "$url" 2>/dev/null; fi
}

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
  if r="$(post "$line")"; then fails=0; [ "$r" = stop ] && break; else fails=$((fails + 1)); fi
done
echo "Live monitoring ended"
