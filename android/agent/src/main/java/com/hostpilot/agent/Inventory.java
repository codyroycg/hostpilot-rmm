package com.hostpilot.agent;

import android.Manifest;
import android.app.ActivityManager;
import android.app.KeyguardManager;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.TrafficStats;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Environment;
import android.os.PowerManager;
import android.os.StatFs;
import android.os.SystemClock;
import android.provider.Settings;
import android.telephony.TelephonyManager;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/** Collects what the agent reports: the check-in body (status, hardware, network, phone details) and the app list. */
final class Inventory {
    private Inventory() {}

    static String deviceName(Context c) {
        String n = null;
        try { n = Settings.Global.getString(c.getContentResolver(), Settings.Global.DEVICE_NAME); } catch (RuntimeException ignored) { }
        if (n == null || n.trim().isEmpty()) n = cap(Build.MANUFACTURER) + " " + Build.MODEL;
        return n.trim();
    }

    static JSONObject checkin(Context c) throws JSONException {
        JSONObject j = new JSONObject();
        j.put("hostname", deviceName(c));
        j.put("os_name", "Android " + Build.VERSION.RELEASE);
        String patch = Build.VERSION.SECURITY_PATCH;
        j.put("os_version", Build.VERSION.RELEASE + " (API " + Build.VERSION.SDK_INT + ")" + (patch == null || patch.isEmpty() ? "" : ", security patch " + patch));
        j.put("arch", Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : System.getProperty("os.arch"));
        j.put("cpu_model", soc());
        j.put("cpu_cores", Runtime.getRuntime().availableProcessors());
        j.put("manufacturer", cap(Build.MANUFACTURER));
        j.put("model", Build.MODEL);
        j.put("boot_time", System.currentTimeMillis() - SystemClock.elapsedRealtime());
        j.put("agent_version", BuildConfig.VERSION_NAME);
        j.put("is_virtual", isEmulator());
        j.put("form", c.getResources().getConfiguration().smallestScreenWidthDp >= 600 ? "tablet" : "phone");

        ActivityManager am = c.getSystemService(ActivityManager.class);
        ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
        am.getMemoryInfo(mi);
        if (mi.totalMem > 0) {
            j.put("ram_total", mi.totalMem);
            j.put("mem", Math.round(1000.0 * (mi.totalMem - mi.availMem) / mi.totalMem) / 10.0);
        }

        JSONArray disks = new JSONArray();
        disks.put(disk("Internal storage", Environment.getDataDirectory()));
        File[] ext = c.getExternalFilesDirs(null); // [0] is emulated internal storage; others are SD cards / USB drives
        for (int i = 1; ext != null && i < ext.length; i++) {
            if (ext[i] != null) disks.put(disk("SD card" + (ext.length > 2 ? " " + i : ""), ext[i]));
        }
        j.put("disks", disks);

        network(c, j);
        long rx = TrafficStats.getTotalRxBytes(), tx = TrafficStats.getTotalTxBytes();
        if (rx >= 0 && tx >= 0) { j.put("net_rx", rx); j.put("net_tx", tx); }
        j.put("mobile", mobile(c));
        return j;
    }

    private static JSONObject disk(String name, File path) throws JSONException {
        JSONObject d = new JSONObject();
        d.put("mount", name);
        try {
            StatFs s = new StatFs(path.getPath());
            d.put("total", s.getTotalBytes());
            d.put("free", s.getAvailableBytes());
        } catch (RuntimeException e) {
            d.put("total", 0);
            d.put("free", 0);
        }
        return d;
    }

    private static void network(Context c, JSONObject j) throws JSONException {
        JSONArray ips = new JSONArray();
        JSONArray ifaces = new JSONArray();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (ni.isLoopback()) continue;
                JSONArray addrs = new JSONArray();
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (a.isLoopbackAddress() || a.isLinkLocalAddress()) continue;
                    String s = a.getHostAddress();
                    int pct = s.indexOf('%');
                    if (pct > 0) s = s.substring(0, pct);
                    addrs.put(s);
                    if (a instanceof Inet4Address && ni.isUp()) ips.put(s);
                }
                if (addrs.length() == 0) continue;
                String name = ni.getName();
                JSONObject i = new JSONObject();
                i.put("name", name);
                i.put("kind", name.startsWith("wlan") || name.startsWith("swlan") ? "wifi"
                        : name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("seth") || name.startsWith("v4-rmnet") ? "cellular"
                        : name.startsWith("tun") || name.startsWith("ppp") || name.startsWith("ipsec") ? "vpn"
                        : name.startsWith("eth") ? "ethernet" : name.startsWith("bt-pan") ? "bluetooth" : "other");
                i.put("connected", ni.isUp());
                byte[] mac = ni.getHardwareAddress();
                if (mac != null && mac.length == 6) {
                    i.put("mac", String.format(Locale.US, "%02x:%02x:%02x:%02x:%02x:%02x", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]));
                }
                i.put("ips", addrs);
                ifaces.put(i);
            }
        } catch (Exception ignored) { }
        j.put("ip_addrs", ips);
        j.put("net_ifaces", ifaces);
    }

    /** Phone-specific details shown on the device's overview page. */
    static JSONObject mobile(Context c) throws JSONException {
        JSONObject m = new JSONObject();

        Intent bi = c.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        if (bi != null) {
            JSONObject b = new JSONObject();
            int level = bi.getIntExtra(BatteryManager.EXTRA_LEVEL, -1), scale = bi.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
            if (level >= 0 && scale > 0) b.put("level", Math.round(100f * level / scale));
            int status = bi.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
            b.put("charging", status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL);
            int plugged = bi.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0);
            b.put("plugged", plugged == BatteryManager.BATTERY_PLUGGED_AC ? "charger" : plugged == BatteryManager.BATTERY_PLUGGED_USB ? "USB"
                    : plugged == BatteryManager.BATTERY_PLUGGED_WIRELESS ? "wireless" : "");
            b.put("health", health(bi.getIntExtra(BatteryManager.EXTRA_HEALTH, 0)));
            int temp = bi.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Integer.MIN_VALUE);
            if (temp != Integer.MIN_VALUE) b.put("temp_c", temp / 10.0);
            m.put("battery", b);
        }

        JSONObject s = new JSONObject();
        KeyguardManager km = c.getSystemService(KeyguardManager.class);
        s.put("screen_lock", km != null && km.isDeviceSecure());
        DevicePolicyManager dpm = c.getSystemService(DevicePolicyManager.class);
        int enc = dpm.getStorageEncryptionStatus();
        s.put("encrypted", enc == DevicePolicyManager.ENCRYPTION_STATUS_ACTIVE || enc == DevicePolicyManager.ENCRYPTION_STATUS_ACTIVE_PER_USER
                || enc == DevicePolicyManager.ENCRYPTION_STATUS_ACTIVE_DEFAULT_KEY);
        s.put("patch", Build.VERSION.SECURITY_PATCH);
        s.put("dev_options", globalInt(c, Settings.Global.DEVELOPMENT_SETTINGS_ENABLED) == 1);
        s.put("usb_debugging", globalInt(c, Settings.Global.ADB_ENABLED) == 1);
        s.put("rooted", rooted());
        m.put("security", s);

        JSONObject p = new JSONObject();
        p.put("notifications", Notif.enabled(c));
        p.put("location", granted(c, Manifest.permission.ACCESS_FINE_LOCATION) || granted(c, Manifest.permission.ACCESS_COARSE_LOCATION));
        p.put("background_location", Build.VERSION.SDK_INT < 29 || granted(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION));
        PowerManager pm = c.getSystemService(PowerManager.class);
        p.put("battery_unrestricted", pm.isIgnoringBatteryOptimizations(c.getPackageName()));
        p.put("lock", dpm.isAdminActive(new ComponentName(c, AdminReceiver.class)));
        p.put("remote", RemoteService.isEnabled(c));
        p.put("screen_view", Build.VERSION.SDK_INT >= 30); // screenshots from the accessibility service
        m.put("agent", p);

        try {
            TelephonyManager tm = c.getSystemService(TelephonyManager.class);
            if (tm != null) {
                String op = tm.getNetworkOperatorName(), sim = tm.getSimOperatorName();
                if (op != null && !op.isEmpty()) m.put("carrier", op);
                if (sim != null && !sim.isEmpty()) m.put("sim", sim);
            }
        } catch (RuntimeException ignored) { }
        m.put("connection", connection(c));
        m.put("android_id", Settings.Secure.getString(c.getContentResolver(), Settings.Secure.ANDROID_ID));
        m.put("sdk", Build.VERSION.SDK_INT);
        m.put("build", Build.DISPLAY);
        String fix = Prefs.fix(c);
        if (fix != null) {
            try { m.put("location", new JSONObject(fix)); } catch (JSONException ignored) { }
        }
        return m;
    }

    /** Installed apps (user-installed and updated system apps; untouched system components are left out). */
    static JSONArray apps(Context c) throws JSONException {
        PackageManager pm = c.getPackageManager();
        JSONArray out = new JSONArray();
        List<PackageInfo> list = pm.getInstalledPackages(0);
        for (PackageInfo pi : list) {
            ApplicationInfo ai = pi.applicationInfo;
            if (ai == null) continue;
            boolean system = (ai.flags & ApplicationInfo.FLAG_SYSTEM) != 0;
            boolean updated = (ai.flags & ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0;
            if (system && !updated) continue;
            JSONObject a = new JSONObject();
            CharSequence label = pm.getApplicationLabel(ai);
            a.put("name", label == null ? pi.packageName : label.toString());
            a.put("version", pi.versionName != null ? pi.versionName
                    : String.valueOf(Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode));
            a.put("publisher", source(pm, pi.packageName, system) + " · " + pi.packageName);
            // install date, where the app lives, and the size of its APK files (app data isn't included:
            // reading that needs the usage-access permission)
            a.put("installed", pi.firstInstallTime);
            if (ai.sourceDir != null) {
                a.put("location", new java.io.File(ai.sourceDir).getParent());
                long size = new java.io.File(ai.sourceDir).length();
                if (ai.splitSourceDirs != null) for (String s : ai.splitSourceDirs) size += new java.io.File(s).length();
                if (size > 0) a.put("size", size);
            }
            out.put(a);
        }
        return out;
    }

    private static String source(PackageManager pm, String pkg, boolean system) {
        String inst = null;
        try {
            if (Build.VERSION.SDK_INT >= 30) inst = pm.getInstallSourceInfo(pkg).getInstallingPackageName();
            else inst = pm.getInstallerPackageName(pkg);
        } catch (Exception ignored) { }
        if (inst == null) return system ? "Preinstalled" : "Sideloaded";
        switch (inst) {
            case "com.android.vending": return "Google Play";
            case "com.sec.android.app.samsungapps": return "Galaxy Store";
            case "com.amazon.venezia": return "Amazon Appstore";
            case "com.huawei.appmarket": return "AppGallery";
            case "org.fdroid.fdroid": return "F-Droid";
            case "com.google.android.packageinstaller":
            case "com.android.packageinstaller": return "Sideloaded";
            default: return inst;
        }
    }

    private static String connection(Context c) {
        try {
            ConnectivityManager cm = c.getSystemService(ConnectivityManager.class);
            Network n = cm.getActiveNetwork();
            NetworkCapabilities caps = n == null ? null : cm.getNetworkCapabilities(n);
            if (caps == null) return "offline";
            String vpn = caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ? " (VPN)" : "";
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return "Wi-Fi" + vpn;
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) return "Mobile data" + vpn;
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return "Ethernet" + vpn;
            return vpn.isEmpty() ? "other" : "VPN";
        } catch (RuntimeException e) {
            return "";
        }
    }

    private static String soc() {
        if (Build.VERSION.SDK_INT >= 31) {
            String m = Build.SOC_MODEL, mf = Build.SOC_MANUFACTURER;
            if (m != null && !m.isEmpty() && !Build.UNKNOWN.equals(m)) return (mf == null || Build.UNKNOWN.equals(mf) ? "" : mf + " ") + m;
        }
        return Build.HARDWARE;
    }

    private static String health(int h) {
        switch (h) {
            case BatteryManager.BATTERY_HEALTH_GOOD: return "good";
            case BatteryManager.BATTERY_HEALTH_OVERHEAT: return "overheating";
            case BatteryManager.BATTERY_HEALTH_DEAD: return "dead";
            case BatteryManager.BATTERY_HEALTH_OVER_VOLTAGE: return "over voltage";
            case BatteryManager.BATTERY_HEALTH_UNSPECIFIED_FAILURE: return "failure";
            case BatteryManager.BATTERY_HEALTH_COLD: return "cold";
            default: return "unknown";
        }
    }

    static boolean granted(Context c, String perm) {
        return c.checkSelfPermission(perm) == PackageManager.PERMISSION_GRANTED;
    }

    private static int globalInt(Context c, String key) {
        try { return Settings.Global.getInt(c.getContentResolver(), key, 0); } catch (RuntimeException e) { return 0; }
    }

    private static boolean rooted() {
        String[] paths = { "/system/bin/su", "/system/xbin/su", "/sbin/su", "/su/bin/su", "/system/app/Superuser.apk", "/data/adb/magisk" };
        for (String p : paths) if (new File(p).exists()) return true;
        return Build.TAGS != null && Build.TAGS.contains("test-keys");
    }

    private static boolean isEmulator() {
        String f = Build.FINGERPRINT == null ? "" : Build.FINGERPRINT;
        return f.startsWith("generic") || f.contains("emulator") || "goldfish".equals(Build.HARDWARE) || "ranchu".equals(Build.HARDWARE)
                || Build.MODEL.contains("sdk_gphone") || Build.MODEL.contains("Android SDK built for");
    }

    private static String cap(String s) {
        if (s == null || s.isEmpty()) return "";
        return Character.toUpperCase(s.charAt(0)) + s.substring(1);
    }
}
