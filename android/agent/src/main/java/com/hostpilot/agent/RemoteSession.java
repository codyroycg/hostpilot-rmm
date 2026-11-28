package com.hostpilot.agent;

import android.accessibilityservice.AccessibilityService;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Path;
import android.graphics.Point;
import android.os.Build;
import android.os.PowerManager;
import android.util.Base64;
import android.util.Log;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * One remote-control session: connects to the server's relay as the "host" (the same protocol as the Windows
 * helper, so the console's remote.html viewer works unchanged), streams screenshots as JPEG and turns the viewer's
 * mouse / keyboard messages into touch gestures, text and Back/Home/Recents.
 */
final class RemoteSession implements Ws.Listener, Runnable {
    private static final String TAG = "HostPilot";
    private static final Set<RemoteSession> ACTIVE = new CopyOnWriteArraySet<>();
    private static final int MAX_INFLIGHT = 2;

    private final Context ctx;
    private final String url;
    private Ws ws;
    private volatile boolean open = true;
    private volatile float scale = 1f;
    private volatile int quality = 55;
    private volatile boolean wantFull = true;
    private final AtomicInteger inflight = new AtomicInteger();
    private volatile long lastAck;
    private final ExecutorService input = Executors.newSingleThreadExecutor();

    // pointer state (display pixels)
    private float px, py;
    private boolean down;
    private long downAt;
    private final List<float[]> stroke = new ArrayList<>();
    private boolean shift, ctrl;

    private RemoteSession(Context c, String url) {
        this.ctx = c.getApplicationContext();
        this.url = url;
    }

    /** Called for a "_remote" job: {session, token}. Returns at once; the session runs on its own thread. */
    static Commands.Result startFromJob(Context c, String body) {
        if (Build.VERSION.SDK_INT < 30) return Commands.Result.fail("Screen sharing needs Android 11 or newer on the device.");
        if (RemoteService.instance == null) {
            return Commands.Result.fail("Remote control is turned off on the phone. On the device, open HostPilot Agent and tap \"Allow\" next to Remote control & unlock.");
        }
        String session, token;
        try {
            JSONObject j = new JSONObject(body);
            session = j.getString("session");
            token = j.getString("token");
        } catch (JSONException e) {
            return Commands.Result.fail("Bad remote session request");
        }
        String server = Prefs.server(c);
        String ws = (server.startsWith("https") ? "wss" : "ws") + server.substring(server.indexOf(':')) + "/ws/remote?role=host&session=" + enc(session) + "&token=" + enc(token);
        RemoteSession s = new RemoteSession(c, ws);
        new Thread(s, "hostpilot-remote").start();
        return Commands.Result.ok("Remote session started. The user sees a notification with a Stop button while it runs.");
    }

    private static String enc(String s) {
        try { return URLEncoder.encode(s, "UTF-8"); } catch (Exception e) { return s; }
    }

    static boolean anyActive() { return !ACTIVE.isEmpty(); }

    static void stopAll(String why) {
        for (RemoteSession s : ACTIVE) s.end();
    }

    @Override
    public void run() {
        ACTIVE.add(this);
        Notif.remoteActive(ctx);
        PowerManager.WakeLock screen = null;
        try {
            ws = Ws.connect(url);
            final Ws w = ws;
            new Thread(new Runnable() { @Override public void run() { w.readLoop(RemoteSession.this); } }, "hostpilot-remote-rx").start();
            RemoteService svc = RemoteService.instance;
            if (svc != null) screen = svc.wake(12 * 3600 * 1000L); // keep the screen on while someone is looking
            captureLoop();
        } catch (Exception e) {
            Log.w(TAG, "remote session failed", e);
        } finally {
            open = false;
            if (screen != null && screen.isHeld()) screen.release();
            if (ws != null) ws.close();
            input.shutdownNow();
            ACTIVE.remove(this);
            if (ACTIVE.isEmpty()) Notif.cancel(ctx, Notif.ID_REMOTE);
        }
    }

    private void captureLoop() throws IOException {
        byte[] prev = null;
        int pw = 0, ph = 0, failures = 0;
        long lastShot = 0;
        while (open && ws.isOpen()) {
            if (inflight.get() >= MAX_INFLIGHT) {
                if (System.currentTimeMillis() - lastAck > 5000) { inflight.set(0); wantFull = true; } // viewer stopped acking
                RemoteService.sleep(20);
                continue;
            }
            long wait = 340 - (System.currentTimeMillis() - lastShot); // Android allows ~3 screenshots per second
            if (wait > 0) RemoteService.sleep(wait);
            RemoteService svc = RemoteService.instance;
            if (svc == null) { sendText("{\"t\":\"status\",\"state\":\"ended\",\"message\":\"Remote control was turned off on the device.\"}"); break; }
            lastShot = System.currentTimeMillis();
            Bitmap shot = svc.capture(3000);
            if (shot == null) {
                if (++failures > 100) break;
                continue;
            }
            failures = 0;
            int lw = shot.getWidth(), lh = shot.getHeight();
            float s = Math.min(1f, 1280f / Math.max(lw, lh)) * scale;
            int ow = Math.max(1, Math.round(lw * s)), oh = Math.max(1, Math.round(lh * s));
            Bitmap img = (ow == lw && oh == lh) ? shot : Bitmap.createScaledBitmap(shot, ow, oh, true);
            if (img != shot) shot.recycle();
            ByteArrayOutputStream js = new ByteArrayOutputStream(64 * 1024);
            img.compress(Bitmap.CompressFormat.JPEG, quality, js);
            img.recycle();
            byte[] jpeg = js.toByteArray();
            boolean sizeChanged = ow != pw || oh != ph;
            if (sizeChanged) sendText("{\"t\":\"info\",\"w\":" + ow + ",\"h\":" + oh + ",\"desktop\":\"\"}");
            if (!sizeChanged && !wantFull && prev != null && Arrays.equals(jpeg, prev)) continue; // nothing changed
            wantFull = false;
            ByteBuffer f = ByteBuffer.allocate(1 + 12 + jpeg.length).order(ByteOrder.LITTLE_ENDIAN);
            f.put((byte) 2).putShort((short) 0).putShort((short) 0).putShort((short) ow).putShort((short) oh).putInt(jpeg.length).put(jpeg);
            inflight.incrementAndGet();
            lastAck = System.currentTimeMillis();
            ws.sendBinary(f.array());
            prev = jpeg;
            pw = ow;
            ph = oh;
        }
    }

    private void sendText(String s) {
        try { if (ws != null) ws.sendText(s); } catch (IOException ignored) { }
    }

    void end() {
        open = false;
        if (ws != null) ws.close();
    }

    // ---------- viewer -> device ----------

    @Override
    public void onText(final String m) {
        if ("ack".equals(m)) {
            if (inflight.decrementAndGet() < 0) inflight.set(0);
            lastAck = System.currentTimeMillis();
            return;
        }
        if ("bye".equals(m)) { end(); return; }
        try {
            input.execute(new Runnable() { @Override public void run() { handle(m); } });
        } catch (RuntimeException ignored) { } // shutting down
    }

    @Override
    public void onClose() { open = false; }

    private void handle(String m) {
        RemoteService svc = RemoteService.instance;
        if (svc == null) return;
        String[] p = m.split(" ");
        try {
            Point size = svc.screenSize();
            switch (p[0]) {
                case "mm":
                    px = f(p[1]) * size.x;
                    py = f(p[2]) * size.y;
                    if (down) stroke.add(new float[] { px, py });
                    break;
                case "md":
                    px = f(p[2]) * size.x;
                    py = f(p[3]) * size.y;
                    if ("0".equals(p[1])) {
                        down = true;
                        downAt = System.currentTimeMillis();
                        stroke.clear();
                        stroke.add(new float[] { px, py });
                    }
                    break;
                case "mu":
                    px = f(p[2]) * size.x;
                    py = f(p[3]) * size.y;
                    if ("2".equals(p[1])) svc.global(AccessibilityService.GLOBAL_ACTION_BACK);      // right-click = Back
                    else if ("1".equals(p[1])) svc.global(AccessibilityService.GLOBAL_ACTION_HOME); // middle = Home
                    else if (down) {
                        down = false;
                        stroke.add(new float[] { px, py });
                        finishStroke(svc, size, System.currentTimeMillis() - downAt);
                    }
                    break;
                case "wh": { // wheel: swipe the content under the pointer
                    float dy = size.y * 0.22f * (Integer.parseInt(p[1]) > 0 ? 1 : -1);
                    svc.swipe(px, py, px, py + dy, 180);
                    break;
                }
                case "kd": key(svc, Integer.parseInt(p[1]), true); break;
                case "ku": key(svc, Integer.parseInt(p[1]), false); break;
                case "type": svc.insertText(new String(Base64.decode(p[1], Base64.DEFAULT), StandardCharsets.UTF_8)); break;
                case "nav": nav(svc, p[1]); break;
                case "q":
                    scale = Math.max(0.25f, Math.min(1f, f(p[1])));
                    quality = Math.max(10, Math.min(95, Integer.parseInt(p[2])));
                    wantFull = true;
                    break;
                case "full": wantFull = true; break;
                default: break;
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "remote input " + m, e);
        }
    }

    private static float f(String s) { return Math.max(0f, Math.min(1f, Float.parseFloat(s))); }

    /** Button released: a tap, a long press, or a swipe along the recorded path. */
    private void finishStroke(RemoteService svc, Point size, long held) {
        float[] a = stroke.get(0), b = stroke.get(stroke.size() - 1);
        float moved = 0;
        for (float[] q : stroke) moved = Math.max(moved, (float) Math.hypot(q[0] - a[0], q[1] - a[1]));
        if (moved < Math.min(size.x, size.y) * 0.015f) {
            svc.tap(a[0], a[1], held >= 450 ? Math.min(held, 3000) : 60); // tap, or long press when held
        } else {
            Path path = new Path();
            path.moveTo(a[0], a[1]);
            int n = stroke.size(), step = Math.max(1, n / 40); // at most ~40 points
            for (int i = step; i < n; i += step) path.lineTo(stroke.get(i)[0], stroke.get(i)[1]);
            path.lineTo(b[0], b[1]);
            svc.gesture(path, Math.max(120, Math.min(held, 5000)));
        }
        stroke.clear();
    }

    private void nav(RemoteService svc, String what) {
        switch (what) {
            case "back": svc.global(AccessibilityService.GLOBAL_ACTION_BACK); break;
            case "home": svc.global(AccessibilityService.GLOBAL_ACTION_HOME); break;
            case "recents": svc.global(AccessibilityService.GLOBAL_ACTION_RECENTS); break;
            case "notifications": svc.global(AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS); break;
            case "quicksettings": svc.global(AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS); break;
            case "power": svc.global(AccessibilityService.GLOBAL_ACTION_POWER_DIALOG); break;
            case "lock": if (Build.VERSION.SDK_INT >= 28) svc.global(AccessibilityService.GLOBAL_ACTION_LOCK_SCREEN); break;
            case "wake": svc.wake(15000); break;
            case "unlock": svc.unlock(""); break;
            default: break;
        }
    }

    private static final String SHIFT_DIGITS = ")!@#$%^&*(";

    /** Physical keyboard keys from the viewer (Windows virtual-key codes). */
    private void key(RemoteService svc, int vk, boolean isDown) {
        if (vk == 16 || vk == 160 || vk == 161) { shift = isDown; return; }
        if (vk == 17 || vk == 162 || vk == 163) { ctrl = isDown; return; }
        if (!isDown) return;
        switch (vk) {
            case 8: svc.backspace(); return;
            case 13: svc.enter(); return;
            case 27: svc.global(AccessibilityService.GLOBAL_ACTION_BACK); return;
            case 36: case 91: case 92: svc.global(AccessibilityService.GLOBAL_ACTION_HOME); return;
            default: break;
        }
        if (ctrl) return;
        char c = 0;
        if (vk >= 65 && vk <= 90) c = (char) (shift ? vk : vk + 32);
        else if (vk >= 48 && vk <= 57) c = shift ? SHIFT_DIGITS.charAt(vk - 48) : (char) vk;
        else if (vk >= 96 && vk <= 105) c = (char) ('0' + vk - 96);
        else if (vk == 32) c = ' ';
        else {
            String plain = null, shifted = null;
            switch (vk) {
                case 186: plain = ";"; shifted = ":"; break;
                case 187: plain = "="; shifted = "+"; break;
                case 188: plain = ","; shifted = "<"; break;
                case 189: plain = "-"; shifted = "_"; break;
                case 190: plain = "."; shifted = ">"; break;
                case 191: plain = "/"; shifted = "?"; break;
                case 192: plain = "`"; shifted = "~"; break;
                case 219: plain = "["; shifted = "{"; break;
                case 220: plain = "\\"; shifted = "|"; break;
                case 221: plain = "]"; shifted = "}"; break;
                case 222: plain = "'"; shifted = "\""; break;
                case 106: plain = shifted = "*"; break;
                case 107: plain = shifted = "+"; break;
                case 109: plain = shifted = "-"; break;
                case 110: plain = shifted = "."; break;
                case 111: plain = shifted = "/"; break;
                default: break;
            }
            if (plain != null) c = (shift ? shifted : plain).charAt(0);
        }
        if (c != 0) svc.insertText(String.valueOf(c));
    }
}
