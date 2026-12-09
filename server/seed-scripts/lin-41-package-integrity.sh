# name: Package file integrity check
# category: Security
# description: Verifies installed package files against the package database (dpkg --verify / debsums on Debian/Ubuntu, rpm -Va on RHEL) and lists changed or missing program files separately from changed config files. Report only; can take several minutes.
# timeout: 1800
if command -v dpkg >/dev/null 2>&1; then
  if command -v debsums >/dev/null 2>&1; then
    echo "Using debsums..."
    prog=$(debsums -c 2>&1 | sed -E 's/^debsums: missing file (.*) \(from (.*) package\)/MISSING \1 (\2)/' | grep -v '^debsums: ')
    conf=$(debsums -ce 2>/dev/null)
  else
    echo "Using dpkg --verify (install debsums for more detail)..."
    out=$(dpkg --verify 2>/dev/null)
    conf=$(printf '%s\n' "$out" | awk '$2 == "c" {print $3}')
    prog=$(printf '%s\n' "$out" | awk '$2 != "c" && NF >= 2 { print ($1 == "missing" ? "MISSING " : $1 "  ") $NF }')
  fi
elif command -v rpm >/dev/null 2>&1; then
  echo "Using rpm -Va (this takes a while)..."
  out=$(rpm -Va --nomtime 2>/dev/null)
  conf=$(printf '%s\n' "$out" | awk '$2 == "c" {print $3}')
  prog=$(printf '%s\n' "$out" | awk '$2 != "c" && $2 != "d" && $2 != "g" && $2 != "l" && $2 != "r" {
    if ($1 == "missing") print "MISSING " $NF; else if (substr($1, 3, 1) == "5" || substr($1, 1, 1) == "S") print $1 "  " $NF }')
else
  echo "Neither dpkg nor rpm found; cannot verify packages."
  exit 0
fi
nconf=$(printf '%s\n' "$conf" | grep -c .)
nprog=$(printf '%s\n' "$prog" | grep -c .)
echo
echo "=== Changed or missing program/library files: $nprog ==="
if [ "$nprog" -gt 0 ]; then
  printf '%s\n' "$prog" | grep . | head -n 60
  [ "$nprog" -gt 60 ] && echo "... and $((nprog - 60)) more"
  echo
  echo "Changed binaries in /bin, /sbin, /usr/bin, /usr/sbin or /lib deserve a close look (they could be tampered with);"
  echo "files changed by a local fix, a prelink run or a failed upgrade are also listed here."
else echo "None. All program files match their packages."; fi
echo
echo "=== Changed configuration files: $nconf (normal after customisation) ==="
printf '%s\n' "$conf" | grep . | head -n 40
[ "$nconf" -gt 40 ] && echo "... and $((nconf - 40)) more"
exit 0
