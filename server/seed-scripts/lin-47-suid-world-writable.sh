# name: SUID and world-writable files audit
# category: Security
# description: On every local filesystem: set-uid/set-gid programs (flagging any not owned by a package), world-writable files, world-writable folders without the sticky bit, and files with no valid owner. Report only.
# timeout: 1200
mounts=$(findmnt -rn -o TARGET,FSTYPE 2>/dev/null | awk '$2 ~ /^(ext[234]|xfs|btrfs|zfs|f2fs|jfs|reiserfs)$/ {print $1}')
[ -z "$mounts" ] && mounts="/"
echo "Filesystems scanned: $(printf '%s' "$mounts" | tr '\n' ' ')"
echo
owner_pkg() {
  # with merged /usr, a package may have registered /bin/x while the file is found as /usr/bin/x (or the reverse)
  case "$1" in /usr/*) alt="${1#/usr}" ;; *) alt="/usr$1" ;; esac
  if command -v dpkg >/dev/null 2>&1; then dpkg -S "$1" >/dev/null 2>&1 || dpkg -S "$alt" >/dev/null 2>&1
  elif command -v rpm >/dev/null 2>&1; then rpm -qf "$1" >/dev/null 2>&1 || rpm -qf "$alt" >/dev/null 2>&1
  else return 0; fi
}
echo "=== Set-uid / set-gid programs ==="
for m in $mounts; do
  find "$m" -xdev -type f \( -perm -4000 -o -perm -2000 \) 2>/dev/null
done | sort -u | while read -r f; do
  mode=$(stat -c '%A %U:%G' "$f" 2>/dev/null)
  if owner_pkg "$f"; then printf '  %-24s %s\n' "$mode" "$f"
  else printf '  %-24s %s   <- NOT from any package\n' "$mode" "$f"; fi
done
echo "(Set-uid programs run with their owner's rights, usually root. Ones not from a package deserve a look.)"
echo
echo "=== World-writable files (first 40) ==="
ww=$(for m in $mounts; do find "$m" -xdev -type f -perm -0002 ! -path '/proc/*' ! -path '/sys/*' 2>/dev/null; done | head -n 40)
if [ -n "$ww" ]; then printf '%s\n' "$ww" | sed 's/^/  /'; else echo "  None."; fi
echo
echo "=== World-writable folders without the sticky bit (first 30) ==="
wd=$(for m in $mounts; do find "$m" -xdev -type d -perm -0002 ! -perm -1000 2>/dev/null; done | head -n 30)
if [ -n "$wd" ]; then printf '%s\n' "$wd" | sed 's/^/  /'; echo "  (anyone can delete or replace other users' files in these)"; else echo "  None."; fi
echo
echo "=== Files with no valid owner or group (first 30) ==="
no=$(for m in $mounts; do find "$m" -xdev \( -nouser -o -nogroup \) ! -path '/var/lib/docker/*' ! -path '/var/lib/containers/*' 2>/dev/null; done | head -n 30)
if [ -n "$no" ]; then printf '%s\n' "$no" | sed 's/^/  /'; echo "  (left behind by deleted accounts; a new account with the same ID would own them)"; else echo "  None."; fi
exit 0
