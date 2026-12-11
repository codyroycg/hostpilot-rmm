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
 * The agent: a foreground service that keeps a command poll open to the HostPilot server (so Ring, Lock, Unlock and
 * messages arrive within a second or two, app open or not, screen on or off), checks in with its status every
 * check-in interval, runs commands and reports the results. An "allow while idle" alarm is the backstop while the
 * device dozes, and BootReceiver starts it after a reboot or an app update.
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
        Net.Call l = listening;
        if (l != null) l.abort(); // stop waiting for commands and check in now
    }

    /*
     * Commands reach the phone through a request that is always open: the server answers it the moment a technician
     * sends Ring, Lock, Unlock or a message, and the incoming answer wakes the phone even when it is asleep in Doze
     * (a foreground service keeps network access there). Without it, commands only arrived at the next check-in,
     * which Android delays to every 9+ minutes while the screen is off, so they seemed to work only with the app open.
     * Check-ins (status, battery, location…) run on their own timer between the polls.
     */
    private static final int LISTEN_SCREEN_ON = 25;   // seconds a poll stays open while the screen is on
    private static final int LISTEN_SCREEN_OFF = 55;  // and while it is off (under the 90-100 s limit of Caddy / Cloudflare)
    private static final int CHECKIN_SCREEN_OFF = 300; // status reports at most every 5 minutes while the screen is off

    private volatile Net.Call listening;

    private void loop() {
        long nextCheckin = 0;
        int failures = 0;
        while (running) {
            if (!Prefs.enrolled(this)) break;
            wake.acquire(3 * 60 * 1000L);
            boolean kick;
            synchronized (lock) {
                kick = kicked;
                kicked = false;
            }
            try {
                if (kick || failures > 0 || SystemClock.elapsedRealtime() >= nextCheckin) {
                    boolean again = cycle();
                    nextCheckin = again ? 0 : SystemClock.elapsedRealtime() + checkinGap() * 1000L;
                }
                failures = 0;
                if (running && nextCheckin > 0) {
                    if (listen(nextCheckin)) nextCheckin = 0;
                }
            } catch (Throwable t) {
                if (failed(t)) break;
                failures++;
            } finally {
                listening = null;
                refreshNotification();
            }
            if (!running) break;
            if (failures > 0) {
                // the server or network is down: try again after a pause that grows to the check-in interval
                int secs = Math.min(Prefs.interval(this), 10 * failures);
                scheduleAlarm(secs);
                if (wake.isHeld()) wake.release();
                synchronized (lock) {
                    try {
                        if (!kicked) lock.wait(secs * 1000L);
                    } catch (InterruptedException e) {
                        break;
                    }
                }
            }
        }
        if (wake.isHeld()) wake.release();
        stopSelf();
    }

    /** Handles an error from a check-in or poll. Returns true when the agent must stop. */
    private boolean failed(Throwable t) {
        if (t instanceof Net.HttpError && ((Net.HttpError) t).code == 401) { // the server no longer knows this device
            removed("The device was removed from HostPilot.");
            return true;
        }
        if (t instanceof IOException) Prefs.error(this, t.getMessage() == null ? t.toString() : t.getMessage());
        else {
            Log.e(TAG, "check-in failed", t);
            Prefs.error(this, t.toString());
        }
        try { WatchInfo.checkinFailed(this); } catch (RuntimeException ignored) { }
        return false;
    }

    private boolean interactive() { return getSystemService(PowerManager.class).isInteractive(); }

    private int checkinGap() {
        int secs = Prefs.interval(this);
        return interactive() ? secs : Math.max(secs, CHECKIN_SCREEN_OFF);
    }

    /**
     * Waits for commands until the next check-in is due and runs any that arrive. The wake lock is let go while
     * waiting so the phone can sleep; the server's answer wakes it. Returns true to check in again right away.
     */
    private boolean listen(long until) throws IOException, JSONException {
        long left = (until - SystemClock.elapsedRealtime()) / 1000;
        if (left < 1) return false;
        int wait = (int) Math.min(left, interactive() ? LISTEN_SCREEN_ON : LISTEN_SCREEN_OFF);
        // backstop in case the connection dies silently while the phone sleeps: an alarm kicks the agent
        scheduleAlarm(wait + 45);
        Net.Call call = new Net.Call();
        listening = call;
        synchronized (lock) {
            if (kicked) return false;
        }
        if (wake.isHeld()) wake.release();
        JSONObject p;
        try {
            p = Net.call(this, "GET", "/api/agent/poll?wait=" + wait, null, (wait + 30) * 1000, call);
        } catch (IOException e) {
            wake.acquire(3 * 60 * 1000L);
            if (call.aborted()) { listening = null; return false; } // kicked: the loop checks in now
            throw e;
        }
        wake.acquire(3 * 60 * 1000L);
        listening = null;
        return handlePoll(p);
    }

    /** Runs the commands in a poll answer. Returns true when the device should check in again right away. */
    private boolean handlePoll(JSONObject p) throws IOException, JSONException {
        offerUpdate(p.optString("version", ""), p.optString("version_name", ""));
        moveServer(p.optString("move_to", ""));
        if (p.has("privacy")) Prefs.setPrivacy(this, p.optBoolean("privacy"));
        if (p.optInt("track", 0) > 0) Tracker.request(this, p.optInt("track"));
        if (p.optBoolean("want_inventory")) sendInventory();
        JSONArray jobs = p.optJSONArray("jobs");
        boolean again = false;
        if (jobs != null) {
            for (int i = 0; i < jobs.length() && running; i++) {
                if (runJob(jobs.getJSONObject(i))) again = true;
                if (!Prefs.enrolled(this)) { running = false; return false; }
            }
        }
        return again;
    }

    private String moveTried = "";
    private long moveAt = 0;

    /**
     * The server asked this device to use a new address (Settings → Server address → move agents). The new address
     * must answer for this device with its own credentials (same server, valid certificate) before it's saved;
     * otherwise the old one is kept and the server is told why. Each address is tried at most every 15 minutes.
     */
    private void moveServer(String to) {
        String cur = Prefs.server(this);
        to = to == null ? "" : to.trim().replaceAll("/+$", "");
        if (to.isEmpty() || to.equals(cur) || !to.matches("https?://[A-Za-z0-9.\\-]+(:\\d{1,5})?")) return;
        long now = SystemClock.elapsedRealtime();
        if (to.equals(moveTried) && now - moveAt < 15 * 60 * 1000L) return;
        moveTried = to;
        moveAt = now;
        try {
            JSONObject r = Net.call(to, Prefs.agentId(this), Prefs.secret(this), "GET", "/api/agent/hello", null, 20000);
            if (!Prefs.agentId(this).equals(r.optString("agent_id"))) throw new IOException(to + " answered, but not as this HostPilot server");
        } catch (Exception e) {
            String err = e.getMessage() == null ? e.toString() : e.getMessage();
            Log.w(TAG, "move to " + to + " failed: " + err);
            try {
                JSONObject b = new JSONObject().put("url", to).put("error", err);
                Net.call(this, "POST", "/api/agent/move-result", b, 20000);
            } catch (Exception ignored) { /* reported next time */ }
            return;
        }
        Prefs.setServer(this, to);
        Log.i(TAG, "moved from " + cur + " to " + to);
    }

    /** One check-in: report status, then fetch and run waiting commands. Returns true to check in again right away. */
    private boolean cycle() throws IOException, JSONException {
        String checkinError = null;
        try {
            JSONObject r = Net.call(this, "POST", "/api/agent/checkin", Inventory.checkin(this), 30000);
            int interval = Math.max(15, Math.min(3600, r.optInt("checkin_seconds", 60)));
            Prefs.ok(this, interval);
            try { WatchInfo.fromCheckin(this, r.optJSONObject("watch")); } catch (RuntimeException e) { Log.w(TAG, "watch status: " + e); }
        } catch (Net.HttpError e) {
            // the server answered but couldn't take the status report: still fetch commands so Ring, Lock… keep working
            if (e.code == 401 || e.code < 500) throw e;
            checkinError = "Server error during check-in (" + e.getMessage() + ")";
        }
        boolean again = false;
        for (int round = 0; round < 5 && running; round++) {
            JSONObject p = Net.call(this, "GET", "/api/agent/poll?wait=0", null, 30000);
            JSONArray jobs = p.optJSONArray("jobs");
            if (handlePoll(p)) again = true;
            if (jobs == null || jobs.length() == 0) break;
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
