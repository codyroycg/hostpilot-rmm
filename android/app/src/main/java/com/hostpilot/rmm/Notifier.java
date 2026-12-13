package com.hostpilot.rmm;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;
import android.webkit.CookieManager;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Registers this phone with the server and turns the notification feed (alerts, cleared alerts, end-user chat,
 * tickets, job results, approvals) into notifications, following the user's notification settings.
 */
final class Notifier {
    private Notifier() {}

    private static final String TAG = "HostPilot";

    // ---------- channels (one per category, so sound / vibration / pop-up can be set per category in Android) ----------
    // Android never lets an app change a channel's importance after creating it, so new behaviour needs new ids.
    static final String CH_ALERTS = "alerts";               // critical alerts (kept from earlier versions: "Alerts")
    static final String CH_ALERTS_OTHER = "alerts_other";   // warning and info alerts
    static final String CH_CLEARED = "alerts_cleared";
    static final String CH_CHAT = "chat";
    static final String CH_TICKETS = "tickets";
    static final String CH_JOBS = "jobs";
    static final String CH_APPROVALS = "approvals";
    static final String CH_QUIET = "quiet_hours";
    static final String CH_ACCOUNT = "account";
    static final String CH_SERVICE = "service";
    /** Channel ids of earlier versions that are no longer used (deleted on start). "alerts" and "chat" are kept. */
    private static final String[] OBSOLETE_CHANNELS = {};

    // notification categories (what a test notification or a feed item is)
    static final String CAT_CRITICAL = "critical";
    static final String CAT_ALERT = "alert";
    static final String CAT_CLEARED = "cleared";
    static final String CAT_CHAT = "chat";
    static final String CAT_TICKET = "ticket";
    static final String CAT_REPLY = "reply";
    static final String CAT_JOB = "job";
    static final String CAT_APPROVAL = "approval";

    static final int JOB_ID = 1;
    static final int ID_SERVICE = 1;
    private static final int ID_ACCOUNT = 2;
    private static final int ID_ALERT_SUMMARY = 3;
    private static final int ID_TEST = 4;
    private static final int ID_CLEARED_SUMMARY = 5;
    private static final int ID_HELD_SUMMARY = 6;

    /** All network work runs on this one thread, so registration and checks never overlap. */
    static final ExecutorService IO = Executors.newSingleThreadExecutor();

    static void ensureChannels(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        for (String id : OBSOLETE_CHANNELS) {
            if (nm.getNotificationChannel(id) != null) nm.deleteNotificationChannel(id);
        }
        List<NotificationChannel> list = new ArrayList<>();
        list.add(channel(CH_ALERTS, "Critical alerts", "Critical alerts raised by your devices", NotificationManager.IMPORTANCE_HIGH));
        list.add(channel(CH_ALERTS_OTHER, "Warning & info alerts", "Warnings and informational alerts", NotificationManager.IMPORTANCE_HIGH));
        list.add(channel(CH_CLEARED, "Alert cleared", "When an alert you were told about clears by itself or is resolved", NotificationManager.IMPORTANCE_DEFAULT));
        list.add(channel(CH_CHAT, "Chat messages", "Messages from end users through the HostPilot tray icon", NotificationManager.IMPORTANCE_HIGH));
        list.add(channel(CH_TICKETS, "Tickets", "New tickets and replies from contacts and end users", NotificationManager.IMPORTANCE_HIGH));
        list.add(channel(CH_JOBS, "Job results", "Scripts and commands you ran that finished", NotificationManager.IMPORTANCE_DEFAULT));
        list.add(channel(CH_APPROVALS, "Approvals", "Jobs waiting for an admin's approval", NotificationManager.IMPORTANCE_HIGH));
        NotificationChannel quiet = channel(CH_QUIET, "Quiet hours", "Notifications delivered silently during quiet hours", NotificationManager.IMPORTANCE_LOW);
        quiet.setSound(null, null);
        quiet.enableVibration(false);
        list.add(quiet);
        list.add(channel(CH_ACCOUNT, "Sign-in", "When the app needs you to sign in again", NotificationManager.IMPORTANCE_DEFAULT));
        NotificationChannel service = channel(CH_SERVICE, "Background checking", "The small notification shown while the app checks every 1 or 5 minutes",
                NotificationManager.IMPORTANCE_MIN);
        service.setShowBadge(false);
        list.add(service);
        nm.createNotificationChannels(list);
    }

    private static NotificationChannel channel(String id, String name, String description, int importance) {
        NotificationChannel ch = new NotificationChannel(id, name, importance);
        ch.setDescription(description);
        return ch;
    }

    /** Channel a category normally posts to. */
    static String channelFor(String cat) {
        switch (cat) {
            case CAT_CRITICAL: return CH_ALERTS;
            case CAT_ALERT: return CH_ALERTS_OTHER;
            case CAT_CLEARED: return CH_CLEARED;
            case CAT_CHAT: return CH_CHAT;
            case CAT_TICKET:
            case CAT_REPLY: return CH_TICKETS;
            case CAT_JOB: return CH_JOBS;
            case CAT_APPROVAL: return CH_APPROVALS;
            default: return CH_ALERTS_OTHER;
        }
    }

    static Map<String, String> bearer(Prefs p) {
        return Collections.singletonMap("Authorization", "Bearer " + p.token());
    }

    // ---------- registration ----------

    /** Called (on IO) when the console signs in inside the app. Uses the WebView's session cookie once. */
    static void register(Context c, String username) throws IOException, JSONException {
        Prefs p = new Prefs(c);
        String server = p.server();
        if (server.isEmpty() || username == null || username.isEmpty()) return;
        if (!p.token().isEmpty() && username.equals(p.user())) {
            schedule(c);
            return;
        }
        if (!p.token().isEmpty()) unregister(c); // someone else signed in on this phone
        String cookie = CookieManager.getInstance().getCookie(server);
        if (cookie == null || cookie.isEmpty()) return;
        JSONObject body = new JSONObject();
        body.put("name", (Build.MANUFACTURER + " " + Build.MODEL).trim());
        body.put("install_id", p.installId());
        JSONObject r = Api.call("POST", server + "/api/mobile/register",
                Collections.singletonMap("Cookie", cookie), body.toString());
        p.setRegistration(r.getString("token"), username, r.optString("role"), r);
        c.getSystemService(NotificationManager.class).cancel(ID_ACCOUNT);
        schedule(c);
    }

    /** Called (on IO) on sign-out or when changing server. */
    static void unregister(Context c) {
        Prefs p = new Prefs(c);
        if (!p.token().isEmpty() && !p.server().isEmpty()) {
            try {
                Api.call("DELETE", p.server() + "/api/mobile/register", bearer(p), null);
            } catch (IOException e) {
                Log.i(TAG, "unregister: " + e.getMessage());
            }
        }
        p.clearRegistration();
        c.getSystemService(JobScheduler.class).cancel(JOB_ID);
        LiveService.stop(c);
        c.getSystemService(NotificationManager.class).cancelAll();
    }

    /**
     * Background checks: a periodic job (~15 min, Android decides exactly) plus, for "every minute" / "every 5 minutes",
     * a foreground service. Nothing runs while notifications are switched off in the app.
     */
    static void schedule(Context c) {
        Prefs p = new Prefs(c);
        JobScheduler js = c.getSystemService(JobScheduler.class);
        if (p.token().isEmpty() || !p.notifyEnabled()) {
            js.cancel(JOB_ID);
            LiveService.stop(c);
            return;
        }
        if (js.getPendingJob(JOB_ID) == null) {
            js.schedule(new JobInfo.Builder(JOB_ID, new ComponentName(c, NotifyJob.class))
                    .setPeriodic(15 * 60 * 1000L)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPersisted(true)
                    .build());
        }
        if (p.instant()) LiveService.start(c);
        else LiveService.stop(c);
    }

    // ---------- checking ----------

    /** One notification to post (or hold back during quiet hours). */
    static final class Item {
        String cat;
        int id;
        String title;
        String text;
        String publicText;
        String path;
        long when;
        List<String> lines;      // several lines (chat conversations, summaries)
        String summary;          // InboxStyle summary text

        Item(String cat, int id, String title, String text, String path) {
            this.cat = cat;
            this.id = id;
            this.title = title;
            this.text = text;
            this.path = path;
            this.when = System.currentTimeMillis();
        }

        JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("cat", cat).put("id", id).put("title", title).put("text", text).put("pub", publicText)
                        .put("path", path).put("when", when).put("summary", summary);
                if (lines != null) o.put("lines", new JSONArray(lines));
            } catch (JSONException ignored) {
            }
            return o;
        }

        static Item fromJson(JSONObject o) {
            Item i = new Item(o.optString("cat"), o.optInt("id"), o.optString("title"), o.optString("text"), o.optString("path"));
            i.publicText = o.optString("pub", null);
            i.when = o.optLong("when", i.when);
            i.summary = o.optString("summary", null);
            JSONArray l = o.optJSONArray("lines");
            if (l != null) {
                i.lines = new ArrayList<>();
                for (int k = 0; k < l.length(); k++) i.lines.add(l.optString(k));
            }
            return i;
        }
    }

    /** Fetches anything new since the last check and posts notifications. Safe to call from any background thread. */
    static synchronized int check(Context c) {
        Prefs p = new Prefs(c);
        String server = p.server();
        if (server.isEmpty() || p.token().isEmpty() || !p.notifyEnabled()) return 0;
        StringBuilder url = new StringBuilder(server).append("/api/mobile/notifications?");
        for (int k = 0; k < Prefs.CURSORS.length; k++) {
            long v = p.cursor(Prefs.CURSORS[k]);
            url.append(k == 0 ? "" : "&").append(Prefs.CURSORS[k]).append('=').append(v < 0 ? "latest" : String.valueOf(v));
        }
        JSONObject r;
        try {
            r = Api.call("GET", url.toString(), bearer(p), null);
        } catch (Api.HttpError e) {
            if (e.code == 401) signedOutByServer(c, p);
            return 0;
        } catch (IOException e) {
            Log.i(TAG, "check: " + e.getMessage());
            return 0;
        }
        p.setRole(r.optString("role"));
        List<Item> items = new ArrayList<>();
        String me = p.user();

        // alerts that cleared: their earlier notification goes away, then optionally "cleared"
        JSONArray resolved = r.optJSONArray("resolved");
        List<JSONObject> cleared = new ArrayList<>();
        if (resolved != null) {
            NotificationManager nm = c.getSystemService(NotificationManager.class);
            for (int i = 0; i < resolved.length(); i++) {
                JSONObject a = resolved.optJSONObject(i);
                nm.cancel(alertId(a));
                if (p.notifyAlerts() && p.bool(Prefs.ALERT_CLEARED, false) && alertWanted(p, a, me)
                        && !me.equals(a.optString("resolved_by"))) cleared.add(a);
            }
        }

        JSONArray alerts = r.optJSONArray("alerts");
        List<JSONObject> wanted = new ArrayList<>();
        if (alerts != null && p.notifyAlerts()) {
            for (int i = 0; i < alerts.length(); i++) {
                JSONObject a = alerts.optJSONObject(i);
                if (alertWanted(p, a, me)) wanted.add(a);
            }
        }
        addAlerts(p, items, wanted, r.optInt("open_alerts"));
        addCleared(p, items, cleared);

        JSONArray chat = r.optJSONArray("chat");
        if (chat != null && chat.length() > 0 && p.notifyChat()) addChat(p, items, chat);

        boolean mineOnly = p.bool(Prefs.TICKETS_MINE, false);
        JSONArray tickets = r.optJSONArray("tickets");
        if (tickets != null && p.bool(Prefs.TICKETS_NEW, false)) {
            for (int i = 0; i < tickets.length(); i++) {
                JSONObject t = tickets.optJSONObject(i);
                if (mineOnly && !t.optBoolean("assigned_to_me")) continue;
                String where = join(" · ", t.optString("client_name"), t.optString("hostname"));
                Item it = new Item(CAT_TICKET, ticketId(t.optLong("id")), "New ticket #" + t.optLong("id")
                        + (isUrgent(t) ? " · " + cap(t.optString("priority")) : ""),
                        t.optString("subject") + (where.isEmpty() ? "" : "\n" + where), "#/tickets/" + t.optLong("id"));
                it.when = t.optLong("created_at", it.when);
                it.publicText = "New ticket";
                items.add(it);
            }
        }
        JSONArray replies = r.optJSONArray("ticket_replies");
        if (replies != null && p.bool(Prefs.TICKETS_REPLIES, false)) {
            Map<Long, List<JSONObject>> byTicket = new LinkedHashMap<>();
            for (int i = 0; i < replies.length(); i++) {
                JSONObject t = replies.optJSONObject(i);
                if (mineOnly && !t.optBoolean("assigned_to_me")) continue;
                byTicket.computeIfAbsent(t.optLong("ticket_id"), k -> new ArrayList<>()).add(t);
            }
            for (Map.Entry<Long, List<JSONObject>> e : byTicket.entrySet()) {
                List<JSONObject> list = e.getValue();
                JSONObject last = list.get(list.size() - 1);
                Item it = new Item(CAT_REPLY, ticketId(e.getKey()), last.optString("author") + " replied · #" + e.getKey(),
                        last.optString("subject") + "\n" + last.optString("body"), "#/tickets/" + e.getKey());
                it.when = last.optLong("created_at", it.when);
                it.publicText = "New reply on a ticket";
                if (list.size() > 1) {
                    it.lines = new ArrayList<>();
                    for (JSONObject x : list) it.lines.add(x.optString("author") + ": " + x.optString("body"));
                    it.summary = list.size() + " new replies";
                }
                items.add(it);
            }
        }

        JSONArray jobs = r.optJSONArray("jobs");
        if (jobs != null && p.jobsMode() > 0) addJobs(p, items, jobs);

        JSONArray approvals = r.optJSONArray("approvals");
        if (approvals != null && p.isAdmin() && p.bool(Prefs.APPROVALS, false)) {
            for (int i = 0; i < approvals.length(); i++) {
                JSONObject a = approvals.optJSONObject(i);
                JSONArray hosts = a.optJSONArray("hosts");
                List<String> hl = new ArrayList<>();
                if (hosts != null) for (int k = 0; k < hosts.length(); k++) hl.add(hosts.optString(k));
                int n = a.optInt("devices", hl.size());
                Item it = new Item(CAT_APPROVAL, 5_000_000 + (a.optString("batch_id").hashCode() & 0xfffff),
                        "Approval needed: " + a.optString("name"),
                        a.optString("created_by") + " wants to run it on " + n + (n == 1 ? " device" : " devices")
                                + (hl.isEmpty() ? "" : ": " + String.join(", ", hl.subList(0, Math.min(5, hl.size()))) + (n > 5 ? "…" : "")),
                        "#/jobs");
                it.when = a.optLong("created_at", it.when);
                it.publicText = "A job is waiting for approval";
                items.add(it);
            }
        }

        p.setCursors(r);
        return deliver(c, p, items);
    }

    /** Applies the alert filters: severity, device offline, assigned to me, clients. */
    private static boolean alertWanted(Prefs p, JSONObject a, String me) {
        String sev = a.optString("severity");
        if ("critical".equals(sev)) {
            if (!p.bool(Prefs.ALERT_CRITICAL, true)) return false;
        } else if ("warning".equals(sev)) {
            if (!p.bool(Prefs.ALERT_WARNING, true)) return false;
        } else if (!p.bool(Prefs.ALERT_INFO, true)) return false;
        if ("offline".equals(a.optString("type")) && !p.bool(Prefs.ALERT_OFFLINE, true)) return false;
        if (p.bool(Prefs.ALERT_MINE, false) && (me.isEmpty() || !me.equals(a.optString("assigned_to")))) return false;
        Set<Long> clients = p.alertClients();
        if (!clients.isEmpty()) {
            long cid = a.isNull("client_id") ? 0 : a.optLong("client_id", 0);
            if (!clients.contains(cid)) return false;
        }
        return true;
    }

    private static int alertId(JSONObject a) {
        return (int) (1000 + a.optLong("id") % 1_000_000);
    }

    private static int ticketId(long id) {
        return (int) (3_000_000 + id % 1_000_000);
    }

    private static void addAlerts(Prefs p, List<Item> items, List<JSONObject> alerts, int openTotal) {
        if (alerts.isEmpty()) return;
        int group = p.alertGroup();
        if (group > 0 && alerts.size() > group) {
            List<String> hosts = new ArrayList<>();
            boolean critical = false;
            for (JSONObject a : alerts) {
                if (!hosts.contains(a.optString("hostname"))) hosts.add(a.optString("hostname"));
                critical |= "critical".equals(a.optString("severity"));
            }
            Item it = new Item(critical ? CAT_CRITICAL : CAT_ALERT, ID_ALERT_SUMMARY,
                    alerts.size() + " new alerts (" + openTotal + " open)",
                    String.join(", ", hosts.subList(0, Math.min(5, hosts.size()))) + (hosts.size() > 5 ? "…" : ""), "#/alerts");
            it.lines = new ArrayList<>();
            for (JSONObject a : alerts) it.lines.add(a.optString("hostname") + ": " + a.optString("message"));
            it.summary = openTotal + " open";
            it.publicText = alerts.size() + " new alerts";
            items.add(it);
            return;
        }
        for (JSONObject a : alerts) {
            String sev = a.optString("severity", "warning");
            String title = a.optString("hostname") + " · " + (sev.isEmpty() ? "Alert" : cap(sev));
            String client = a.optString("client_name");
            String agent = a.optString("agent_id");
            Item it = new Item("critical".equals(sev) ? CAT_CRITICAL : CAT_ALERT, alertId(a), title,
                    a.optString("message") + (client.isEmpty() || "null".equals(client) ? "" : "\n" + client),
                    agent.isEmpty() ? "#/alerts" : "#/devices/" + agent);
            it.when = a.optLong("created_at", it.when);
            it.publicText = "critical".equals(sev) ? "New critical alert" : "New alert";
            items.add(it);
        }
    }

    private static void addCleared(Prefs p, List<Item> items, List<JSONObject> cleared) {
        if (cleared.isEmpty()) return;
        int group = p.alertGroup();
        if (group > 0 && cleared.size() > group) {
            Item it = new Item(CAT_CLEARED, ID_CLEARED_SUMMARY, cleared.size() + " alerts cleared", "", "#/alerts");
            it.lines = new ArrayList<>();
            for (JSONObject a : cleared) it.lines.add(a.optString("hostname") + ": " + a.optString("message"));
            it.text = it.lines.get(0);
            it.publicText = cleared.size() + " alerts cleared";
            items.add(it);
            return;
        }
        for (JSONObject a : cleared) {
            String agent = a.optString("agent_id");
            Item it = new Item(CAT_CLEARED, alertId(a), a.optString("hostname") + " · Cleared", a.optString("message"),
                    agent.isEmpty() ? "#/alerts" : "#/devices/" + agent);
            it.when = a.optLong("resolved_at", it.when);
            it.publicText = "An alert cleared";
            items.add(it);
        }
    }

    private static void addChat(Prefs p, List<Item> items, JSONArray chat) {
        boolean showText = p.bool(Prefs.CHAT_TEXT, true);
        // one notification per device conversation, showing its newest lines
        Map<String, List<JSONObject>> byAgent = new LinkedHashMap<>();
        for (int i = 0; i < chat.length(); i++) {
            JSONObject m = chat.optJSONObject(i);
            byAgent.computeIfAbsent(m.optString("agent_id"), k -> new ArrayList<>()).add(m);
        }
        for (Map.Entry<String, List<JSONObject>> e : byAgent.entrySet()) {
            List<JSONObject> msgs = e.getValue();
            JSONObject last = msgs.get(msgs.size() - 1);
            String author = last.optString("author");
            String host = last.optString("hostname");
            Item it;
            if (showText) {
                it = new Item(CAT_CHAT, 2_000_000 + (e.getKey().hashCode() & 0xffff),
                        host + (author.isEmpty() ? "" : " · " + author), last.optString("body"), "#/devices/" + e.getKey() + "/chat");
                if (msgs.size() > 1) {
                    it.lines = new ArrayList<>();
                    for (JSONObject m : msgs.subList(Math.max(0, msgs.size() - 6), msgs.size())) it.lines.add(m.optString("body"));
                    it.summary = msgs.size() + " new messages";
                }
            } else {
                it = new Item(CAT_CHAT, 2_000_000 + (e.getKey().hashCode() & 0xffff),
                        msgs.size() > 1 ? msgs.size() + " new messages from " + host : "New message from " + host,
                        "Open the chat to read it.", "#/devices/" + e.getKey() + "/chat");
            }
            it.when = last.optLong("created_at", it.when);
            it.publicText = "New chat message";
            items.add(it);
        }
    }

    private static void addJobs(Prefs p, List<Item> items, JSONArray jobs) {
        boolean failuresOnly = p.jobsMode() == 1;
        // one notification per batch (a script run on several devices)
        Map<String, List<JSONObject>> byBatch = new LinkedHashMap<>();
        for (int i = 0; i < jobs.length(); i++) {
            JSONObject j = jobs.optJSONObject(i);
            String b = j.isNull("batch_id") ? "" : j.optString("batch_id");
            byBatch.computeIfAbsent(b.isEmpty() ? "job:" + j.optString("id") : b, k -> new ArrayList<>()).add(j);
        }
        for (Map.Entry<String, List<JSONObject>> e : byBatch.entrySet()) {
            List<JSONObject> list = e.getValue();
            int ok = 0;
            List<String> failed = new ArrayList<>();
            for (JSONObject j : list) {
                if ("success".equals(j.optString("status"))) ok++;
                else failed.add(j.optString("hostname") + " (" + j.optString("status") + ")");
            }
            if (failuresOnly && failed.isEmpty()) continue;
            JSONObject first = list.get(0);
            String name = first.optString("name", "Job");
            String batch = e.getKey().startsWith("job:") ? "" : e.getKey();
            String title, text;
            if (list.size() == 1) {
                String st = first.optString("status");
                title = name + ("success".equals(st) ? " succeeded" : " " + jobWord(st));
                text = first.optString("hostname") + ("success".equals(st) ? "" : " · exit code " + (first.isNull("exit_code") ? "–" : first.optString("exit_code")));
            } else {
                title = name + ": " + (failed.isEmpty() ? "all " + list.size() + " succeeded" : failed.size() + " of " + list.size() + " failed");
                text = failed.isEmpty() ? ok + " devices" : String.join(", ", failed.subList(0, Math.min(5, failed.size()))) + (failed.size() > 5 ? "…" : "");
            }
            Item it = new Item(CAT_JOB, 4_000_000 + (e.getKey().hashCode() & 0xfffff), title, text,
                    batch.isEmpty() ? "#/jobs" : "#/jobs/batch/" + batch);
            it.when = list.get(list.size() - 1).optLong("finished_at", it.when);
            it.publicText = failed.isEmpty() ? "A job finished" : "A job failed";
            items.add(it);
        }
    }

    private static String jobWord(String status) {
        switch (status) {
            case "failed": return "failed";
            case "timeout": return "timed out";
            case "cancelled": return "was cancelled";
            case "expired": return "expired";
            default: return status.isEmpty() ? "finished" : status;
        }
    }

    // ---------- delivery: quiet hours, held notifications ----------

    /** Posts (or holds back) the items; returns how many notifications were posted. */
    private static int deliver(Context c, Prefs p, List<Item> items) {
        long now = System.currentTimeMillis();
        boolean quiet = p.inQuietHours(now);
        boolean hold = p.bool(Prefs.QUIET_HOLD, false);
        boolean critThrough = p.bool(Prefs.QUIET_CRITICAL, true);
        int posted = 0;
        if (!quiet) posted += releaseHeld(c, p);
        List<Item> toHold = new ArrayList<>();
        for (Item it : items) {
            boolean exempt = critThrough && CAT_CRITICAL.equals(it.cat);
            if (!quiet || exempt) {
                post(c, p, it, false);
                posted++;
            } else if (hold) {
                toHold.add(it);
            } else {
                post(c, p, it, true);
                posted++;
            }
        }
        if (!toHold.isEmpty()) hold(p, toHold);
        return posted;
    }

    private static void hold(Prefs p, List<Item> add) {
        JSONArray arr;
        try {
            arr = p.held().isEmpty() ? new JSONArray() : new JSONArray(p.held());
        } catch (JSONException e) {
            arr = new JSONArray();
        }
        // a newer notification with the same id replaces the held one
        for (Item it : add) {
            for (int i = arr.length() - 1; i >= 0; i--) {
                JSONObject o = arr.optJSONObject(i);
                if (o != null && o.optInt("id") == it.id) arr.remove(i);
            }
            arr.put(it.toJson());
        }
        while (arr.length() > 100) arr.remove(0);
        p.setHeld(arr.toString());
    }

    /** Quiet hours are over: posts what was held back (one summary when there's a lot). */
    private static int releaseHeld(Context c, Prefs p) {
        String json = p.held();
        if (json.isEmpty()) return 0;
        p.setHeld("");
        List<Item> held = new ArrayList<>();
        try {
            JSONArray arr = new JSONArray(json);
            for (int i = 0; i < arr.length(); i++) held.add(Item.fromJson(arr.optJSONObject(i)));
        } catch (JSONException e) {
            return 0;
        }
        if (held.isEmpty()) return 0;
        if (held.size() <= 5) {
            for (Item it : held) post(c, p, it, false);
            return held.size();
        }
        Map<String, Integer> counts = new LinkedHashMap<>();
        for (Item it : held) counts.merge(categoryLabel(it.cat), 1, Integer::sum);
        List<String> parts = new ArrayList<>();
        for (Map.Entry<String, Integer> e : counts.entrySet()) parts.add(e.getValue() + " " + e.getKey());
        Item sum = new Item(CAT_ALERT, ID_HELD_SUMMARY, held.size() + " notifications during quiet hours", String.join(", ", parts), "#/alerts");
        sum.lines = new ArrayList<>();
        for (Item it : held.subList(Math.max(0, held.size() - 8), held.size())) sum.lines.add(it.title + ": " + it.text.split("\n")[0]);
        sum.summary = String.join(", ", parts);
        sum.publicText = held.size() + " notifications";
        post(c, p, sum, false);
        return 1;
    }

    private static String categoryLabel(String cat) {
        switch (cat) {
            case CAT_CRITICAL:
            case CAT_ALERT: return "alerts";
            case CAT_CLEARED: return "cleared";
            case CAT_CHAT: return "chats";
            case CAT_TICKET: return "tickets";
            case CAT_REPLY: return "ticket replies";
            case CAT_JOB: return "job results";
            case CAT_APPROVAL: return "approvals";
            default: return "other";
        }
    }

    private static void signedOutByServer(Context c, Prefs p) {
        p.clearRegistration();
        c.getSystemService(JobScheduler.class).cancel(JOB_ID);
        LiveService.stop(c);
        post(c, ID_ACCOUNT, new Notification.Builder(c, CH_ACCOUNT)
                .setSmallIcon(R.drawable.ic_stat)
                .setColor(0xff2563eb)
                .setContentTitle("Sign in to HostPilot again")
                .setContentText("This phone stopped getting alert notifications. Open the app and sign in.")
                .setStyle(new Notification.BigTextStyle().bigText("This phone stopped getting alert notifications. Open the app and sign in."))
                .setContentIntent(open(c, ""))
                .setAutoCancel(true)
                .build());
    }

    // ---------- test notifications ----------

    /** Labels and categories for "Send a test notification". */
    static final String[] TEST_LABELS = {"Critical alert", "Warning alert", "Alert cleared", "Chat message", "New ticket",
            "Ticket reply", "Job result", "Approval waiting"};
    static final String[] TEST_CATS = {CAT_CRITICAL, CAT_ALERT, CAT_CLEARED, CAT_CHAT, CAT_TICKET, CAT_REPLY, CAT_JOB, CAT_APPROVAL};

    static void test(Context c, String cat) {
        Prefs p = new Prefs(c);
        Item it;
        switch (cat) {
            case CAT_CRITICAL:
                it = new Item(cat, ID_TEST, "TEST-PC · Critical", "This is a test critical alert.", "#/alerts");
                break;
            case CAT_CLEARED:
                it = new Item(cat, ID_TEST, "TEST-PC · Cleared", "This is a test: an alert cleared.", "#/alerts");
                break;
            case CAT_CHAT:
                it = p.bool(Prefs.CHAT_TEXT, true)
                        ? new Item(cat, ID_TEST, "TEST-PC · Jane", "Hi, this is a test chat message.", "#/devices")
                        : new Item(cat, ID_TEST, "New message from TEST-PC", "Open the chat to read it.", "#/devices");
                break;
            case CAT_TICKET:
                it = new Item(cat, ID_TEST, "New ticket #123", "Test ticket: printer won't print", "#/tickets");
                break;
            case CAT_REPLY:
                it = new Item(cat, ID_TEST, "Jane replied · #123", "Test ticket: printer won't print\nThanks, it works again!", "#/tickets");
                break;
            case CAT_JOB:
                it = new Item(cat, ID_TEST, "Test script succeeded", "TEST-PC", "#/jobs");
                break;
            case CAT_APPROVAL:
                it = new Item(cat, ID_TEST, "Approval needed: Test script", "someone wants to run it on 3 devices", "#/jobs");
                break;
            default:
                it = new Item(CAT_ALERT, ID_TEST, "TEST-PC · Warning", "This is a test warning alert.", "#/alerts");
        }
        it.publicText = "Test notification";
        post(c, p, it, false);
    }

    // ---------- helpers ----------

    private static void post(Context c, Prefs p, Item it, boolean silent) {
        String channel = silent ? CH_QUIET : channelFor(it.cat);
        Notification.Builder b = base(c, channel, it.title, it.text, it.path)
                .setWhen(it.when)
                .setCategory(categoryOf(it.cat));
        if (it.lines != null && it.lines.size() > 1) {
            Notification.InboxStyle inbox = new Notification.InboxStyle();
            if (it.summary != null) inbox.setSummaryText(it.summary);
            for (String l : it.lines.subList(Math.max(0, it.lines.size() - 7), it.lines.size())) inbox.addLine(l);
            b.setStyle(inbox);
        }
        if (CAT_CRITICAL.equals(it.cat)) b.setColor(0xffdc2626);
        else if (CAT_CLEARED.equals(it.cat)) b.setColor(0xff16a34a);
        if (p.lockFull()) {
            b.setVisibility(Notification.VISIBILITY_PUBLIC);
        } else {
            b.setVisibility(Notification.VISIBILITY_PRIVATE);
            b.setPublicVersion(new Notification.Builder(c, channel)
                    .setSmallIcon(R.drawable.ic_stat)
                    .setColor(0xff2563eb)
                    .setContentTitle("HostPilot")
                    .setContentText(it.publicText == null ? "New notification" : it.publicText)
                    .setWhen(it.when)
                    .build());
        }
        post(c, it.id, b.build());
    }

    private static String categoryOf(String cat) {
        switch (cat) {
            case CAT_CHAT:
            case CAT_REPLY: return Notification.CATEGORY_MESSAGE;
            case CAT_CRITICAL:
            case CAT_ALERT: return Notification.CATEGORY_ERROR;
            case CAT_JOB:
            case CAT_CLEARED: return Notification.CATEGORY_STATUS;
            case CAT_APPROVAL:
            case CAT_TICKET: return Notification.CATEGORY_EVENT;
            default: return Notification.CATEGORY_STATUS;
        }
    }

    private static Notification.Builder base(Context c, String channel, String title, String text, String path) {
        return new Notification.Builder(c, channel)
                .setSmallIcon(R.drawable.ic_stat)
                .setColor(0xff2563eb)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setShowWhen(true)
                .setAutoCancel(true)
                .setContentIntent(open(c, path));
    }

    /** Opens the app at a console route such as "#/alerts". */
    static PendingIntent open(Context c, String path) {
        Intent i = new Intent(c, MainActivity.class)
                .setAction("open:" + path)
                .putExtra(MainActivity.EXTRA_PATH, path)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(c, path.hashCode(), i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static boolean canNotify(Context c) {
        if (Build.VERSION.SDK_INT >= 33
                && c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        return c.getSystemService(NotificationManager.class).areNotificationsEnabled();
    }

    private static void post(Context c, int id, Notification n) {
        if (!canNotify(c)) return;
        ensureChannels(c); // the job can run before the app was ever opened after a reboot / update
        c.getSystemService(NotificationManager.class).notify(id, n);
    }

    private static String cap(String s) {
        return s == null || s.isEmpty() ? "" : Character.toUpperCase(s.charAt(0)) + s.substring(1);
    }

    private static boolean isUrgent(JSONObject t) {
        String pr = t.optString("priority");
        return "urgent".equals(pr) || "high".equals(pr);
    }

    private static String join(String sep, String... parts) {
        List<String> out = new ArrayList<>();
        for (String s : parts) if (s != null && !s.isEmpty() && !"null".equals(s)) out.add(s);
        return String.join(sep, out);
    }

}
