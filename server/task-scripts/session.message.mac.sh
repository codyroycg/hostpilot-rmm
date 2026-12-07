# HostPilot task: show a message in a dialog on the Mac's screen (macOS). The dialog stays until closed (or 12 hours).
#__ARGS__
#__INCLUDE:_session.mac.sh__
title="$A_title"; [ -n "$title" ] || title="Message from IT"
u="$(hp_console_user)" || { echo "Nobody is signed in at this Mac (it is at the login window)." >&2; exit 1; }
# the text travels as arguments, never inside the AppleScript source
( hp_as_user "$u" osascript -e 'on run argv' \
    -e 'display dialog (item 2 of argv) with title (item 1 of argv) buttons {"OK"} default button 1 with icon note giving up after 43200' \
    -e 'end run' "$title" "$A_text" </dev/null >/dev/null 2>&1 & )
sleep 2
echo "Shown to $u"
