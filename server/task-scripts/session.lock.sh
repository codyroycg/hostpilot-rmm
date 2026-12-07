# HostPilot task: lock the screen of everyone signed in to a desktop (Linux). Apps keep running.
#__ARGS__
#__INCLUDE:_session.sh__
sessions="$(hp_desktop_users)"
[ -n "$sessions" ] || { echo "Nobody is signed in to a desktop on this computer." >&2; exit 1; }
locked_hint() { [ "$1" != - ] && [ "$(loginctl show-session "$1" -p LockedHint --value 2>/dev/null)" = yes ]; }

# logind asks every desktop to lock (GNOME, KDE, Cinnamon, MATE, and Xfce / LXQt with their screen locker)
command -v loginctl >/dev/null 2>&1 && loginctl lock-sessions >/dev/null 2>&1
sleep 2
echo "$sessions" | while read -r u uid sid; do
  if ! locked_hint "$sid"; then
    # desktops that ignore logind: their own locker
    for c in "xdg-screensaver lock" "cinnamon-screensaver-command -l" "mate-screensaver-command -l" "xflock4" "light-locker-command -l" "xscreensaver-command -lock" "dm-tool lock"; do
      set -- $c
      command -v "$1" >/dev/null 2>&1 || continue
      hp_as_user "$u" "$uid" "$@" </dev/null >/dev/null 2>&1 && break
    done
    sleep 1
  fi
  if locked_hint "$sid"; then echo "Locked: $u"
  elif [ "$sid" = - ]; then echo "Lock sent to $u"
  else echo "Lock sent to $u (the desktop didn't confirm it is locked: it may have no screen locker)"
  fi
done
