package com.hostpilot.agent;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.os.BatteryManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.DateFormat;
import java.util.Date;

/**
 * HostPilot status on a smart watch. Basic watches (a Matast T60 with GloryFit, and most others) can't run apps, but
 * their phone app mirrors the phone's notifications to the watch. So the agent posts a short status notification:
 * connected or not, last check-in, open alerts, privacy mode, pending update, phone battery. The watch's phone app
 * must have notifications for "HostPilot Agent" switched on.
 *
 * It's posted when a technician presses "Show on watch", when the user taps it in the app, and (with automatic
 * updates on) whenever the status changes.
 */
final class WatchInfo {
    private WatchInfo() {}

    static final String CH_WATCH = "watch";
    static final int ID_WATCH = 7;
    private static final long OFFLINE_AFTER = 5 * 60_000L;

    /** Automatic updates, as the server last reported them (set in the app or on the device page). */
    static boolean auto(Context c) { return Prefs.get(c).getBoolean("watch_auto", false); }

    /** After a successful check-in: the server's "watch" block (alerts, client, settings). */
    static void fromCheckin(Context c, JSONObject w) {
        if (w == null) return;
        Prefs.get(c).edit().putString("watch_info", w.toString()).putBoolean("watch_auto", w.optBoolean("auto")).apply();
        if (w.optBoolean("auto")) postIfChanged(c);
    }

    /** After a failed check-in: tell the watch once that the phone lost the server (automatic updates only). */
    static void checkinFailed(Context c) {
        if (!auto(c)) return;
        long ok = Prefs.lastOk(c);
        if (ok > 0 && System.currentTimeMillis() - ok > OFFLINE_AFTER) postIfChanged(c);
    }

    /** Posts the status now. Returns an error message, or null when it was posted. */
    static String show(Context c) {
        if (!Notif.enabled(c)) return "Notifications are turned off for HostPilot Agent on this phone, so nothing can reach the watch.";
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        NotificationChannel ch = channel(c);
        if (ch.getImportance() == NotificationManager.IMPORTANCE_NONE) return "The \"Watch status\" notifications are turned off for HostPilot Agent on this phone.";
        String[] t = text(c);
        Notification n = new Notification.Builder(c, CH_WATCH)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(t[0])
                .setContentText(t[1].replace('\n', ' ').trim())
                .setStyle(new Notification.BigTextStyle().bigText(t[1]))
                .setCategory(Notification.CATEGORY_STATUS)
                .setAutoCancel(true)
                .setShowWhen(true)
                .setContentIntent(Notif.openApp(c))
                .build();
        // cancel first: watch apps forward a notification when it's posted, and some ignore updates to one already shown
        nm.cancel(ID_WATCH);
        nm.notify(ID_WATCH, n);
        Prefs.get(c).edit().putString("watch_sig", signature(c)).putLong("watch_shown", System.currentTimeMillis()).apply();
        return null;
    }

    private static void postIfChanged(Context c) {
        String sig = signature(c);
        if (sig.equals(Prefs.get(c).getString("watch_sig", ""))) return;
        show(c);
    }

    private static NotificationChannel channel(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        NotificationChannel ch = nm.getNotificationChannel(CH_WATCH);
        if (ch == null) {
            // default importance: makes a sound / buzz, which is what most watch apps need before they forward it
            ch = new NotificationChannel(CH_WATCH, "Watch status", NotificationManager.IMPORTANCE_DEFAULT);
            ch.setDescription("HostPilot status sent to your smart watch through its phone app");
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        return ch;
    }

    private static boolean online(Context c) {
        long ok = Prefs.lastOk(c);
        return ok > 0 && System.currentTimeMillis() - ok < OFFLINE_AFTER;
    }

    private static JSONObject info(Context c) {
        try { return new JSONObject(Prefs.get(c).getString("watch_info", "{}")); } catch (Exception e) { return new JSONObject(); }
    }

    /** What, when it changes, is worth a buzz on the wrist. */
    private static String signature(Context c) {
        JSONObject w = info(c);
        return (online(c) ? "on" : "off") + "|" + Prefs.privacy(c) + "|" + w.optInt("alerts") + "|" + w.optBoolean("update") + "|" + w.optBoolean("maintenance");
    }

    /** [title, text]: short lines, plain ASCII, because small watch screens often can't show symbols. */
    static String[] text(Context c) {
        JSONObject w = info(c);
        boolean on = online(c);
        DateFormat tf = DateFormat.getTimeInstance(DateFormat.SHORT);
        String title = "HostPilot: " + (!Prefs.enrolled(c) ? "not set up" : on ? "connected" : "offline");
        StringBuilder s = new StringBuilder();
        String client = w.optString("client", "");
        s.append(Inventory.deviceName(c)).append(client.isEmpty() ? "" : " - " + client).append('\n');
        long ok = Prefs.lastOk(c);
        if (ok > 0) s.append(on ? "Checked in " : "Last check-in ").append(tf.format(new Date(ok))).append('\n');
        if (!on && Prefs.lastError(c) != null) s.append(shorten(Prefs.lastError(c), 60)).append('\n');
        int alerts = w.optInt("alerts");
        if (alerts > 0) {
            s.append(alerts).append(alerts == 1 ? " open alert" : " open alerts");
            JSONArray top = w.optJSONArray("alert_top");
            if (top != null && top.length() > 0) s.append(": ").append(shorten(top.optString(0), 50));
            s.append('\n');
        } else if (on) s.append("No open alerts\n");
        if (w.optBoolean("maintenance")) s.append("Maintenance mode\n");
        if (Prefs.privacy(c)) s.append("Privacy mode on\n");
        if (w.optBoolean("update") || Prefs.offeredVersion(c) > BuildConfig.VERSION_CODE) s.append("Agent update available\n");
        try {
            int b = c.getSystemService(BatteryManager.class).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
            if (b > 0 && b <= 100) s.append("Phone battery ").append(b).append("%\n");
        } catch (RuntimeException ignored) { }
        s.append("Agent ").append(BuildConfig.VERSION_NAME);
        return new String[] { title, s.toString() };
    }

    private static String shorten(String s, int n) {
        s = s == null ? "" : s.replaceAll("\\s+", " ").trim();
        return s.length() <= n ? s : s.substring(0, n - 1) + "...";
    }
}
