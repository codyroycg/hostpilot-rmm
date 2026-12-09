package com.hostpilot.agent;

import android.content.Context;
import android.content.SharedPreferences;

/** Agent state: server address, the device's credentials and the last check-in result. */
final class Prefs {
    private Prefs() {}

    static SharedPreferences get(Context c) {
        return c.getApplicationContext().getSharedPreferences("agent", Context.MODE_PRIVATE);
    }

    static String server(Context c) { return get(c).getString("server", ""); }
    static String agentId(Context c) { return get(c).getString("agent_id", ""); }
    static String secret(Context c) { return get(c).getString("secret", ""); }
    static boolean enrolled(Context c) { return !agentId(c).isEmpty() && !secret(c).isEmpty() && !server(c).isEmpty(); }

    static int interval(Context c) { return get(c).getInt("interval", 60); }

    /** Privacy mode as the server last reported it (the server enforces it). */
    static boolean privacy(Context c) { return get(c).getBoolean("privacy", false); }
    static void setPrivacy(Context c, boolean on) { get(c).edit().putBoolean("privacy", on).apply(); }

    /** The server moved (Settings → Server address on the server): keeps the credentials, changes the address. */
    static void setServer(Context c, String server) { get(c).edit().putString("server", server).commit(); }

    static void saveEnrollment(Context c, String server, String id, String secret, int interval) {
        get(c).edit().putString("server", server).putString("agent_id", id).putString("secret", secret)
                .putInt("interval", interval).putLong("enrolled_at", System.currentTimeMillis())
                .remove("last_error").remove("removed").apply();
    }

    /** Forgets the credentials (the device was removed on the server). The server address is kept for re-enrolling. */
    static void forget(Context c, String why) {
        get(c).edit().remove("agent_id").remove("secret").putString("removed", why == null ? "" : why).apply();
    }

    static String removedReason(Context c) { return get(c).getString("removed", null); }

    static void ok(Context c, int interval) {
        get(c).edit().putLong("last_ok", System.currentTimeMillis()).putInt("interval", interval).remove("last_error").apply();
    }

    static void error(Context c, String msg) {
        get(c).edit().putString("last_error", msg).putLong("last_error_at", System.currentTimeMillis()).apply();
    }

    static long lastOk(Context c) { return get(c).getLong("last_ok", 0); }
    static String lastError(Context c) { return get(c).getString("last_error", null); }

    /** Newest agent build the server offers (its versionCode), 0 when unknown. */
    static long offeredVersion(Context c) { return get(c).getLong("offered_version", 0); }
    static void setOfferedVersion(Context c, long v) { get(c).edit().putLong("offered_version", v).apply(); }
    static long notifiedVersion(Context c) { return get(c).getLong("notified_version", 0); }
    static void setNotifiedVersion(Context c, long v) { get(c).edit().putLong("notified_version", v).apply(); }

    /** Last location fix from a "Locate" command, as JSON {lat, lon, acc, ts, provider}. */
    static String fix(Context c) { return get(c).getString("fix", null); }
    static void setFix(Context c, String json) { get(c).edit().putString("fix", json).apply(); }
}
