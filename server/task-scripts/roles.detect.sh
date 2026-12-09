# HostPilot task: detect server roles from enabled systemd services
# Output: ROLE\t<role id>\t<service,service,...>
# Network roles (DNS, DHCP, mail, web, file sharing) only count when the service actually listens on a non-loopback
# address: many distributions enable postfix or a resolver for local use only, which isn't a server role.
#__ARGS__
if ! command -v systemctl >/dev/null 2>&1; then echo "Role detection needs systemd" >&2; exit 1; fi
enabled="$(systemctl list-unit-files --type=service --state=enabled --no-legend 2>/dev/null | awk '{ sub(/\.service$/, "", $1); print $1 }')"
# ports listened on from outside the machine ("-" when ss is missing: then don't filter)
ports="-"
if command -v ss >/dev/null 2>&1; then
  ports=" $(ss -Hlntu 2>/dev/null | awk '{ a = $5; p = a; sub(/.*:/, "", p); h = a; sub(/:[^:]*$/, "", h);
    if (h ~ /^(127\.|\[?::1\]?$|localhost)/) next; print p }' | sort -u | tr '\n' ' ') "
fi
listens() { # listens <port...>: true if any of them is open to the network
  [ "$ports" = "-" ] && return 0
  for p in "$@"; do case "$ports" in *" $p "*) return 0 ;; esac; done
  return 1
}
emit() { # emit <role> <candidate services...>: prints the ones that are enabled here
  role="$1"; shift; found=""
  for s in "$@"; do printf '%s\n' "$enabled" | grep -qx "$s" && found="${found:+$found,}$s"; done
  [ -n "$found" ] && printf 'ROLE\t%s\t%s\n' "$role" "$found"
  return 0
}
emit domain_controller samba-ad-dc
listens 53 && emit dns_server named bind9 pdns
listens 67 && emit dhcp_server isc-dhcp-server dhcpd kea-dhcp4-server
listens 445 139 2049 && emit file_server smbd nfs-server
emit kvm libvirtd
# containerd alone is installed by many packages; a container host runs Docker (or Podman's API service)
printf '%s\n' "$enabled" | grep -qx docker && emit docker docker containerd
emit mysql mysql mysqld mariadb
pg="$(printf '%s\n' "$enabled" | grep -E '^postgresql(@.*)?$' | head -n 5 | tr '\n' ' ')"
# shellcheck disable=SC2086
[ -n "$pg" ] && emit postgresql $pg
listens 25 465 587 143 993 110 995 && emit mail_server postfix exim4 exim dovecot
listens 80 443 8080 8443 && emit web_server nginx apache2 httpd caddy
echo "Role detection finished"
