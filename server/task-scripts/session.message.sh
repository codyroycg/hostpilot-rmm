# HostPilot task: show a message to everyone signed in to a desktop (Linux): a dialog that stays until closed, and a
# notification. Users on a text console or SSH get it as a terminal broadcast.
#__ARGS__
#__INCLUDE:_session.sh__
title="$A_title"; [ -n "$title" ] || title="Message from IT"
text="$A_text"
sessions="$(hp_desktop_users)"
shown=0
if [ -n "$sessions" ]; then
  # zenity reads Pango markup: show the text exactly as typed
  esc() { printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g'; }
  while read -r u uid sid; do
    how=""
    if command -v zenity >/dev/null 2>&1; then
      ( hp_as_user "$u" "$uid" zenity --info --title="$title" --text="$(esc "$text")" --width=420 </dev/null >/dev/null 2>&1 & ); how="dialog"
    elif command -v kdialog >/dev/null 2>&1; then
      ( hp_as_user "$u" "$uid" kdialog --title "$title" --msgbox "$text" </dev/null >/dev/null 2>&1 & ); how="dialog"
    elif command -v xmessage >/dev/null 2>&1; then
      ( hp_as_user "$u" "$uid" xmessage -center -title "$title" "$text" </dev/null >/dev/null 2>&1 & ); how="dialog"
    fi
    if command -v notify-send >/dev/null 2>&1 && hp_as_user "$u" "$uid" notify-send -u critical -a HostPilot "$title" "$text" </dev/null >/dev/null 2>&1; then
      how="${how:+$how and }notification"
    fi
    if [ -n "$how" ]; then echo "Shown to $u ($how)"; shown=$((shown + 1)); else echo "No way to show a message on the desktop of $u (no zenity, kdialog, xmessage or notify-send)" >&2; fi
  done <<EOF
$sessions
EOF
fi
# terminals (text consoles, SSH)
if command -v wall >/dev/null 2>&1 && [ -n "$(who 2>/dev/null)" ]; then
  printf '%s\n\n%s\n' "$title" "$text" | wall 2>/dev/null && { echo "Sent to terminal sessions"; shown=$((shown + 1)); }
fi
[ "$shown" -gt 0 ] || { echo "Nobody is signed in to this computer." >&2; exit 1; }
