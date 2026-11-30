# HostPilot task: network connection monitor (macOS). Every 2 s, lists TCP connections and listening ports (lsof)
# and posts what changed until the server answers "stop". Loopback traffic is left out.
#__ARGS__
#__INCLUDE:_server.sh__
url="$HP$A_url"
work="$(mktemp -d)" || exit 1
trap 'rm -rf "$work"' EXIT
: > "$work/prev"

# current list: proto dir laddr lport raddr rport state pid name (tab separated)
snapshot() {
  lsof +c 0 -nP -iTCP -F pcnT 2>/dev/null | awk -v OFS='\t' '
    function host(s) { sub(/:[^:]*$/, "", s); gsub(/^\[|\]$/, "", s); sub(/^::ffff:/, "", s); return s }
    function prt(s) { sub(/.*:/, "", s); return s }
    /^p/ { pid = substr($0, 2); next }
    /^c/ { cmd = substr($0, 2); next }
    /^n/ { nm = substr($0, 2); next }
    /^TST=/ {
      st = substr($0, 5); n++; S[n] = st; N[n] = nm; P[n] = pid; C[n] = cmd
      if (st == "LISTEN") L[prt(nm)] = 1
      next
    }
    END {
      for (i = 1; i <= n; i++) {
        split(N[i], a, "->"); la = host(a[1]); lp = prt(a[1])
        if (S[i] == "LISTEN") { dir = "listen"; ra = ""; rp = 0 }
        else {
          if (a[2] == "") continue
          ra = host(a[2]); rp = prt(a[2])
          if (ra ~ /^127\./ || ra == "::1" || ra == la || ra == "*") continue
          dir = (lp in L) ? "in" : "out"
        }
        key = "tcp" OFS dir OFS la OFS lp OFS ra OFS rp
        if (key in seen) continue
        seen[key] = 1
        print key, S[i], P[i], C[i]
      }
    }' > "$work/cur"
}

full=1; fails=0
end=$(( $(date +%s) + 3300 ))
while [ "$(date +%s)" -lt "$end" ] && [ "$fails" -lt 5 ]; do
  snapshot
  { [ "$full" = 1 ] && echo F
    awk -F'\t' -v OFS='\t' '
      FILENAME == ARGV[1] { p[$1 FS $2 FS $3 FS $4 FS $5 FS $6] = 1; next }
      {
        k = $1 FS $2 FS $3 FS $4 FS $5 FS $6; c[k] = 1
        if (k in p) next
        path = ""
        if ($8 != "") {
          if (!($8 in X)) { cmd = "ps -o comm= -p " $8 " 2>/dev/null"; x = ""; cmd | getline x; close(cmd); X[$8] = x }
          path = X[$8]
        }
        print "+", $0, path
      }
      END { for (k in p) if (!(k in c)) print "-", k }' "$work/prev" "$work/cur"
  } > "$work/body"
  if r=$(curl -fsS -m 15 -X POST -H 'Content-Type: text/plain; charset=utf-8' --data-binary "@$work/body" "$url" 2>/dev/null); then
    cut -f1-6 "$work/cur" > "$work/prev"; full=0; fails=0
    [ "$r" = "stop" ] && break
  else
    fails=$((fails + 1))
  fi
  sleep 2
done
echo "Connection monitoring ended"
