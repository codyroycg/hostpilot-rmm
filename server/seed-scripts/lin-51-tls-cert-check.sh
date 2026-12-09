# name: Website TLS certificate check
# category: Network
# description: Connects to TARGET (default www.google.com) on PORT (default 443) and shows the certificate's subject, names, issuer, expiry and days left, whether it is trusted and the TLS version used. Fails when it is expired, untrusted or unreachable; warns within DAYS (30).
# timeout: 60
TARGET="${TARGET:-www.google.com}"
PORT="${PORT:-443}"
DAYS="${DAYS:-30}"
case "$DAYS" in ''|*[!0-9]*) DAYS=30 ;; esac
case "$PORT" in ''|*[!0-9]*) PORT=443 ;; esac
if ! command -v openssl >/dev/null 2>&1; then echo "openssl is not installed."; exit 1; fi
echo "Checking $TARGET:$PORT ..."
raw=$(timeout 15 openssl s_client -connect "$TARGET:$PORT" -servername "$TARGET" -showcerts </dev/null 2>&1)
cert=$(printf '%s\n' "$raw" | awk '/-----BEGIN CERTIFICATE-----/ {p=1} p {print} /-----END CERTIFICATE-----/ {exit}')
if [ -z "$cert" ]; then
  echo "Could not get a certificate. Connection output:"
  printf '%s\n' "$raw" | grep -iE 'error|refused|timeout|unknown|no route|connect:' | head -n 5
  exit 1
fi
x() { printf '%s\n' "$cert" | openssl x509 -noout "$@" 2>/dev/null; }
end=$(x -enddate | cut -d= -f2)
start=$(x -startdate | cut -d= -f2)
left=$(( ( $(date -d "$end" +%s) - $(date +%s) ) / 86400 ))
echo
echo "Subject:   $(x -subject | sed 's/^subject= *//')"
echo "Issuer:    $(x -issuer | sed 's/^issuer= *//')"
sans=$(x -ext subjectAltName 2>/dev/null | grep -v 'Subject Alternative Name' | sed 's/^ *//')
[ -z "$sans" ] && sans=$(x -text | grep -A1 'Subject Alternative Name' | tail -n 1 | sed 's/^ *//')
echo "Names:     $(printf '%s' "$sans" | cut -c1-300)"
echo "Valid:     $(date -d "$start" +%Y-%m-%d) to $(date -d "$end" +%Y-%m-%d)  ($left days left)"
echo "Key:       $(x -text | grep -m1 'Public-Key' | sed 's/^ *//')"
proto=$(printf '%s\n' "$raw" | sed -nE 's/^ *Protocol *: *(.*)/\1/p; s/^New, (TLSv[0-9.]+), Cipher is (.*)/\1 \2/p' | head -n 1)
cipher=$(printf '%s\n' "$raw" | sed -nE 's/^ *Cipher *: *(.*)/\1/p' | head -n 1)
echo "TLS:       ${proto}${cipher:+ / $cipher}"
verify=$(printf '%s\n' "$raw" | sed -nE 's/^ *Verify return code: (.*)/\1/p' | tail -n 1)
echo "Trust:     ${verify:-unknown}"
chain=$(printf '%s\n' "$raw" | grep -c 'BEGIN CERTIFICATE')
echo "Chain:     $chain certificate(s) sent by the server"
echo
rc=0
if [ "$left" -lt 0 ]; then echo "Result: EXPIRED $(( -left )) days ago."; rc=1
elif case "$verify" in 0\ *) false ;; *) true ;; esac; then echo "Result: NOT TRUSTED ($verify). Check the chain/intermediate certificates and the name."; rc=1
elif [ "$left" -le "$DAYS" ]; then echo "Result: WARNING, expires in $left days."
else echo "Result: OK."; fi
exit $rc
