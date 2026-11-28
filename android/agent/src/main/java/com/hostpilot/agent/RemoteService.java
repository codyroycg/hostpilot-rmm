package com.hostpilot.agent;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.app.KeyguardManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Path;
import android.graphics.Point;
import android.hardware.HardwareBuffer;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.Display;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;

/**
 * Accessibility service used for remote control: screenshots (Android 11+), touch gestures, typing into the focused
 * field, Back/Home/Recents, and waking + unlocking the device. It does nothing on its own: only during a remote
 * session or an Unlock command sent by a technician.
 */
public class RemoteService extends AccessibilityService {
    static volatile RemoteService instance;
    private final Handler main = new Handler(Looper.getMainLooper());

    @Override
    protected void onServiceConnected() {
        instance = this;
        if (Prefs.enrolled(this)) AgentService.kick(this); // report that remote control is available
    }

    @Override
    public boolean onUnbind(android.content.Intent intent) {
        instance = null;
        RemoteSession.stopAll("Remote control was turned off on the device.");
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        instance = null;
        super.onDestroy();
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent e) { }

    @Override
    public void onInterrupt() { }

    /** Whether the user turned the service on in Accessibility settings. */
    static boolean isEnabled(Context c) {
        if (instance != null) return true;
        String s = Settings.Secure.getString(c.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        if (s == null) return false;
        ComponentName me = new ComponentName(c, RemoteService.class);
        for (String part : s.split(":")) {
            ComponentName cn = ComponentName.unflattenFromString(part.trim());
            if (me.equals(cn)) return true;
        }
        return false;
    }

    // ---------- screen ----------

    Point screenSize() {
        Display d = getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
        Point p = new Point();
        d.getRealSize(p);
        return p;
    }

    /** A software bitmap of the screen, or null. Android allows about 3 per second. Android 11+ only. */
    Bitmap capture(long timeoutMs) {
        if (Build.VERSION.SDK_INT < 30) return null;
        final CountDownLatch done = new CountDownLatch(1);
        final AtomicReference<Bitmap> out = new AtomicReference<>();
        final AtomicReference<Integer> err = new AtomicReference<>();
        takeScreenshot(Display.DEFAULT_DISPLAY, getMainExecutor(), new TakeScreenshotCallback() {
            @Override public void onSuccess(ScreenshotResult r) {
                HardwareBuffer hb = r.getHardwareBuffer();
                try {
                    Bitmap hw = Bitmap.wrapHardwareBuffer(hb, r.getColorSpace());
                    if (hw != null) {
                        out.set(hw.copy(Bitmap.Config.ARGB_8888, false));
                        hw.recycle();
                    }
                } finally {
                    hb.close();
                    done.countDown();
                }
            }

            @Override public void onFailure(int code) {
                err.set(code);
                done.countDown();
            }
        });
        try { done.await(timeoutMs, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) { }
        return out.get();
    }

    // ---------- gestures & buttons ----------

    /** Runs a one-stroke gesture and waits for it to finish. */
    boolean gesture(final Path path, long durationMs) {
        final long dur = Math.max(1, Math.min(durationMs, 20000));
        final CountDownLatch done = new CountDownLatch(1);
        final AtomicBoolean ok = new AtomicBoolean();
        main.post(new Runnable() {
            @Override public void run() {
                try {
                    GestureDescription g = new GestureDescription.Builder().addStroke(new GestureDescription.StrokeDescription(path, 0, dur)).build();
                    boolean sent = dispatchGesture(g, new GestureResultCallback() {
                        @Override public void onCompleted(GestureDescription d) { ok.set(true); done.countDown(); }
                        @Override public void onCancelled(GestureDescription d) { done.countDown(); }
                    }, null);
                    if (!sent) done.countDown();
                } catch (RuntimeException e) {
                    done.countDown();
                }
            }
        });
        try { done.await(dur + 2000, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) { }
        return ok.get();
    }

    boolean tap(float x, float y, long durationMs) {
        Path p = new Path();
        p.moveTo(Math.max(0, x), Math.max(0, y));
        return gesture(p, durationMs);
    }

    boolean swipe(float x1, float y1, float x2, float y2, long durationMs) {
        Point s = screenSize();
        Path p = new Path();
        p.moveTo(clamp(x1, s.x), clamp(y1, s.y));
        p.lineTo(clamp(x2, s.x), clamp(y2, s.y));
        return gesture(p, durationMs);
    }

    private static float clamp(float v, int max) { return Math.max(0, Math.min(max - 1, v)); }

    boolean global(int action) { return performGlobalAction(action); }

    // ---------- text input ----------

    private AccessibilityNodeInfo focusedInput() {
        AccessibilityNodeInfo n = findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        return n != null && n.isEditable() ? n : null;
    }

    /** Types text into the focused field; on the lock screen, presses the matching PIN keys. */
    boolean insertText(String t) {
        AccessibilityNodeInfo f = focusedInput();
        if (f != null) {
            if (f.isPassword()) return paste(f, t);
            CharSequence cur = f.getText();
            if (cur == null || (Build.VERSION.SDK_INT >= 26 && f.isShowingHintText())) cur = "";
            int ss = f.getTextSelectionStart(), se = f.getTextSelectionEnd();
            if (ss < 0 || ss > cur.length()) ss = cur.length();
            if (se < ss || se > cur.length()) se = ss;
            String next = cur.subSequence(0, ss) + t + cur.subSequence(se, cur.length());
            if (!setText(f, next)) return paste(f, t);
            setSelection(f, ss + t.length());
            return true;
        }
        // no text field: only on the lock screen, where the PIN pad is made of buttons labelled with the digits
        return locked() && pressKeys(t);
    }

    boolean backspace() {
        AccessibilityNodeInfo f = focusedInput();
        if (f != null && !f.isPassword()) {
            CharSequence cur = f.getText();
            if (cur == null || (Build.VERSION.SDK_INT >= 26 && f.isShowingHintText())) return true;
            int ss = f.getTextSelectionStart(), se = f.getTextSelectionEnd();
            if (ss < 0 || ss > cur.length()) ss = se = cur.length();
            if (se < ss || se > cur.length()) se = ss;
            int from = ss == se ? Math.max(0, ss - 1) : ss;
            setText(f, cur.subSequence(0, from) + "" + cur.subSequence(se, cur.length()));
            setSelection(f, from);
            return true;
        }
        if (!locked()) return false;
        AccessibilityNodeInfo key = find(null, Pattern.compile("(?i)^(delete|backspace|del)$"));
        return key != null && click(key);
    }

    boolean enter() {
        AccessibilityNodeInfo f = focusedInput();
        if (f != null && Build.VERSION.SDK_INT >= 30 && f.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId())) return true;
        if (!locked()) return false;
        AccessibilityNodeInfo key = find(Pattern.compile("(?i)^(ok|enter|done|go|unlock)$"), Pattern.compile("(?i)^(enter|ok|done|go|unlock|confirm)$"));
        return key != null && click(key);
    }

    private boolean setText(AccessibilityNodeInfo f, String text) {
        Bundle b = new Bundle();
        b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        return f.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b);
    }

    private void setSelection(AccessibilityNodeInfo f, int pos) {
        Bundle b = new Bundle();
        b.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, pos);
        b.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, pos);
        f.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, b);
    }

    /** Password fields can't be read back, so paste instead, then clear the clipboard again. */
    private boolean paste(AccessibilityNodeInfo f, String t) {
        ClipboardManager cm = getSystemService(ClipboardManager.class);
        try {
            cm.setPrimaryClip(ClipData.newPlainText("", t));
            return f.performAction(AccessibilityNodeInfo.ACTION_PASTE);
        } finally {
            try {
                if (Build.VERSION.SDK_INT >= 28) cm.clearPrimaryClip();
                else cm.setPrimaryClip(ClipData.newPlainText("", ""));
            } catch (RuntimeException ignored) { }
        }
    }

    /** Presses on-screen keys with these labels, one character at a time (the lock screen's PIN pad). */
    private boolean pressKeys(String t) {
        for (int i = 0; i < t.length(); i++) {
            String ch = String.valueOf(t.charAt(i));
            AccessibilityNodeInfo key = find(Pattern.compile("^" + Pattern.quote(ch) + "$"), Pattern.compile("^" + Pattern.quote(ch) + "(\\b.*)?$"));
            if (key == null || !click(key)) return false;
            sleep(120);
        }
        return true;
    }

    private List<AccessibilityNodeInfo> roots() {
        List<AccessibilityNodeInfo> r = new ArrayList<>();
        try {
            for (AccessibilityWindowInfo w : getWindows()) {
                AccessibilityNodeInfo n = w.getRoot();
                if (n != null) r.add(n);
            }
        } catch (RuntimeException ignored) { }
        AccessibilityNodeInfo a = getRootInActiveWindow();
        if (a != null) r.add(a);
        return r;
    }

    /** First visible node whose text matches textRe or whose content description matches descRe. */
    private AccessibilityNodeInfo find(Pattern textRe, Pattern descRe) {
        for (AccessibilityNodeInfo root : roots()) {
            AccessibilityNodeInfo n = find(root, textRe, descRe, 0);
            if (n != null) return n;
        }
        return null;
    }

    private AccessibilityNodeInfo find(AccessibilityNodeInfo n, Pattern textRe, Pattern descRe, int depth) {
        if (n == null || depth > 40) return null;
        if (n.isVisibleToUser()) {
            CharSequence t = n.getText(), d = n.getContentDescription();
            if ((textRe != null && t != null && textRe.matcher(t).matches()) || (descRe != null && d != null && descRe.matcher(d).matches())) return n;
        }
        for (int i = 0; i < n.getChildCount(); i++) {
            AccessibilityNodeInfo hit = find(n.getChild(i), textRe, descRe, depth + 1);
            if (hit != null) return hit;
        }
        return null;
    }

    private boolean click(AccessibilityNodeInfo n) {
        for (AccessibilityNodeInfo x = n; x != null; x = x.getParent()) {
            if (x.isClickable()) return x.performAction(AccessibilityNodeInfo.ACTION_CLICK);
        }
        return false;
    }

    // ---------- wake & unlock ----------

    @SuppressWarnings("deprecation")
    PowerManager.WakeLock wake(long ms) {
        PowerManager pm = getSystemService(PowerManager.class);
        PowerManager.WakeLock wl = pm.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP, "HostPilot:wake");
        wl.setReferenceCounted(false);
        wl.acquire(ms);
        return wl;
    }

    private boolean locked() {
        return getSystemService(KeyguardManager.class).isKeyguardLocked();
    }

    private void swipeUp() {
        Point s = screenSize();
        swipe(s.x / 2f, s.y * 0.85f, s.x / 2f, s.y * 0.30f, 250);
    }

    /** Wakes the screen and dismisses the lock screen, typing the PIN / password when one is given. */
    Commands.Result unlock(String pin) {
        wake(20000);
        sleep(900);
        if (!locked()) return Commands.Result.ok("The screen is on and the device isn't locked.");
        swipeUp();
        sleep(1000);
        if (!locked()) return Commands.Result.ok("Unlocked (this device has no PIN, pattern or password).");
        boolean secure = getSystemService(KeyguardManager.class).isDeviceSecure();
        if (pin == null || pin.isEmpty()) {
            return Commands.Result.fail("The screen is on and showing the " + (secure ? "PIN / password pad" : "lock screen")
                    + ". Send Unlock again with the PIN or password, or enter it with Remote control.");
        }
        boolean typed = typeSecret(pin);
        if (!typed) { // the pad may not have been up yet
            swipeUp();
            sleep(1000);
            typed = typeSecret(pin);
        }
        if (!typed) {
            return Commands.Result.fail("Couldn't find the PIN pad or password field on the lock screen. If the device uses a pattern, only the user (or Remote control) can draw it.");
        }
        sleep(700);
        if (locked()) { enter(); sleep(1500); }
        if (!locked()) return Commands.Result.ok("Unlocked.");
        return Commands.Result.fail("The PIN / password was entered but the device is still locked. Check it is right: after several wrong tries Android makes you wait before trying again.");
    }

    private boolean typeSecret(String pin) {
        AccessibilityNodeInfo f = focusedInput();
        if (f != null) return paste(f, pin) || setText(f, pin);
        return pressKeys(pin);
    }

    static void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException ignored) { }
    }
}
