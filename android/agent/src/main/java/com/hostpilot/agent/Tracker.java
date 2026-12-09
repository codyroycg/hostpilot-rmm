package com.hostpilot.agent;

import android.Manifest;
import android.content.Context;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import org.json.JSONObject;

/**
 * Live location: while a technician has this device's map open, the server's poll answers carry "track" (seconds
 * between fixes). Location updates then run for a couple of minutes after the last such answer and every fix is
 * sent to /api/agent/location. Nothing runs (and no location is read) when nobody is watching.
 */
final class Tracker implements LocationListener {
    private static final String TAG = "HostPilotTracker";
    private static final long KEEP_MS = 150_000; // keep tracking this long after the server last asked
    private static Tracker active;

    private final Context c;
    private final LocationManager lm;
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile long until;
    private int interval;
    private long lastSent;

    private Tracker(Context c) {
        this.c = c.getApplicationContext();
        lm = this.c.getSystemService(LocationManager.class);
    }

    /** The server wants fixes every `seconds` s: start, or keep going. Safe from any thread. */
    static synchronized void request(Context c, int seconds) {
        if (!Inventory.granted(c, Manifest.permission.ACCESS_FINE_LOCATION) && !Inventory.granted(c, Manifest.permission.ACCESS_COARSE_LOCATION)) return;
        final int s = Math.max(5, Math.min(300, seconds));
        if (active == null) {
            active = new Tracker(c);
            active.interval = s;
            active.until = System.currentTimeMillis() + KEEP_MS;
            active.main.post(new Runnable() { @Override public void run() { active.start(); } });
        } else {
            active.until = System.currentTimeMillis() + KEEP_MS;
        }
    }

    private void start() {
        try {
            long ms = interval * 1000L;
            for (String p : new String[] { LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, "fused" }) {
                if (lm.getProviders(true).contains(p)) lm.requestLocationUpdates(p, ms, 0f, this, Looper.getMainLooper());
            }
            Log.i(TAG, "live location on, every " + interval + " s");
        } catch (SecurityException | IllegalArgumentException e) {
            Log.w(TAG, "live location unavailable: " + e.getMessage());
            stop();
            return;
        }
        main.postDelayed(check, 15_000);
    }

    private final Runnable check = new Runnable() {
        @Override public void run() {
            if (System.currentTimeMillis() > until) stop();
            else main.postDelayed(this, 15_000);
        }
    };

    private void stop() {
        synchronized (Tracker.class) { if (active == this) active = null; }
        main.removeCallbacks(check);
        try { lm.removeUpdates(this); } catch (SecurityException ignored) { }
        Log.i(TAG, "live location off");
    }

    @Override
    public void onLocationChanged(final Location l) {
        if (System.currentTimeMillis() > until) { stop(); return; }
        // several providers report: send at most one fix per interval (GPS ones are preferred by accuracy anyway)
        long now = System.currentTimeMillis();
        if (now - lastSent < interval * 1000L - 1500) return;
        lastSent = now;
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    JSONObject b = new JSONObject().put("lat", l.getLatitude()).put("lon", l.getLongitude())
                            .put("acc", Math.round(l.getAccuracy())).put("ts", l.getTime()).put("provider", l.getProvider());
                    if (l.hasSpeed()) b.put("speed", l.getSpeed());
                    if (l.hasBearing()) b.put("heading", l.getBearing());
                    JSONObject r = Net.call(c, "POST", "/api/agent/location", b, 20_000);
                    // the answer says whether the map is still open: keep going, or stop at the next fix
                    until = r.optInt("track", 0) > 0 ? System.currentTimeMillis() + KEEP_MS : 0;
                    Prefs.setFix(c, new JSONObject().put("lat", l.getLatitude()).put("lon", l.getLongitude())
                            .put("acc", Math.round(l.getAccuracy())).put("ts", l.getTime()).put("provider", l.getProvider()).toString());
                } catch (Exception e) {
                    Log.w(TAG, "couldn't send the location: " + e);
                }
            }
        }).start();
    }

    // older Androids call these, and they have no default implementation there
    @Override public void onStatusChanged(String p, int status, Bundle extras) { }
    @Override public void onProviderEnabled(String p) { }
    @Override public void onProviderDisabled(String p) { }
}
