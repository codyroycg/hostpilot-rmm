# HostPilot task: play an alarm at full volume for a while, to find the Mac (macOS). The volume and mute setting are
# put back afterwards.
#__ARGS__
#__INCLUDE:_session.mac.sh__
secs="$A_seconds"; case "$secs" in ''|*[!0-9]*) secs=30 ;; esac
u="$(hp_console_user)" || { echo "Nobody is signed in at this Mac (it is at the login window), so there is no sound session to ring in." >&2; exit 1; }
snd=/System/Library/Sounds/Sosumi.aiff
[ -r "$snd" ] || snd="$(ls /System/Library/Sounds/*.aiff 2>/dev/null | head -n 1)"
[ -n "$snd" ] || { echo "No system sound found." >&2; exit 1; }
ring='secs=$1 snd=$2
vol=$(osascript -e "output volume of (get volume settings)" 2>/dev/null)
muted=$(osascript -e "output muted of (get volume settings)" 2>/dev/null)
osascript -e "set volume output volume 100 without output muted" 2>/dev/null
osascript -e "display notification \"Your IT team is ringing this Mac to find it.\" with title \"HostPilot\"" 2>/dev/null
end=$(( $(date +%s) + secs ))
while [ "$(date +%s)" -lt "$end" ]; do afplay "$snd" || sleep 1; done
case "$vol" in ""|missing*) ;; *) osascript -e "set volume output volume $vol" 2>/dev/null ;; esac
[ "$muted" = true ] && osascript -e "set volume with output muted" 2>/dev/null'
( hp_as_user "$u" sh -c "$ring" ring "$secs" "$snd" </dev/null >/dev/null 2>&1 & )
echo "Ringing for $secs seconds on the Mac of $u"
