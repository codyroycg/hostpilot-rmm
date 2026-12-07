# HostPilot task: lock the Mac's screen (macOS). Apps keep running.
#__ARGS__
#__INCLUDE:_session.mac.sh__
u="$(hp_console_user)" || { echo "Nobody is signed in at this Mac (it is at the login window)." >&2; exit 1; }
is_locked() { ioreg -n Root -d1 2>/dev/null | grep -q '"CGSSessionScreenIsLocked"=Yes'; }
if is_locked; then echo "The screen of $u is already locked."; exit 0; fi
# turning the display off locks the session when "Require password" is set to immediately (the macOS default)
pmset displaysleepnow
sleep 3
if is_locked; then echo "Locked: $u"; exit 0; fi
delay="$(hp_as_user "$u" sysadminctl -screenLock status 2>&1 | sed -n 's/.*screenLock delay is //p' | head -n 1)"
echo "The display was turned off, but macOS didn't lock it: the password is only required ${delay:-after a delay} (System Settings > Lock Screen > Require password after screen saver begins or display is turned off)." >&2
exit 1
