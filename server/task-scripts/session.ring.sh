# HostPilot task: play an alarm at full volume for a while, to find the computer (Linux desktops). The volume and
# mute setting are put back afterwards.
#__ARGS__
#__INCLUDE:_session.sh__
secs="$A_seconds"; case "$secs" in ''|*[!0-9]*) secs=30 ;; esac
sessions="$(hp_desktop_users)"
[ -n "$sessions" ] || { echo "Nobody is signed in to a desktop on this computer, so there is no sound session to ring in." >&2; exit 1; }

snd=""; player=""
for f in /usr/share/sounds/freedesktop/stereo/alarm-clock-elapsed.oga /usr/share/sounds/freedesktop/stereo/phone-incoming-call.oga \
         /usr/share/sounds/freedesktop/stereo/bell.oga /usr/share/sounds/freedesktop/stereo/complete.oga; do
  [ -r "$f" ] && { snd="$f"; break; }
done
for p in pw-play paplay canberra-gtk-play; do command -v "$p" >/dev/null 2>&1 && { player="$p"; break; }; done
if [ -z "$snd" ] || [ -z "$player" ]; then   # plain ALSA
  for f in /usr/share/sounds/alsa/Front_Center.wav /usr/share/sounds/alsa/Noise.wav; do [ -r "$f" ] && { snd="$f"; break; }; done
  command -v aplay >/dev/null 2>&1 && case "$snd" in *.wav) player=aplay ;; esac
fi
[ -n "$snd" ] && [ -n "$player" ] || { echo "No sound player found (pw-play, paplay, canberra-gtk-play or aplay with a sound file)." >&2; exit 1; }

# runs as the user, in the background: raise the volume, loop the sound until the time is up, restore the volume
ring='secs=$1 player=$2 snd=$3
vol="" mute=""
if command -v pactl >/dev/null 2>&1 && vol=$(pactl get-sink-volume @DEFAULT_SINK@ 2>/dev/null | grep -o "[0-9]*%" | head -n 1) && [ -n "$vol" ]; then
  mute=$(pactl get-sink-mute @DEFAULT_SINK@ 2>/dev/null | awk "{print \$2}")
  pactl set-sink-mute @DEFAULT_SINK@ 0; pactl set-sink-volume @DEFAULT_SINK@ 100%
  restore() { pactl set-sink-volume @DEFAULT_SINK@ "$vol"; [ "$mute" = yes ] && pactl set-sink-mute @DEFAULT_SINK@ 1; }
elif command -v wpctl >/dev/null 2>&1 && w=$(wpctl get-volume @DEFAULT_AUDIO_SINK@ 2>/dev/null) && [ -n "$w" ]; then
  vol=$(echo "$w" | awk "{print \$2}")
  wpctl set-mute @DEFAULT_AUDIO_SINK@ 0; wpctl set-volume @DEFAULT_AUDIO_SINK@ 1.0
  restore() { wpctl set-volume @DEFAULT_AUDIO_SINK@ "$vol"; case "$w" in *MUTED*) wpctl set-mute @DEFAULT_AUDIO_SINK@ 1 ;; esac; }
else
  restore() { :; }
fi
trap "restore; exit" INT TERM
command -v notify-send >/dev/null 2>&1 && notify-send -u critical -a HostPilot "HostPilot" "Your IT team is ringing this computer to find it." 2>/dev/null
end=$(( $(date +%s) + secs ))
while [ "$(date +%s)" -lt "$end" ]; do
  if [ "$player" = canberra-gtk-play ]; then canberra-gtk-play -f "$snd" || sleep 1; else "$player" "$snd" || sleep 1; fi
done
restore'

echo "$sessions" | awk '!seen[$1]++' | while read -r u uid sid; do
  ( hp_as_user "$u" "$uid" sh -c "$ring" ring "$secs" "$player" "$snd" </dev/null >/dev/null 2>&1 & )
  echo "Ringing for $secs seconds on the desktop of $u ($player)"
done
