# name: Rootkit and compromise indicators
# category: Security
# description: Report-only checks for common signs of compromise: hidden processes, programs running from deleted files or /tmp and /dev/shm, /etc/ld.so.preload, kernel taint, promiscuous interfaces, extra UID 0 accounts, suspicious cron entries, recently changed system binaries and SSH keys; runs rkhunter or chkrootkit if installed (RUN_SCANNERS=no to skip)
# timeout: 1200
RUN_SCANNERS="${RUN_SCANNERS:-yes}"
case "$RUN_SCANNERS" in 1|[Yy]*|[Tt][Rr][Uu][Ee]|[Oo][Nn]) RUN_SCANNERS=1 ;; *) RUN_SCANNERS=0 ;; esac
flags=0
ok() { printf '  [OK]     %s\n' "$1"; }
bad() { printf '  [REVIEW] %s\n' "$1"; flags=$((flags+1)); }
echo "=== Processes ==="
ps_pids=$(ps -e -o pid= | tr -d ' ' | sort -n)
hidden=""
for p in /proc/[0-9]*; do
  p=${p#/proc/}
  printf '%s\n' "$ps_pids" | grep -qx "$p" && continue
  [ -d "/proc/$p" ] || continue
  # re-check: a process may simply have started in between
  ps -p "$p" >/dev/null 2>&1 && continue
  grep -q '^Tgid:' "/proc/$p/status" 2>/dev/null && [ "$(awk '/^Tgid:/ {print $2}' "/proc/$p/status")" = "$p" ] && hidden="$hidden $p"
done
if [ -n "$hidden" ]; then bad "PIDs visible in /proc but hidden from ps:$hidden"; else ok "no processes hidden from ps"; fi
del=""; tmpx=""
for e in /proc/[0-9]*/exe; do
  t=$(readlink "$e" 2>/dev/null) || continue
  pid=${e#/proc/}; pid=${pid%/exe}
  case "$t" in *" (deleted)") del="$del$pid: $t
" ;; esac
  case "$t" in /tmp/*|/var/tmp/*|/dev/shm/*) tmpx="$tmpx$pid: $t
" ;; esac
done
if [ -n "$del" ]; then bad "programs running from a deleted file (normal right after an upgrade until restarted; memfd entries can be fileless malware):"; printf '%s' "$del" | head -n 10 | sed 's/^/             /'; else ok "no programs running from deleted files"; fi
if [ -n "$tmpx" ]; then bad "programs running from /tmp, /var/tmp or /dev/shm:"; printf '%s' "$tmpx" | head -n 10 | sed 's/^/             /'; else ok "nothing runs from /tmp, /var/tmp or /dev/shm"; fi
echo
echo "=== System ==="
if [ -s /etc/ld.so.preload ]; then bad "/etc/ld.so.preload is in use (a common rootkit trick): $(tr '\n' ' ' < /etc/ld.so.preload)"; else ok "/etc/ld.so.preload is empty or absent"; fi
t=$(cat /proc/sys/kernel/tainted 2>/dev/null || echo 0)
if [ "$t" != 0 ]; then
  why=""; [ $((t & 1)) -ne 0 ] && why="$why proprietary-module"; [ $((t & 4096)) -ne 0 ] && why="$why out-of-tree-module"; [ $((t & 8192)) -ne 0 ] && why="$why unsigned-module"
  bad "kernel is tainted ($t:${why:- other}); can be normal with NVIDIA/ZFS/VirtualBox modules. Modules: $(lsmod 2>/dev/null | awk 'NR > 1 {print $1}' | head -n 200 | tr '\n' ' ' | cut -c1-300)"
else ok "kernel is not tainted"; fi
pr=$(ip link 2>/dev/null | grep -i promisc | awk -F': ' '{print $2}' | grep -vE '^(veth|docker|br-|virbr|cni)' | tr '\n' ' ')
if [ -n "$pr" ]; then bad "interfaces in promiscuous mode (packet capture): $pr"; else ok "no interfaces in promiscuous mode"; fi
uid0=$(awk -F: '$3 == 0 && $1 != "root" {print $1}' /etc/passwd | tr '\n' ' ')
if [ -n "$uid0" ]; then bad "extra accounts with UID 0: $uid0"; else ok "root is the only UID 0 account"; fi
devf=$(find /dev -type f ! -path '/dev/shm/*' 2>/dev/null | head -n 10)
if [ -n "$devf" ]; then bad "regular files in /dev (rootkits hide files there): $(printf '%s' "$devf" | tr '\n' ' ')"; else ok "no regular files in /dev"; fi
suid=$(find /tmp /var/tmp /dev/shm -xdev -type f \( -perm -4000 -o -perm -2000 \) 2>/dev/null | head -n 10)
if [ -n "$suid" ]; then bad "set-uid files in temp folders: $(printf '%s' "$suid" | tr '\n' ' ')"; else ok "no set-uid files in temp folders"; fi
echo
echo "=== Persistence ==="
cronbad=$(cat /etc/crontab /etc/cron.d/* /var/spool/cron/crontabs/* /var/spool/cron/* 2>/dev/null | grep -vE '^[[:space:]]*#' | grep -E 'curl |wget |base64|/dev/tcp|nc -e|bash -i|python[0-9.]* -c|\| *(ba)?sh' | head -n 10)
if [ -n "$cronbad" ]; then bad "cron entries that download or decode and run code:"; printf '%s\n' "$cronbad" | cut -c1-200 | sed 's/^/             /'; else ok "no cron entries that download and run code"; fi
recent=$(find /bin /sbin /usr/bin /usr/sbin /usr/local/bin /usr/local/sbin -xdev -type f -mtime -7 2>/dev/null | head -n 20)
if [ -n "$recent" ]; then
  if [ -r /var/log/apt/history.log ] || [ -r /var/log/dnf.log ] || [ -r /var/log/yum.log ]; then note="(compare with recent package updates)"; else note=""; fi
  bad "system programs changed in the last 7 days $note: $(printf '%s' "$recent" | tr '\n' ' ' | cut -c1-600)"
else ok "no system programs changed in the last 7 days"; fi
keys=$(find /root /home -maxdepth 3 -name 'authorized_keys*' -mtime -7 2>/dev/null)
if [ -n "$keys" ]; then bad "SSH authorized_keys changed in the last 7 days: $(printf '%s' "$keys" | tr '\n' ' ')"; else ok "no SSH authorized_keys changed in the last 7 days"; fi
svc=$(find /etc/systemd/system /lib/systemd/system /usr/lib/systemd/system -name '*.service' -mtime -7 2>/dev/null | head -n 10)
if [ -n "$svc" ]; then bad "systemd services added/changed in the last 7 days: $(printf '%s' "$svc" | tr '\n' ' ')"; else ok "no systemd services changed in the last 7 days"; fi
if [ "$RUN_SCANNERS" = 1 ]; then
  if command -v rkhunter >/dev/null 2>&1; then
    echo; echo "=== rkhunter (warnings only) ==="
    rkhunter --check --sk --nocolors --rwo 2>&1 | head -n 60
  fi
  if command -v chkrootkit >/dev/null 2>&1; then
    echo; echo "=== chkrootkit (findings only) ==="
    chkrootkit -q 2>&1 | head -n 60
  fi
  command -v rkhunter >/dev/null 2>&1 || command -v chkrootkit >/dev/null 2>&1 || { echo; echo "(rkhunter / chkrootkit are not installed; install one for deeper checks)"; }
fi
echo
if [ "$flags" -gt 0 ]; then echo "Result: $flags item(s) to review. Most have innocent explanations, but each should be understood."; else echo "Result: no indicators found."; fi
exit 0
