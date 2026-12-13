package com.hostpilot.rmm;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.TimePickerDialog;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.TextUtils;
import android.text.format.DateFormat;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.WebStorage;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;

/**
 * Native notification settings: what to be notified about, how often to check, quiet hours, sound per category,
 * lock-screen privacy, plus test / check buttons, the account and "Change server". Built in code (no layouts).
 */
public class SettingsActivity extends Activity {
    // colours of the console's dark theme
    private static final int BG = 0xFF0F1419;
    private static final int CARD = 0xFF161D26;
    private static final int STROKE = 0xFF222C38;
    private static final int DIVIDER = 0xFF212A35;
    private static final int TEXT = 0xFFE6EDF3;
    private static final int MUTED = 0xFF8B98A8;
    private static final int ACCENT = 0xFF60A5FA;
    private static final int BRAND = 0xFF2563EB;
    private static final int DANGER = 0xFFF87171;
    private static final int WARN_BG = 0xFF2A2113;
    private static final int WARN = 0xFFFBBF24;

    private static final int REQ_NOTIFY = 1;

    private Prefs prefs;
    private LinearLayout content;
    private TextView statusLine;
    private final List<Row> rows = new ArrayList<>();
    private final List<Toggleable> sections = new ArrayList<>();
    private LinearLayout card;       // card being filled while building
    private boolean cardEmpty;

    /** A settings row and the rules that keep it up to date. */
    private static final class Row {
        View view;
        TextView title;
        TextView sub;
        TextView value;
        Switch sw;
        BooleanSupplier enabledIf;
        BooleanSupplier visibleIf;
        Supplier<String> valueOf;
        Supplier<String> subOf;
    }

    private static final class Toggleable {
        View view;
        BooleanSupplier visibleIf;

        Toggleable(View v, BooleanSupplier b) {
            view = v;
            visibleIf = b;
        }
    }

    interface BoolSetter { void set(boolean v); }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = new Prefs(this);
        Notifier.ensureChannels(this);
        getWindow().setStatusBarColor(BG);
        getWindow().setNavigationBarColor(BG);
        if (Build.VERSION.SDK_INT >= 30 && getWindow().getInsetsController() != null) {
            getWindow().getInsetsController().setSystemBarsAppearance(0,
                    WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
        }

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);
        root.addView(toolbar(), new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(56)));

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(16), dp(4), dp(16), dp(32));
        scroll.addView(content);
        root.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        setContentView(root);

        build();
    }

    @Override
    protected void onResume() {
        super.onResume();
        update();
    }

    // ---------- the screen ----------

    private void build() {
        // header: who / where, and a warning when Android blocks the app's notifications
        statusLine = new TextView(this);
        statusLine.setTextColor(MUTED);
        statusLine.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        statusLine.setPadding(dp(4), 0, dp(4), dp(12));
        content.addView(statusLine);
        content.addView(blockedBanner());

        BooleanSupplier on = prefs::notifyEnabled;
        BooleanSupplier alertsOn = () -> prefs.notifyEnabled() && prefs.notifyAlerts();

        section("General", null);
        switchRow("Notifications", "Alerts, messages and more on this phone. Turn off to stop all of them (nothing is checked while off).",
                Prefs.NOTIFY, true, null, v -> {
                    if (v) prefs.resetCursors(); // don't bring up everything that happened while off
                    reschedule();
                });

        section("Alerts", null);
        switchRow("Alerts", "Disk space, offline devices, failed services, monitors and other alerts", Prefs.ALERTS, true, on, null);
        switchRow("Critical", null, Prefs.ALERT_CRITICAL, true, alertsOn, null);
        switchRow("Warning", null, Prefs.ALERT_WARNING, true, alertsOn, null);
        switchRow("Info", null, Prefs.ALERT_INFO, true, alertsOn, null);
        switchRow("Device offline", "When a device stops checking in", Prefs.ALERT_OFFLINE, true, alertsOn, null);
        switchRow("Only alerts assigned to me", "Skip alerts that aren't assigned to you", Prefs.ALERT_MINE, false, alertsOn, null);
        valueRow("Clients", null, this::clientsSummary, alertsOn, this::pickClients);
        switchRow("Notify when an alert clears", "When a problem goes away or someone resolves it", Prefs.ALERT_CLEARED, false, alertsOn, null);
        valueRow("Group alerts", null, this::groupSummary, alertsOn, this::pickGroup);

        section("Chat", null);
        switchRow("Chat messages", "When an end user writes to IT support from the tray icon", Prefs.CHAT, true, on, null);
        switchRow("Show message text", "Off: just \"New message from <device>\"", Prefs.CHAT_TEXT, true,
                () -> prefs.notifyEnabled() && prefs.notifyChat(), null);

        section("Tickets", null);
        switchRow("New tickets", "Opened by contacts, end users, alerts or other technicians", Prefs.TICKETS_NEW, false, on, null);
        switchRow("Replies from contacts & end users", "Customer replies on tickets (not internal notes)", Prefs.TICKETS_REPLIES, false, on, null);
        switchRow("Only tickets assigned to me", null, Prefs.TICKETS_MINE, false,
                () -> prefs.notifyEnabled() && (prefs.bool(Prefs.TICKETS_NEW, false) || prefs.bool(Prefs.TICKETS_REPLIES, false)), null);

        section("Job results", null);
        valueRow("My scripts and commands", "When a script or command you ran finishes", this::jobsSummary, on, this::pickJobs);

        section("Approvals", prefs::isAdmin);
        Row ap = switchRow("Jobs waiting for approval", "High-impact jobs someone asked to run", Prefs.APPROVALS, false, on, null);
        ap.visibleIf = prefs::isAdmin;

        section("Delivery", null);
        valueRow("Check for new items", null, this::intervalSummary, on, this::pickInterval).subOf = () -> prefs.interval() < 15
                ? "Shows a small \"checking\" notification while it runs. Uses a bit more battery."
                : "Android decides the exact time and may wait longer while the phone sleeps.";

        section("Quiet hours", null);
        BooleanSupplier quietOn = () -> prefs.notifyEnabled() && prefs.bool(Prefs.QUIET, false);
        switchRow("Quiet hours", null, Prefs.QUIET, false, on, null).subOf = () -> prefs.inQuietHours(System.currentTimeMillis())
                ? "On now" : "Silence notifications at night or on days off";
        valueRow("Starts", null, () -> time(prefs.quietStart()), quietOn, () -> pickTime(Prefs.QUIET_START, prefs.quietStart()));
        valueRow("Ends", null, () -> time(prefs.quietEnd()) + (prefs.quietEnd() <= prefs.quietStart() ? " (next day)" : ""), quietOn,
                () -> pickTime(Prefs.QUIET_END, prefs.quietEnd()));
        valueRow("Days", null, this::daysSummary, quietOn, this::pickDays);
        switchRow("Let critical alerts through", "Critical alerts still ring during quiet hours", Prefs.QUIET_CRITICAL, true, quietOn, null);
        valueRow("During quiet hours", null, () -> prefs.bool(Prefs.QUIET_HOLD, false) ? "Hold until quiet hours end" : "Deliver silently",
                quietOn, this::pickQuietMode);

        section("Sound & vibration", null);
        channelRow("Critical alerts", Notifier.CH_ALERTS, null);
        channelRow("Warning & info alerts", Notifier.CH_ALERTS_OTHER, null);
        channelRow("Alert cleared", Notifier.CH_CLEARED, null);
        channelRow("Chat messages", Notifier.CH_CHAT, null);
        channelRow("Tickets", Notifier.CH_TICKETS, null);
        channelRow("Job results", Notifier.CH_JOBS, null);
        channelRow("Approvals", Notifier.CH_APPROVALS, prefs::isAdmin);
        channelRow("Quiet hours (silent)", Notifier.CH_QUIET, null);

        section("Lock screen", null);
        valueRow("On the lock screen", null, () -> prefs.lockFull() ? "Show full content" : "Hide details", on, this::pickLock)
                .subOf = () -> prefs.lockFull() ? "Device names and messages are visible without unlocking"
                : "Shows only \"HostPilot\" and the kind of notification until you unlock";

        section("Test & troubleshoot", null);
        actionRow("Send a test notification", "Pick a kind to see how it looks and sounds", null, this::pickTest);
        actionRow("Check now", "Look for anything new right away", () -> prefs.notifyEnabled() && !prefs.token().isEmpty(), this::checkNow);

        section("Account", null);
        valueRow("Server", null, () -> host(prefs.server()), null, null);
        valueRow("Signed in as", null, () -> prefs.token().isEmpty() ? "Not signed in"
                : prefs.user() + (prefs.role().isEmpty() ? "" : " (" + prefs.role() + ")"), null, null);
        Row change = actionRow("Change server", "Signs this app out and stops notifications from this server", null, () -> new AlertDialog.Builder(this)
                .setTitle("Change server?")
                .setMessage("This signs the app out and stops notifications from " + prefs.server() + ".")
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Change server", (d, w) -> changeServer())
                .show());
        change.title.setTextColor(DANGER);
        valueRow("App version", null, () -> BuildConfig.VERSION_NAME, null, null);

        update();
    }

    /** Refreshes every row's state, value and visibility from the stored settings. */
    private void update() {
        boolean registered = !prefs.token().isEmpty();
        statusLine.setText(registered
                ? "Signed in as " + prefs.user() + " on " + host(prefs.server())
                : "Sign in to the console in this app to get notifications.");
        for (Toggleable t : sections) t.view.setVisibility(t.visibleIf == null || t.visibleIf.getAsBoolean() ? View.VISIBLE : View.GONE);
        for (Row r : rows) {
            boolean visible = r.visibleIf == null || r.visibleIf.getAsBoolean();
            r.view.setVisibility(visible ? View.VISIBLE : View.GONE);
            boolean enabled = r.enabledIf == null || r.enabledIf.getAsBoolean();
            r.view.setEnabled(enabled);
            r.view.setAlpha(enabled ? 1f : 0.38f);
            if (r.sw != null) r.sw.setEnabled(enabled);
            if (r.valueOf != null && r.value != null) r.value.setText(r.valueOf.get());
            if (r.subOf != null && r.sub != null) {
                String s = r.subOf.get();
                r.sub.setText(s);
                r.sub.setVisibility(TextUtils.isEmpty(s) ? View.GONE : View.VISIBLE);
            }
        }
    }

    private void reschedule() {
        Context app = getApplicationContext();
        Notifier.IO.execute(() -> Notifier.schedule(app));
    }

    // ---------- choices ----------

    private String clientsSummary() {
        Set<Long> ids = prefs.alertClients();
        if (ids.isEmpty()) return "All clients";
        String names = prefs.string("alert_client_names", "");
        if (ids.size() == 1 && !names.isEmpty() && !names.contains("\n")) return names;
        return ids.size() + " clients";
    }

    private void pickClients() {
        if (prefs.token().isEmpty()) {
            toast("Sign in to the console in this app first");
            return;
        }
        Context app = getApplicationContext();
        Notifier.IO.execute(() -> {
            try {
                JSONObject r = Api.call("GET", prefs.server() + "/api/mobile/clients", Notifier.bearer(prefs), null);
                JSONArray arr = r.optJSONArray("items");
                List<Long> ids = new ArrayList<>();
                List<String> names = new ArrayList<>();
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject c = arr.optJSONObject(i);
                        ids.add(c.optLong("id"));
                        names.add(c.optString("name"));
                    }
                }
                ids.add(0L);
                names.add("Devices without a client");
                runOnUiThread(() -> showClients(ids, names));
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(app, "Couldn't load clients: " + e.getMessage(), Toast.LENGTH_LONG).show());
            }
        });
    }

    private void showClients(List<Long> ids, List<String> names) {
        if (isFinishing()) return;
        Set<Long> current = prefs.alertClients();
        boolean all = current.isEmpty();
        boolean[] checked = new boolean[ids.size()];
        for (int i = 0; i < ids.size(); i++) checked[i] = all || current.contains(ids.get(i));
        new AlertDialog.Builder(this)
                .setTitle("Alerts from these clients")
                .setMultiChoiceItems(names.toArray(new String[0]), checked, (d, which, isChecked) -> checked[which] = isChecked)
                .setNeutralButton("All clients", (d, w) -> {
                    prefs.setAlertClients(new LinkedHashSet<>());
                    prefs.setString("alert_client_names", "");
                    update();
                })
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Save", (d, w) -> {
                    Set<Long> sel = new LinkedHashSet<>();
                    StringBuilder nm = new StringBuilder();
                    for (int i = 0; i < ids.size(); i++) {
                        if (!checked[i]) continue;
                        sel.add(ids.get(i));
                        nm.append(nm.length() == 0 ? "" : "\n").append(names.get(i));
                    }
                    if (sel.isEmpty()) {
                        toast("Pick at least one client, or turn alerts off");
                        return;
                    }
                    if (sel.size() == ids.size()) sel.clear(); // everything = all clients, including ones added later
                    prefs.setAlertClients(sel);
                    prefs.setString("alert_client_names", sel.isEmpty() ? "" : nm.toString());
                    update();
                })
                .show();
    }

    private static final int[] GROUP_VALUES = {2, 3, 5, 10, 0};

    private String groupSummary() {
        int n = prefs.alertGroup();
        return n == 0 ? "Never: one notification per alert" : "One summary when more than " + n + " arrive at once";
    }

    private void pickGroup() {
        String[] labels = {"More than 2 at once", "More than 3 at once", "More than 5 at once", "More than 10 at once", "Never group"};
        choose("Group alerts into one summary", labels, indexOf(GROUP_VALUES, prefs.alertGroup()), i -> prefs.setInt(Prefs.ALERT_GROUP, GROUP_VALUES[i]));
    }

    private String jobsSummary() {
        switch (prefs.jobsMode()) {
            case 1: return "Failures only";
            case 2: return "All results";
            default: return "Off";
        }
    }

    private void pickJobs() {
        choose("Job results", new String[]{"Off", "Failures only", "All results"}, prefs.jobsMode(), i -> prefs.setInt(Prefs.JOBS, i));
    }

    private static final int[] INTERVALS = {1, 5, 15};

    private String intervalSummary() {
        switch (prefs.interval()) {
            case 1: return "Every minute (instant)";
            case 5: return "Every 5 minutes";
            default: return "About every 15 minutes";
        }
    }

    private void pickInterval() {
        String[] labels = {"Every minute (instant)", "Every 5 minutes", "About every 15 minutes (saves battery)"};
        choose("Check for new items", labels, indexOf(INTERVALS, prefs.interval()), i -> {
            prefs.setInterval(INTERVALS[i]);
            reschedule();
        });
    }

    private void pickTime(String key, int minutes) {
        new TimePickerDialog(this, (v, h, m) -> {
            prefs.setInt(key, h * 60 + m);
            update();
        }, minutes / 60, minutes % 60, DateFormat.is24HourFormat(this)).show();
    }

    private static final String[] DAYS = {"Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"};

    private String daysSummary() {
        int d = prefs.quietDays();
        if (d == 0x7f) return "Every day";
        if (d == 0x1f) return "Weekdays";
        if (d == 0x60) return "Weekends";
        if (d == 0) return "No days";
        List<String> out = new ArrayList<>();
        for (int i = 0; i < 7; i++) if ((d & (1 << i)) != 0) out.add(DAYS[i].substring(0, 3));
        return String.join(", ", out);
    }

    private void pickDays() {
        int d = prefs.quietDays();
        boolean[] checked = new boolean[7];
        for (int i = 0; i < 7; i++) checked[i] = (d & (1 << i)) != 0;
        new AlertDialog.Builder(this)
                .setTitle("Quiet hours on")
                .setMultiChoiceItems(DAYS, checked, (dlg, which, isChecked) -> checked[which] = isChecked)
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Save", (dlg, w) -> {
                    int v = 0;
                    for (int i = 0; i < 7; i++) if (checked[i]) v |= 1 << i;
                    prefs.setInt(Prefs.QUIET_DAYS, v);
                    update();
                })
                .show();
    }

    private void pickQuietMode() {
        String[] labels = {"Deliver silently (no sound or vibration)", "Hold back until quiet hours end"};
        choose("During quiet hours", labels, prefs.bool(Prefs.QUIET_HOLD, false) ? 1 : 0, i -> prefs.setBool(Prefs.QUIET_HOLD, i == 1));
    }

    private void pickLock() {
        String[] labels = {"Show full content", "Hide details until unlocked"};
        choose("On the lock screen", labels, prefs.lockFull() ? 0 : 1, i -> prefs.setBool(Prefs.LOCK_FULL, i == 0));
    }

    private void pickTest() {
        if (!Notifier.canNotify(this)) {
            toast("Notifications are blocked for HostPilot. Tap \"Allow\" at the top first.");
            return;
        }
        new AlertDialog.Builder(this)
                .setTitle("Send a test notification")
                .setItems(Notifier.TEST_LABELS, (d, which) -> {
                    Notifier.ensureChannels(this);
                    Notifier.test(this, Notifier.TEST_CATS[which]);
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void checkNow() {
        Context app = getApplicationContext();
        toast("Checking…");
        Notifier.IO.execute(() -> {
            int n = Notifier.check(app);
            runOnUiThread(() -> {
                toast(n == 0 ? "Nothing new" : n + " new notification" + (n == 1 ? "" : "s"));
                update();
            });
        });
    }

    interface IntSetter { void set(int i); }

    private void choose(String title, String[] labels, int selected, IntSetter setter) {
        new AlertDialog.Builder(this)
                .setTitle(title)
                .setSingleChoiceItems(labels, selected, (d, which) -> {
                    setter.set(which);
                    d.dismiss();
                    update();
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private static int indexOf(int[] values, int v) {
        for (int i = 0; i < values.length; i++) if (values[i] == v) return i;
        return -1;
    }

    private String time(int minutes) {
        java.util.Calendar c = java.util.Calendar.getInstance();
        c.set(java.util.Calendar.HOUR_OF_DAY, minutes / 60);
        c.set(java.util.Calendar.MINUTE, minutes % 60);
        return DateFormat.getTimeFormat(this).format(c.getTime());
    }

    private static String host(String url) {
        String h = Uri.parse(url).getHost();
        return h == null || h.isEmpty() ? url : h;
    }

    // ---------- notification permission ----------

    private View blockedBanner() {
        LinearLayout b = new LinearLayout(this);
        b.setOrientation(LinearLayout.HORIZONTAL);
        b.setGravity(Gravity.CENTER_VERTICAL);
        b.setPadding(dp(16), dp(14), dp(12), dp(14));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(WARN_BG);
        bg.setCornerRadius(dp(16));
        bg.setStroke(dp(1), 0x55FBBF24);
        b.setBackground(bg);

        LinearLayout texts = new LinearLayout(this);
        texts.setOrientation(LinearLayout.VERTICAL);
        TextView t = label("Notifications are blocked", 15, WARN, true);
        TextView s = label("Android isn't showing HostPilot's notifications on this phone.", 13, MUTED, false);
        texts.addView(t);
        texts.addView(s);
        b.addView(texts, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));

        TextView allow = label("Allow", 14, Color.WHITE, true);
        allow.setGravity(Gravity.CENTER);
        allow.setPadding(dp(16), dp(8), dp(16), dp(8));
        GradientDrawable pill = new GradientDrawable();
        pill.setColor(BRAND);
        pill.setCornerRadius(dp(18));
        allow.setBackground(new RippleDrawable(ColorStateList.valueOf(0x33FFFFFF), pill, null));
        allow.setOnClickListener(v -> allowNotifications());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.leftMargin = dp(12);
        b.addView(allow, lp);

        LinearLayout.LayoutParams outer = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        outer.bottomMargin = dp(8);
        b.setLayoutParams(outer);
        sections.add(new Toggleable(b, () -> !Notifier.canNotify(this)));
        return b;
    }

    private void allowNotifications() {
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                && (!prefs.askedNotifications() || shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS))) {
            prefs.setAskedNotifications();
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFY);
            return;
        }
        startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()));
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        if (requestCode == REQ_NOTIFY) {
            update();
            if (!Notifier.canNotify(this) && Build.VERSION.SDK_INT >= 33
                    && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                    && !shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) {
                // "don't ask again": only Android's settings can turn them on now
                startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()));
            }
        }
    }

    // ---------- sound & vibration (Android's per-channel settings) ----------

    private void channelRow(String title, String channelId, BooleanSupplier visible) {
        Row r = actionRow(title, null, null, () -> startActivity(new Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())
                .putExtra(Settings.EXTRA_CHANNEL_ID, channelId)));
        r.subOf = () -> channelSummary(channelId);
        r.visibleIf = visible;
    }

    private String channelSummary(String id) {
        NotificationChannel ch = getSystemService(NotificationManager.class).getNotificationChannel(id);
        if (ch == null) return "";
        String s;
        switch (ch.getImportance()) {
            case NotificationManager.IMPORTANCE_NONE: return "Off";
            case NotificationManager.IMPORTANCE_MIN:
            case NotificationManager.IMPORTANCE_LOW: s = "Silent"; break;
            case NotificationManager.IMPORTANCE_DEFAULT: s = ch.getSound() == null ? "No sound" : "Sound"; break;
            default: s = ch.getSound() == null ? "Pop up, no sound" : "Sound and pop up";
        }
        if (ch.shouldVibrate()) s += " · vibrate";
        if (ch.canBypassDnd()) s += " · overrides Do Not Disturb";
        return s;
    }

    // ---------- account ----------

    private void changeServer() {
        Notifier.IO.execute(() -> {
            Notifier.unregister(getApplicationContext());
            runOnUiThread(() -> {
                CookieManager.getInstance().removeAllCookies(null);
                CookieManager.getInstance().flush();
                WebStorage.getInstance().deleteAllData();
                prefs.setServer("");
                startActivity(new Intent(this, SetupActivity.class)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
                finish();
            });
        });
    }

    // ---------- view building ----------

    private View toolbar() {
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(4), 0, dp(16), 0);
        bar.setBackgroundColor(BG);

        Glyph back = new Glyph(this, Glyph.BACK, TEXT);
        back.setContentDescription("Back");
        back.setBackground(new RippleDrawable(ColorStateList.valueOf(0x22FFFFFF), null, null));
        back.setOnClickListener(v -> finish());
        bar.addView(back, new LinearLayout.LayoutParams(dp(48), dp(48)));

        TextView title = label("Notifications", 20, TEXT, true);
        title.setPadding(dp(8), 0, 0, 0);
        bar.addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        return bar;
    }

    /** Starts a new titled card; rows added next go into it. */
    private void section(String title, BooleanSupplier visible) {
        TextView h = label(title.toUpperCase(), 12, ACCENT, true);
        h.setLetterSpacing(0.08f);
        h.setPadding(dp(4), dp(20), dp(4), dp(8));
        content.addView(h);

        card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(CARD);
        bg.setCornerRadius(dp(16));
        bg.setStroke(dp(1), STROKE);
        card.setBackground(bg);
        card.setClipToOutline(true);
        content.addView(card, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        cardEmpty = true;
        if (visible != null) {
            sections.add(new Toggleable(h, visible));
            sections.add(new Toggleable(card, visible));
        }
    }

    /** A row: title, optional subtitle, and a trailing widget (switch, value text or chevron). */
    private Row row(String title, String sub, View trailing, boolean valueBelow) {
        Row r = new Row();
        LinearLayout outer = new LinearLayout(this);
        outer.setOrientation(LinearLayout.VERTICAL);
        if (!cardEmpty) {
            View div = new View(this);
            div.setBackgroundColor(DIVIDER);
            LinearLayout.LayoutParams dl = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(1) / 2 + 1));
            dl.leftMargin = dp(16);
            outer.addView(div, dl);
        }
        cardEmpty = false;

        LinearLayout line = new LinearLayout(this);
        line.setOrientation(LinearLayout.HORIZONTAL);
        line.setGravity(Gravity.CENTER_VERTICAL);
        line.setMinimumHeight(dp(56));
        line.setPadding(dp(16), dp(12), dp(12), dp(12));

        LinearLayout texts = new LinearLayout(this);
        texts.setOrientation(LinearLayout.VERTICAL);
        r.title = label(title, 16, TEXT, false);
        texts.addView(r.title);
        r.sub = label(sub == null ? "" : sub, 13, MUTED, false);
        r.sub.setPadding(0, dp(2), 0, 0);
        r.sub.setVisibility(sub == null ? View.GONE : View.VISIBLE);
        texts.addView(r.sub);
        if (valueBelow) {
            r.value = label("", 14, ACCENT, false);
            r.value.setPadding(0, dp(2), 0, 0);
            texts.addView(r.value, 1);
        }
        line.addView(texts, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        if (trailing != null) {
            LinearLayout.LayoutParams tl = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            tl.leftMargin = dp(12);
            line.addView(trailing, tl);
        }
        outer.addView(line);
        outer.setBackground(new RippleDrawable(ColorStateList.valueOf(0x1FFFFFFF), null, new ColorDrawable(Color.WHITE)));
        card.addView(outer);
        r.view = outer;
        rows.add(r);
        return r;
    }

    private Row switchRow(String title, String sub, String key, boolean def, BooleanSupplier enabledIf, BoolSetter after) {
        Switch sw = new Switch(this);
        sw.setChecked(prefs.bool(key, def));
        sw.setFocusable(false);
        sw.setClickable(false); // the whole row toggles it
        sw.setThumbTintList(new ColorStateList(new int[][]{{android.R.attr.state_checked}, {}}, new int[]{Color.WHITE, 0xFFC9D1D9}));
        sw.setTrackTintList(new ColorStateList(new int[][]{{android.R.attr.state_checked}, {}}, new int[]{BRAND, 0xFF3A4654}));
        Row r = row(title, sub, sw, false);
        r.sw = sw;
        r.enabledIf = enabledIf;
        r.view.setOnClickListener(v -> sw.toggle());
        sw.setOnCheckedChangeListener((b, v) -> {
            prefs.setBool(key, v);
            if (after != null) after.set(v);
            update();
        });
        return r;
    }

    private Row valueRow(String title, String sub, Supplier<String> value, BooleanSupplier enabledIf, Runnable onClick) {
        Row r = row(title, sub, onClick == null ? null : new Glyph(this, Glyph.CHEVRON, MUTED), true);
        r.valueOf = value;
        r.enabledIf = enabledIf;
        if (onClick != null) r.view.setOnClickListener(v -> onClick.run());
        else {
            r.view.setBackground(null);
            r.value.setTextColor(MUTED);
            r.value.setTextIsSelectable(true);
        }
        return r;
    }

    private Row actionRow(String title, String sub, BooleanSupplier enabledIf, Runnable onClick) {
        Row r = row(title, sub, new Glyph(this, Glyph.CHEVRON, MUTED), false);
        r.enabledIf = enabledIf;
        r.view.setOnClickListener(v -> onClick.run());
        return r;
    }

    private TextView label(String s, int sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextColor(color);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        if (bold) t.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        return t;
    }

    private void toast(String s) {
        Toast.makeText(this, s, Toast.LENGTH_SHORT).show();
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    /** Small vector glyphs (back arrow, chevron) drawn in code, since the app has no icon library. */
    private static final class Glyph extends View {
        static final int BACK = 0, CHEVRON = 1;
        private final int kind;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path path = new Path();

        Glyph(Context c, int kind, int color) {
            super(c);
            this.kind = kind;
            float d = c.getResources().getDisplayMetrics().density;
            paint.setColor(color);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(2f * d);
            paint.setStrokeCap(Paint.Cap.ROUND);
            paint.setStrokeJoin(Paint.Join.ROUND);
        }

        @Override
        protected void onMeasure(int w, int h) {
            float d = getResources().getDisplayMetrics().density;
            int size = Math.round((kind == CHEVRON ? 16 : 48) * d);
            setMeasuredDimension(resolveSize(size, w), resolveSize(size, h));
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float d = getResources().getDisplayMetrics().density;
            float cx = getWidth() / 2f, cy = getHeight() / 2f;
            path.reset();
            if (kind == CHEVRON) {
                path.moveTo(cx - 2.5f * d, cy - 5f * d);
                path.lineTo(cx + 2.5f * d, cy);
                path.lineTo(cx - 2.5f * d, cy + 5f * d);
            } else {
                path.moveTo(cx + 7f * d, cy);
                path.lineTo(cx - 7f * d, cy);
                path.moveTo(cx - 1f * d, cy - 6f * d);
                path.lineTo(cx - 7f * d, cy);
                path.lineTo(cx - 1f * d, cy + 6f * d);
            }
            canvas.drawPath(path, paint);
        }
    }
}
