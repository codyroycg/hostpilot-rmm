# HostPilot task: installed-update history (apt / dnf / yum / zypper logs)
# Output: H<TAB>date (ISO)<TAB><TAB>result<TAB>what changed
#__ARGS__
if ls /var/log/apt/history.log* >/dev/null 2>&1; then
  for f in $(ls -1 /var/log/apt/history.log* 2>/dev/null | sort -V); do
    case "$f" in *.gz) zcat "$f" ;; *) cat "$f" ;; esac
  done | awk -F': ' '
    /^Start-Date:/ { d = $2; sub(/  /, "T", d); act = ""; n = 0; names = "" }
    /^(Install|Upgrade|Remove|Purge):/ {
      act = $1; m = split($2, parts, /\), /)
      for (i = 1; i <= m; i++) { p = parts[i]; sub(/:.*/, "", p); sub(/ .*/, "", p); names = names (n++ ? ", " : "") p }
    }
    /^End-Date:/ { if (n) { res = (act == "Remove" || act == "Purge") ? "uninstalled" : "installed"
      printf "H\t%s\t\t%s\t%s %d package(s): %s\n", d, res, act, n, substr(names, 1, 300) } }' | tail -n 300
elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
  pm=dnf; command -v dnf >/dev/null 2>&1 || pm=yum
  $pm history list 2>/dev/null | awk -F'|' 'NR > 2 && $1 ~ /[0-9]/ { gsub(/^ +| +$/, "", $3); gsub(/^ +| +$/, "", $2); gsub(/^ +| +$/, "", $4); gsub(/^ +| +$/, "", $5)
    printf "H\t%s\t\t%s\t%s (%s package(s))\n", $3, ($4 ~ /Erase|Removed/ ? "uninstalled" : "installed"), $2, $5 }' | head -n 300
elif [ -r /var/log/zypp/history ]; then
  awk -F'|' '$2 == "install" || $2 == "remove" { printf "H\t%s\t\t%s\t%s %s\n", $1, ($2 == "install" ? "installed" : "uninstalled"), $3, $4 }' /var/log/zypp/history | tail -n 300
else
  echo "No package history found on this system" >&2
fi
