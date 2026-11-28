package com.hostpilot.agent;

import android.Manifest;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** The commands a technician can send to an Android device (jobs with shell "_android"). */
final class Commands {
    private Commands() {}

    static final class Result {
        final int code;
        final String out;
        final String err;
        boolean checkinAgain;

        Result(int code, String out, String err) {
            this.code = code;
            this.out = out;
            this.err = err;
        }

        static Result ok(String out) { return new Result(0, out, ""); }
        static Result fail(String err) { return new Result(1, "", err); }
    }

    static Result run(Context c, String body) {
        JSONObject j;
        try {
            j = new JSONObject(body);
        } catch (JSONException e) {
            return Result.fail("Unreadable command");
        }
        JSONObject a = j.optJSONObject("args");
        if (a == null) a = new JSONObject();
        switch (j.optString("cmd")) {
            case "ring": return ring(c, clamp(a.optInt("seconds", 30), 5, 300));
            case "lock": return lock(c, a.optString("message", ""));
            case "message": return message(c, a.optString("title", "Message from IT"), a.optString("text", ""));
            case "locate": return locate(c);
            case "unlock": {
                RemoteService svc = RemoteService.instance;
                if (svc == null) {
                    return Result.fail("Unlock needs Remote control turned on. On the device, open HostPilot Agent and tap \"Allow\" next to Remote control & unlock.");
                }
                return svc.unlock(a.optString("pin", ""));
            }
            default: return Result.fail("This agent doesn't know the command \"" + j.optString("cmd") + "\". Update the HostPilot Agent app.");
        }
    }

    private static int clamp(int v, int lo, int hi) { return Math.max(lo, Math.min(hi, v)); }

    // ---------- message ----------

    private static Result message(Context c, String title, String text) {
        if (text.trim().isEmpty()) return Result.fail("The message is empty");
        if (!Notif.enabled(c)) return Result.fail("Notifications are turned off for HostPilot Agent on this device, so the message can't be shown.");
        Notif.message(c, title.trim().isEmpty() ? "Message from IT" : title, text);
        return Result.ok("The message is showing in the device's notifications.");
    }

    // ---------- lock ----------

    private static Result lock(Context c, String message) {
        DevicePolicyManager dpm = c.getSystemService(DevicePolicyManager.class);
        if (!dpm.isAdminActive(new ComponentName(c, AdminReceiver.class))) {
            return Result.fail("Remote lock isn't turned on. On the device, open HostPilot Agent and tap \"Allow\" next to Remote lock.");
        }
        try {
            dpm.lockNow();
        } catch (SecurityException e) {
            return Result.fail("Android refused to lock the screen: " + e.getMessage());
        }
        if (!message.trim().isEmpty() && Notif.enabled(c)) Notif.message(c, "Locked by your IT team", message);
        return Result.ok("The screen is locked. The user has to unlock it with their PIN, pattern, password or biometrics.");
    }

    // ---------- ring ----------

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static MediaPlayer player;
    private static int savedVolume = -1;
    private static PowerManager.WakeLock ringLock;
    private static final Runnable STOP = new Runnable() {
        @Override public void run() { stopRing(App.context); }
    };

    private static Result ring(Context c, int seconds) {
        final Context app = c.getApplicationContext();
        App.context = app;
        final CountDownLatch started = new CountDownLatch(1);
        final AtomicReference<String> error = new AtomicReference<>();
        MAIN.post(new Runnable() {
            @Override public void run() {
                try {
                    startRing(app, seconds);
                } catch (Exception e) {
                    error.set(e.getMessage() == null ? e.toString() : e.getMessage());
                    stopRing(app);
                }
                started.countDown();
            }
        });
        try { started.await(10, TimeUnit.SECONDS); } catch (InterruptedException ignored) { }
        if (error.get() != null) return Result.fail("Couldn't play a sound: " + error.get());
        return Result.ok("Ringing at full volume for " + seconds + " seconds (even on silent, unless the alarm volume is blocked by Do Not Disturb).");
    }

    private static void startRing(Context c, int seconds) throws Exception {
        stopRing(c);
        AudioManager am = c.getSystemService(AudioManager.class);
        try {
            savedVolume = am.getStreamVolume(AudioManager.STREAM_ALARM);
            am.setStreamVolume(AudioManager.STREAM_ALARM, am.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0);
        } catch (SecurityException e) {
            savedVolume = -1; // Do Not Disturb policy: play at the current alarm volume
        }
        Uri uri = RingtoneManager.getActualDefaultRingtoneUri(c, RingtoneManager.TYPE_ALARM);
        if (uri == null) uri = RingtoneManager.getActualDefaultRingtoneUri(c, RingtoneManager.TYPE_RINGTONE);
        if (uri == null) uri = Settings.System.DEFAULT_ALARM_ALERT_URI;
        MediaPlayer mp = new MediaPlayer();
        mp.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
        try {
            mp.setDataSource(c, uri);
            mp.prepare();
        } catch (Exception e) {
            mp.reset();
            mp.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
            mp.setDataSource(c, Settings.System.DEFAULT_RINGTONE_URI);
            mp.prepare();
        }
        mp.setLooping(true);
        mp.start();
        player = mp;
        PowerManager pm = c.getSystemService(PowerManager.class);
        ringLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "HostPilot:ring");
        ringLock.acquire(seconds * 1000L + 5000);
        Notif.ringing(c, seconds);
        MAIN.postDelayed(STOP, seconds * 1000L);
    }

    /** Stops the locate sound and puts the alarm volume back. Safe to call from any thread. */
    static void stopRing(final Context c) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            MAIN.post(new Runnable() { @Override public void run() { stopRing(c); } });
            return;
        }
        MAIN.removeCallbacks(STOP);
        if (player != null) {
            try { player.stop(); } catch (RuntimeException ignored) { }
            player.release();
            player = null;
        }
        if (savedVolume >= 0 && c != null) {
            try { c.getSystemService(AudioManager.class).setStreamVolume(AudioManager.STREAM_ALARM, savedVolume, 0); } catch (RuntimeException ignored) { }
            savedVolume = -1;
        }
        if (ringLock != null && ringLock.isHeld()) ringLock.release();
        ringLock = null;
        if (c != null) Notif.cancel(c, Notif.ID_RING);
    }

    // ---------- locate ----------

    private static Result locate(Context c) {
        boolean fine = Inventory.granted(c, Manifest.permission.ACCESS_FINE_LOCATION);
        boolean coarse = Inventory.granted(c, Manifest.permission.ACCESS_COARSE_LOCATION);
        if (!fine && !coarse) {
            return Result.fail("Location access isn't allowed. On the device, open HostPilot Agent and tap \"Allow\" next to Location.");
        }
        LocationManager lm = c.getSystemService(LocationManager.class);
        if (Build.VERSION.SDK_INT >= 28 && !lm.isLocationEnabled()) return Result.fail("Location is turned off on the device.");
        Location loc = null;
        String note = "";
        try {
            for (String p : new String[] { "fused", LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER }) {
                if (!lm.getProviders(true).contains(p)) continue;
                loc = current(c, lm, p, LocationManager.GPS_PROVIDER.equals(p) ? 60 : 30);
                if (loc != null) break;
            }
            if (loc == null) {
                for (String p : lm.getProviders(true)) {
                    Location l = lm.getLastKnownLocation(p);
                    if (l != null && (loc == null || l.getTime() > loc.getTime())) loc = l;
                }
                if (loc != null) note = " (last known position: no fresh fix)";
            }
        } catch (SecurityException e) {
            boolean bg = Build.VERSION.SDK_INT < 29 || Inventory.granted(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION);
            return Result.fail(bg ? "Android blocked location access: " + e.getMessage()
                    : "Location is only allowed while the app is open. On the device, set HostPilot Agent's location permission to \"Allow all the time\".");
        }
        if (loc == null) {
            boolean bg = Build.VERSION.SDK_INT < 29 || Inventory.granted(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION);
            return Result.fail(bg ? "The device couldn't get a location fix. It may be indoors with location set to GPS only."
                    : "No location: Android only gives it to HostPilot while the app is open. On the device, set its location permission to \"Allow all the time\".");
        }
        JSONObject fix = new JSONObject();
        try {
            fix.put("lat", loc.getLatitude());
            fix.put("lon", loc.getLongitude());
            fix.put("acc", Math.round(loc.getAccuracy()));
            fix.put("ts", loc.getTime());
            fix.put("provider", loc.getProvider());
        } catch (JSONException ignored) { }
        Prefs.setFix(c, fix.toString());
        Result r = Result.ok(String.format(Locale.US, "%.6f, %.6f (within %d m, %s)%s%nhttps://www.openstreetmap.org/?mlat=%.6f&mlon=%.6f#map=17/%.6f/%.6f",
                loc.getLatitude(), loc.getLongitude(), Math.round(loc.getAccuracy()), loc.getProvider(), note,
                loc.getLatitude(), loc.getLongitude(), loc.getLatitude(), loc.getLongitude()));
        r.checkinAgain = true; // shows the position on the device page right away
        return r;
    }

    @SuppressWarnings("deprecation")
    private static Location current(Context c, LocationManager lm, String provider, int timeoutSec) {
        final CountDownLatch done = new CountDownLatch(1);
        final AtomicReference<Location> result = new AtomicReference<>();
        if (Build.VERSION.SDK_INT >= 30) {
            android.os.CancellationSignal cancel = new android.os.CancellationSignal();
            lm.getCurrentLocation(provider, cancel, c.getMainExecutor(), new java.util.function.Consumer<Location>() {
                @Override public void accept(Location l) {
                    result.set(l);
                    done.countDown();
                }
            });
            await(done, timeoutSec);
            if (done.getCount() > 0) cancel.cancel();
            return result.get();
        }
        final LocationListener listener = new LocationListener() {
            @Override public void onLocationChanged(Location l) {
                result.set(l);
                done.countDown();
            }
            // older Androids call these, and they have no default implementation there
            @Override public void onStatusChanged(String p, int status, Bundle extras) { }
            @Override public void onProviderEnabled(String p) { }
            @Override public void onProviderDisabled(String p) { }
        };
        lm.requestSingleUpdate(provider, listener, Looper.getMainLooper());
        await(done, timeoutSec);
        lm.removeUpdates(listener);
        return result.get();
    }

    private static void await(CountDownLatch l, int sec) {
        try { l.await(sec, TimeUnit.SECONDS); } catch (InterruptedException ignored) { }
    }

    /** Holds the application context for callbacks that have none. */
    static final class App {
        static volatile Context context;
    }
}
