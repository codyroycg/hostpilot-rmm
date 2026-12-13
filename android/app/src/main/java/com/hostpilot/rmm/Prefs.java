package com.hostpilot.rmm;

import android.content.Context;
import android.content.SharedPreferences;

import java.util.Calendar;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.UUID;

/** App settings, notification preferences and the phone's notification registration. */
final class Prefs {
    private final SharedPreferences p;

    Prefs(Context c) {
        p = c.getApplicationContext().getSharedPreferences("hostpilot", Context.MODE_PRIVATE);
    }

    String server() { return p.getString("server", ""); }
    void setServer(String s) { p.edit().putString("server", s).commit(); }

    // ---------- registration ----------

    // notification token from POST /api/mobile/register (read-only access to the notification feed)
    String token() { return p.getString("token", ""); }
    String user() { return p.getString("user", ""); }
    /** Console role of the signed-in user (admin / tech / viewer); refreshed by every check. */
    String role() { return p.getString("role", ""); }
    void setRole(String r) { if (r != null && !r.isEmpty() && !r.equals(role())) p.edit().putString("role", r).apply(); }
    boolean isAdmin() { return "admin".equals(role()); }

    /** Feed cursors. -1 = "start from now" (the server answers with its newest position and no items). */
    static final String[] CURSORS = {"alerts_after", "chat_after", "resolved_after", "tickets_after", "comments_after", "jobs_after", "approvals_after"};

    void setRegistration(String token, String user, String role, org.json.JSONObject cursors) {
        SharedPreferences.Editor e = p.edit().putString("token", token).putString("user", user).putString("role", role == null ? "" : role);
        for (String k : CURSORS) e.putLong(k, cursors.optLong(k, -1));
        e.commit();
    }

    void clearRegistration() {
        SharedPreferences.Editor e = p.edit().remove("token").remove("user").remove("role").remove("held");
        for (String k : CURSORS) e.remove(k);
        e.commit();
    }

    long cursor(String k) { return p.getLong(k, -1); }

    void setCursors(org.json.JSONObject r) {
        SharedPreferences.Editor e = p.edit();
        for (String k : CURSORS) if (r.has(k)) e.putLong(k, r.optLong(k, cursor(k)));
        e.commit();
    }

    /** Forget where the feeds were, so the next check starts from "now" (after notifications were off a while). */
    void resetCursors() {
        SharedPreferences.Editor e = p.edit();
        for (String k : CURSORS) e.putLong(k, -1);
        e.remove("held").commit();
    }

    // ---------- generic helpers ----------

    boolean bool(String k, boolean def) { return p.getBoolean(k, def); }
    void setBool(String k, boolean v) { p.edit().putBoolean(k, v).apply(); }
    int integer(String k, int def) { return p.getInt(k, def); }
    void setInt(String k, int v) { p.edit().putInt(k, v).apply(); }
    String string(String k, String def) { return p.getString(k, def); }
    void setString(String k, String v) { p.edit().putString(k, v).apply(); }

    // ---------- notification settings (defaults = how the app behaved before these settings existed) ----------

    static final String NOTIFY = "notify_enabled";
    static final String ALERTS = "notify_alerts";
    static final String ALERT_CRITICAL = "alert_critical";
    static final String ALERT_WARNING = "alert_warning";
    static final String ALERT_INFO = "alert_info";
    static final String ALERT_OFFLINE = "alert_offline";
    static final String ALERT_MINE = "alert_mine";
    static final String ALERT_CLEARED = "alert_cleared";
    static final String ALERT_CLIENTS = "alert_clients";     // "" = all clients, else comma separated ids (0 = devices without a client)
    static final String ALERT_GROUP = "alert_group";         // more than N at once -> one summary (0 = never)
    static final String CHAT = "notify_chat";
    static final String CHAT_TEXT = "chat_text";
    static final String TICKETS_NEW = "tickets_new";
    static final String TICKETS_MINE = "tickets_mine";
    static final String TICKETS_REPLIES = "tickets_replies";
    static final String JOBS = "jobs_mode";                  // 0 off, 1 failures only, 2 all
    static final String APPROVALS = "approvals";
    static final String INTERVAL = "interval_min";           // 1, 5 or 15
    static final String QUIET = "quiet";
    static final String QUIET_START = "quiet_start";         // minutes after midnight
    static final String QUIET_END = "quiet_end";
    static final String QUIET_DAYS = "quiet_days";           // bit 0 = Monday … bit 6 = Sunday
    static final String QUIET_CRITICAL = "quiet_critical";   // critical alerts still ring
    static final String QUIET_HOLD = "quiet_hold";           // true = hold back until quiet hours end, false = deliver silently
    static final String LOCK_FULL = "lock_full";             // true = full content on the lock screen

    boolean notifyEnabled() { return bool(NOTIFY, true); }
    boolean notifyAlerts() { return bool(ALERTS, true); }
    boolean notifyChat() { return bool(CHAT, true); }
    int alertGroup() { return integer(ALERT_GROUP, 3); }
    int jobsMode() { return integer(JOBS, 0); }
    boolean lockFull() { return bool(LOCK_FULL, true); }

    Set<Long> alertClients() {
        Set<Long> s = new LinkedHashSet<>();
        for (String x : string(ALERT_CLIENTS, "").split(",")) {
            try {
                if (!x.trim().isEmpty()) s.add(Long.parseLong(x.trim()));
            } catch (NumberFormatException ignored) {
            }
        }
        return s;
    }

    void setAlertClients(Set<Long> ids) {
        StringBuilder b = new StringBuilder();
        for (Long id : ids) b.append(b.length() == 0 ? "" : ",").append(id);
        setString(ALERT_CLIENTS, b.toString());
    }

    /** Check interval in minutes: 1 or 5 use the foreground service, 15 only the periodic job. */
    int interval() {
        int v = p.getInt(INTERVAL, 0);
        if (v == 0) v = p.getBoolean("instant", false) ? 1 : 15; // older versions had an on/off "instant notifications"
        return v == 1 || v == 5 ? v : 15;
    }
    void setInterval(int v) { p.edit().putInt(INTERVAL, v).putBoolean("instant", v < 15).commit(); }
    /** Runs the foreground service (checks every 1 or 5 minutes). */
    boolean instant() { return notifyEnabled() && interval() < 15; }

    int quietStart() { return integer(QUIET_START, 22 * 60); }
    int quietEnd() { return integer(QUIET_END, 7 * 60); }
    int quietDays() { return integer(QUIET_DAYS, 0x7f); }

    /** Are quiet hours on right now? A period that runs past midnight belongs to the day it started. */
    boolean inQuietHours(long now) {
        if (!bool(QUIET, false)) return false;
        Calendar c = Calendar.getInstance();
        c.setTimeInMillis(now);
        int m = c.get(Calendar.HOUR_OF_DAY) * 60 + c.get(Calendar.MINUTE);
        int start = quietStart(), end = quietEnd();
        if (start == end) return false;
        boolean inside;
        boolean yesterday = false;
        if (start < end) inside = m >= start && m < end;
        else {
            inside = m >= start || m < end;
            yesterday = m < end;
        }
        if (!inside) return false;
        if (yesterday) c.add(Calendar.DAY_OF_MONTH, -1);
        int bit = (c.get(Calendar.DAY_OF_WEEK) + 5) % 7; // Monday = 0 … Sunday = 6
        return (quietDays() & (1 << bit)) != 0;
    }

    /** Notifications held back during quiet hours (JSON array), delivered when they end. */
    String held() { return p.getString("held", ""); }
    void setHeld(String json) { p.edit().putString("held", json).commit(); }

    boolean askedNotifications() { return p.getBoolean("asked_notifications", false); }
    void setAskedNotifications() { p.edit().putBoolean("asked_notifications", true).apply(); }

    /** Stable id for this install, so signing in again replaces this phone's old token. */
    String installId() {
        String id = p.getString("install_id", "");
        if (id.isEmpty()) {
            id = UUID.randomUUID().toString();
            p.edit().putString("install_id", id).commit();
        }
        return id;
    }
}
