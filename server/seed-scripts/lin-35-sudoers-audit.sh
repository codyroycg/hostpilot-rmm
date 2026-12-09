# name: Sudo rules audit
# category: Security
# description: Checks the sudoers configuration for syntax errors and risky rules (NOPASSWD, unrestricted ALL, !authenticate, bad file permissions), lists who can use sudo and any extra accounts with UID 0. Report only.
# timeout: 60
echo "=== Syntax check ==="
if command -v visudo >/dev/null 2>&1; then visudo -c 2>&1 | sed 's/^/  /'; else echo "  visudo not found (is sudo installed?)"; fi
echo
files="/etc/sudoers"
[ -d /etc/sudoers.d ] && for f in /etc/sudoers.d/*; do [ -f "$f" ] && files="$files $f"; done
echo "=== Active rules ==="
for f in $files; do
  [ -r "$f" ] || continue
  rules=$(grep -vE '^[[:space:]]*(#|$)' "$f" | grep -vE '^[[:space:]]*Defaults' )
  [ -z "$rules" ] && continue
  echo "  $f:"
  printf '%s\n' "$rules" | sed 's/^/    /'
done
echo
echo "=== Findings ==="
warn=0
for f in $files; do
  [ -e "$f" ] || continue
  perm=$(stat -c '%a %U' "$f" 2>/dev/null)
  case "$perm" in "440 root"|"400 root"|"640 root"|"600 root") ;; *) echo "  [WARN] $f has permissions/owner '$perm' (should be 440 root)"; warn=$((warn+1)) ;; esac
  case "$f" in /etc/sudoers.d/*~|/etc/sudoers.d/*.*) echo "  [INFO] $f contains a '.' or ends in '~', so sudo ignores it"; continue ;; esac
  while IFS= read -r line; do
    case "$line" in
      *'!authenticate'*) echo "  [WARN] $f: authentication disabled: $line"; warn=$((warn+1)) ;;
      *NOPASSWD*ALL*) echo "  [WARN] $f: password-less sudo for everything: $line"; warn=$((warn+1)) ;;
      *NOPASSWD*) echo "  [INFO] $f: password-less sudo for specific commands: $line" ;;
    esac
    if printf '%s\n' "$line" | grep -qE '^[^%#@][^ ]*[[:space:]]+ALL[[:space:]]*=[[:space:]]*(\(ALL(:ALL)?\)[[:space:]]*)?ALL' && ! printf '%s\n' "$line" | grep -qE '^root[[:space:]]'; then
      echo "  [INFO] $f: individual user with full sudo: $line"
    fi
  done <<EOF
$(grep -vE '^[[:space:]]*(#|$)' "$f" 2>/dev/null)
EOF
done
[ "$warn" -eq 0 ] && echo "  No risky rules found."
echo
echo "=== Members of sudo / wheel / admin groups ==="
for g in sudo wheel admin; do
  line=$(getent group "$g") || continue
  echo "  $g: $(printf '%s' "$line" | cut -d: -f4)"
done
echo
echo "=== Accounts with UID 0 ==="
awk -F: '$3 == 0 { print "  " $1 ($1 != "root" ? "   <- WARNING: extra root-equivalent account" : "") }' /etc/passwd
exit 0
