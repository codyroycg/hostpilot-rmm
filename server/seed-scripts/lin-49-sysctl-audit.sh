# name: Kernel security settings (sysctl)
# category: Security
# description: Compares about 20 security-related kernel settings (ASLR, kernel pointer and dmesg restrictions, ptrace, BPF, link protections, IP forwarding, redirects, source routing, SYN cookies, reverse-path filtering) with recommended values. Report only; prints the lines to add to /etc/sysctl.d to fix them.
# timeout: 60
pass=0; warn=0; fix=""
check() {
  key=$1; op=$2; want=$3; why=$4
  val=$(sysctl -n "$key" 2>/dev/null)
  if [ -z "$val" ]; then printf '  N/A   %-42s %s\n' "$key" "(not present on this kernel)"; return; fi
  val=$(printf '%s' "$val" | awk '{print $1}')
  case "$op" in
    eq) [ "$val" = "$want" ] && good=1 || good=0 ;;
    ge) [ "$val" -ge "$want" ] 2>/dev/null && good=1 || good=0 ;;
    in) case " $want " in *" $val "*) good=1 ;; *) good=0 ;; esac; want=${want%% *} ;;
  esac
  if [ "$good" = 1 ]; then printf '  PASS  %-42s = %s\n' "$key" "$val"; pass=$((pass+1))
  else printf '  WARN  %-42s = %-4s (recommended %s: %s)\n' "$key" "$val" "$want" "$why"; warn=$((warn+1)); fix="$fix$key = $want
"; fi
}
echo "=== Kernel ==="
check kernel.randomize_va_space eq 2 "full address-space randomisation"
check kernel.kptr_restrict ge 1 "hide kernel addresses"
check kernel.dmesg_restrict eq 1 "only root reads the kernel log"
check kernel.yama.ptrace_scope ge 1 "stop processes reading each other's memory"
check kernel.unprivileged_bpf_disabled ge 1 "no BPF for normal users"
check kernel.sysrq in "0 176 16" "limit the magic SysRq key"
check fs.protected_hardlinks eq 1 "link attack protection"
check fs.protected_symlinks eq 1 "link attack protection"
check fs.protected_fifos ge 1 "temp-folder FIFO protection"
check fs.suid_dumpable eq 0 "no core dumps of set-uid programs"
echo
echo "=== Network ==="
fwd=$(sysctl -n net.ipv4.ip_forward 2>/dev/null)
if [ "$fwd" = 1 ]; then
  printf '  INFO  %-42s = 1 (needed for routers, VPN servers, Docker and Kubernetes; otherwise turn it off)\n' net.ipv4.ip_forward
else check net.ipv4.ip_forward eq 0 "not a router"; fi
check net.ipv4.conf.all.accept_redirects eq 0 "ignore ICMP redirects"
check net.ipv4.conf.default.accept_redirects eq 0 "ignore ICMP redirects"
check net.ipv6.conf.all.accept_redirects eq 0 "ignore ICMP redirects"
check net.ipv4.conf.all.send_redirects eq 0 "do not send redirects"
check net.ipv4.conf.all.accept_source_route eq 0 "drop source-routed packets"
check net.ipv4.conf.all.rp_filter in "1 2" "drop spoofed source addresses"
check net.ipv4.tcp_syncookies eq 1 "SYN flood protection"
check net.ipv4.icmp_echo_ignore_broadcasts eq 1 "no smurf amplification"
check net.ipv4.conf.all.log_martians eq 1 "log impossible addresses"
echo
echo "Result: $pass passed, $warn to review."
if [ -n "$fix" ]; then
  echo
  echo "To apply the recommendations, put these lines in /etc/sysctl.d/90-hardening.conf and run 'sysctl --system'"
  echo "(test first: some settings can affect containers, VPNs or debugging tools):"
  printf '%s' "$fix" | sed 's/^/  /'
fi
exit 0
