# name: Package manager health (repair with APPLY)
# category: Maintenance
# description: Finds why updates fail: package manager locks and who holds them, half-installed or broken packages, broken dependencies, an unreadable RPM database and low space in /var. Only reports unless APPLY is set to yes, which runs the standard repairs (dpkg --configure -a and apt-get -f install, or rpm --rebuilddb and a cache clean).
# timeout: 1800
APPLY="${APPLY:-0}"
case "$APPLY" in 1|[Yy]*|[Tt][Rr][Uu][Ee]|[Oo][Nn]) APPLY=1 ;; *) APPLY=0 ;; esac
problems=0
echo "=== Disk space ==="
df -h /var /tmp 2>/dev/null | awk 'NR==1 || !seen[$1]++'
avail=$(df -Pk /var 2>/dev/null | awk 'NR==2 {print $4}')
[ -n "$avail" ] && [ "$avail" -lt 524288 ] && echo "WARNING: less than 512 MB free in /var; updates may fail. Try 'Free up disk space'." && problems=1
echo
busy=$(pgrep -a -f '(^|/)(apt|apt-get|aptitude|dpkg|unattended-upgr|dnf|yum|packagekitd|rpm)( |$)' 2>/dev/null | grep -v pgrep)
echo "=== Package manager processes running now ==="
if [ -n "$busy" ]; then printf '%s\n' "$busy" | cut -c1-160 | sed 's/^/  /'; else echo "  none"; fi
echo
if command -v dpkg >/dev/null 2>&1; then
  echo "=== Locks ==="
  locked=0
  for l in /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock; do
    [ -e "$l" ] || continue
    holder=""
    if command -v fuser >/dev/null 2>&1; then holder=$(fuser "$l" 2>/dev/null | tr -s ' ')
    elif command -v lsof >/dev/null 2>&1; then holder=$(lsof -t "$l" 2>/dev/null | tr '\n' ' '); fi
    if [ -n "$holder" ]; then echo "  $l held by PID(s)$holder: $(ps -o comm= -p $(echo $holder | awk '{print $1}') 2>/dev/null)"; problems=1; locked=1; fi
  done
  [ "$locked" = 0 ] && echo "  no locks held"
  [ "$locked" = 1 ] && [ -z "$busy" ] && echo "  (a lock is held but no package manager is running: the holder may be stuck)"
  echo
  echo "=== Package states ==="
  audit=$(dpkg --audit 2>/dev/null)
  odd=$(dpkg -l 2>/dev/null | awk 'NR > 5 && $1 !~ /^(ii|rc|hi|un|pn)$/ {print "  " $1 "  " $2 " " $3}')
  if [ -n "$audit$odd" ]; then problems=1; printf '%s\n' "$audit" | head -n 20; printf '%s\n' "$odd" | head -n 30; else echo "  all packages are fully installed"; fi
  echo
  echo "=== Dependencies (apt-get check) ==="
  apt-get check -q 2>&1 | tail -n 5 | sed 's/^/  /'
  apt-get check -q >/dev/null 2>&1 || problems=1
  echo
  if [ "$problems" = 0 ]; then echo "Result: no problems found."; exit 0; fi
  if [ "$APPLY" != 1 ]; then echo "Result: problems found. Set APPLY to yes to run the standard repairs."; exit 0; fi
  if [ -n "$busy" ]; then echo "Another package manager is running; not repairing now. Try again when it has finished."; exit 1; fi
  echo "=== Repairing ==="
  export DEBIAN_FRONTEND=noninteractive
  dpkg --configure -a 2>&1 | tail -n 20
  apt-get -y -q -f install 2>&1 | tail -n 20
  apt-get check -q >/dev/null 2>&1 && echo "Result: repaired." || { echo "Result: still broken; see the messages above."; exit 1; }
elif command -v rpm >/dev/null 2>&1; then
  pm=$(command -v dnf >/dev/null 2>&1 && echo dnf || echo yum)
  echo "=== RPM database ==="
  if rpm -qa >/dev/null 2>&1 && [ "$(rpm -qa 2>/dev/null | wc -l)" -gt 0 ]; then echo "  readable ($(rpm -qa | wc -l) packages)"; dbok=1; else echo "  ERROR: the RPM database cannot be read"; dbok=0; problems=1; fi
  [ -e /var/run/yum.pid ] && [ -z "$busy" ] && echo "  stale /var/run/yum.pid lock file" && problems=1
  echo
  echo "=== Dependency and duplicate check ($pm check) ==="
  out=$($pm check 2>&1 | grep -v '^Last metadata' | head -n 30)
  if [ -n "$out" ]; then printf '%s\n' "$out" | sed 's/^/  /'; problems=1; else echo "  no problems"; fi
  command -v yum-complete-transaction >/dev/null 2>&1 && ls /var/lib/yum/transaction-all* >/dev/null 2>&1 && echo "  unfinished yum transactions exist" && problems=1
  echo
  if [ "$problems" = 0 ]; then echo "Result: no problems found."; exit 0; fi
  if [ "$APPLY" != 1 ]; then echo "Result: problems found. Set APPLY to yes to run the standard repairs."; exit 0; fi
  if [ -n "$busy" ]; then echo "Another package manager is running; not repairing now."; exit 1; fi
  echo "=== Repairing ==="
  rm -f /var/run/yum.pid
  if [ "$dbok" = 0 ]; then
    cp -a /var/lib/rpm "/var/lib/rpm.backup-$(date +%Y%m%d%H%M%S)" 2>/dev/null && echo "  RPM database backed up"
    rpm --rebuilddb && echo "  RPM database rebuilt"
  fi
  command -v yum-complete-transaction >/dev/null 2>&1 && yum-complete-transaction -y --cleanup-only 2>&1 | tail -n 5
  $pm clean all 2>&1 | tail -n 2
  out=$($pm check 2>&1 | grep -v '^Last metadata' | head -n 10)
  if [ -n "$out" ]; then echo "Remaining problems (need a manual fix, e.g. '$pm distro-sync' or removing duplicates):"; printf '%s\n' "$out" | sed 's/^/  /'; exit 1; fi
  echo "Result: repaired."
else
  echo "Neither dpkg nor rpm found."
fi
exit 0
