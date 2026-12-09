# name: Package sources and update history
# category: Patching
# description: Detects the package manager (apt, dnf, yum, zypper, pacman, apk), lists the configured repositories (flagging third-party ones), held/locked packages, when the package lists were last refreshed and the latest install/upgrade runs. Report only, no network access.
# timeout: 120
if command -v apt-get >/dev/null 2>&1; then
  echo "Package manager: apt ($(apt-get --version 2>/dev/null | head -n 1))"
  echo
  echo "=== Repositories ==="
  { grep -hE '^[[:space:]]*deb ' /etc/apt/sources.list /etc/apt/sources.list.d/*.list 2>/dev/null
    for f in /etc/apt/sources.list.d/*.sources; do
      [ -r "$f" ] || continue
      awk '/^Enabled: *no/ {off=1} /^URIs:/ {u=$2} /^Suites:/ {$1=""; s=$0} /^Components:/ {$1=""; c=$0} /^$/ { if (u && !off) print "deb " u s c; u=""; off=0 } END { if (u && !off) print "deb " u s c }' "$f"
    done; } | sed -E 's/\[[^]]*\] //' | sort -u | while read -r line; do
      case "$line" in *ubuntu.com*|*debian.org*|*canonical.com*|*debian.net*) echo "  $line" ;; *) echo "  $line   <- third-party" ;; esac
    done
  echo
  stamp=/var/lib/apt/periodic/update-success-stamp
  if [ -e "$stamp" ]; then echo "Package lists last refreshed: $(date -r "$stamp" '+%Y-%m-%d %H:%M')"
  else echo "Package lists last refreshed: $(ls -1t /var/lib/apt/lists/*_Release /var/lib/apt/lists/*_InRelease 2>/dev/null | head -n 1 | xargs -r date '+%Y-%m-%d %H:%M' -r)"; fi
  held=$(apt-mark showhold 2>/dev/null | tr '\n' ' ')
  echo "Held packages (not upgraded): ${held:-none}"
  echo
  echo "=== Recent apt runs ==="
  if [ -r /var/log/apt/history.log ]; then
    awk '/^Start-Date:/ {d=$2" "$3} /^Commandline:/ {$1=""; c=$0} /^(Install|Upgrade|Remove|Purge):/ {a=$1; n=gsub(/\), /, "&")+1} /^End-Date:/ { printf "  %s %-9s %4d pkg  %s\n", d, a, n, substr(c, 1, 80); a=""; n=0 }' /var/log/apt/history.log | tail -n 10
  else echo "  no history log"; fi
elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
  pm=$(command -v dnf >/dev/null 2>&1 && echo dnf || echo yum)
  echo "Package manager: $pm ($($pm --version 2>/dev/null | head -n 1))"
  echo
  echo "=== Enabled repositories ==="
  $pm -C -q repolist 2>/dev/null | sed 's/^/  /'
  echo
  echo "=== Repository files ==="
  for f in /etc/yum.repos.d/*.repo; do
    [ -r "$f" ] || continue
    awk -v f="${f##*/}" '/^\[/ {r=$0} /^(baseurl|mirrorlist|metalink)=/ {print "  " f " " r " " $0}' "$f" | grep -vE 'redhat\.com|rockylinux\.org|almalinux\.org|centos\.org|fedoraproject\.org|oracle\.com' | sed 's/$/   <- third-party/'
  done
  echo
  locks=$($pm versionlock list 2>/dev/null | grep -v '^Last metadata' | tr '\n' ' ')
  echo "Version-locked packages: ${locks:-none (or versionlock plugin not installed)}"
  cache=$(ls -1td /var/cache/dnf/* /var/cache/yum/*/* 2>/dev/null | head -n 1)
  [ -n "$cache" ] && echo "Metadata cache last changed: $(date -r "$cache" '+%Y-%m-%d %H:%M')"
  echo
  echo "=== Recent transactions ==="
  $pm history list 2>/dev/null | head -n 12 | sed 's/^/  /'
elif command -v zypper >/dev/null 2>&1; then
  echo "Package manager: zypper"; echo; zypper -q lr -u 2>/dev/null; echo; zypper -q locks 2>/dev/null
  echo; tail -n 20 /var/log/zypp/history 2>/dev/null | grep -v '^#' | cut -d'|' -f1-4
elif command -v pacman >/dev/null 2>&1; then
  echo "Package manager: pacman"; echo; grep -E '^\[|^Server|^Include' /etc/pacman.conf
  echo; grep -E 'upgraded|installed' /var/log/pacman.log 2>/dev/null | tail -n 10
elif command -v apk >/dev/null 2>&1; then
  echo "Package manager: apk"; echo; cat /etc/apk/repositories
else
  echo "No known package manager found."
fi
exit 0
