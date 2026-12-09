# HostPilot task: virtually disconnect / reconnect a USB device through sysfs ("authorized" = 0 detaches its
# drivers as if it were unplugged; 1 attaches them again), or power-cycle it (disconnect, wait, reconnect).
#__ARGS__
id="${A_id#usb/}"
case "$id" in ''|*/*|*..*) echo "Invalid USB device $A_id" >&2; exit 1 ;; esac
d="/sys/bus/usb/devices/$id"
[ -w "$d/authorized" ] || { echo "USB device $id not found (it may have been unplugged)" >&2; exit 1; }
name="$(cat "$d/product" 2>/dev/null)"; [ -n "$name" ] || name="USB device $(cat "$d/idVendor" 2>/dev/null):$(cat "$d/idProduct" 2>/dev/null)"
set_auth() { echo "$1" > "$d/authorized" || { echo "Couldn't change $name" >&2; exit 1; }; }
show() {
  sleep 2
  if [ "$(cat "$d/authorized" 2>/dev/null)" = 0 ]; then echo "$name: disconnected"
  elif [ -e "$d" ]; then echo "$name: connected (drivers: $(ls -d "$d"/*:*/driver 2>/dev/null | while read -r x; do basename "$(readlink "$x")"; done | sort -u | tr '\n' ' '))"
  else echo "$name: not present any more"; fi
}
case "$A_action" in
  disable) set_auth 0; echo "Disconnected $name."; show ;;
  enable) set_auth 1; echo "Reconnected $name."; show ;;
  cycle) set_auth 0; echo "Disconnected $name, reconnecting in ${A_seconds}s..."; sleep "$A_seconds"; set_auth 1; echo "Reconnected $name."; show ;;
  *) echo "Unknown action $A_action" >&2; exit 1 ;;
esac
