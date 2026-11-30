# HostPilot task: network connection monitor. Every 2 s, lists TCP connections and listening ports (ss) and posts
# what changed until the server answers "stop". Loopback traffic is left out.
#__ARGS__
#__INCLUDE:_server.sh__
url="$HP$A_url"
command -v ss >/dev/null 2>&1 || { echo "ss (iproute2) is not installed" >&2; exit 1; }
work="$(mktemp -d)" || exit 1
trap 'rm -rf "$work"' EXIT
: > "$work/prev"; : > "$work/prevtw"

# current list: proto dir laddr lport raddr rport state pid name (tab separated, one line per connection)
snapshot() {
  ss -Htanp 2>/dev/null > "$work/ss" || return 1
  awk -v OFS='\t' '
    function host(s) { sub(/:[^:]*$/, "", s); gsub(/^\[|\]$/, "", s); sub(/%.*/, "", s); sub(/^::ffff:/, "", s); return s }
    function prt(s) { sub(/.*:/, "", s); return s }
    NR == FNR { if ($1 == "LISTEN") L[prt($4)] = 1; next }   # first pass over the same file: listening ports
    {
      st = $1; if (st == "UNCONN" || st == "CLOSED") next
      la = host($4); lp = prt($4)
      if (st == "LISTEN") { dir = "listen"; ra = ""; rp = 0 }
      else {
        ra = host($5); rp = prt($5)
        if (ra ~ /^127\./ || ra == "::1" || ra == la || ra == "*" || ra == "0.0.0.0" || ra == "::") next
        dir = (lp in L) ? "in" : "out"
      }
      pid = ""; name = ""
      if (match($0, /users:\(\("[^"]*",pid=[0-9]+/)) {
        u = substr($0, RSTART + 9, RLENGTH - 9); name = u; sub(/".*/, "", name); pid = u; sub(/.*pid=/, "", pid)
      }
      key = "tcp" OFS dir OFS la OFS lp OFS ra OFS rp
      if (key in seen) next
      seen[key] = 1
      print key, st, pid, name
    }' "$work/ss" "$work/ss" > "$work/cur"
}

full=1; fails=0
end=$(( $(date +%s) + 3300 ))
while [ "$(date +%s)" -lt "$end" ] && [ "$fails" -lt 5 ]; do
  if snapshot; then
    # TIME-WAIT = already closed (kept listed ~1 min): it counts as ended. One that opened and closed between two
    # samples only shows up that way, and is logged as a connection that already ended.
    { [ "$full" = 1 ] && echo F
      awk -F'\t' -v OFS='\t' '
        FILENAME == ARGV[1] { p[$1 FS $2 FS $3 FS $4 FS $5 FS $6] = 1; next }
        FILENAME == ARGV[2] { ptw[$1 FS $2 FS $3 FS $4 FS $5 FS $6] = 1; next }
        {
          k = $1 FS $2 FS $3 FS $4 FS $5 FS $6
          if ($7 == "TIME-WAIT") {
            if (!(k in p) && !(k in ptw)) { print "+", k, "TIME-WAIT", "", "", ""; print "-", k }
            next
          }
          c[k] = 1
          if (k in p) next
          path = ""
          if ($8 != "") {
            if (!($8 in X)) { cmd = "readlink /proc/" $8 "/exe 2>/dev/null"; x = ""; cmd | getline x; close(cmd); X[$8] = x }
            path = X[$8]
          }
          print "+", $0, path
        }
        END { for (k in p) if (!(k in c)) print "-", k }' "$work/prev" "$work/prevtw" "$work/cur"
    } > "$work/body"
    if r=$(curl -fsS -m 15 -X POST -H 'Content-Type: text/plain; charset=utf-8' --data-binary "@$work/body" "$url" 2>/dev/null); then
      # only now is the server up to date; after a failed post the next diff repeats what it missed
      awk -F'\t' -v OFS='\t' '$7 != "TIME-WAIT" { print $1, $2, $3, $4, $5, $6 }' "$work/cur" > "$work/prev"
      awk -F'\t' -v OFS='\t' '$7 == "TIME-WAIT" { print $1, $2, $3, $4, $5, $6 }' "$work/cur" > "$work/prevtw"
      full=0; fails=0
      [ "$r" = "stop" ] && break
    else
      fails=$((fails + 1))
    fi
  fi
  sleep 2
done
echo "Connection monitoring ended"
