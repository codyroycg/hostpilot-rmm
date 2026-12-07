# The user at the Mac's screen: the agent runs as root, so what they should see or hear runs as them, inside their
# login session. Used by session.lock / session.message / session.ring.
hp_console_user() {
  u="$(stat -f %Su /dev/console 2>/dev/null)"
  case "$u" in ''|root|loginwindow|_mbsetupuser) return 1 ;; esac
  echo "$u"
}
# hp_as_user USER COMMAND [ARGS...]
hp_as_user() {
  u="$1"; shift
  if [ "$(id -u)" != 0 ]; then "$@"   # testing by hand as that user
  else launchctl asuser "$(id -u "$u")" sudo -u "$u" -- "$@"
  fi
}
