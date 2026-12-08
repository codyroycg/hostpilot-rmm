package com.hostpilot.agent;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;

/** Notification channels and the notifications the agent shows. */
final class Notif {
    private Notif() {}

    static final String CH_STATUS = "status";
    static final String CH_ALERTS = "alerts";

    static final int ID_STATUS = 1;
    static final int ID_RING = 2;
    static final int ID_UPDATE = 3;
    static final int ID_REMOVED = 4;
    static final int ID_REMOTE = 5;
    private static int nextMessageId = 100;

    static void ensureChannels(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm.getNotificationChannel(CH_STATUS) == null) {
            NotificationChannel s = new NotificationChannel(CH_STATUS, "Connection status", NotificationManager.IMPORTANCE_MIN);
            s.setDescription("The always-on notification that keeps the HostPilot agent running");
            s.setShowBadge(false);
            nm.createNotificationChannel(s);
        }
        if (nm.getNotificationChannel(CH_ALERTS) == null) {
            NotificationChannel a = new NotificationChannel(CH_ALERTS, "Messages from IT", NotificationManager.IMPORTANCE_HIGH);
            a.setDescription("Messages from your IT team, update offers and the locate sound");
            nm.createNotificationChannel(a);
        }
    }

    static PendingIntent openApp(Context c) {
        Intent i = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return PendingIntent.getActivity(c, 0, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static Notification status(Context c, String text) {
        ensureChannels(c);
        return new Notification.Builder(c, CH_STATUS)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("Managed by your IT team")
                .setContentText(text)
                .setOngoing(true)
                .setShowWhen(false)
                .setContentIntent(openApp(c))
                .build();
    }

    static boolean enabled(Context c) {
        return c.getSystemService(NotificationManager.class).areNotificationsEnabled();
    }

    static void message(Context c, String title, String text) {
        ensureChannels(c);
        Notification n = new Notification.Builder(c, CH_ALERTS)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setContentIntent(openApp(c))
                .build();
        c.getSystemService(NotificationManager.class).notify(nextMessageId++, n);
    }

    /** "File received": tapping opens it (Android 10+, where it's in Downloads), otherwise the app. */
    static void fileSaved(Context c, String name, Uri uri, String mime) {
        if (!enabled(c)) return;
        ensureChannels(c);
        PendingIntent tap = openApp(c);
        if (uri != null) {
            Intent view = new Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            tap = PendingIntent.getActivity(c, 6 + (nextMessageId % 1000), Intent.createChooser(view, name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        }
        Notification n = new Notification.Builder(c, CH_ALERTS)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("File received from IT")
                .setContentText(name + (uri != null ? " · saved in Downloads" : ""))
                .setAutoCancel(true)
                .setContentIntent(tap)
                .build();
        c.getSystemService(NotificationManager.class).notify(nextMessageId++, n);
    }

    static void ringing(Context c, int seconds) {
        ensureChannels(c);
        PendingIntent stop = PendingIntent.getBroadcast(c, 1, new Intent(c, ActionReceiver.class).setAction(ActionReceiver.STOP_RING),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new Notification.Builder(c, CH_ALERTS)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("Your IT team is locating this device")
                .setContentText("Ringing for " + seconds + " seconds. Tap Stop to silence it.")
                .setCategory(Notification.CATEGORY_ALARM)
                .setOngoing(true)
                .setContentIntent(stop)
                .addAction(new Notification.Action.Builder(null, "Stop", stop).build())
                .build();
        c.getSystemService(NotificationManager.class).notify(ID_RING, n);
    }

    /** Shown for as long as a technician is viewing / controlling the screen. */
    static void remoteActive(Context c) {
        ensureChannels(c);
        PendingIntent stop = PendingIntent.getBroadcast(c, 4, new Intent(c, ActionReceiver.class).setAction(ActionReceiver.STOP_REMOTE),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new Notification.Builder(c, CH_ALERTS)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("Your IT team is viewing this screen")
                .setContentText("They can see and control it. Tap Stop to end the session.")
                .setCategory(Notification.CATEGORY_STATUS)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .addAction(new Notification.Action.Builder(null, "Stop", stop).build())
                .setContentIntent(openApp(c))
                .build();
        c.getSystemService(NotificationManager.class).notify(ID_REMOTE, n);
    }

    static void cancel(Context c, int id) {
        c.getSystemService(NotificationManager.class).cancel(id);
    }

    static void update(Context c, String server, String versionName) {
        ensureChannels(c);
        Intent dl = new Intent(Intent.ACTION_VIEW, Uri.parse(server + "/agent/android.apk")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Notification n = new Notification.Builder(c, CH_ALERTS)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("HostPilot Agent update available")
                .setContentText("Tap to download " + (versionName == null || versionName.isEmpty() ? "the new version" : versionName) + ", then open it to install.")
                .setAutoCancel(true)
                .setContentIntent(PendingIntent.getActivity(c, 2, dl, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT))
                .build();
        c.getSystemService(NotificationManager.class).notify(ID_UPDATE, n);
    }

    static void removed(Context c) {
        ensureChannels(c);
        Intent del = new Intent(Intent.ACTION_DELETE, Uri.parse("package:" + c.getPackageName())).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Notification n = new Notification.Builder(c, CH_ALERTS)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("This device is no longer managed")
                .setContentText("Your IT team removed it from HostPilot. Tap to uninstall the HostPilot Agent app.")
                .setAutoCancel(true)
                .setContentIntent(PendingIntent.getActivity(c, 3, del, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT))
                .build();
        c.getSystemService(NotificationManager.class).notify(ID_REMOVED, n);
    }
}
