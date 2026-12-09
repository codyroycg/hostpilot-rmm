# name: Container health and disk use
# category: Inventory
# description: For Docker and Podman: unhealthy, restarting and crashed containers, restart counts, Compose projects, image/volume/build-cache disk use and dangling images (report only)
# timeout: 180
found=0
for rt in docker podman; do
  command -v "$rt" >/dev/null 2>&1 || continue
  if ! $rt info >/dev/null 2>&1; then echo "=== $rt ==="; echo "$rt is installed but not running or not reachable."; echo; continue; fi
  found=1
  ver=$($rt version --format '{{.Server.Version}}' 2>/dev/null)
  [ -z "$ver" ] && ver=$($rt --version 2>/dev/null)
  echo "=== $rt $ver ==="
  total=$($rt ps -aq 2>/dev/null | wc -l); running=$($rt ps -q 2>/dev/null | wc -l)
  echo "Containers: $running running of $total"
  echo
  bad=$($rt ps -a --filter health=unhealthy --format '{{.Names}}\t{{.Status}}' 2>/dev/null)
  [ -n "$bad" ] && { echo "UNHEALTHY:"; printf '%s\n' "$bad" | sed 's/^/  /'; echo; }
  rs=$($rt ps -a --filter status=restarting --format '{{.Names}}\t{{.Status}}' 2>/dev/null)
  [ -n "$rs" ] && { echo "RESTARTING (crash loop?):"; printf '%s\n' "$rs" | sed 's/^/  /'; echo; }
  ex=$($rt ps -a --filter status=exited --format '{{.Names}}\t{{.Status}}' 2>/dev/null | grep -v 'Exited (0)')
  [ -n "$ex" ] && { echo "Stopped with an error:"; printf '%s\n' "$ex" | sed 's/^/  /'; echo; }
  ids=$($rt ps -aq 2>/dev/null)
  if [ -n "$ids" ]; then
    echo "Restart counts (non-zero):"
    # shellcheck disable=SC2086
    r=$($rt inspect --format '{{.Name}} {{.RestartCount}}' $ids 2>/dev/null | awk '$2 > 0 { sub(/^\//, "", $1); printf "  %-40s %s restart(s)\n", $1, $2 }')
    if [ -n "$r" ]; then printf '%s\n' "$r"; else echo "  none"; fi
    echo
    proj=$($rt ps -a --format '{{.Label "com.docker.compose.project"}}' 2>/dev/null | grep -v '^$' | sort | uniq -c)
    [ -n "$proj" ] && { echo "Compose projects (containers):"; printf '%s\n' "$proj" | sed 's/^ */  /'; echo; }
  fi
  echo "Disk use:"
  $rt system df 2>/dev/null | sed 's/^/  /'
  dang=$($rt images -f dangling=true -q 2>/dev/null | wc -l)
  echo
  echo "Dangling (untagged) images: $dang$( [ "$dang" -gt 0 ] && echo " - '$rt image prune' would remove them")"
  if [ "$rt" = docker ] && [ -d /var/lib/docker ]; then echo "Docker data directory: $(du -sh /var/lib/docker 2>/dev/null | cut -f1) in /var/lib/docker ($(df -h /var/lib/docker | awk 'NR==2 {print $5 " of " $2 " used"}'))"; fi
  echo
done
[ "$found" = 0 ] && echo "Neither Docker nor Podman is available on this machine."
exit 0
