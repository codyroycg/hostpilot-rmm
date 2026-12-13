# HostPilot feature checklist

This file checks HostPilot against a typical RMM evaluation checklist (December 2026). Each item is marked:

- ✅ **Built in:** it already existed.
- 🆕 **Added:** it was added in this round.
- ◐ **Partly:** see the note.
- ✗ **Not included:** see the note.

## 1. Device enrollment and inventory

| | Item | How |
|---|---|---|
| ✅ | **Agents for the platforms you run** | Windows 10+/Server 2016+, Linux (any systemd distro, any CPU type that runs bash and curl), macOS 10.15+, Android 8+, pfSense / OPNsense and BusyBox / OpenWrt / embedded Linux. |
| ✅ 🆕 | **Manual and silent bulk install, into the right client and site** | `HostPilot-Setup.exe /quiet` (GPO/Intune), one-line commands, .pkg, .apk. Each enrollment token belongs to a client. 🆕 A token can also carry a **site**, so devices land in the right site. |
| ✅ 🆕 | **Agent health, version, last check-in; stale and duplicate devices** | The device list shows online state, last seen and agent version. 🆕 **Devices → Health** lists: <br>• duplicate records (same serial, network adapter or name within a client), keeping the newest <br>• devices not seen for 30+ days <br>• outdated agents <br>• devices that never sent an inventory |
| ✅ | **Central agent updates, retirement, removal** | Agents update themselves when the server's agent changes. **Update agent now** (one device or many), **Uninstall agent**, **Remove device record**. |
| ✅ | **Hardware inventory** | Manufacturer, model, serial, CPU, RAM, disks (make, model, SMART), network adapters (make, model, MAC, speed, VPN), USB devices, printers. |
| ✅ | **OS inventory** | Edition, version, build, hostname, uptime, last boot. |
| ✅ 🆕 | **Network inventory** | IP and MAC addresses, interfaces, public IP (a firewall's WAN address). 🆕 Site per device. 🆕 **Internet provider** from the public IP (ipinfo.io; can be turned off). |
| ✅ | **Software inventory, searchable across the fleet** | The Software page searches every device. 🆕 Each program's size, install date and install folder (Windows registry, dpkg, rpm, pkg, opkg, macOS app bundles, Android), sortable on the device's Software tab and included in the CSV export. apk and pacman report no size or date; Linux packages have no single folder. |
| 🆕 | **Tags, custom fields, notes, saved filters, dynamic groups** | Tags and custom fields (defined under Settings → Custom fields) per device, also in bulk. Notes already existed. 🆕 **Device groups**: saved filters on client, site, tag, platform, type, OS, hostname, model, IP, user, online, installed software or any custom field. Devices join and leave by themselves. Groups filter the device list and are targets for scripts, schedules, monitors, configuration and patch policies. |
| ✅ 🆕 | **Inventory export, change history, warranty / lifecycle** | Per-device history timeline (✅); warranty dates, lookup and alerts (✅). 🆕 CSV exports: devices (every field and custom field), software, missing updates, alerts, jobs, device history. |

## 2. Health and availability monitoring

| | Item | How |
|---|---|---|
| ✅ 🆕 | **Online / offline, missed check-ins, uptime, unexpected reboots** | Offline alerts, uptime monitor (✅). 🆕 Restarts that HostPilot didn't start are recorded in the device history, shown on the Overview, and checked by the **Restarted unexpectedly** monitor. ✅ The Windows *unexpected shutdown* (event 41/6008) monitor also exists. |
| ✅ 🆕 | **CPU, memory, Linux load averages** | CPU (also per core and clock speed), memory, with live view and charts. 🆕 **Load averages** (Linux, macOS, BSD, BusyBox), shown on the Overview, with a **Load average too high** monitor (per core). |
| ✅ ◐ | **Free disk per volume, throughput / latency** | Free space per volume, alerts, SMART health. ✗ Disk throughput and latency aren't collected. |
| ✅ | **Service and process status, critical service stopped** | Watched services (global, per device, from policies and role packs), service and process monitors, automatic restart. |
| ✅ 🆕 | **Windows Event Log, Linux log checks** | Event-ID monitor (Windows). 🆕 **Log line matches** monitor: a log file or the systemd journal, with an extended regex. It only counts new lines since the last check. |
| ✅ | **Network interface status, utilization, errors, packet loss** | Interface status and link speed, traffic (live and history), packet loss from the ping monitor. 🆕 **Network tab:** a live dashboard for each interface (Windows, Linux, macOS, pfSense, BusyBox) showing up/down status, traffic in and out, packets per second, errors, drops, packet loss and availability. Covers the last 2–30 minutes, kept while the tab is open; there is no long-term per-interface history. |
| 🆕 | **Ping, TCP port, HTTP(S), DNS checks** | TCP port (✅). 🆕 **Ping** (loss % and latency), **HTTP(S)** (status code, page keyword, certificate expiry) and **DNS** (resolves / resolves to an IP). All run from the device, so they test that site's view of the network. |
| ✅ | **Custom script monitors** | Any library script; a non-zero exit code means failing, and its last output line becomes the alert text. |
| ✅ 🆕 | **Patch failures, pending reboots, compliance** | Reboot-pending monitor, policy compliance, patch compliance dashboard (✅). 🆕 A failed patch run raises a **patch-failed** alert with the error, and the next successful run clears it. |
| ✅ ◐ | **Endpoint protection and backup health** | Defender (on, signatures current, real-time protection) as policy rules. Veeam detected as a server role, with its services monitored. ✗ No third-party AV/EDR or backup-job integrations. |

## 3. Alerts and incident handling

| | Item | How |
|---|---|---|
| ✅ | **Thresholds, severities, check intervals, duration before alerting** | Monitors: threshold, *for at least N minutes*, interval, severity. Global CPU, memory and disk thresholds. |
| ✅ 🆕 | **Different policies for workstations, servers, critical infrastructure** | Monitors target device types, platforms, clients, specific devices, 🆕 device groups, with 🆕 exceptions. |
| ✅ | **Deduplication and recovery notifications** | One open alert per device and condition (repeats update it). It resolves by itself, and the recovery notice goes to the same places. |
| ✅ 🆕 | **Maintenance windows, suppression with an expiry** | Maintenance mode per device. 🆕 It can now end by itself (1 hour … 1 week). 🆕 **Snooze** single alerts for 1 h … 1 week. Patch maintenance windows (✅). |
| 🆕 | **Routing by site, device, severity, team** | **Alert routing rules** (Settings → Email & alerts), checked top to bottom. <br>• **Match on:** client, site, tag, severity, alert type (wildcards). <br>• **Then:** email, a webhook of its own, assign to a person, open a ticket, stop. |
| ✅ 🆕 | **Email, ticketing, webhooks** | Webhook (Slack, Teams, Discord, ntfy) and built-in tickets (✅). 🆕 **Email over SMTP** (STARTTLS, TLS, sign-in), plus "email every alert to…". |
| 🆕 | **Acknowledge, assign, resolution history, escalation** | Acknowledge (who and when), assign, resolved by whom, **Assigned to me** view. **Escalation**: critical alerts (or a rule's alerts) nobody acknowledged within N minutes go to an escalation address. Alert CSV export with all of this. |
| 🆕 ◐ | **Dependency-aware suppression** | Each device can **depend on** another (its router, firewall or host). While that one is offline, the device behind it raises no offline alert of its own. ◐ This is per device; there is no automatic whole-site outage detection. |

## 4. Remote support and troubleshooting

| | Item | How |
|---|---|---|
| 🆕 | **Blank the user's screen, lock local input** | Remote control toolbar (Windows): **Blank screen** (black overlay the technician can see through; Windows 10 2004+) and **Lock input** (local keyboard and mouse ignored; Ctrl+Alt+Del always works). Both end with the session. |
| 🆕 ◐ | **User privacy mode** | The user can block remote control, screenshots, terminals and live location from the tray icon (Windows, Linux) or the Android app. Admins can override; each override is audited and the user is told in chat. ✗ No macOS menu-bar app. |
| 🆕 | **Disconnect / reconnect USB devices** | Hardware tab (Windows, Linux): disconnect, reconnect or power-cycle a single USB device for troubleshooting, with warnings for hubs, input devices and network adapters. |
| 🆕 ◐ | **Live location** | **Location** map on each device's Overview: live GPS track for Android and Windows (location service) while **Track live** is on, 30-day history. Other platforms: approximate place from the public IP. |
| 🆕 ◐ | **Agent status on a smart watch** | Android: the agent's status (connected, last check-in, open alerts, privacy mode, update, battery) as a notification that a paired watch's app forwards, e.g. a Matast T60 with GloryFit. Sent on request (**⌚ Show on watch**, or in the app) or automatically when it changes. ✗ Text only: basic watches can't run a HostPilot app. |
| ◐ | **Attended support with end-user consent** | Remote control works unattended. The user is told through the tray icon and chat, but ✗ there is no "allow this session?" prompt yet. Android shows a persistent notification with a Stop button. |
| ✅ | **Unattended access for approved devices and technicians** | Windows and Android remote control. 🆕 Who may use it: per-user permission plus a fleet-wide switch. |
| ✅ | **Remote shell without taking over the screen** | Background PowerShell, Command Prompt and Linux terminal (as SYSTEM/root). |
| ✅ 🆕 | **File transfer with its own permission** | File browser, upload and download. 🆕 Separate **file transfer** permission and fleet-wide switch. |
| ✅ 🆕 | **Send a file while connected** | **Send file…** (or drag and drop) in the Remote control window (Windows, Android), the Terminal / PowerShell window (Linux, macOS, Windows) and the Run command tab (pfSense, BusyBox). Windows saves to the Public Desktop, others to `/tmp`, phones to Download; the folder can be changed. |
| ✅ | **Background diagnostics** | Task manager, services, registry, event-log monitors, connections, hardware, software, scripts, all without interrupting the user. |
| ◐ | **Remote restart, with reconnection** | Reboot now or after a warning. ✗ The viewer doesn't reconnect by itself: open Remote control again once the device is back online. |
| ◐ | **Multi-monitor, clipboard and file-transfer restrictions** | The viewer shows the whole desktop; file transfer can be restricted (🆕 permission and switch). ✗ No monitor picker, no per-session clipboard restriction. |
| ✅ ◐ | **Session history, recording** | The audit log records every remote and terminal session start and end (who, which device, how long). ✗ No video recording of sessions. |
| ✅ ◐ | **Power-on / out-of-band** | Wake-on-LAN from another device on the same subnet. ✗ No Intel AMT / vPro out-of-band management. |

## 5. Patch management

| | Item | How |
|---|---|---|
| ✅ 🆕 | **Missing-update scans, installed-update history** | Scans (Windows Update, apt, dnf, yum, zypper). 🆕 **Installed update history** per device (Windows Update history and hotfixes; apt, dnf and zypper logs). |
| ✅ | **OS patching per platform** | Windows, Debian/Ubuntu, RHEL/Fedora/Rocky/Alma, openSUSE. ◐ macOS: scan and install through softwareupdate. Not included for pfSense, BusyBox or Android. |
| ✅ | **Third-party application patching** | Everything winget knows (thousands of apps; the list is the winget catalogue). On Linux the package manager updates every installed package. |
| ✅ 🆕 | **Approve, defer, deny, exclude by patch, category or group** | Automatic approve or deny per category, manual approve or deny per update (fleet-wide), per-device override (never patch / always use policy X). 🆕 **Deferral** (wait N days after release), 🆕 group targets and exceptions. |
| 🆕 | **Pilot groups, staged rollout** | Patch policies target groups and have a *wait N days* delay. A pilot policy (0 days) above a broad one (7 days) gives a staged rollout. |
| ✅ | **Maintenance windows, time zones, catch-up** | Days, start and length, time zone, Wake-on-LAN beforehand, catch-up after N minutes of uptime. |
| ✅ | **Reboot controls** | Never, automatic, or warn the user and restart after N minutes. A pending-restart monitor reports devices that are waiting. |
| ✅ | **Manual emergency deployment** | Install all, selected, or approved updates now, on one device or many. |
| ✅ ◐ | **Results: success, failure, skipped, pending reboot** | Per-device job results and *restart needed*, 🆕 patch-failed alerts. Skipped devices are listed for bulk jobs. |
| ✅ | **Post-install rescans, failure details, compliance reports** | A rescan after installing, job output, compliance dashboard and executive report, 🆕 missing-updates CSV. |
| 🆕 ◐ | **Rollback / uninstall** | 🆕 **Uninstall an update** (Windows, wusa by KB number). It says plainly when Windows won't allow it (servicing stack, some cumulative updates). ✗ Not offered for Linux packages. |

## 6. Software, policies and automation

| | Item | How |
|---|---|---|
| ✅ | **Install, upgrade, uninstall on one device or in bulk** | winget and Linux package managers. |
| ◐ | **Custom installers, version detection, install verification** | Any installer can be pushed with the file upload plus a script. Inventory shows the result after the next inventory. ✗ No packaged "software library" with detection rules. |
| ✅ | **Reusable monitoring, patching, configuration policies** | Monitors, patch policies, configuration policies (report or enforce). |
| ✅ 🆕 | **By site or group, explicit exceptions, effective policy per device** | 🆕 Group targets and **exceptions** for configuration policies, monitors and patch policies. Each device shows its effective patch policy and its compliance per configuration policy (✅). |
| ✅ | **Scripts on demand, on a schedule, from a monitor** | Run on devices; Automation schedules (🆕 can target a group); monitor auto-fix scripts. |
| ✅ | **PowerShell, Bash and more** | PowerShell, cmd, bash, sh, zsh, Python. |
| ✅ 🆕 | **Script library with parameters, version history, scoped permissions** | 🆕 **129 built-in scripts** (76 PowerShell, 53 bash), from basic inventory and cleanup to security audits (persistence check, security baseline, sudoers/SSH/sysctl audits, rootkit indicators), diagnostics bundles and repairs. Anything that changes the system is either clearly named or report-only until `Apply` / `APPLY` is set as a script parameter. 🆕 **Parameters** (asked at run time, optional secret / required), 🆕 **version history** (last 50 versions, view and restore), 🆕 **admins-only** scripts. |
| ✅ 🆕 | **Execution context, timeouts, retries, offline behaviour** | Runs as SYSTEM / root; timeout per run; jobs for offline devices wait up to 7 days. 🆕 **Retry on failure** (up to 3 times). ✗ Running as the signed-in user isn't offered for scripts. |
| ✅ | **Per-device exit codes, output, errors, history** | Job history per device and per batch, 🆕 CSV export. |
| ✅ 🆕 | **Secrets protected in jobs** | Task passwords already masked (✅). 🆕 Secret script parameters and **`{{vault:Entry}}`** passwords from the password vault are filled in on the server for that device's client. They never show in job history, and they are **masked out of the job output**. |
| 🆕 | **Target previews, test groups, approvals for high-impact jobs** | The run dialog shows the targets. Groups work as test groups. 🆕 **Approvals**: scripts marked *needs approval*, or any job on more devices than a set limit, wait under **Job history → Waiting for approval** until an admin approves (admins are emailed). |
| ✅ 🆕 | **Verified remediation, then escalate** | Monitor fixes run once, are checked again after 30 minutes, and stop at a daily limit; the alert stays open while it keeps failing. 🆕 Escalation rules send unacknowledged alerts on. |

## 7. Network and infrastructure monitoring

| | Item | How |
|---|---|---|
| ✅ | **Agentless discovery through a local probe** | Any HostPilot device scans its subnet: ping, ARP, ports, DNS/NetBIOS, SNMP, HTTP, UPnP. |
| ◐ | **SNMP polling, v3, custom metrics** | SNMP v1/v2c is read during discovery (name, description, OID). ✗ No continuous SNMP polling, no SNMPv3, no custom OIDs. |
| ◐ 🆕 | **Switches, firewalls, APs, UPS, printers, storage** | Discovered and classified on the map. 🆕 **Watch** any discovered device and get an alert when it stops answering (checked at every scan). pfSense, OPNsense and OpenWrt run the agent and are fully monitored. |
| ◐ | **Interface utilization, link state, error counters** | For devices with an agent (✅). ✗ Not for agentless switches (needs SNMP polling). |
| ◐ | **Hypervisor host, VM, datastore monitoring** | Hyper-V and KVM detected as roles, with their services monitored; VMs with agents are monitored like any device. ✗ No datastore / vCenter integration. |
| ✅ 🆕 | **Site reachability, collector offline alert** | The probe is an agent, so it raises an offline alert when it goes down. 🆕 Ping / HTTP / DNS monitors from each site; 🆕 dependency on the site's firewall avoids an alert per device. |
| ✅ | **Topology maps** | Internet → ISP → gateway → infrastructure → LAN map. |
| ✅ | **Monitoring vs. configuration management, clearly separated** | Discovery and SNMP are read-only. HostPilot does **not** manage firewall rules on pfSense/OPNsense or switch configurations; the Firewall tab manages only the host firewall of Windows and Linux devices. |

## 8. Security, permissions and audit

| | Item | How |
|---|---|---|
| 🆕 | **Enforceable MFA** | **Two-factor sign-in** (TOTP: Microsoft / Google Authenticator, 1Password, Bitwarden…). An admin can **require it for everyone**: users without it can only set it up. A code can't be reused, and admins can reset it. |
| 🆕 | **Single sign-on, prompt revocation** | **OpenID Connect** (Entra ID, Google, Okta, Authentik, Keycloak…) with PKCE and signature checks, optional automatic accounts. 🆕 **Disable account**: signs the user out everywhere and stops their API keys at once. 🆕 **Sign out everywhere**. |
| ✅ 🆕 | **Role-based permissions scoped by customer, site, group, action** | Roles viewer, tech, admin (✅). 🆕 Per-user **client scope**: devices, alerts, tickets, jobs, search and dashboard of other clients don't exist for that user. 🆕 **Per-device scope**: pick single devices a user may see, alone or on top of whole clients. 🆕 **Techs** get every feature except managing users. They see only the devices they added, by install token, plus what an admin grants. Fleet-wide pages show techs only their devices; they are off for limited viewers. 🆕 Per-action permissions. ◐ No per-site or per-group scope. |
| 🆕 | **Separate permissions: view, remote, files, scripts, global policies** | Viewer = view. Per tech: **remote control**, **terminal**, **file transfer**, **run scripts**, **change policies/monitors/groups/schedules**. Fleet-wide switches turn remote control, terminal or file transfer off for everyone. |
| 🆕 | **Customer data isolation** | Client scope (above). ◐ One server for all customers; separate servers per customer are possible. |
| ✅ | **Encrypted communications, update practices** | HTTPS (Caddy / Let's Encrypt or your proxy); the agent only makes outbound connections. Agent updates are checked by hash before they replace the running agent. Password vault encrypted with AES-256-GCM. |
| ✅ 🆕 | **Audit logs** | Sign-ins and failures (🆕 2FA, SSO), remote and terminal sessions, scripts and jobs, bulk actions, 🆕 approvals, policy, monitor, group, setting, user and permission changes. |
| 🆕 | **Audit export and retention** | Filter (text, action, period) and **CSV export**; retention setting (default 365 days). |
| ✅ 🆕 | **Scoped, revocable API keys; disable remote access; revoke an agent** | API keys with a role cap, expiry and last use (✅), 🆕 limited to the owner's clients and stopped when the owner is disabled. Remote-access switches (🆕). Revoke an agent by removing its record (it's locked out). |
| 🆕 ◐ | **Just-in-time access / approval for sensitive actions** | Job approvals (above) and admins-only scripts. ✗ No time-limited access grants. |

## 9. Reporting, integrations and operations

| | Item | How |
|---|---|---|
| ✅ | **Dashboards and history by device, group, site, customer** | Customisable dashboard, per-device charts (live / 1 h / 24 h / 7 d), per-client summaries, 🆕 group and site filters. |
| ✅ 🆕 | **Scheduled and on-demand reports** | Executive report (printable / PDF) on demand. 🆕 **Weekly summary email**: devices, alerts, patching, failed jobs, stale devices. 🆕 CSV exports for inventory, software, patches, alerts and jobs. |
| 🆕 | **Exportable records** | CSV exports (above) and the full REST API. |
| ✅ | **Ticketing with device context, no duplicates, status sync** | Built-in tickets: linked to device, client and contact; one ticket per alert; the alert's recovery adds a note; end-user portal and tray icon. ✗ No sync with an external PSA. |
| ✅ 🆕 | **Documented API and webhooks with scoped access** | REST API with keys. 🆕 **API reference** page (user menu) listing every endpoint, with the webhook payload described. |
| 🆕 | **Documented offline behaviour** | README → "Operations": which jobs queue, for how long, what happens on reconnect. |
| 🆕 | **Agent requirements, ports, proxy / firewall** | README → "Requirements, ports and proxies". |
| 🆕 | **Retention, availability, support, export / offboarding** | README → "Data, retention and leaving". |
| 🆕 | **Licensing** | README: self-hosted, no per-endpoint or per-technician licence; nothing costs extra. |

## 10. Add-ons (evaluate separately)

| | Item | Status |
|---|---|---|
| ✗ | **EDR** | Not included. Defender status is checked by policy rules; no EDR deployment or response actions. |
| ◐ | **Vulnerability management beyond patches** | Missing patches and policy compliance only. No CVE findings. |
| ✗ | **Backup and DR** | Not included (Veeam detected as a role; its services are monitored). |
| ◐ | **Mobile device management** | Android agent (inventory, locate, lock, ring, remote control, unlock). 🆕 Commands arrive within seconds with the app closed and the phone asleep (the agent keeps a request to the server open). 🆕 Send message also works on Windows, Linux and macOS computers (Lock and Ring are Android only). No iOS, no configuration profiles. |
| ✅ 🆕 | **Technician mobile app** | Android: a phone layout of the console (bottom tabs, Home tiles, card lists with filter chips, device Actions sheet, bottom-sheet dialogs, pull to refresh) and notification settings where every option can be turned on and off: alerts by severity, offline, assigned to me, client; cleared alerts; chat; tickets and replies; job results; approvals; check every 1, 5 or ~15 minutes; quiet hours; sound and vibration per category; lock-screen privacy. ✗ No iOS app; notifications are polled, not pushed through Google's push service. |
| ✗ | **Microsoft 365 / cloud administration** | Not included. |
| ◐ | **PSA** | Tickets, contacts, end-user portal and documentation. No contracts, time tracking or billing. |
| ✗ | **Network configuration backup / deployment** | Not included (read-only discovery). |
