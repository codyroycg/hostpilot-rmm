package com.hostpilot.agent;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.net.URI;
import java.text.DateFormat;
import java.util.Date;

/**
 * The agent: a foreground service that checks in with the HostPilot server every check-in interval, waits briefly
 * for commands, runs them and reports the results. An inexact "allow while idle" alarm brings it back while the
 * device is dozing, and BootReceiver starts it after a reboot or an app update.
 */
public class AgentService extends Service {
    private static final String TAG = "HostPilot";
    private static volatile AgentService instance;

    private final Object lock = new Object();
    private boolean kicked;
    private volatile boolean running;
    private Thread worker;
    private PowerManager.WakeLock wake;

    /** Starts the agent (no-op when it is already running). */
    static void start(Context c) {
        Intent i = new Intent(c, AgentService.class);
        try {
            c.startForegroundService(i);
        } catch (RuntimeException e) {
            // Android 12+ refuses to start foreground services from the background unless the app is exempt from
            // battery optimisation; the next alarm, boot or app launch tries again.
            Log.w(TAG, "could not start the agent service: " + e);
        }
    }

    /** Asks a running agent to check in now. */
    static void kick(Context c) {
        AgentService s = instance;
        if (s != null) s.wakeUp();
        else start(c);
    }

    static boolean isRunning() { return instance != null; }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        goForeground();
        wake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "HostPilot:agent");
        wake.setReferenceCounted(false);
        running = true;
        worker = new Thread(new Runnable() { @Override public void run() { loop(); } }, "hostpilot-agent");
        worker.start();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        goForeground(); // every startForegroundService() needs a matching startForeground()
        if (!Prefs.enrolled(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        wakeUp();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        instance = null;
        if (worker != null) worker.interrupt();
        if (wake != null && wake.isHeld()) wake.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    private void goForeground() {
        Notification n = Notif.status(this, statusText());
        if (Build.VERSION.SDK_INT >= 34) startForeground(Notif.ID_STATUS, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        else if (Build.VERSION.SDK_INT >= 29) startForeground(Notif.ID_STATUS, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        else startForeground(Notif.ID_STATUS, n);
    }

    private String statusText() {
        String host = Prefs.server(this);
        try { host = new URI(host).getHost(); } catch (Exception ignored) { }
        String err = Prefs.lastError(this);
        long ok = Prefs.lastOk(this);
        if (err != null) return (err.startsWith("Server error") ? host + ": " : "Can't reach " + host + ": ") + err;
        if (ok > 0) return "Connected to " + host + " · last check-in " + DateFormat.getTimeInstance(DateFormat.SHORT).format(new Date(ok));
        return "Connecting to " + host + "…";
    }

    private void wakeUp() {
        if (wake != null) wake.acquire(3 * 60 * 1000L);
        synchronized (lock) {
            kicked = true;
            lock.notifyAll();
        }
    }

    private void loop() {
        while (running) {
            if (!Prefs.enrolled(this)) break;
            wake.acquire(3 * 60 * 1000L);
            boolean again = false;
            try {
                again = cycle();
            } catch (Net.HttpError e) {
                if (e.code == 401) { // the server no longer knows this device (deleted in the console)
                    removed("The device was removed from HostPilot.");
                    break;
                }
                Prefs.error(this, e.getMessage());
            } catch (IOException e) {
                Prefs.error(this, e.getMessage() == null ? e.toString() : e.getMessage());
            } catch (Throwable t) {
                Log.e(TAG, "check-in failed", t);
                Prefs.error(this, t.toString());
            } finally {
                refreshNotification();
                if (wake.isHeld()) wake.release();
            }
            if (!running) break;
            int secs = Prefs.interval(this);
            scheduleAlarm(secs);
            synchronized (lock) {
                try {
                    if (!kicked && !again) lock.wait(secs * 1000L);
                } catch (InterruptedException e) {
                    break;
                }
                kicked = false;
            }
        }
        stopSelf();
    }

    /** One check-in: report status, then fetch and run commands. Returns true to check in again right away. */
    private boolean cycle() throws IOException, JSONException {
        String checkinError = null;
        try {
            JSONObject r = Net.call(this, "POST", "/api/agent/checkin", Inventory.checkin(this), 30000);
            int interval = Math.max(15, Math.min(3600, r.optInt("checkin_seconds", 60)));
            Prefs.ok(this, interval);
        } catch (Net.HttpError e) {
            // the server answered but couldn't take the status report: still fetch commands so Ring, Lock… keep working
            if (e.code == 401 || e.code < 500) throw e;
            checkinError = "Server error during check-in (" + e.getMessage() + ")";
        }
        boolean interactive = getSystemService(PowerManager.class).isInteractive();
        boolean again = false;
        for (int round = 0; round < 5 && running; round++) {
            // while the screen is on, wait up to 20 s for a command so they arrive almost instantly
            int wait = round == 0 && interactive ? 20 : 0;
            JSONObject p = Net.call(this, "GET", "/api/agent/poll?wait=" + wait, null, (wait + 30) * 1000);
            offerUpdate(p.optString("version", ""), p.optString("version_name", ""));
            if (p.optBoolean("want_inventory")) sendInventory();
            JSONArray jobs = p.optJSONArray("jobs");
            if (jobs == null || jobs.length() == 0) break;
            for (int i = 0; i < jobs.length() && running; i++) {
                if (runJob(jobs.getJSONObject(i))) again = true;
                if (!Prefs.enrolled(this)) return false;
            }
        }
        if (checkinError != null) Prefs.error(this, checkinError);
        return again;
    }

    private void sendInventory() throws IOException, JSONException {
        JSONObject b = new JSONObject();
        b.put("software", Inventory.apps(this));
        Net.call(this, "POST", "/api/agent/inventory", b, 60000);
    }

    /** Runs one job and reports it. Returns true when the device should check in again right away. */
    private boolean runJob(JSONObject job) throws IOException, JSONException {
        String id = job.getString("id");
        String shell = job.optString("shell");
        Commands.Result res;
        boolean uninstall = false;
        switch (shell) {
            case "_android":
                res = Commands.run(this, job.optString("body"));
                break;
            case "_remote":
                res = RemoteSession.startFromJob(this, job.optString("body"));
                break;
            case "_update":
                long offered = Prefs.offeredVersion(this);
                if (offered > BuildConfig.VERSION_CODE) {
                    Notif.update(this, Prefs.server(this), "");
                    res = Commands.Result.ok("An update notification is showing on the device. Android only installs apps when the user taps it and confirms.");
                } else {
                    res = Commands.Result.ok("The HostPilot Agent app is already up to date (" + BuildConfig.VERSION_NAME + ").");
                }
                break;
            case "_uninstall":
                res = Commands.Result.ok("Removed from HostPilot. The device shows a notification to uninstall the app (Android asks the user to confirm).");
                uninstall = true;
                break;
            default:
                res = Commands.Result.fail("Android devices can't run " + (shell.startsWith("_") ? "this" : shell) + " scripts. Use the device page's Ring, Lock, Locate and Message buttons.");
        }
        JSONObject b = new JSONObject();
        b.put("job_id", id);
        b.put("exit_code", res.code);
        b.put("stdout", res.out);
        b.put("stderr", res.err);
        Net.call(this, "POST", "/api/agent/result", b, 30000);
        if (uninstall) {
            removed(null);
            return false;
        }
        return res.checkinAgain;
    }

    private void offerUpdate(String version, String name) {
        long v;
        try { v = Long.parseLong(version); } catch (NumberFormatException e) { return; }
        Prefs.setOfferedVersion(this, v);
        if (v > BuildConfig.VERSION_CODE && Prefs.notifiedVersion(this) != v) {
            Prefs.setNotifiedVersion(this, v);
            Notif.update(this, Prefs.server(this), name);
        }
    }

    /** Stops managing the device: forgets the credentials, gives up remote lock and offers to uninstall the app. */
    private void removed(String why) {
        Prefs.forget(this, why == null ? "Your IT team removed this device from HostPilot." : why);
        try {
            getSystemService(DevicePolicyManager.class).removeActiveAdmin(new ComponentName(this, AdminReceiver.class));
        } catch (RuntimeException ignored) { }
        Notif.removed(this);
        running = false;
        cancelAlarm();
    }

    private void refreshNotification() {
        if (!running) return;
        try {
            getSystemService(NotificationManager.class).notify(Notif.ID_STATUS, Notif.status(this, statusText()));
        } catch (RuntimeException ignored) { }
    }

    private PendingIntent alarmIntent() {
        return PendingIntent.getBroadcast(this, 0, new Intent(this, AlarmReceiver.class),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private void scheduleAlarm(int secs) {
        // a few seconds after the loop's own timer, so it only matters when the device is asleep
        getSystemService(AlarmManager.class).setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP,
                SystemClock.elapsedRealtime() + secs * 1000L + 10000, alarmIntent());
    }

    private void cancelAlarm() {
        getSystemService(AlarmManager.class).cancel(alarmIntent());
    }
}
