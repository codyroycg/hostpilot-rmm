# Signed-in desktop users: the agent runs as root, so what the user should see or hear runs as them, with the
# display / D-Bus / sound settings of their desktop. Used by session.lock / session.message / session.ring.

# Prints "user uid session-id" for every active graphical session (logind); without logind, "user uid -" for users
# signed in on a display.
hp_desktop_users() {
  if command -v loginctl >/dev/null 2>&1 && loginctl list-sessions >/dev/null 2>&1; then
    for id in $(loginctl list-sessions --no-legend 2>/dev/null | awk '{print $1}'); do
      [ "$(loginctl show-session "$id" -p Active --value 2>/dev/null)" = yes ] || continue
      case "$(loginctl show-session "$id" -p Type --value 2>/dev/null)" in x11|wayland|mir) ;; *) continue ;; esac
      [ "$(loginctl show-session "$id" -p Class --value 2>/dev/null)" = user ] || continue
      u="$(loginctl show-session "$id" -p Name --value 2>/dev/null)"
      [ -n "$u" ] && echo "$u $(id -u "$u" 2>/dev/null) $id"
    done
  else
    who 2>/dev/null | awk '$2 ~ /^:/ || $NF ~ /\(:[0-9]/ {print $1}' | sort -u | while read -r u; do echo "$u $(id -u "$u") -"; done
  fi
}

# Prints the display / D-Bus variables of one of the user's desktop programs (one KEY=VALUE per line).
hp_user_env() {
  for p in $(pgrep -u "$1" 2>/dev/null); do
    e="$(tr '\0' '\n' < "/proc/$p/environ" 2>/dev/null | grep -E '^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|PULSE_SERVER)=')"
    case "$e" in *DISPLAY=*) printf '%s\n' "$e"; return 0 ;; esac
  done
  return 1
}

# hp_as_user USER UID COMMAND [ARGS...]: runs the command as the user inside their desktop session.
hp_as_user() {
  u="$1"; uid="$2"; shift 2
  # defaults first, then the desktop's own values: env keeps the last value given for a name
  set -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" $(hp_user_env "$uid" | tr '\n' ' ') "$@"
  if [ "$(id -u)" != 0 ]; then "$@"                       # testing by hand as that user
  elif command -v runuser >/dev/null 2>&1; then runuser -u "$u" -- "$@"
  elif command -v sudo >/dev/null 2>&1; then sudo -H -u "$u" -- "$@"
  else
    q=""; for a in "$@"; do q="$q '$(printf '%s' "$a" | sed "s/'/'\\\\''/g")'"; done
    su -s /bin/sh "$u" -c "$q"
  fi
}
