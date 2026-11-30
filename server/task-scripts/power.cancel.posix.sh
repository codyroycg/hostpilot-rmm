# HostPilot task: cancel a scheduled restart or shutdown (pfSense / BusyBox, POSIX sh)
#__ARGS__
if [ -r /tmp/hostpilot-power.pid ] && kill "$(cat /tmp/hostpilot-power.pid)" 2>/dev/null; then
  rm -f /tmp/hostpilot-power.pid
  echo "Scheduled restart / shutdown cancelled."
  exit 0
fi
rm -f /tmp/hostpilot-power.pid
echo "Nothing was scheduled."
