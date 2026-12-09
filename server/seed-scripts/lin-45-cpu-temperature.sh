# name: CPU temperature and throttling
# category: Hardware
# description: CPU and other sensor temperatures (lm-sensors or /sys), current versus maximum CPU frequency, the frequency governor, and how often the CPU has been thermally throttled. Not available inside most virtual machines.
# timeout: 60
virt=$(systemd-detect-virt 2>/dev/null)
[ -n "$virt" ] && [ "$virt" != none ] && echo "Note: this is a virtual machine ($virt); the host's temperatures are usually not visible." && echo
echo "=== Temperatures ==="
shown=0
if command -v sensors >/dev/null 2>&1; then
  out=$(sensors 2>/dev/null | grep -E ':[[:space:]]+[+-][0-9]+(\.[0-9]+)?[^0-9 ]*C')
  if [ -n "$out" ]; then printf '%s\n' "$out"; shown=1; fi
fi
if [ "$shown" = 0 ]; then
  for h in /sys/class/hwmon/hwmon*; do
    [ -d "$h" ] || continue
    name=$(cat "$h/name" 2>/dev/null)
    for t in "$h"/temp*_input; do
      [ -r "$t" ] || continue
      v=$(cat "$t" 2>/dev/null); [ -n "$v" ] || continue
      label=$(cat "${t%_input}_label" 2>/dev/null || basename "${t%_input}")
      crit=$(cat "${t%_input}_crit" 2>/dev/null)
      printf '  %-14s %-16s %5.1f C%s\n' "$name" "$label" "$(echo "$v" | awk '{print $1/1000}')" "${crit:+  (critical $((crit / 1000)) C)}"
      shown=1
    done
  done
fi
if [ "$shown" = 0 ]; then
  for z in /sys/class/thermal/thermal_zone*; do
    [ -r "$z/temp" ] || continue
    printf '  %-24s %5.1f C\n' "$(cat "$z/type")" "$(awk '{print $1/1000}' "$z/temp")"; shown=1
  done
fi
[ "$shown" = 0 ] && echo "  No temperature sensors found. (Install lm-sensors and run sensors-detect on physical machines.)"
echo
echo "=== CPU frequency ==="
if [ -r /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq ]; then
  max=$(cat /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq 2>/dev/null)
  cat /sys/devices/system/cpu/cpu*/cpufreq/scaling_cur_freq 2>/dev/null | awk -v m="$max" '{ s += $1; n++; if ($1 < lo || lo == "") lo = $1; if ($1 > hi) hi = $1 }
    END { printf "  current: avg %.0f MHz (min %.0f, max %.0f) of %.0f MHz maximum\n", s/n/1000, lo/1000, hi/1000, m/1000 }'
  echo "  governor: $(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor 2>/dev/null)   driver: $(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_driver 2>/dev/null)"
else
  grep -m1 'cpu MHz' /proc/cpuinfo | sed 's/^/  /'
  echo "  (frequency scaling information not available)"
fi
echo
echo "=== Thermal throttling ==="
if [ -r /sys/devices/system/cpu/cpu0/thermal_throttle/core_throttle_count ]; then
  core=$(cat /sys/devices/system/cpu/cpu*/thermal_throttle/core_throttle_count 2>/dev/null | awk '{s += $1} END {print s+0}')
  pkg=$(cat /sys/devices/system/cpu/cpu*/thermal_throttle/package_throttle_count 2>/dev/null | awk '{s += $1} END {print s+0}')
  echo "  throttle events since boot: core $core, package $pkg"
  [ "$((core + pkg))" -gt 0 ] && echo "  The CPU has been slowed down because it ran too hot. Check fans, dust and thermal paste."
else
  echo "  counters not available (non-Intel CPU or no thermal_throttle driver)"
fi
k=$(journalctl -q -k --since "7 days ago" --no-pager 2>/dev/null | grep -ciE 'temperature above threshold|cpu clock throttled|critical temperature')
[ "${k:-0}" -gt 0 ] && echo "  Kernel reported overheating $k time(s) in the last 7 days."
exit 0
