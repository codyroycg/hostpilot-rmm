# name: SSH server settings audit
# category: Security
# description: Reads the effective OpenSSH server configuration (sshd -T) and rates the important settings PASS / WARN (root login, password login, empty passwords, weak ciphers/MACs/key exchange, X11, auth tries), and counts authorized keys per user. Report only, no keys are shown.
# timeout: 60
if ! command -v sshd >/dev/null 2>&1 && [ ! -x /usr/sbin/sshd ]; then echo "OpenSSH server (sshd) is not installed."; exit 0; fi
SSHD=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)
echo "Version: $(ssh -V 2>&1 | head -n 1)"
state=$(systemctl is-active ssh 2>/dev/null || systemctl is-active sshd 2>/dev/null)
echo "Service: ${state:-unknown}"
mkdir -p /run/sshd 2>/dev/null
cfg=$($SSHD -T -C user=root,host=localhost,addr=127.0.0.1 2>/dev/null || $SSHD -T 2>/dev/null)
if [ -z "$cfg" ]; then echo "Could not read the effective configuration ('sshd -T' failed):"; $SSHD -t 2>&1 | head -n 5; exit 1; fi
get() { printf '%s\n' "$cfg" | awk -v k="$1" '$1 == k { $1 = ""; sub(/^ /, ""); print; exit }'; }
pass=0; warn=0
rate() { if [ "$2" = ok ]; then printf '  PASS  %-28s %s\n' "$1" "$3"; pass=$((pass+1)); else printf '  WARN  %-28s %s\n' "$1" "$3"; warn=$((warn+1)); fi; }
echo "Port(s): $(printf '%s\n' "$cfg" | awk '$1 == "port" {print $2}' | tr '\n' ' ')  Listen: $(printf '%s\n' "$cfg" | awk '$1 == "listenaddress" {print $2}' | tr '\n' ' ')"
echo
echo "=== Settings ==="
v=$(get permitrootlogin)
case "$v" in no|prohibit-password|without-password|forced-commands-only) rate PermitRootLogin ok "$v" ;; *) rate PermitRootLogin bad "$v (root can log in with a password)" ;; esac
v=$(get passwordauthentication)
[ "$v" = no ] && rate PasswordAuthentication ok "$v" || rate PasswordAuthentication bad "$v (password guessing possible; keys only is safer)"
v=$(get permitemptypasswords)
[ "$v" = no ] && rate PermitEmptyPasswords ok "$v" || rate PermitEmptyPasswords bad "$v"
v=$(get kbdinteractiveauthentication); [ -z "$v" ] && v=$(get challengeresponseauthentication)
[ "$v" = no ] && rate KbdInteractiveAuth ok "$v" || rate KbdInteractiveAuth bad "${v:-?} (another way to log in with a password, unless used for MFA)"
v=$(get pubkeyauthentication)
[ "$v" = yes ] && rate PubkeyAuthentication ok "$v" || rate PubkeyAuthentication bad "$v"
v=$(get maxauthtries)
[ "${v:-6}" -le 4 ] 2>/dev/null && rate MaxAuthTries ok "$v" || rate MaxAuthTries bad "$v (4 or fewer recommended)"
v=$(get x11forwarding)
[ "$v" = no ] && rate X11Forwarding ok "$v" || rate X11Forwarding bad "$v"
v=$(get logingracetime)
[ "${v:-120}" -le 60 ] 2>/dev/null && rate LoginGraceTime ok "$v s" || rate LoginGraceTime bad "$v s (60 or less recommended)"
v=$(get ciphers)
printf '%s' "$v" | grep -qiE 'cbc|3des|arcfour|blowfish' && rate Ciphers bad "weak: $(printf '%s' "$v" | tr ',' '\n' | grep -iE 'cbc|3des|arcfour|blowfish' | tr '\n' ' ')" || rate Ciphers ok "no weak ciphers"
v=$(get macs)
printf '%s' "$v" | grep -qiE 'md5|sha1|-96' && rate MACs bad "weak: $(printf '%s' "$v" | tr ',' '\n' | grep -iE 'md5|sha1|-96' | tr '\n' ' ')" || rate MACs ok "no weak MACs"
v=$(get kexalgorithms)
printf '%s' "$v" | grep -qE 'group1-sha1|group14-sha1|group-exchange-sha1' && rate KexAlgorithms bad "weak: $(printf '%s' "$v" | tr ',' '\n' | grep -E 'sha1$' | tr '\n' ' ')" || rate KexAlgorithms ok "no SHA-1 key exchange"
au=$(get allowusers); ag=$(get allowgroups)
if [ -n "$au$ag" ]; then rate "AllowUsers/AllowGroups" ok "${au}${ag:+ groups: $ag}"; else printf '  INFO  %-28s %s\n' "AllowUsers/AllowGroups" "not set (any account with a shell may log in)"; fi
echo
echo "Result: $pass passed, $warn to review."
echo
echo "=== Authorized keys per user (count only) ==="
getent passwd | awk -F: '$7 !~ /(nologin|false)$/ { print $1 ":" $6 }' | while IFS=: read -r u h; do
  f="$h/.ssh/authorized_keys"
  n=0; [ -r "$f" ] && n=$(grep -cE '^[^#]*(ssh-|ecdsa-|sk-)' "$f" 2>/dev/null)
  [ -r "$h/.ssh/authorized_keys2" ] && n=$((n + $(grep -cE '^[^#]*(ssh-|ecdsa-|sk-)' "$h/.ssh/authorized_keys2" 2>/dev/null)))
  [ "$n" -gt 0 ] && printf '  %-20s %s key(s)%s\n' "$u" "$n" "$( [ -r "$f" ] && printf ', file changed %s' "$(date -r "$f" +%Y-%m-%d)")"
done
exit 0
