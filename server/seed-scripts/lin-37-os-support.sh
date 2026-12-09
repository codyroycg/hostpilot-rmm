# name: OS version and support status
# category: Patching
# description: Distribution, version and kernel, with the approximate end of (free) security support for Ubuntu, Debian and RHEL-family releases, and whether automatic security updates are enabled. Dates are built in and approximate; check the vendor for exact ones.
# timeout: 60
if [ ! -r /etc/os-release ]; then echo "Cannot read /etc/os-release."; exit 0; fi
. /etc/os-release
echo "Distribution: ${PRETTY_NAME:-$NAME $VERSION}"
echo "Kernel:       $(uname -r) ($(uname -m))"
echo
major=${VERSION_ID%%.*}
eol=""; note=""
case "$ID" in
  ubuntu)
    yy=${VERSION_ID%%.*}; mm=${VERSION_ID#*.}
    if [ "$mm" = "04" ] && [ $((yy % 2)) -eq 0 ]; then
      eol="20$((yy + 5))-05-31"; note="LTS: 5 years standard support (Ubuntu Pro extends it to 10-12 years)"
    else
      m=$((10#$mm + 9)); y=$((2000 + yy)); [ "$m" -gt 12 ] && m=$((m - 12)) && y=$((y + 1))
      eol=$(printf '%d-%02d-28' "$y" "$m"); note="interim release: only 9 months of support"
    fi ;;
  debian)
    case "$major" in
      8) eol=2020-06-30 ;; 9) eol=2022-06-30 ;; 10) eol=2024-06-30 ;; 11) eol=2026-08-31 ;; 12) eol=2028-06-30 ;; 13) eol=2030-06-30 ;;
    esac
    note="including Debian LTS" ;;
  rhel|rocky|almalinux|ol|centos)
    if [ "$ID" = centos ] && printf '%s' "$NAME" | grep -qi stream; then
      case "$major" in 8) eol=2024-05-31 ;; 9) eol=2027-05-31 ;; 10) eol=2030-01-01 ;; esac; note="CentOS Stream"
    elif [ "$ID" = centos ]; then
      case "$major" in 7) eol=2024-06-30 ;; 8) eol=2021-12-31 ;; esac; note="CentOS Linux (discontinued)"
    else
      case "$major" in 6) eol=2020-11-30 ;; 7) eol=2024-06-30 ;; 8) eol=2029-05-31 ;; 9) eol=2032-05-31 ;; 10) eol=2035-05-31 ;; esac
      note="end of maintenance support (paid extended support may exist)"
    fi ;;
  fedora) note="Fedora releases are supported for about 13 months" ;;
  *) note="no built-in support dates for '$ID'" ;;
esac
if [ -n "$eol" ]; then
  left=$(( ( $(date -d "$eol" +%s) - $(date +%s) ) / 86400 ))
  echo "Support ends: about $eol ($note)"
  if [ "$left" -lt 0 ]; then echo "STATUS: OUT OF SUPPORT for $(( -left )) days. It no longer gets security updates; plan an upgrade."
  elif [ "$left" -lt 180 ]; then echo "STATUS: support ends in $left days. Plan an upgrade soon."
  else echo "STATUS: supported ($left days left)."; fi
else
  echo "Support ends: unknown ($note)"
fi
echo
echo "=== Automatic updates ==="
if [ -f /etc/apt/apt.conf.d/20auto-upgrades ]; then
  if grep -qE 'Unattended-Upgrade "1"' /etc/apt/apt.conf.d/20auto-upgrades; then echo "unattended-upgrades: enabled"; else echo "unattended-upgrades: configured but not enabled"; fi
elif command -v apt-get >/dev/null 2>&1; then echo "unattended-upgrades: not configured"
fi
if command -v dnf >/dev/null 2>&1; then
  t=$(systemctl list-unit-files 'dnf-automatic*.timer' --no-legend 2>/dev/null | awk '{print $1 " (" $2 ")"}' | tr '\n' ' ')
  echo "dnf-automatic: ${t:-not installed}"
fi
echo
echo "=== Last package activity ==="
if [ -r /var/log/apt/history.log ]; then grep '^Start-Date' /var/log/apt/history.log | tail -n 1 | sed 's/Start-Date:/Last apt run:/'
elif command -v rpm >/dev/null 2>&1; then echo "Last package installed: $(rpm -qa --last 2>/dev/null | head -n 1)"; fi
exit 0
