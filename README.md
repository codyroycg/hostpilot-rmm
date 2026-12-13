# HostPilot RMM

A self-hosted remote monitoring & management (RMM) platform for MSPs and IT teams. It runs as a single Docker container and manages Windows, Linux and macOS (10.15 Catalina and later) hosts through a lightweight agent.

### macOS

Install from the client page with the **macOS installer (.pkg)** (generated per client by the server, so no Mac is needed to build it), the downloadable `.sh`, or `curl -fsSL '<server>/install/macos?token=…' | sudo bash`. The package isn't signed with an Apple Developer ID, so the first time right-click it → **Open** (or System Preferences → Security & Privacy → **Open Anyway**); for silent deployment use `sudo installer -pkg HostPilot-Installer.pkg -target /`. The agent is plain bash 3.2 + curl under launchd (`/Library/LaunchDaemons/com.hostpilot.agent.plist`, files in `/Library/HostPilot`).

On macOS: monitoring (CPU, memory, disks, uptime, network), app inventory, Run command (bash/zsh/sh), Terminal, Files, Task manager (processes, launchd services), Updates (`softwareupdate`), Users (`sysadminctl`/`dscl`), Hardware (disks with SMART status, USB, printers), Application Firewall status, live performance, agent update/uninstall. Not on macOS: remote desktop, chat/tray icon, software install/uninstall, policies, network discovery (needs python3). For full file access grant `/bin/bash` **Full Disk Access** (System Preferences → Security & Privacy → Privacy).

Manual removal: `sudo launchctl bootout system/com.hostpilot.agent; sudo rm -rf /Library/HostPilot /Library/LaunchDaemons/com.hostpilot.agent.plist`

| | |
|---|---|
| **Server** | Node.js 22+, zero npm dependencies, built-in SQLite (`node:sqlite`) |
| **Windows agent** | Plain PowerShell 5.1 script, runs as SYSTEM via a scheduled task |
| **Linux agent** | Plain bash + curl, runs as root via systemd |
| **Transport** | Agents make outbound HTTPS requests only (long-polling), so hosts need no inbound ports |

## Features

- **Clients & enrollment**: group devices by client, and generate expiring enrollment tokens with one-line install commands for Windows and Linux.
- **Device inventory**: OS/build, hardware, serial, CPU, RAM, disks, IPs (local and public), logged-in user, uptime, and installed software (registry / dpkg / rpm / apk / pacman / pkg / opkg / app bundles / Android apps) with each program's size, install date and install folder where the platform records them. The device's Software tab sorts by any column and filters on name, publisher or folder.
- **Live monitoring**: CPU, memory, and disk utilisation, with 1h/24h/7d charts and online/offline status. While a device's overview is open, CPU, per-core load and clock speed (GHz), memory (GB used of total) and the current download/upload speed update every 2 seconds. Click a drive's capacity bar to browse it in Files.
- **Network connection monitor** (device → **Connections**, Windows, Linux and macOS): a live list of the device's open TCP connections and listening ports, and a log of every new connection with the program (name, PID, path) that made it, direction (outbound / inbound / listening), remote address with its reverse-DNS name, local port, when it opened and how long it lasted. Search by program, IP, host name or port, see the most contacted remotes and busiest programs of the last 24 hours, and export the log to CSV. It runs while the tab is open; tick **Log connections around the clock** to document every connection all the time. The log is kept 30 days (Settings).
- **Wake-on-LAN**: **Power on** on a device page (or on a discovered network device) sends magic packets for its wired and Wi-Fi adapters. They come from an online HostPilot device on the same subnet, preferring the network's discovery probe and then devices of the same client. The server also sends a broadcast itself, which only reaches the machine when the container shares that network (`network_mode: host`). The machine's BIOS/UEFI and network adapter must have Wake-on-LAN enabled.
- **Power on, reboot, shut down**: buttons at the top of a device page.
  - **⏻ Power on** wakes the device with Wake-on-LAN (see below).
  - **↻ Reboot** and **⏼ Shut down** act now, or warn the signed-in user and act after N minutes (with your own message). **Cancel scheduled …** stops a pending one.
  - Windows, Linux and macOS; reboot and shut down only work on online devices, so they're never queued for later.
- **Send message (computers)**: a button at the top of a Windows, Linux or macOS device page. It acts on whoever is signed in, as that user, and the console shows the result. Online devices only.
  - **💬 Send message** shows a window that stays until it is closed (Windows message box; zenity / kdialog / xmessage plus a notification on Linux, and a terminal broadcast; a dialog on macOS).
  - **Lock, Ring and Unlock are Android only.** Computers don't have them.
- **Remote control (Windows)**: view and control the screen in a browser tab, with no app to install on either side. It follows UAC prompts and the login screen, sends only changed regions, and has quality presets, special-key combos (Win, Alt+Tab, Ctrl+Shift+Esc…) and "type text" for pasting passwords.
- **Linux terminal**: a full interactive root shell in the browser (xterm.js), so `top`, `vim`, `htop` and tab completion work. It needs only bash, curl, and util-linux `script` on the server.
- **File browser**: browse drives and folders, then upload (drag & drop), download (folders come as .zip / .tar.gz), rename, delete, or create folders.
- **Send a file while connected**: click **Send file…** in the toolbar, or drop a file from your computer onto the window. The panel shows upload progress and says when the device has saved it. Where to find it:
  - **Windows:** the Remote control window, and the PowerShell / Command Prompt windows. Saves to `C:\Users\Public\Desktop` by default, so the file appears on the user's desktop.
  - **Linux and macOS:** the Terminal window. Saves to `/tmp` by default.
  - **Android phones:** the Remote control window. Saves to the phone's **Download** folder and shows a "File received from IT" notification (needs agent app 1.261208.1217 or later).
  - **pfSense and BusyBox / NAS appliances:** these have no live session, so the button is on the device's **Run command** tab. Saves to `/tmp` by default.
  - You can change the folder; it's remembered per platform and created if it doesn't exist. A file with the same name is replaced.
  - The button stays greyed out until the session connects. It needs the **file transfer** permission and is hidden for users without it.
- **OS patching**: scan for updates with Windows Update or apt/dnf/yum/zypper, then install all or selected updates with optional automatic reboot. Devices are scanned automatically every 24 h.
- **Patch manager**: has a **Dashboard**, **Devices**, **Approvals** and **Policies**.
  - **Dashboard**: compliance score, devices patching now, no patch inventory, reboot needed, WSUS in use, no policy, and updates awaiting approval.
  - **Patch policies**: an ordered list where the first match wins. Each targets a platform, device types, clients or specific devices.
  - **Maintenance window**: days, start time and length. Options:
    - Wake-on-LAN 10 minutes before the window.
    - A Windows restore point before installing.
    - Catch-up ("daytime") patching for devices that were off, once they've been up for N minutes.
  - **Reboot**: never, automatic, or "warn the user, then reboot after N minutes".
  - **Approvals**: automatic approve or deny per update type (security, critical, definition, driver, feature, other). Everything else waits on the **Approvals** list. A manual approve or deny there applies fleet-wide and always wins.
  - **Per-device override** (device → Updates): "never patch" or "always use policy X". The tab also shows the effective policy and each update's approval, and offers **Install approved now**.
  - **Time zone**: set it under Settings.
- **Role monitoring**: HostPilot detects server roles daily from enabled services (Windows: `Get-Service`/SMB shares/shared printers; Linux: systemd).
  - **Roles detected**: domain controller, DNS, DHCP, file and print server, Hyper-V, KVM, Docker, SQL Server, MySQL/MariaDB, PostgreSQL, Exchange, mail server, IIS, web server, and Veeam backup.
  - **Monitoring**: each role's services are monitored continuously.
  - **Dashboard**: grouped by category (Core services, Virtualization, Databases, Messaging, Web, Backup) with healthy or failing services per device.
  - **Alert level** per role: Off, Low (warning alerts) or High (critical alerts).
  - **Stricter detection**: Hyper-V, IIS, Docker, MySQL and PostgreSQL count only on server editions (Windows) or when their own service runs (Linux). DNS, DHCP, file, mail and web roles on Linux need a port listening on a non-loopback address, so a local caching resolver or a desktop's print/file helper isn't reported as a server.
  - **Automatic or by hand**: an admin can turn automatic detection off on the Role monitoring page (roles then change only when you click **Detect roles now** or set them). On a device's Overview, **Edit** next to *Server roles* sets the roles by hand; automatic detection then skips that device until you switch it back.
- **Console conveniences**:
  - **Favorites**: ☆ next to any page title pins it to the top of the menu.
  - **Search palette** (Ctrl+K or the search box): devices by name, ID, IP, serial or user; clients, scripts, contacts and pages. Searching a script on a device page runs it there.
  - **+ New menu**: client, contact, script, policy, patch policy or network.
  - **Bell**: notifies you when commands and scripts you started finish.
  - **Look**: the whole console uses the style of the device Network tab. It has charcoal panels, light large numbers, and charts with cyan lines, a dashed grid and an orange average line; hover over a chart to see its values. Status colours are green, orange, red and grey.
  - **Preferences**: theme (dark by default, or light), show object IDs, and the Devices-list **column chooser** (show, hide, reorder; 20+ columns). The Devices search matches every field.
  - All of these are saved per user.
- **Contacts**: people per client (name, email, phone, title). Assign one to each device; they show on the device, in search and in reports.
- **Device history**: one timeline per device covering start-ups, sign-ins, software installs, updates and removals, OS/agent/IP changes, roles, patch windows, commands and scripts, alerts, chat and technician actions.
- **Screenshots** (Windows): take a background screenshot of the console session from the device's **Screenshots** tab and browse or download past ones. The newest 50 per device are kept.
- **Executive report**: a printable (or PDF) health report for one client or all clients, covering:
  - devices online
  - patch and policy compliance
  - alerts
  - server roles
  - full disks
  - the noisiest devices
  - a full inventory with users and contacts
- **Software management**: uninstall or reinstall installed programs, and install new software with **winget** (Windows) or the package manager (Linux), on one device or in bulk.
- **Hardware**: network interfaces (make, model, name, connected or not, VPN), disk make, model, serial, firmware and SMART health (temperature, power-on hours, life used, errors; Linux needs `smartmontools`), every USB device that is or ever was connected (Windows device history / Linux kernel log), and printers & scanners with their connection state.
- **Background tools (no interruption for the user)**: interactive **PowerShell** and **Command Prompt** sessions on Windows (hidden, as SYSTEM) and a root terminal on Linux; **Task manager** (processes with live CPU/memory, end process or process tree; services with start/stop/restart and startup type); **Registry editor** (browse, create, edit and delete keys and values); file transfers in the Files tab.
- **Policies (configuration baselines)**: target device groups (clients, desktops/laptops/servers/VMs, platform, or a hand-picked list) with rules such as firewall on, Defender real-time protection, signatures current, BitLocker, SMBv1 off, guest disabled, password/lockout policy, screen lock, RDP/NLA, UAC, AutoRun, Windows Update, SSH hardening, automatic updates (Linux), service running/disabled, registry values, approved local admins and custom scripts. Report only, or **Enforce** to auto-fix drift. Compliance matrix per policy and per device.
- **Continuous monitoring**: CPU (including per-core), memory, disk, uptime and **watched services** (global per platform, per device, or from policy rules) with alerts when a service stops. Devices are classified as desktop, laptop, server or virtual machine.
- **Linux desktop tray icon**: on Linux machines with a graphical desktop (GNOME, KDE, Xfce, Cinnamon, MATE, …) the agent installs the same status icon as on Windows: connected / disconnected / not running / updating, **Update agent now**, and the IT support chat. It's a Python 3 + GTK 3 app (`/opt/hostpilot-tray/hostpilot-tray.py`, started for every user by `/etc/xdg/autostart/hostpilot-tray.desktop`) and needs `python3-gi`, which desktop distributions ship. GNOME and KDE (on Wayland always, e.g. Ubuntu 25.10, which has no X11 session) only show **AppIndicator** icons, so the agent installs whatever the icon is missing once and restarts it: on Debian/Ubuntu `python3-gi`, `gir1.2-gtk-3.0`, `gir1.2-ayatanaappindicator3-0.1` and `libnotify-bin`; on Fedora/RHEL `python3-gobject`, `gtk3` and `libayatana-appindicator-gtk3`; the matching packages on openSUSE and Arch. On stock GNOME the icon also needs the AppIndicator extension (enabled by default on Ubuntu). If the icon still doesn't appear, `~/.cache/hostpilot-tray/tray.log` says which icon type it used and any startup error, and `grep tray /opt/hostpilot/agent.log` shows what the agent did. Servers without a desktop are skipped. Any user can also run `python3 /opt/hostpilot-tray/hostpilot-tray.py --update`.
- **Chat with end users**: technicians message the signed-in user from the device's Chat tab; the message pops up through the Windows taskbar icon and the user can reply or start a chat from the icon's menu. Unread messages show under **Messages**.
- **Network discovery & topology**: pick any HostPilot device as the probe for a subnet. It finds every device (ping + ARP), reads MAC vendor, DNS/NetBIOS names, open ports, SNMP, web page titles and UPnP descriptions, and classifies routers, firewalls, switches, access points, servers, workstations, printers, cameras, NAS, VoIP, phones, media devices and IoT. Shows a topology map (internet → ISP → gateway → infrastructure → LAN) and a device list, with scheduled rescans and manual type overrides. Private ranges only, up to /20. Links on the map are inferred, not read from switch port tables (LLDP/CDP isn't used yet).
- **Firewall**: list, search, create, edit, enable/disable and delete rules. Windows Defender Firewall on Windows (Group Policy rules are read-only); ufw or firewalld on Linux (plain iptables/nftables are shown read-only).
- **Mobile friendly**: the console works on phones. Tables become cards, dialogs go full screen, and remote control works like a touchpad on phones (slide to move the pointer, tap to click, double-tap and slide to drag, long-press or two-finger tap to right-click, two fingers to scroll, pinch to zoom, on-screen keyboard), or in "tap where you touch" mode. The Linux terminal gets an Esc/Tab/Ctrl/arrow key bar.
- **Local user management**: create, delete, enable/disable, reset passwords, and grant or remove admin on device accounts. Passwords are masked in job history.
- **Installer downloads**: a pre-configured **HostPilot-Setup.exe** (double-click, approve UAC, done; `/quiet` for GPO/Intune) and a `.sh` for Linux. There's a shareable link per client to email to customers.
- **Remote command console**: run PowerShell, cmd, bash, sh, or python on a device and see the output within a few seconds.
- **Script library**: 51 built-in admin scripts for Windows and Linux. They cover patching and pending reboots, resetting Windows Update, disk and battery health, network diagnostics, DNS flush, clearing stuck print jobs, DISM/SFC repair, BitLocker, firewall, local users, signed-in users and sign-out, startup items and scheduled jobs, installed software, activation, time sync, Group Policy refresh, restart/crash history, expiring certificates, cleanup, Defender and more. You can edit them or add your own. New built-in scripts are added to existing servers on the next start, and built-ins you deleted or renamed are not brought back.
- **Bulk jobs**: run a script on many devices at once and track per-device results. Offline devices get queued jobs when they reconnect.
- **Automation**: run a library script on a schedule against all devices, a platform, a client, or a single device.
- **Alerting**: CPU, memory, and disk thresholds plus offline detection, with auto-resolve, acknowledge, maintenance mode, and webhook notifications (Slack, Discord, Teams, ntfy…).
- **Fleet software search**: for example, "which machines have OpenSSL 1.1?"
- **Users & roles**: `admin`, `tech` (can run scripts), and `viewer` (read-only). Includes a full audit log.
- **Agent self-update**: change an agent script on the server and every agent updates itself on its next poll. You can also force an update from the web console (device **Settings → Update agent now**, or **More actions → Update HostPilot agent now** for many devices) or from the device itself (see below).
- **Windows taskbar icon**: logged-in users see a HostPilot icon showing whether the agent is connected (green), disconnected (red), not running (grey) or updating (blue). Its menu has **Update agent now**. Turn it off under **Settings → Windows taskbar icon**.
- **Agent uninstall** from the console.
- **Third-party application patching (Windows)**: the update scan also lists apps with a newer version in **winget** (Chrome, Firefox, 7-Zip, Zoom, VLC, Adobe Reader and thousands more). They appear in the Patch manager as **Third-party applications**, can be approved automatically per patch policy, and install in the maintenance window with `winget upgrade`. On Linux the package manager already updates every installed package.
- **Monitors with auto-remediation** (Monitors page): a condition checked on a group of devices.
  - **Conditions**: CPU or memory above X % for N minutes, disk almost full, offline for N minutes, not restarted for N days, restart pending for N hours, service not running, process not running, TCP port not answering, Windows event IDs logged, required software missing, prohibited software installed, or any library script (fails on a non-zero exit code).
  - **When it fails**: an alert with the monitor's severity, optionally a ticket, and an **automatic fix**: start the stopped service again, or run any library script. A fix runs once per failure, again after 30 minutes if still failing, up to a daily limit. The alert resolves by itself when the check passes.
  - Ready-made monitors (print spooler, Windows Update service, unexpected shutdowns, pending restarts, servers offline, SSH) are offered on the empty page.
- **Ticketing** (Tickets page): tickets per client, device and contact with status (new, open, waiting on customer, resolved, closed), priority, assignee, a Markdown conversation and internal notes. Open one from any alert (**🎫 Ticket**), from monitors, automatically for every critical alert (Settings), from the API, or let end users open them in the support portal or **from their computer**.
- **Tickets from the computer** (Windows taskbar icon and Linux desktop tray icon): **Open a support ticket...** asks for a subject, a description and "it's urgent". The ticket is linked to that computer and to its assigned contact. **My support tickets...** shows the computer's tickets with your replies (internal notes stay hidden) and lets the user answer. When IT replies, a notification pops up within a minute. The icon uses the device's chat token, so it only reaches that computer's tickets. These tickets show as "From the computer" in the console. Device pages have a **Tickets** tab; the menu badge counts new tickets.
- **End-user support portal** at `/portal`: give a contact access from their contact card (email + password). They see their devices (online status, model, warranty, pending updates, disk space), open requests, reply, and mark them solved. "Sees everything" contacts see every device and ticket of their company. Turn the portal off under Settings.
- **IT documentation** (Documentation page): Markdown articles per client (or general), with categories, search, print, and links to related devices. Device pages have a **Docs** tab.
- **Password vault**: usernames, passwords, URLs and notes per client or device, encrypted on the server with AES-256-GCM. Tech role and up only; every reveal or copy is written to the audit log; a strong-password generator is built in. See `VAULT_KEY` below.
- **Warranty tracking** (Warranty page and device Overview): purchase date, warranty end date and a note per device, with expired / ending soon / covered / unknown tiles, a **Look up** link to the manufacturer's warranty page for the serial number (Dell, Lenovo, HP, Apple, Microsoft, ASUS, Acer), CSV import (by serial number or hostname) and CSV export. An alert is raised N days before a warranty ends (Settings).
- **API keys** (user menu → API keys): personal keys for scripts and integrations, `Authorization: Bearer hpk_…`, limited to a role you pick (viewer, tech or admin, never more than your own), with optional expiry and last-used time. Every console action is available through the REST API, for example `GET /api/agents`, `POST /api/tickets`, `POST /api/agents/{id}/task`, `GET /api/alerts`.
- **Android app for technicians**: the console in a phone layout (Android 8+: bottom tabs, card lists, bottom sheets), with notifications you can tune one by one (alerts by severity and client, chat, tickets, job results, approvals, quiet hours, sound per category), file downloads to the phone's Downloads folder, and uploads from the phone. Download it from the user menu → **Technician app for Android**. See [Android app](#android-app).
- **Android phones and tablets as managed devices** (Android 8+): the client page's **Android agent (.apk)** link downloads an agent with the server and token built in, so it enrolls itself when opened. The device page shows model, Android version and security patch age, battery level / health / temperature, storage, memory, screen lock, encryption, developer options, USB debugging, root, carrier, network and installed apps, with **Remote control** (see and control the screen), **Unlock**, **Ring** (loud, even on silent), **Locate** (map link), **Lock** and **Send message** buttons. See [Android agent](#android-agent).
- **pfSense / OPNsense and BusyBox devices** (OpenWrt routers, embedded Linux, minimal Alpine): a small agent in plain `sh` with inventory, live monitoring, alerts, scripts, restart / shut down and self-update. See [pfSense and BusyBox agent](#pfsense-and-busybox-agent).

## Quick start

```bash
cp .env.example .env          # set ADMIN_PASSWORD (or read the generated one from the logs)
docker compose up -d --build
docker compose logs hostpilot # shows the admin password if you didn't set one
```

Open `http://<server>:8080`, sign in, then:

1. **Clients → New client**
2. On the client page, copy the install command:
   - **Windows** (elevated PowerShell): `irm 'https://rmm.example.com/install/windows?token=…' | iex`
   - **Linux** (root): `curl -fsSL 'https://rmm.example.com/install/linux?token=…' | sudo bash`
   - **pfSense / OPNsense** (Diagnostics → Command Prompt, or SSH option 8): `curl -fsSL 'https://rmm.example.com/install/pfsense?token=…' | sh`
   - **BusyBox / OpenWrt** (root): `wget -qO- 'https://rmm.example.com/install/busybox?token=…' | sh`
3. The device appears under **Devices** within about a minute.

### Production: HTTPS

Agents run commands as SYSTEM/root, so **anyone who controls the server controls every enrolled host**. Do not expose it over plain HTTP on the internet.

The bundled Caddy profile gets a Let's Encrypt certificate automatically:

```bash
# .env
DOMAIN=rmm.yourcompany.com
PUBLIC_URL=https://rmm.yourcompany.com
```
```bash
docker compose --profile https up -d --build
```

Point the DNS A record at the server, open ports 80/443, and remove the `8080` port mapping from `docker-compose.yml` once HTTPS works. You can use your own reverse proxy (Traefik, nginx, Cloudflare Tunnel…) instead. Allow ≥ 60 s read timeouts, because agents long-poll.

#### Moving agents to a new address (switching to HTTPS or a new domain)

Each agent keeps the address it was installed with. To move them without reinstalling:

1. Make the new address work first (DNS, certificate, proxy), and keep the old one working.
2. **Settings → General → Server address**: enter the new address (for example `https://rmm.yourcompany.com`) and set **Devices installed with another address** to **Move them to this address**.
3. Each device is told on its next poll. It first calls `/api/agent/hello` on the new address with its own credentials. It only switches if that address reaches this same server with a valid certificate. Then it saves the address (Windows `config.json`, Linux/macOS/pfSense/BusyBox `config.env`, with a `.bak` copy) and restarts. A device waits until no script is running, and retries a failed address every 15 minutes.
4. The table under the setting shows which address each device uses, with "not encrypted" on `http://` addresses. A device that couldn't switch shows the reason, such as a certificate or DNS error, and stays on its old address.
5. Once every device is on the new address, you can turn off the old one, for example by removing the `8080` port mapping.

Devices that are offline move the next time they connect, as long as the old address still reaches the server. Android phones move once their HostPilot Agent app is updated to a build with this feature. The technician app is not affected: you enter its address yourself.

Recommended hardening:
- Use strong admin passwords and give technicians the `tech` role, not `admin`.
- Restrict the web UI by IP or VPN at the proxy if you can. Agents only need `/agent/*`, `/install/*`, and `/api/agent/*`.
- Use short-lived enrollment tokens (1–30 days) and revoke them after rollout.
- Back up the `hostpilot-data` volume (a single SQLite file: `/data/hostpilot.db`).

## How it works

```
 ┌──────────────┐   HTTPS (outbound only)   ┌───────────────────────────┐
 │ Windows host │──── checkin / long-poll ─▶│  HostPilot server (Docker) │◀── browser (web console)
 │ agent.ps1    │◀─── jobs ────────────────│  Node.js + SQLite /data    │
 └──────────────┘                           └───────────────────────────┘
 ┌──────────────┐                                       ▲
 │ Linux host   │───────────────────────────────────────┘
 │ agent.sh     │
 └──────────────┘
```

- **Enroll**: the installer trades the client's enrollment token for a per-device ID and secret. Only a SHA-256 hash of the secret is stored on the server.
- **Check-in** (default every 60 s): metrics, hardware, and OS info. Software inventory is sent every 12 h or on demand.
- **Long-poll**: each agent keeps a request open for up to 25 s. A queued job is handed over immediately, so commands start within about a second.
- **Jobs**: each job runs in its own process with a timeout. stdout and stderr (up to 1 MB each) and the exit code are sent back.

### Remote control

Click **Remote control** on a Windows device (tech or admin role). Here's what happens:

1. The server creates a one-time session and queues a `_remote` job for the agent.
2. The agent downloads `remote.ps1` and starts it **as SYSTEM inside the active console session**. It uses the same technique as commercial RMM tools, which is why the login screen and UAC prompts are visible and clickable.
3. The helper opens an outbound WebSocket to `/ws/remote`. It captures the screen, compares 64×64 tiles against the previous frame, and sends only the changed regions as JPEG. Flow control limits it to 2 un-acknowledged frames in flight, so it adapts to slow links.
4. The browser draws the tiles on a canvas and sends mouse and keyboard events back. The helper injects them with `SendInput`.

The session ends when either side disconnects. The helper exits and `remote.start` / `remote.end` are recorded in the audit log. Typical bandwidth is 30–150 KB/s while the screen is changing and close to zero while it's idle.

Limitations:
- It controls the **console** session (the physical screen), not separate RDP sessions.
- **Ctrl+Alt+Del** isn't sent. Windows 10/11 lock screens don't need it.
- There's no clipboard sync. Use **Type text…** instead. To copy a file over, use **Send file…** or drop it on the screen.
- The logged-in user is **not shown a notification** that someone is connected. Tell your clients this is part of your service agreement.
- Linux desktops aren't supported. Linux servers are managed through the Run command console.

If you use your own reverse proxy, make sure it forwards WebSocket upgrades for `/ws/remote`. Caddy does this automatically.

#### Blank screen and lock input (Windows)

Two buttons in the Remote control toolbar:

- **Blank screen** covers the device's monitors with a black window that says the computer is being serviced. You keep seeing the real desktop: the window is excluded from screen capture. This needs Windows 10 version 2004 or later; on older versions the button reports an error and nothing is blanked, so you never work blind.
- **Lock input** ignores the local keyboard and mouse. Your own input still works. **Ctrl+Alt+Del** can't be blocked (Windows reserves it), so the user can always reach the lock screen.

Both end automatically when the session ends, the helper exits, or the connection drops. The UAC prompt and the lock screen run on a separate secure desktop and aren't blanked.

#### Privacy mode (user-controlled)

The person at the device can block remote access for privacy:

- **Windows:** right-click the HostPilot tray icon → **Privacy mode (block remote access)**.
- **Linux desktops:** the same item in the tray menu (`linux-tray.py`).
- **Android:** the **Privacy mode** card in the HostPilot Agent app.
- **macOS:** not available, as there is no menu-bar app yet.

While it's on, technicians get an error when they open remote control, a screenshot, a terminal or live location tracking, and the device header shows a **🔒 privacy mode** badge. **Admins can still connect.** Each override is written to the audit log (`privacy.override`), and the user gets a chat message from "HostPilot" saying which administrator connected. Turning privacy mode on or off is also audited (`privacy.on` / `privacy.off`). Scripts, inventory, patching and monitoring keep working, because privacy mode is about someone seeing or controlling the screen.

### Live location (GPS)

Every device's **Overview** ends with a **Location** map showing its stored positions. On Windows and Android, **Track live** follows the device:

- **Android:** while live tracking is on, the phone reports a fix about every 30 s (*Settings → `gps_interval`*, 5–300). It stops about 2 minutes after you leave the page, so nothing is tracked while nobody is looking. The app needs location permission ("Allow all the time" for the screen-off case). **Locate** results are stored on the same track.
- **Windows:** Track live starts a small job that reads the Windows location service (GPS if the computer has one, otherwise Wi-Fi positioning, which is usually within a few hundred metres, or worse on desktops). If Windows gives no position to the SYSTEM account, the job runs in the signed-in user's session instead. *Settings → Privacy → Location* must allow desktop apps. It stops on its own within about a minute of you leaving the page.
- **Everything else** (Linux, macOS, pfSense, BusyBox) gets an **approximate** position from its public IP address: the city of the ISP, shown dashed in orange.

Positions are kept for 30 days and shown as a track with time ranges (live, hour, day, week, month). The map uses OpenStreetMap tiles, loaded by the browser from `tile.openstreetmap.org` (the CSP allows only that host). For heavy use, put your own tile server or a commercial provider in `MAP_TILE` at the top of the map code in `public/app.js` and in `img-src` in `src/index.js`. Live tracking counts as remote access for privacy mode.

### Internet provider (ISP)

The server looks up each device's public IP at [ipinfo.io](https://ipinfo.io) and shows the provider on the Overview and as an optional **Internet provider** column in the device list. Each address is looked up once and cached for a week, and devices behind the same address share the result. The same lookup gives the approximate location used on the map.

This sends your devices' **public IP addresses** to ipinfo.io. To turn it off, set `isp_lookup` to `0`. The free tier allows 50,000 lookups a month; for more, put a token in `ipinfo_token`. Both are settings (Settings API, or the `settings` table).

### USB devices: disconnect and reconnect

On the **Hardware** tab of a Windows or Linux device, each USB device has **Disconnect**, **Power-cycle** and **Reconnect** buttons. They are for troubleshooting a device that hangs, without anyone unplugging it:

- **Windows:** the device is disabled and enabled with `pnputil` (Device Manager's *Disable device*). It shows as *disabled* until you reconnect it, including after a reboot.
- **Linux:** the USB port is deauthorized through `/sys/bus/usb/devices/<port>/authorized`. This is undone by a reboot.
- **Power-cycle** disconnects, waits (5 s by default, up to 10 minutes) and reconnects in one job. Use it for anything you rely on to reach the device.

HostPilot warns before you disconnect hubs, keyboards and mice, and network adapters. Disconnecting the adapter the agent uses cuts the device off until it's reconnected locally or rebooted.

### Device tasks (files, updates, software, users)

These features are server-side PowerShell/bash templates in `server/task-scripts/`. They're filled with arguments (base64-encoded, so filenames and passwords can't break out of the script) and run through the normal job queue. Edit a template and redeploy to change behaviour; no agent update is needed. Every action is recorded in the audit log, and the executed script is visible in Script history with secrets masked.

File transfers go through the server. The device PUTs a file to a one-time URL and the browser downloads it, or the other way round. Files are staged in `/data/transfers` for at most 2 hours, with a 4 GB limit per file.

### Live network monitoring (Network tab)

The **Network** tab on a device page is a live dashboard for every network interface: Windows, Linux, macOS, pfSense and BusyBox. Android phones don't have it.

- **Tiles for the chosen interface:** current download and upload, availability (how much of the window the link was up), and packet loss (errors and drops as a share of packets). Two more tiles show how many interfaces are connected and the date and time.
- **Status tiles:** one per interface. Green is up. Orange means errors, drops, or more than 80% of link speed. Red means it went down while you were watching. Grey means down or no link. Click a tile, a table row or the drop-down to switch the charts to that interface. pfSense tiles show the interface's name (WAN, LAN, …).
- **Charts:** in and out traffic and packets per second for the chosen interface, with the average as an orange line. Hover over a chart to see the values at that moment. A further chart shows total download and upload across the physical adapters.
- **Table:** every interface with its IP addresses, current rates, peak rates, errors and drops in the window, and totals since the interface came up.
- **Time window:** pick the last 2, 5, 15 or 30 minutes. Data is collected only while someone has the tab (or the overview's live chart) open. It's kept in the server's memory, not the database, so a server restart clears it.
- **Hidden interfaces:** interfaces that are down and have had no traffic are hidden unless you tick **Show inactive**. Examples are unused VPN and TAP adapters. Docker `veth` pairs and loopback are never shown.

It uses the same 2-second live sampler as the overview (`server/task-scripts/metrics.live.*`). Each sample now also carries every interface's raw counters, and the server works out the rates. Linux doesn't report drops for all drivers. macOS doesn't report drops at all. Link speed isn't known for Wi-Fi on Linux, or for VPN and virtual adapters.

### Network connection monitor

A sampler job (`server/task-scripts/netconn.watch.*`) lists the device's TCP sockets every 2 seconds and posts only the changes to `/api/netmon/<device>`; the server writes one row per connection to the `net_conns` table.

- **Windows** reads the TCP table directly (`GetExtendedTcpTable`), falling back to `Get-NetTCPConnection`. It uses about 90 MB of memory and a fraction of a percent of one CPU core.
- **Linux** uses `ss` (iproute2), as root. **macOS** uses `lsof`.
- **Not logged:** loopback traffic inside the device, and UDP.
- **Very short connections:** one that opens and closes between two samples is usually still caught in its closing (TIME_WAIT) state. It's logged as a connection that already ended, without the program, which had already let go of it. On macOS these are missed.
- **Around-the-clock logging:** the scheduler keeps a sampler running on devices that have **Log connections around the clock** on. Each sampler job lasts up to 55 minutes and is then started again. It waits while an agent update is pending, because agents only update themselves when no job is running.
- **Names:** reverse DNS for public addresses is looked up from the server.

### Linux terminal

The agent runs `script -qfc "bash -l"` to get a real pseudo-terminal. Keystrokes arrive over one long-lived HTTPS GET, and output is sent back in small POST batches. This works through proxies that buffer request bodies, such as Nginx Proxy Manager. Your reverse proxy must **not buffer responses**: the server sends `X-Accel-Buffering: no`, which nginx respects, and Caddy streams by default.

### Windows Setup.exe

`server/agents/HostPilotSetup.exe` is a small, generic .NET Framework 4 program built from `setup/HostPilotSetup.cs`. When someone downloads it, the server appends that client's server URL and enrollment token to the file, so the same binary serves every client. Rebuild it on any Windows machine with `powershell -File setup\build.ps1`; it uses the C# compiler that ships with Windows. It isn't code-signed, so Windows SmartScreen shows "Windows protected your PC" the first time. To remove the warning, sign it with your own code-signing certificate (`signtool sign`). Appending data to a signed exe can break signature validation on strictly configured machines (for example with `EnableCertPaddingCheck`). If you sign, test it, or sign each downloaded per-client exe instead of the stub.

### Taskbar icon and updating from the device

On Windows, the agent installs `C:\Program Files\HostPilot\HostPilotTray.exe` and a logon task (`HostPilotTray`, group *Users*) so the icon starts in every user's session. The agent (SYSTEM) publishes its state in `HKLM\SOFTWARE\HostPilot`, which the icon reads. **Update agent now** signals the event `Global\HostPilotUpdateNow`. Any signed-in user may signal it, but it only makes the agent re-download itself from your server. The tray app is built from `setup/HostPilotTray.cs` by `setup\build.ps1`.

Force an update on the device:

| | Command |
|---|---|
| Windows, any user | `"C:\Program Files\HostPilot\HostPilotTray.exe" /update`, or right-click the tray icon → **Update agent now** |
| Windows, elevated | `powershell -ExecutionPolicy Bypass -File C:\ProgramData\HostPilot\agent.ps1 -Update` |
| Linux | `sudo /opt/hostpilot/agent.sh --update` (and `--status` to check the connection) |

The agent picks the request up within about 30 seconds, downloads the latest version from the server, and restarts.

### Files on the endpoints

| | Windows | Linux |
|---|---|---|
| Install dir | `C:\ProgramData\HostPilot` (SYSTEM + Administrators only) | `/opt/hostpilot` (root, 0700) |
| Service | Scheduled task `HostPilotAgent` → `runner.ps1` → `agent.ps1` | `hostpilot-agent.service` |
| Tray icon | `C:\Program Files\HostPilot\HostPilotTray.exe`, task `HostPilotTray` | — |
| Log | `agent.log` | `agent.log` |

Manual removal (if the server is gone):

```powershell
Unregister-ScheduledTask HostPilotAgent -Confirm:$false; Unregister-ScheduledTask HostPilotTray -Confirm:$false -ErrorAction SilentlyContinue; Get-Process HostPilotTray -ErrorAction SilentlyContinue | Stop-Process -Force; Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | ? CommandLine -like '*HostPilot*' | Invoke-CimMethod -MethodName Terminate; Remove-Item C:\ProgramData\HostPilot, 'C:\Program Files\HostPilot', HKLM:\SOFTWARE\HostPilot -Recurse -Force -ErrorAction SilentlyContinue
```
```bash
sudo systemctl disable --now hostpilot-agent; sudo rm -rf /opt/hostpilot /etc/systemd/system/hostpilot-agent.service; sudo systemctl daemon-reload
```

## pfSense and BusyBox agent

Firewalls and small Linux devices get one agent, `server/agents/posix-agent.sh`. It's written in plain POSIX `sh`, needs only `curl` or `wget`, and uses no bash and no base64. Job scripts are fetched as plain text and results sent back raw. It works out on its own whether it's running on FreeBSD or Linux.

| | pfSense / OPNsense | BusyBox (OpenWrt, embedded, Alpine) |
|---|---|---|
| Install | `curl -fsSL '<server>/install/pfsense?token=…' \| sh` | `wget -qO- '<server>/install/busybox?token=…' \| sh` |
| Installed to | `/usr/local/hostpilot` | `/opt/hostpilot`, or on the hard disk / flash partition when the system runs from RAM (see below) |
| Kept running by | `daemon -r`, started at boot from `/usr/local/etc/rc.d/hostpilot_agent.sh` (OPNsense: a boot hook) | procd (OpenWrt), OpenRC, systemd, a BusyBox `inittab` respawn line, an `/etc/init.d/S99hostpilot` script, or a small loop started from `/etc/rc.local`, whichever the device has |
| Log and state | `/var/run/hostpilot` | `/tmp/hostpilot` (RAM, which spares the flash) |
| Device class | Firewall | Appliance |

- **Inventory:** OS (pfSense / OPNsense / OpenWrt release, kernel, BusyBox version), model and serial (SMBIOS, or the router model on OpenWrt), CPU, memory, disks (UFS and ZFS pools on pfSense), addresses, and packages (`pkg`, `opkg`, `apk` or `dpkg`).
- **Interfaces:** on the Overview, with their pfSense descriptions (WAN, LAN…), VLANs, OpenVPN and WireGuard tunnels, link speed and status.
- **Traffic:** network traffic is the WAN interface, the one with the default route, so forwarded traffic isn't counted twice.
- **Public IP:** a firewall or router reports its WAN address. When that's a public address, it's shown as the device's public IP, even if the HostPilot server sits behind that firewall and only sees its LAN address. A private or CGNAT WAN address (behind another router) is ignored, and the address the server sees is used.
- **NAS and router firmware that runs from RAM** (Alt-F, stock D-Link, Asuswrt-Merlin, DD-WRT…): everything outside the disk is reset at each restart. The installer detects this and installs on the hard disk or flash partition instead, using the firmware's own start-up hook:

  | Firmware | Installed to | Started at boot by |
  |---|---|---|
  | Alt-F (DNS-323 and others) | `hostpilot` folder on the disk that holds the Alt-F folder | Alt-F's user script (Services → User), saved to flash. An existing user script keeps working, with one line added |
  | Stock D-Link NAS | `/mnt/HD_a2/hostpilot` | `fun_plug` on volume 1 |
  | Asuswrt-Merlin | `/jffs/hostpilot` | `/jffs/scripts/services-start` |
  | DD-WRT / Tomato | the first mounted disk | the `rc_startup` nvram commands |

  The boot line waits up to 10 minutes for the disk to be mounted before it starts the agent.
- **Starts at boot:** the device Overview shows how the agent starts after a restart, and whether that entry is still in place. If it's missing (or there's no start-up method at all), you get a warning alert. Running the install command again fixes it and keeps the device's identity.
- **Monitoring:** CPU (per core), memory, disk and traffic every minute, and the live 2-second view on the Overview.
- **Services:** watched services (for example `unbound`, `dpinger`, `openvpn` on pfSense, or `dnsmasq`, `dropbear` on OpenWrt) are checked by process name or init script.
- **Commands and scripts:** the **Run command** tab and the script library, with the `sh` shell only.
- **Power:** **Reboot** and **Shut down**. pfSense uses its own `/etc/rc.reboot` and `/etc/rc.halt`.
- **Agent:** self-update and uninstall from the console. `agent.sh --status` shows the connection state on the device.
- **Not available on these devices:** the file browser, terminal, task manager, OS patching, firewall rules and the connection monitor.
- **OpenWrt and HTTPS:** OpenWrt's `wget` supports HTTPS from OpenWrt 21.02 on. On older versions run `opkg update && opkg install curl ca-bundle` first.
- **BusyBox wget without timeouts:** if the device's BusyBox `wget` was built without the timeout option, the agent works without it.

## Android app

The `android/` folder is a small native app (Java, no third-party libraries). It shows the console in a WebView and adds:

- **A phone layout** instead of the desktop console: a bottom tab bar (Home, Devices, Alerts, Tickets, More), a top bar with back, search and the bell, and phone versions of the main pages:
  - **Home**: tiles for online/offline devices, open alerts, your tickets, approvals and failed jobs, plus a "Needs attention" list.
  - **Devices / Alerts / Tickets**: searchable card lists with filter chips. Alerts have a ⋯ sheet for acknowledge, resolve, snooze and assign.
  - **Device page**: a compact header and one **Actions** button that opens every device action as a sheet; the tabs become a scrolling chip row.
  - Every dialog opens as a bottom sheet, tables become cards, and list pages refresh when you pull down. The phone's Back button closes an open sheet first.
  - The layout only turns on inside the app. To preview it in a browser, add `?app=1` to the console address (`?app=0` turns it off again).
- **Notifications**, tapping one opens the right page. After you sign in, the phone registers itself (`POST /api/mobile/register`) and gets a token that can only read the notification feed. It's revoked when you sign out, change server, or an admin resets your password. Everything is set in **More → Notification settings**, and every option can be turned on and off:
  - **Alerts**: critical, warning and info separately; device offline; only alerts assigned to you; which clients; a notification when an alert clears; group into one summary when more than 2, 3, 5 or 10 arrive at once.
  - **Chat messages** from end users, with or without the message text.
  - **Tickets**: new tickets, replies from contacts and end users, only tickets assigned to you.
  - **Job results** for your own scripts and commands: off, failures only, or all.
  - **Approvals waiting** (admins).
  - **How often to check**: every minute or every 5 minutes (keeps a small notification in the status bar), or about every 15 minutes (Android stretches this while the phone sleeps).
  - **Quiet hours**: start and end time, days of the week, let critical alerts through, and either deliver silently or hold everything until quiet hours end.
  - **Sound and vibration** for each kind of notification (opens Android's settings for that channel), and whether the lock screen shows details.
  - A test notification for each kind, and **Check now**.
- **Downloads** from the Files tab go to the phone's Downloads folder. **Uploads** use the phone's file picker.
- Links to other sites, such as a device's web interface, open in the phone's browser.

The server needs a certificate the phone trusts. A public domain behind Caddy gets one automatically. Plain `http://` on a LAN also works.

To install it from your server: user menu → **Technician app for Android** → **Download HostPilot.apk** (or open `https://<your server>/agent/hostpilot-app.apk` on the phone).

## Android agent

`android/agent/` is the agent for managed Android phones and tablets (Java, no third-party libraries, Android 8 or newer). Android doesn't let an app run scripts, so instead of a shell the agent does a fixed set of things:

- **Reports** every check-in (60 s by default): model, Android version and security patch, processor, memory and storage use, battery (level, charging, health, temperature), network interfaces, carrier and connection type, and security posture (screen lock, encryption, developer options, USB debugging, root). Installed apps (user-installed and updated system apps, with where they came from: Google Play, Galaxy Store, sideloaded…) go to the **Apps** tab.
- **Ring**: plays the alarm sound at full volume for 15 s – 5 min, even on silent, with a Stop button on the phone. The alarm volume is put back afterwards.
- **Locate**: asks for a fresh position (falls back to the last known one) and shows it on the device page with map links.
- **Lock**: locks the screen now, with an optional message. It uses device admin with only the "force lock" policy, so HostPilot can't wipe the phone or change its passcode.
- **Send message**: shows a notification.
- **Remote control** (Android 11+ to see the screen): the same viewer as for Windows. You see the screen at about 3 frames a second. Click = tap, hold = long press, drag = swipe, right-click = Back, the mouse wheel scrolls, and typed text goes into the selected field. The **Phone buttons** menu has Back, Home, Recent apps, Notifications, Quick settings, Wake, Lock and the power menu. The phone keeps its screen on and shows *Your IT team is viewing this screen* with a **Stop** button for the whole session. If Remote control is off on the phone, the viewer says so right away.
- **Unlock**: wakes the screen and swipes the lock screen away. If you type the PIN or password in the Unlock dialog, the agent enters it on the lock screen's keypad or password field. The PIN is masked in the command history and not stored. A pattern lock can't be typed: draw it with Remote control. After several wrong tries Android makes everyone wait.
- **Offer update** (device Settings tab, or **Update agent** for several devices): Android only installs apps when the user confirms, so the agent shows an "update available" notification that downloads the new APK from your server. Agents also show it by themselves when the server has a newer build.
- **Uninstall agent**: the device forgets its credentials, gives up remote lock and shows a notification to uninstall the app.
- **Show on watch**: shows the agent's status on a smart watch paired with the phone (see below).

### Smart watch status

Basic smart watches such as the **Matast T60** can't run apps. Their phone app (GloryFit for the T60) mirrors the phone's notifications to the watch. So the agent puts its status in a short notification, which the watch displays:

```
HostPilot: connected
Pixel 8 - Acme Dental
Checked in 14:05
1 open alert: Storage almost full (95%)
Privacy mode on
Phone battery 80%
Agent 1.261210.1405
```

- **When it's sent:** when a technician clicks **⌚ Show on watch** on the phone's page, or when the user taps **Show on watch now** in the HostPilot Agent app. With **automatic updates** on, it's also sent whenever the status changes: the phone loses or regains the server (after 5 minutes), the number of open alerts changes, privacy mode or maintenance mode changes, or an agent update becomes available. Turn automatic updates on in the app's **Smart watch** card or on the device page (**Smart watch → Send automatically**). It's off by default, because each update makes the watch buzz.
- **Setup on the phone:** in the watch's app (GloryFit: *Device → Notifications* or *Message push*), turn on notifications for **HostPilot Agent**. The agent posts on its own *Watch status* notification channel, at normal importance; most watch apps skip silent notifications.
- **Limits:** the watch only shows what its app forwards, as text. There's no screen or button of HostPilot's own on the watch, and long lines are cut to fit. The watch's own data (heart rate, steps) isn't read.

**Enrolling a phone:** on the client's page, send the **Android agent (.apk)** link to the phone, open it there, open the downloaded file and allow the browser to install apps when asked. The server stamps its address and the client's enrollment token into the file (in the APK Signing Block, so the signature stays valid), and the app enrolls by itself the first time it opens. The user can also type the server address and token in the app, or open a `hostpilot-agent://enroll?server=…&token=…` link.

After enrolling, the app lists the permissions each feature needs, each with an **Allow** button. The device page's **What the agent may do** card shows which ones are on:

| Permission | Needed for |
| --- | --- |
| Stay connected (battery unrestricted) | Checking in while the screen is off |
| Notifications | Send message, the Ring alert, update offers |
| Location, set to **Allow all the time** | Locate |
| Remote lock (device admin) | Lock |
| Remote control & unlock (an Accessibility service: Settings → Accessibility → HostPilot remote control) | Remote control, Unlock |

The agent runs as a foreground service with a small "Managed by your IT team" notification, which Android requires. It restarts after a reboot or an app update. It keeps a request to the server open at all times (25 s at a time with the screen on, 55 s with it off), so Ring, Lock, Unlock, Locate and messages arrive within a second or two whether the app is open or not and while the phone sleeps: the server's answer wakes it. Status check-ins run every check-in interval with the screen on and at most every 5 minutes with it off. This needs **Stay connected** (battery unrestricted). Behind a reverse proxy, allow requests to take at least 60 s (the bundled Caddyfile allows 90 s; Cloudflare allows 100 s). Phones count as online while that request is open, and for 20 minutes after their last contact (computers: 3 minutes). An offline alert only fires after an hour, as a warning instead of critical.

Phones don't get scripts, the terminal, files, patching or the live chart. The server refuses those for Android devices.

About Remote control & unlock: Android only lets an app see and control the screen through an Accessibility service, which the phone's user has to turn on once. Android shows its own warning that the app gets full control. On Android 13 and newer, apps installed from a download are blocked from this until the user allows it: **Settings → Apps → HostPilot Agent → ⋮ → Allow restricted settings**, then turn it on in Accessibility. Seeing the screen uses the service's screenshot feature (Android 11+), so no prompt is needed for each session. Screens that apps mark as private, such as banking apps, show as black. Phones fetch commands about once a minute while the screen is off, so a session can take up to a minute (or longer if the phone is in deep sleep) to start.

### Building the APKs

`android/build-apks.ps1` builds both apps on Windows without Gradle or Android Studio. It needs a JDK 17+ and the Android SDK (`platforms;android-34`, `build-tools;34.0.0`):

```powershell
powershell -ExecutionPolicy Bypass -File android\build-apks.ps1
```

It writes `server/agents/HostPilot.apk` (technician app), `server/agents/HostPilotAgent.apk` (agent) and `server/agents/HostPilotAgent.json` (the agent's version, which the server offers to phones as an update). Commit those three files: the server serves them from the Docker image. Use `-Only agent` or `-Only app` to build one of them.

The first run creates a signing key at `%USERPROFILE%\.hostpilot\android-signing.jks`, with its password in `android-signing.properties` next to it. **Back up both files.** Android only installs an update over an installed app if it is signed with the same key. With a new key, every phone has to uninstall the app (and enroll again) first.

### Building with GitHub Actions

GitHub Actions builds it (`.github/workflows/android.yml`) whenever something under `android/` changes, or when you run the workflow by hand (**Actions → Android app → Run workflow**).

- The APK is attached to the run and published as the **android-latest** release: `https://github.com/<owner>/<repo>/releases/download/android-latest/HostPilot.apk`.
- If the repository is private, you must be signed in to GitHub to download it.

To install it, open that link on the phone, allow "install unknown apps" for the browser, then enter your server address (for example `https://rmm.example.com`).

To keep updates installing over the old version, every build has to be signed with the same key. Create one once with `keytool`, which comes with any JDK:

```powershell
keytool -genkeypair -keystore hostpilot-release.jks -storetype PKCS12 -alias hostpilot -keyalg RSA -keysize 3072 -validity 10000 -dname "CN=HostPilot RMM"
[Convert]::ToBase64String([IO.File]::ReadAllBytes("hostpilot-release.jks")) | Set-Clipboard
```

Then add these repository secrets under **Settings → Secrets and variables → Actions**:

- `ANDROID_KEYSTORE_BASE64`: the clipboard contents
- `ANDROID_KEYSTORE_PASSWORD`: the keystore password
- `ANDROID_KEY_ALIAS`: `hostpilot`

Keep the `.jks` file and its password safe, and don't commit them; `.gitignore` already excludes `*.jks`. Without the secrets, builds are signed with a throw-away debug key, so you have to uninstall the app before installing each new build.

The GitHub build is the technician app only, and it's signed with the secrets' key, not the `build-apks.ps1` key. A phone can't update from one to the other without uninstalling first, so pick one way and stay with it. You can also open `android/` in Android Studio, which builds both modules (`app` and `agent`).

## Configuration

Set environment variables in `.env`:

| Variable | Default | |
|---|---|---|
| `ADMIN_USER` / `ADMIN_PASSWORD` | `admin` / random | First-run admin only |
| `PUBLIC_URL` | from request | URL embedded in install commands |
| `PORT` | `8080` | |
| `DATA_DIR` | `/data` | SQLite location |
| `TRUST_PROXY` | `true` | Honour `X-Forwarded-For` for client IPs |
| `VAULT_KEY` | generated | Key for the password vault (64 hex characters or any long passphrase). Without it, a key is generated once into `DATA_DIR/vault.key`: **back that file up with the database**, or stored passwords can't be decrypted. |

Thresholds, check-in interval, retention, warranty alerts, the support portal and the webhook URL are under **Settings** in the UI.

## Users, sign-in and permissions

All of these are under **Settings** in the console.

- **Two-factor sign-in:** each user turns it on under **Settings → My account**, using any TOTP authenticator app. **Settings → Security & sign-in → Two-factor sign-in: Required** makes everyone set it up at their next sign-in. You must have it yourself before you can require it. Admins can reset a user's 2FA if they lose their phone.
- **Single sign-on (OpenID Connect):** register HostPilot with your identity provider as a web app, with redirect URI `https://<server>/sso/callback`. Then enter the issuer URL, client ID and secret under **Security & sign-in**.
  - **Matching:** people are matched to HostPilot users by email. Turn on *create an account* to let anyone from your identity provider in, with the role you choose.
  - **Second factor:** SSO users get theirs from the identity provider.
- **Who sees and does what (Settings → Users):**
  - **Role:** viewer, tech or admin.
    - **Viewer:** sees, changes nothing.
    - **Tech:** every feature except managing HostPilot users. Techs can't add, edit or remove users, open the audit log, or change single sign-on. Everything else is theirs, including Settings, policies, patching, monitors, schedules, admins-only scripts and approving other people's jobs.
    - **Admin:** everything.
  - **Techs see the devices they added:** a device belongs to whoever made the install token it was installed with. Each tech's client page shows only their own install tokens.
    - A tech sees every client and its client-wide tickets, contacts and documents.
    - Of the devices, a tech sees only their own, plus any an admin ticks for them (below).
    - Tickets, documents and vault passwords attached to a device follow that device.
    - Devices installed before this existed, or with an admin's token, show to admins only until an admin ticks them for a tech. A device's overview shows who added it.
  - **Shared setup:** policies, patch policies, monitors, schedules, groups and Settings are shared. A tech changing one changes it for every device.
    - Inside those pages, a tech only sees their own devices.
    - Saving keeps the devices they can't see.
    - "Run now" on a policy or monitor only reaches their devices.  - **Whole clients:** limits a user to some customers. Everything of other customers simply doesn't exist for them: devices, alerts, tickets, jobs, search and dashboard.
  - **Single devices:** tick individual devices (with a filter box) to give a user just those. They see the tickets, alerts, jobs, chats, screenshots, documents and vault passwords of those devices. Their clients show in the client list with only those devices. Client-wide things stay hidden: client tickets, enrollment tokens, adding contacts.
  - **Both together:** the user sees the union. For viewers, nothing ticked in either list means everything; for techs it means only the devices they added. Admins always see everything.
  - **Fleet-wide pages:** a viewer limited in either way doesn't get pages that span every customer: Patch manager, Monitors, Role monitoring, Policies, Automation (schedules), Network scans, Warranty and Reports. The menu hides them and the server refuses them.
  - **Per-action permissions for a tech:** remote control, terminal, file transfer, running scripts, and changing policies, monitors, groups and schedules.
  - **Fleet-wide switches:** under Security, these turn remote control, terminal or file transfer off for everybody.
- **Disable account:** signs the user out everywhere at once and stops their API keys. Their history stays readable.
- **Approvals:** a tech's script waits when it is marked *needs approval*, or when it targets more devices than the limit under Security. An admin or another tech who can see all its devices approves it, never the person who asked. Admins with an email address are told.
- **Audit log (Settings → Audit log):** filter it and export it to CSV. It is kept 365 days unless changed under Security.

## Alerts, email and routing

- **Email:** set up SMTP under **Settings → Email & alerts** (STARTTLS, TLS or an internal relay). "Email every new alert to" sends everything to one address, such as a helpdesk mailbox.
- **Routing rules:** these send specific alerts elsewhere. They are checked from the top for each new alert.
  - **Match on:** client, site, tag, severity, alert type (`offline`, `disk`, `monitor:*`, `service:*`, `patch-failed`, `autostart`…).
  - **Then:** email, post to that rule's own webhook, assign to a person, open a ticket, or stop.
  - **Recovery:** "resolved" notices go to the same places.
- **Escalation:** critical alerts nobody acknowledged within N minutes go to the escalation address, once. Rules can escalate their own alerts.
- **In the Alerts list:**
  - **Acknowledge:** records who did it and when.
  - **⋯ → Assign / Snooze:** a snoozed alert leaves the active list and isn't escalated until it wakes up.
  - **Assigned to me:** the alerts assigned to you.
  - **Export CSV:** the alert history.
- **Maintenance mode:** set on the device's Settings tab. It can end by itself after 1 hour to 1 week.
- **Depends on:** also on the device's Settings tab. Name the router, firewall or host a device reaches the network through. While that device is offline, the ones behind it don't raise offline alerts of their own.
- **Weekly report:** set an address under **Email & alerts** to get a summary of devices, alerts, patching, failed jobs and stale devices every week.

## Groups, tags, sites and custom fields

- **Tags, site and custom fields:** set them on a device's Settings tab, or for many devices at once (Devices → select → *Edit tags / site*). Define custom fields under **Settings → Custom fields**. An enrollment token can carry a site, so new devices land in the right one.
- **Device groups (Devices → Groups):** saved filters on client, site, tag, platform, device type, OS, hostname, model, IP, signed-in user, online state, installed software or any custom field. Devices join and leave by themselves.
  - **Filtering:** pick a group to filter the device list.
  - **As a target:** use a group for scripts on a schedule (Automation), monitors, configuration policies and patch policies.
  - **Exceptions:** those three can also list devices they never apply to.
- **Staged patch rollout:** give a pilot group's patch policy no delay and the broad policy *approve only after N days* (for example 7). Put the pilot policy above the broad one, so the pilot devices take updates first.
- **Device health (Devices → Health):** possible duplicate records (same serial, network adapter or name), devices not seen for 30+ days, agents not up to date, and devices without an inventory.
- **CSV exports:** devices (all inventory and custom fields), software, missing updates, alerts, jobs and device history. Use the Export buttons, or `GET /api/export/<kind>`.

## Scripts: parameters, secrets, versions, retries

- **Parameters:** each parameter is asked when the script runs and becomes a variable: `$Name` in PowerShell, `Name` in bash/sh/python, `%Name%` in cmd. Mark a parameter *secret* to hide its value in job history and mask it out of the output.
- **Password vault entries:** write `{{vault:Entry name}}` (or `{{vault:Entry name.username}}`) in a script. HostPilot fills in that entry of the device's client, or a general one, when it sends the job. History keeps the placeholder, and the password is masked out of the output.
- **Version history:** every save keeps the previous version (the last 50). You can view or restore them.
- **Who may run it:** admins can make a script admins-only, or make technicians' runs wait for approval.
- **Retries:** when running a script, *If it fails, try again* retries up to three times.

## Operations

- **Offline devices:** jobs for an offline device are queued and run when it reconnects, for up to 7 days. After that they expire.
  - **Live features don't queue:** remote control, terminal, the live view and connection monitoring need the device online.
  - **Reboot and shut down** are only offered for online devices.
- **Interrupted jobs:** a job that was running when the device went away is marked *lost* once its timeout plus 10 minutes has passed. *Retry on failure* starts it again.
- **Monitors:** they skip offline devices, except the offline monitor itself, and keep their last state until the device is back.
- **Agent updates:** agents update themselves when the server's agent changes, but only while no job is running on them. The update is checked against the version's hash before it replaces the running agent.

## Requirements, ports and proxies

- **Server:** Docker, or Node.js 22.13+. One TCP port: 8080 by default, or 80/443 with the bundled Caddy.
  - **Traffic:** everything is HTTPS. The remote-control viewer and the terminal also use WebSocket upgrades on the same port.
  - **Behind a proxy:** forward WebSockets for `/ws/remote` and `/ws/terminal`, allow read timeouts of 60 s or more (agents long-poll for up to 30 s), and don't buffer responses.
- **Agents:** outbound HTTPS to the server only. Nothing listens on the device and no inbound ports are needed.
  - **Windows:** PowerShell 5.1.
  - **Linux:** bash, curl and systemd.
  - **macOS:** bash and curl.
  - **pfSense / BusyBox:** sh plus curl or wget.
  - **Android:** Android 8+.
  - **Web proxies:** agents follow the usual proxy settings of their HTTP client (Windows' default system proxy; curl and wget honour `https_proxy`).
- **Outbound from the server, optional:**
  - your SMTP server
  - webhook URLs
  - your OpenID Connect provider
  - DNS for reverse lookups in the connection monitor
  - GitHub, only if you build the Android app there

## Data, retention and leaving

- **Where data lives:** everything is in one SQLite database in `DATA_DIR` (`/data` in Docker), plus `vault.key` if `VAULT_KEY` isn't set. Back up that folder.
- **Retention:** these are under Settings.
  - **Metrics:** 14 days.
  - **Job output:** 30 days.
  - **Connection log:** 30 days.
  - **Audit log:** 365 days.
  - **Resolved alerts:** 90 days.
  - **Device history:** 365 days.
- **Export and offboarding:** use the CSV exports or the REST API (user menu → API reference). Removing a device record deletes its history. *Uninstall agent* removes the agent from the device first.
- **Availability and support:** HostPilot is self-hosted, so its availability is your server's. There is no vendor service behind it.
- **Licensing:** it's your own software. There are no per-endpoint, per-technician or module licences, and no feature costs extra.
- **Feature checklist:** what HostPilot does and doesn't do against a typical RMM evaluation list is in [FEATURES.md](FEATURES.md).

## Scale notes

A single container with SQLite in WAL mode comfortably handles hundreds to a few thousand agents at the default 60 s check-in. For larger fleets, raise the check-in interval and put the data volume on SSD.

## Running without Docker

```bash
cd server
node --version   # 22.13+ required
ADMIN_PASSWORD='change-me-please' npm start
```

## Not included (yet)

Remote desktop for Linux *desktops* (X11/Wayland), major OS version upgrades (e.g. Windows 10 → 11, Ubuntu release upgrades), backup, MDM for phones, automatic warranty lookups through vendor APIs (Dell/Lenovo/HP need API keys; HostPilot links to their warranty pages instead), and billing aren't included. Ticketing is built in; an external PSA can be fed through the webhook or the API.
