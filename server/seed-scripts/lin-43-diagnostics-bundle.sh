# name: Collect diagnostics bundle (tar.gz)
# category: Troubleshooting
# description: Gathers OS and hardware info, disks, network config, processes, services, packages, recent journal and kernel logs into one .tar.gz in /var/tmp and reports its path (readable by root only). Keeps the 5 newest bundles. /etc/shadow, SSH keys and crontab contents are not collected.
# timeout: 900
HOURS="${HOURS:-48}"
case "$HOURS" in ''|*[!0-9]*) HOURS=48 ;; esac
name="hostpilot-diag-$(hostname -s 2>/dev/null || hostname)-$(date +%Y%m%d-%H%M%S)"
dir="/var/tmp/$name"
umask 077
mkdir -p "$dir" || { echo "Cannot create $dir"; exit 1; }
start=$(date +%s)
cap() { f=$1; shift; { echo "\$ $*"; echo; timeout 120 bash -c "$*"; } > "$dir/$f" 2>&1; echo "  collected $f"; }
echo "Collecting..."
cap os.txt 'cat /etc/os-release; echo; uname -a; echo; uptime; echo; hostnamectl 2>/dev/null; timedatectl 2>/dev/null'
cap hardware.txt 'lscpu; echo; free -m; echo; lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT,MODEL; echo; command -v dmidecode >/dev/null && dmidecode -t system -t bios | grep -vE "UUID|Serial"; lspci 2>/dev/null; lsusb 2>/dev/null'
cap disks.txt 'df -hT; echo; df -i; echo; findmnt; echo; cat /etc/fstab; echo; command -v smartctl >/dev/null && for d in $(lsblk -dn -o NAME,TYPE | awk "\$2==\"disk\" {print \$1}"); do smartctl -H /dev/$d; done'
cap network.txt 'ip -s addr; echo; ip route; echo; ip -6 route; echo; ip rule; echo; cat /etc/resolv.conf; echo; cat /etc/hosts; echo; ss -s; echo; ss -tulpn'
cap firewall.txt 'command -v ufw >/dev/null && ufw status verbose; command -v firewall-cmd >/dev/null && firewall-cmd --list-all; command -v nft >/dev/null && nft list ruleset; command -v iptables >/dev/null && iptables -S'
cap processes.txt 'ps auxww --sort=-%cpu'
cap services.txt 'systemctl --failed --no-pager; echo; systemctl list-units --type=service --no-pager; echo; systemctl list-timers --all --no-pager'
cap packages.txt 'if command -v dpkg-query >/dev/null; then dpkg-query -W -f="\${Package} \${Version}\n"; else rpm -qa --last; fi'
cap package-history.txt 'tail -n 300 /var/log/apt/history.log 2>/dev/null; command -v dnf >/dev/null && dnf history list 2>/dev/null | head -n 40'
cap journal-errors.txt "journalctl -q -p warning --since '$HOURS hours ago' --no-pager | tail -n 20000"
cap journal-boot.txt 'journalctl -q -b --no-pager | head -n 3000'
cap kernel.txt 'dmesg -T 2>/dev/null | tail -n 3000; echo; lsmod; echo; cat /proc/cmdline'
cap boots.txt 'journalctl --list-boots --no-pager 2>/dev/null | tail -n 30; last -x reboot shutdown 2>/dev/null | head -n 30'
cap logins.txt 'last -n 50 2>/dev/null; echo; lastlog 2>/dev/null | grep -v "Never logged in"'
cap cron.txt 'ls -la /etc/cron.* 2>/dev/null; echo; echo "Users with a personal crontab (contents not collected):"; ls -1 /var/spool/cron/crontabs /var/spool/cron 2>/dev/null'
cap sysctl.txt 'sysctl -a 2>/dev/null'
for f in /var/log/syslog /var/log/messages /var/log/kern.log; do [ -r "$f" ] && tail -n 5000 "$f" > "$dir/$(basename "$f")-tail.txt" && echo "  collected $(basename "$f")-tail.txt"; done
command -v docker >/dev/null 2>&1 && cap docker.txt 'docker ps -a; echo; docker system df; echo; docker stats --no-stream'
tar -czf "$dir.tar.gz" -C /var/tmp "$name" 2>/dev/null || { echo "Could not create the archive; the files are in $dir"; exit 1; }
rm -rf "$dir"
chmod 600 "$dir.tar.gz"
ls -1t /var/tmp/hostpilot-diag-*.tar.gz 2>/dev/null | tail -n +6 | xargs -r rm -f
echo
echo "Bundle created in $(( $(date +%s) - start )) s:"
echo "  $dir.tar.gz  ($(du -h "$dir.tar.gz" | cut -f1))"
echo "Download it with the file browser in HostPilot, then delete it when done."
exit 0
