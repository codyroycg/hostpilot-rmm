package com.hostpilot.agent;

import android.Manifest;
import android.app.Activity;
import android.app.admin.DevicePolicyManager;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Intent;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.text.format.DateUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

/**
 * The only screen: enroll the device (automatic when the APK came from a client's install link), then show the
 * connection status and the permissions the agent's features need.
 */
public class MainActivity extends Activity {
    private static final int REQ_NOTIFY = 1, REQ_LOCATION = 2, REQ_BG_LOCATION = 3, REQ_ADMIN = 4;

    private LinearLayout root;
    private String presetServer, presetToken;
    private boolean enrolling, autoTried;
    private String enrollError;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        setTitle(R.string.app_name);
        ScrollView sv = new ScrollView(this);
        sv.setFillViewport(true);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int p = dp(20);
        root.setPadding(p, p, p, p);
        sv.addView(root);
        setContentView(sv);
        // configuration stamped into the APK by the server's download link
        String[] cfg = Config.read(getApplicationInfo().sourceDir);
        if (cfg != null) { presetServer = cfg[0]; presetToken = cfg[1]; }
        readLink(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (readLink(intent)) autoTried = false;
        render();
    }

    /** hostpilot-agent://enroll?server=...&token=... */
    private boolean readLink(Intent i) {
        Uri u = i == null ? null : i.getData();
        if (u == null || !"hostpilot-agent".equals(u.getScheme())) return false;
        String s = u.getQueryParameter("server"), t = u.getQueryParameter("token");
        if (s == null || t == null) return false;
        presetServer = s;
        presetToken = t;
        return true;
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (Prefs.enrolled(this)) AgentService.start(this);
        render();
    }

    private void render() {
        root.removeAllViews();
        TextView h = text("HostPilot Agent", 24, R.color.text);
        h.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(h);
        if (!Prefs.enrolled(this)) renderEnroll();
        else renderStatus();
        TextView v = text("Version " + BuildConfig.VERSION_NAME, 12, R.color.muted);
        v.setPadding(0, dp(24), 0, 0);
        root.addView(v);
    }

    // ---------- enrollment ----------

    private void renderEnroll() {
        String removed = Prefs.removedReason(this);
        root.addView(para(removed != null && !removed.isEmpty() ? removed + " To manage it again, enroll it with a new install link or token."
                : "This app lets your IT team keep this device healthy and find it if it is lost. They can see its model, Android version, battery, storage and installed apps, "
                + "ring it, lock it, show you messages and ask for its location. They can't see your messages, photos, files or browsing."));
        if (presetServer != null && presetToken != null && !autoTried && removed == null) {
            autoTried = true;
            enroll(presetServer, presetToken);
        }
        LinearLayout card = card();
        root.addView(card);
        final EditText server = input("Server address, e.g. https://rmm.example.com", InputType.TYPE_TEXT_VARIATION_URI);
        final EditText token = input("Enrollment token", InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
        String saved = presetServer != null ? presetServer : Prefs.server(this);
        if (saved != null) server.setText(saved);
        if (presetToken != null) token.setText(presetToken);
        card.addView(label("Server"));
        card.addView(server);
        card.addView(label("Enrollment token"));
        card.addView(token);
        Button go = button(enrolling ? "Enrolling…" : "Enroll this device", true);
        go.setEnabled(!enrolling);
        go.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { enroll(server.getText().toString(), token.getText().toString()); }
        });
        card.addView(go);
        if (enrollError != null) {
            TextView e = text(enrollError, 14, R.color.bad);
            e.setPadding(0, dp(12), 0, 0);
            card.addView(e);
        }
        root.addView(para("Your IT team gives you the server address and token, or a download link that fills them in for you."));
    }

    private void enroll(String serverIn, String tokenIn) {
        final String server = Net.normalizeServer(serverIn);
        final String token = tokenIn == null ? "" : tokenIn.trim().toLowerCase();
        if (server.isEmpty() || token.isEmpty()) { enrollError = "Enter the server address and the enrollment token."; render(); return; }
        enrolling = true;
        enrollError = null;
        render();
        new Thread(new Runnable() {
            @Override public void run() {
                String err = null;
                try {
                    JSONObject body = new JSONObject();
                    body.put("token", token);
                    body.put("hostname", Inventory.deviceName(MainActivity.this));
                    body.put("platform", "android");
                    JSONObject r = Net.call(server, null, null, "POST", "/api/agent/enroll", body, 30000);
                    Prefs.saveEnrollment(MainActivity.this, server, r.getString("agent_id"), r.getString("secret"), r.optInt("checkin_seconds", 60));
                } catch (Exception e) {
                    err = e instanceof Net.HttpError ? e.getMessage() : "Couldn't reach " + server + ": " + (e.getMessage() == null ? e.toString() : e.getMessage());
                }
                final String error = err;
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        enrolling = false;
                        enrollError = error;
                        if (error == null) {
                            AgentService.start(MainActivity.this);
                            if (Build.VERSION.SDK_INT >= 33 && !Notif.enabled(MainActivity.this)) {
                                requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, REQ_NOTIFY);
                            }
                        }
                        render();
                    }
                });
            }
        }).start();
    }

    // ---------- status ----------

    private void renderStatus() {
        LinearLayout card = card();
        root.addView(card);
        String err = Prefs.lastError(this);
        long ok = Prefs.lastOk(this);
        boolean serverErr = err != null && (err.startsWith("Server error") || err.contains("server error") || err.startsWith("HTTP 5"));
        TextView state = text(serverErr ? "● Connected, but the server reported an error" : err != null ? "● Can't reach the server" : ok > 0 ? "● Connected" : "● Connecting…", 18,
                err != null ? R.color.bad : ok > 0 ? R.color.ok : R.color.warn);
        state.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(state);
        card.addView(kv("Managed by", Prefs.server(this)));
        card.addView(kv("This device", Inventory.deviceName(this)));
        card.addView(kv("Last check-in", ok > 0 ? DateUtils.getRelativeTimeSpanString(ok, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS).toString() : "not yet"));
        if (err != null) card.addView(kv("Problem", err));
        Button now = button("Check in now", false);
        now.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                AgentService.kick(MainActivity.this);
                root.postDelayed(new Runnable() { @Override public void run() { render(); } }, 4000);
            }
        });
        card.addView(now);

        // privacy mode: the server refuses remote control for technicians (admins can still connect, and say so)
        LinearLayout priv = card();
        root.addView(priv);
        final boolean privOn = Prefs.privacy(this);
        TextView ptitle = text(privOn ? "Privacy mode is on" : "Privacy mode", 16, privOn ? R.color.warn : R.color.text);
        ptitle.setTypeface(Typeface.DEFAULT_BOLD);
        priv.addView(ptitle);
        priv.addView(text(privOn ? "IT support can't view or control this device. An administrator can still connect in an emergency, and you'll get a message when they do."
                : "Turn this on to stop IT support from viewing or controlling this device's screen.", 13, R.color.muted));
        final Button pb = button(privOn ? "Turn privacy mode off" : "Turn privacy mode on", !privOn);
        pb.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                pb.setEnabled(false);
                new Thread(new Runnable() {
                    @Override public void run() {
                        String err = null;
                        try {
                            JSONObject r = Net.call(MainActivity.this, "POST", "/api/agent/privacy",
                                    new JSONObject().put("on", !privOn).put("author", "phone user"), 20000);
                            Prefs.setPrivacy(MainActivity.this, r.optBoolean("privacy", !privOn));
                        } catch (Exception e) {
                            err = e.getMessage() == null ? e.toString() : e.getMessage();
                        }
                        final String fe = err;
                        runOnUiThread(new Runnable() {
                            @Override public void run() {
                                if (fe != null) android.widget.Toast.makeText(MainActivity.this, "Couldn't change privacy mode: " + fe, android.widget.Toast.LENGTH_LONG).show();
                                render();
                            }
                        });
                    }
                }).start();
            }
        });
        priv.addView(pb);

        // smart watch: the status goes to the watch as a notification its phone app (e.g. GloryFit) forwards
        LinearLayout wc = card();
        root.addView(wc);
        final boolean wAuto = WatchInfo.auto(this);
        TextView wtitle = text("Smart watch", 16, R.color.text);
        wtitle.setTypeface(Typeface.DEFAULT_BOLD);
        wc.addView(wtitle);
        wc.addView(text("Shows the HostPilot status on your watch. In your watch's app (GloryFit for a Matast T60), turn on notifications for \"HostPilot Agent\"."
                + (wAuto ? " Automatic updates are on: the watch gets the status whenever it changes." : ""), 13, R.color.muted));
        final Button wshow = button("Show on watch now", true);
        wshow.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                String err = WatchInfo.show(MainActivity.this);
                android.widget.Toast.makeText(MainActivity.this, err != null ? err : "Sent. It shows on the watch if its app forwards HostPilot Agent notifications.",
                        android.widget.Toast.LENGTH_LONG).show();
            }
        });
        wc.addView(wshow);
        final Button wb = button(wAuto ? "Turn automatic updates off" : "Turn automatic updates on", false);
        wb.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                wb.setEnabled(false);
                new Thread(new Runnable() {
                    @Override public void run() {
                        String err = null;
                        try {
                            JSONObject r = Net.call(MainActivity.this, "POST", "/api/agent/watch", new JSONObject().put("auto", !wAuto), 20000);
                            Prefs.get(MainActivity.this).edit().putBoolean("watch_auto", r.optBoolean("auto", !wAuto)).remove("watch_sig").apply();
                        } catch (Exception e) {
                            err = e.getMessage() == null ? e.toString() : e.getMessage();
                        }
                        final String fe = err;
                        runOnUiThread(new Runnable() {
                            @Override public void run() {
                                if (fe != null) android.widget.Toast.makeText(MainActivity.this, "Couldn't change it: " + fe, android.widget.Toast.LENGTH_LONG).show();
                                else if (!wAuto) WatchInfo.show(MainActivity.this);
                                render();
                            }
                        });
                    }
                }).start();
            }
        });
        wc.addView(wb);

        if (Prefs.offeredVersion(this) > BuildConfig.VERSION_CODE) {
            LinearLayout up = card();
            root.addView(up);
            up.addView(text("An update is available", 16, R.color.text));
            Button get = button("Download the update", true);
            get.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) {
                    open(new Intent(Intent.ACTION_VIEW, Uri.parse(Prefs.server(MainActivity.this) + "/agent/android.apk")));
                }
            });
            up.addView(get);
        }

        TextView ph = text("Permissions", 18, R.color.text);
        ph.setTypeface(Typeface.DEFAULT_BOLD);
        ph.setPadding(0, dp(20), 0, dp(4));
        root.addView(ph);
        root.addView(para("Each one turns on a feature your IT team can use. You can change them later in Android's settings."));
        LinearLayout perms = card();
        root.addView(perms);

        PowerManager pm = getSystemService(PowerManager.class);
        perm(perms, "Stay connected", "Lets the agent check in while the screen is off (battery: unrestricted).",
                pm.isIgnoringBatteryOptimizations(getPackageName()), new Runnable() {
                    @Override public void run() {
                        Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()));
                        if (!open(i)) open(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
                    }
                });
        if (Build.VERSION.SDK_INT >= 33) {
            perm(perms, "Notifications", "Shows messages from your IT team and the locate alert.", Notif.enabled(this), new Runnable() {
                @Override public void run() { requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, REQ_NOTIFY); }
            });
        }
        final boolean loc = Inventory.granted(this, Manifest.permission.ACCESS_FINE_LOCATION) || Inventory.granted(this, Manifest.permission.ACCESS_COARSE_LOCATION);
        perm(perms, "Location", "Only read when your IT team asks where the device is (Locate), or while they have its live map open.", loc, new Runnable() {
            @Override public void run() {
                requestPermissions(new String[] { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }, REQ_LOCATION);
            }
        });
        if (Build.VERSION.SDK_INT >= 29 && loc) {
            perm(perms, "Location while closed", "Choose \"Allow all the time\" so Locate works when the app isn't open.",
                    Inventory.granted(this, Manifest.permission.ACCESS_BACKGROUND_LOCATION), new Runnable() {
                        @Override public void run() { requestPermissions(new String[] { Manifest.permission.ACCESS_BACKGROUND_LOCATION }, REQ_BG_LOCATION); }
                    });
        }
        perm(perms, "Remote control & unlock", (Build.VERSION.SDK_INT >= 30 ? "Lets your IT team see and control the screen during a support session (you'll see a notification with a Stop button), "
                        : "Lets your IT team control the screen during a support session, ")
                        + "and wake and unlock the device when they ask. In Settings, open Installed apps (or Downloaded apps) → HostPilot remote control → turn it on."
                        + (Build.VERSION.SDK_INT >= 33 ? " If Android says the setting is restricted: Settings → Apps → HostPilot Agent → ⋮ → Allow restricted settings, then try again." : ""),
                RemoteService.isEnabled(this), new Runnable() {
                    @Override public void run() { open(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)); }
                });
        final ComponentName admin = new ComponentName(this, AdminReceiver.class);
        perm(perms, "Remote lock", "Lets your IT team lock the screen if the device is lost. It can't wipe the device or change your passcode.",
                getSystemService(DevicePolicyManager.class).isAdminActive(admin), new Runnable() {
                    @Override public void run() {
                        Intent i = new Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                                .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, admin)
                                .putExtra(DevicePolicyManager.EXTRA_ADD_EXPLANATION, getString(R.string.admin_description));
                        try { startActivityForResult(i, REQ_ADMIN); } catch (ActivityNotFoundException ignored) { }
                    }
                });
    }

    private void perm(LinearLayout parent, String name, String what, boolean on, final Runnable grant) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(10), 0, dp(10));
        LinearLayout txt = new LinearLayout(this);
        txt.setOrientation(LinearLayout.VERTICAL);
        TextView n = text(name, 16, R.color.text);
        txt.addView(n);
        txt.addView(text(what, 13, R.color.muted));
        row.addView(txt, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        if (on) {
            TextView t = text("✓ On", 14, R.color.ok);
            t.setPadding(dp(12), 0, 0, 0);
            row.addView(t);
        } else {
            Button b = button("Allow", false);
            b.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) { grant.run(); } });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            lp.leftMargin = dp(12);
            row.addView(b, lp);
        }
        parent.addView(row);
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] results) {
        super.onRequestPermissionsResult(req, perms, results);
        if (Prefs.enrolled(this)) AgentService.kick(this); // report the change
        render();
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        render();
    }

    private boolean open(Intent i) {
        try {
            startActivity(i);
            return true;
        } catch (ActivityNotFoundException | SecurityException e) {
            return false;
        }
    }

    // ---------- tiny view helpers ----------

    private int dp(int v) { return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics())); }

    private TextView text(String s, int sp, int color) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        t.setTextColor(getColor(color));
        return t;
    }

    private TextView para(String s) {
        TextView t = text(s, 14, R.color.muted);
        t.setPadding(0, dp(8), 0, dp(12));
        t.setLineSpacing(0, 1.15f);
        return t;
    }

    private TextView label(String s) {
        TextView t = text(s, 13, R.color.muted);
        t.setPadding(0, dp(8), 0, 0);
        return t;
    }

    private View kv(String k, String v) {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        l.setPadding(0, dp(8), 0, 0);
        l.addView(text(k, 12, R.color.muted));
        TextView t = text(v, 15, R.color.text);
        t.setTextIsSelectable(true);
        l.addView(t);
        return l;
    }

    private EditText input(String hint, int variation) {
        EditText e = new EditText(this);
        e.setHint(hint);
        e.setSingleLine(true);
        e.setInputType(InputType.TYPE_CLASS_TEXT | variation | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        e.setTextColor(getColor(R.color.text));
        return e;
    }

    private Button button(String s, boolean primary) {
        Button b = new Button(this);
        b.setText(s);
        b.setAllCaps(false);
        if (primary) {
            GradientDrawable bg = new GradientDrawable();
            bg.setColor(getColor(R.color.brand));
            bg.setCornerRadius(dp(8));
            b.setBackground(bg);
            b.setTextColor(0xFFFFFFFF);
        }
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(12);
        b.setLayoutParams(lp);
        return b;
    }

    private LinearLayout card() {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        int p = dp(16);
        c.setPadding(p, p, p, p);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(getColor(R.color.card));
        bg.setCornerRadius(dp(12));
        c.setBackground(bg);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8);
        c.setLayoutParams(lp);
        return c;
    }
}
