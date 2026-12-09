# name: Old kernels (remove with APPLY)
# category: Maintenance
# description: Lists installed kernels, the one running, /boot usage and which old kernels could be removed (keeps the running kernel and the newest KEEP=2). Nothing is removed unless APPLY is set to yes.
# timeout: 900
APPLY="${APPLY:-0}"
case "$APPLY" in 1|[Yy]*|[Tt][Rr][Uu][Ee]|[Oo][Nn]) APPLY=1 ;; *) APPLY=0 ;; esac
KEEP="${KEEP:-2}"
case "$KEEP" in ''|*[!0-9]*) KEEP=2 ;; esac
[ "$KEEP" -lt 1 ] && KEEP=1
running=$(uname -r)
echo "Running kernel: $running"
if mountpoint -q /boot 2>/dev/null; then df -h /boot | tail -n 1 | awk '{ print "/boot: " $3 " used of " $2 " (" $5 ")" }'; fi
echo
if command -v dpkg-query >/dev/null 2>&1; then
  installed=$(dpkg-query -W -f='${Package} ${db:Status-Abbrev}\n' 'linux-image-[0-9]*' 2>/dev/null | awk '$2 ~ /^ii/ { sub(/^linux-image-/, "", $1); print $1 }' | sort -V)
  echo "=== Installed kernels ==="
  printf '%s\n' "$installed" | sed 's/^/  /'
  newest=$(printf '%s\n' "$installed" | tail -n "$KEEP")
  remove=""
  for v in $installed; do
    [ "$v" = "$running" ] && continue
    printf '%s\n' "$newest" | grep -qxF "$v" && continue
    remove="$remove $v"
  done
  echo
  if [ -z "$remove" ]; then echo "Nothing to remove (keeping the running kernel and the newest $KEEP)."; exit 0; fi
  echo "Can be removed:$remove"
  if [ "$APPLY" != 1 ]; then echo; echo "Report only. Set APPLY to yes to remove them."; exit 0; fi
  pkgs=""
  for v in $remove; do
    for p in linux-image-$v linux-image-unsigned-$v linux-headers-$v linux-modules-$v linux-modules-extra-$v; do
      dpkg-query -W -f='${db:Status-Abbrev}' "$p" 2>/dev/null | grep -q '^ii' && pkgs="$pkgs $p"
    done
  done
  echo; echo "Removing:$pkgs"
  export DEBIAN_FRONTEND=noninteractive
  # shellcheck disable=SC2086
  apt-get -y -q purge $pkgs || exit 1
elif command -v rpm >/dev/null 2>&1; then
  echo "=== Installed kernels ==="
  rpm -q kernel kernel-core 2>/dev/null | grep -v 'not installed' | sort -V | sed 's/^/  /'
  limit=$(grep -h '^installonly_limit' /etc/dnf/dnf.conf /etc/yum.conf 2>/dev/null | head -n 1 | cut -d= -f2 | tr -d ' ')
  echo
  echo "installonly_limit (kernels kept automatically): ${limit:-default}"
  count=$(rpm -q kernel-core 2>/dev/null | grep -vc 'not installed')
  [ "$count" -eq 0 ] && count=$(rpm -q kernel 2>/dev/null | grep -vc 'not installed')
  if [ "$count" -le "$KEEP" ]; then echo "Only $count kernel(s) installed; nothing to remove."; exit 0; fi
  echo "$count kernels installed; $((count - KEEP)) could be removed."
  if [ "$APPLY" != 1 ]; then echo; echo "Report only. Set APPLY to yes to remove them."; exit 0; fi
  if command -v dnf >/dev/null 2>&1; then
    dnf -y remove --oldinstallonly --setopt "installonly_limit=$KEEP" kernel || exit 1
  elif command -v package-cleanup >/dev/null 2>&1; then
    package-cleanup -y --oldkernels --count="$KEEP" || exit 1
  else
    echo "Neither dnf nor package-cleanup (yum-utils) is available."; exit 1
  fi
else
  echo "Unsupported package manager (only Debian/Ubuntu and RHEL-family are handled)."
  exit 0
fi
echo
echo "Done. Running kernel $running was kept."
if mountpoint -q /boot 2>/dev/null; then df -h /boot | tail -n 1 | awk '{ print "/boot now: " $3 " used of " $2 " (" $5 ")" }'; fi
exit 0
