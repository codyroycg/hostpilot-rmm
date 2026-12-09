# name: Certificates expiring soon
# category: Security
# description: Finds certificate files used by local services (Let's Encrypt, nginx, Apache, HAProxy, Postfix, Dovecot, /etc/pki, /etc/ssl and EXTRA_PATHS) and lists them by days left, warning for those expired or expiring within 30 days (change with DAYS)
# timeout: 300
DAYS="${DAYS:-30}"
case "$DAYS" in ''|*[!0-9]*) DAYS=30 ;; esac
if ! command -v openssl >/dev/null 2>&1; then echo "openssl is not installed, so certificates cannot be read."; exit 0; fi
dirs="/etc/letsencrypt/live /etc/ssl /etc/pki/tls /etc/nginx /etc/apache2 /etc/httpd /etc/haproxy /etc/postfix /etc/dovecot /etc/cockpit/ws-certs.d /etc/webmin ${EXTRA_PATHS:-}"
now=$(date +%s)
tmp=$(mktemp)
for d in $dirs; do
  [ -d "$d" ] || continue
  find -L "$d" -maxdepth 5 -type f \( -name '*.pem' -o -name '*.crt' -o -name '*.cer' -o -name '*.cert' \) 2>/dev/null
done | grep -vE '^/etc/ssl/certs/|/ca-bundle|ca-certificates|/etc/pki/ca-trust/|/etc/pki/tls/certs/ca-bundle|/chain[0-9]*\.pem$|/fullchain[0-9]*\.pem$' |
while read -r f; do
  real=$(readlink -f "$f")
  grep -q 'BEGIN CERTIFICATE' "$real" 2>/dev/null || continue
  end=$(openssl x509 -in "$real" -noout -enddate 2>/dev/null | cut -d= -f2)
  [ -n "$end" ] || continue
  exp=$(date -d "$end" +%s 2>/dev/null) || continue
  subj=$(openssl x509 -in "$real" -noout -subject 2>/dev/null | sed -E 's/^subject= ?//; s/.*CN ?= ?([^,/]+).*/\1/')
  issuer=$(openssl x509 -in "$real" -noout -issuer 2>/dev/null | sed -E 's/.*CN ?= ?([^,/]+).*/\1/; s/^issuer= ?//')
  printf '%s\t%s\t%s\t%s\t%s\n' "$(( (exp - now) / 86400 ))" "$(date -d "$end" +%Y-%m-%d)" "$subj" "$issuer" "$f"
done | sort -t"$(printf '\t')" -k5,5 -u | sort -n > "$tmp"
total=$(wc -l < "$tmp")
if [ "$total" -eq 0 ]; then echo "No service certificates found in the usual places."; rm -f "$tmp"; exit 0; fi
echo "$total certificate file(s) found."
echo
printf '%-6s %-11s %-35s %-28s %s\n' DAYS EXPIRES SUBJECT ISSUER FILE
awk -F'\t' -v d="$DAYS" '{ flag = ($1 < 0) ? "  <- EXPIRED" : ($1 <= d ? "  <- expires soon" : ""); printf "%-6s %-11s %-35.35s %-28.28s %s%s\n", $1, $2, $3, $4, $5, flag }' "$tmp"
soon=$(awk -F'\t' -v d="$DAYS" '$1 <= d' "$tmp" | wc -l)
rm -f "$tmp"
echo
if [ "$soon" -gt 0 ]; then echo "WARNING: $soon certificate(s) expired or expire within $DAYS days."
  command -v certbot >/dev/null 2>&1 && echo "certbot is installed: check 'certbot renew --dry-run' and its timer (systemctl list-timers | grep certbot)."
else echo "None expire within $DAYS days."; fi
exit 0
