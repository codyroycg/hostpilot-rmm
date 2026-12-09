# name: DNS resolution test
# category: Network
# description: Resolves a name (default www.google.com; set TARGET) through the system resolver and directly against each configured DNS server and a public resolver (PUBLIC_DNS, default 1.1.1.1), with response times. Fails when the system cannot resolve the name.
# timeout: 120
TARGET="${TARGET:-www.google.com}"
PUBLIC_DNS="${PUBLIC_DNS:-1.1.1.1}"
echo "Name to resolve: $TARGET"
echo
echo "=== Resolver configuration ==="
if command -v resolvectl >/dev/null 2>&1 && resolvectl status >/dev/null 2>&1; then
  resolvectl dns 2>/dev/null | grep -v ': *$' | sed 's/^/  /'
  resolvectl domain 2>/dev/null | grep -v ': *$' | sed 's/^/  search /'
fi
grep -E '^(nameserver|search|domain|options)' /etc/resolv.conf 2>/dev/null | sed 's/^/  resolv.conf: /'
grep -E "^[^#]*[[:space:]]$TARGET([[:space:]]|\$)" /etc/hosts 2>/dev/null | sed 's/^/  \/etc\/hosts overrides it: /'
echo
echo "=== System resolver (what applications get) ==="
start=$(date +%s%N)
res=$(getent ahosts "$TARGET" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')
ms=$(( ($(date +%s%N) - start) / 1000000 ))
ok=1
if [ -n "$res" ]; then echo "  OK in ${ms} ms: $res"; else echo "  FAILED: $TARGET could not be resolved"; ok=0; fi
echo
servers=$(awk '/^nameserver/ {print $2}' /etc/resolv.conf 2>/dev/null)
if command -v resolvectl >/dev/null 2>&1; then
  up=$(resolvectl dns 2>/dev/null | sed 's/.*: *//' | tr ' ' '\n' | grep -v '^$')
  case "$servers" in 127.0.0.53*) servers="$servers $up" ;; esac
fi
echo "=== Each DNS server directly ==="
if command -v dig >/dev/null 2>&1; then
  for s in $(printf '%s\n' $servers "$PUBLIC_DNS" | awk '!seen[$0]++'); do
    out=$(dig +tries=1 +time=3 @"$s" "$TARGET" A 2>&1)
    status=$(printf '%s\n' "$out" | sed -nE 's/.*status: ([A-Z]+).*/\1/p' | head -n 1)
    qt=$(printf '%s\n' "$out" | sed -nE 's/.*Query time: ([0-9]+) msec.*/\1/p')
    ans=$(printf '%s\n' "$out" | awk '/^;; ANSWER SECTION/ {a=1; next} /^$/ {a=0} a && $4 == "A" {print $5}' | tr '\n' ' ')
    printf '  %-18s %-9s %6s  %s\n' "$s" "${status:-NO REPLY}" "${qt:+${qt} ms}" "$ans"
  done
elif command -v nslookup >/dev/null 2>&1; then
  for s in $(printf '%s\n' $servers "$PUBLIC_DNS" | awk '!seen[$0]++'); do
    if timeout 5 nslookup "$TARGET" "$s" >/dev/null 2>&1; then echo "  $s  OK"; else echo "  $s  FAILED"; fi
  done
else
  echo "  dig and nslookup are not installed (bind-utils / dnsutils), so servers cannot be tested one by one."
fi
echo
if [ "$ok" = 1 ]; then echo "Result: DNS works."; else echo "Result: DNS resolution FAILED."; exit 1; fi
exit 0
