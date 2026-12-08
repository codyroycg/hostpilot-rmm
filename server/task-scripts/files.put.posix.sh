# HostPilot task: download a file from the server onto this device (pfSense / BusyBox, POSIX sh)
#__ARGS__
#__INCLUDE:_server.sh__
dest="$A_path"
dir="$(dirname "$dest")"
if [ ! -d "$dir" ]; then
  if [ "$A_mkdir" = 1 ]; then mkdir -p "$dir" || exit 1; else echo "Folder does not exist: $dir" >&2; exit 1; fi
fi
tmp="$dest.hpdownload"
# pfSense has curl and fetch, BusyBox usually only wget
if command -v curl >/dev/null 2>&1; then curl -sS --fail -o "$tmp" "$HP$A_url"
elif command -v fetch >/dev/null 2>&1; then fetch -q -o "$tmp" "$HP$A_url"
else wget -q -O "$tmp" "$HP$A_url"
fi || { rm -f "$tmp"; echo "Download failed" >&2; exit 1; }
mv -f "$tmp" "$dest" || exit 1
echo "Saved $(wc -c < "$dest" | tr -d ' ') bytes to $dest"