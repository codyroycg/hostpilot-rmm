# name: Mounted filesystems and read-only check
# category: Troubleshooting
# description: Real (disk and network) filesystems with their usage and mount options, warns about any that went read-only (usually after disk errors), fstab entries that are not mounted, unresponsive network mounts and recent filesystem errors in the kernel log
# timeout: 120
pseudo='^(proc|sysfs|devtmpfs|devpts|tmpfs|securityfs|cgroup2?|pstore|bpf|debugfs|tracefs|configfs|fusectl|mqueue|hugetlbfs|autofs|binfmt_misc|efivarfs|nsfs|ramfs|rpc_pipefs|squashfs|overlay|fuse\.(gvfsd-fuse|portal|lxcfs|snapfuse)|selinuxfs|nfsd|tracefs)$'
echo "=== Filesystems ==="
printf '%-28s %-9s %-7s %-6s %s\n' MOUNTPOINT TYPE SIZE USE% "SOURCE / OPTIONS"
ro=""
while read -r tgt src fs opts; do
  printf '%s' "$fs" | grep -qE "$pseudo" && continue
  case "$tgt" in /snap/*|/var/lib/docker/*|/run/*) continue ;; esac
  use=$(df -hP "$tgt" 2>/dev/null | awk 'NR==2 {print $2, $5}')
  printf '%-28s %-9s %-7s %-6s %s\n' "$tgt" "$fs" "${use% *}" "${use#* }" "$src  $(printf '%s' "$opts" | cut -c1-70)"
  case ",$opts," in *,ro,*) ro="$ro $tgt" ;; esac
done <<EOF
$(findmnt -rn -o TARGET,SOURCE,FSTYPE,OPTIONS 2>/dev/null || awk '{print $2, $1, $3, $4}' /proc/mounts)
EOF
echo
if [ -n "$ro" ]; then echo "WARNING: mounted READ-ONLY:$ro"; echo "If that is not intended, the kernel probably remounted it after errors: check the messages below and the disk's health."; else echo "No real filesystem is mounted read-only."; fi
echo
echo "=== fstab entries not mounted ==="
miss=0
while read -r dev mp fs opts _; do
  case "$dev" in ''|\#*) continue ;; esac
  case "$mp" in none|swap) continue ;; esac
  case "$fs" in swap) continue ;; esac
  case ",$opts," in *,noauto,*) continue ;; esac
  if ! findmnt -rn "$mp" >/dev/null 2>&1 && ! grep -qs " $mp " /proc/mounts; then echo "  $mp ($dev, $fs)"; miss=1; fi
done < /etc/fstab
[ "$miss" = 0 ] && echo "  None."
echo
echo "=== Network mounts responding ==="
net=$(awk '$3 ~ /^(nfs|nfs4|cifs|smb3|smbfs|fuse\.sshfs|glusterfs|ceph)$/ {print $2}' /proc/mounts)
if [ -z "$net" ]; then echo "  No network mounts."; else
  for m in $net; do
    if timeout 5 stat -t "$m" >/dev/null 2>&1; then echo "  $m: OK"; else echo "  $m: NOT RESPONDING (hung or disconnected)"; fi
  done
fi
echo
echo "=== Filesystem errors in the kernel log (last 7 days) ==="
if command -v journalctl >/dev/null 2>&1; then
  e=$(journalctl -q -k --since "7 days ago" --no-pager 2>/dev/null | grep -iE 'remount.*read-only|EXT4-fs error|XFS.*(error|corrupt|shutdown)|BTRFS (error|critical)|I/O error|Buffer I/O' | tail -n 15)
else e=$(dmesg 2>/dev/null | grep -iE 'remount.*read-only|EXT4-fs error|XFS.*(error|corrupt)|BTRFS error|I/O error' | tail -n 15); fi
if [ -n "$e" ]; then printf '%s\n' "$e" | cut -c1-200; else echo "  None."; fi
exit 0
