package com.hostpilot.agent;

import android.content.Context;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** JSON over HTTP to the HostPilot agent API. Never call it on the main thread. */
final class Net {
    private Net() {}

    static final class HttpError extends IOException {
        final int code;

        HttpError(int code, String message) {
            super(message);
            this.code = code;
        }
    }

    /** "rmm.example.com" -> "https://rmm.example.com"; drops trailing slashes. */
    static String normalizeServer(String s) {
        s = s == null ? "" : s.trim();
        if (s.isEmpty()) return s;
        if (!s.matches("(?i)^https?://.*")) s = "https://" + s;
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    /** A request another thread can cancel (used for the long-running command poll). */
    static final class Call {
        private volatile HttpURLConnection h;
        private volatile boolean aborted;

        boolean aborted() { return aborted; }

        void abort() {
            aborted = true;
            HttpURLConnection x = h;
            if (x != null) {
                try { x.disconnect(); } catch (RuntimeException ignored) { }
            }
        }
    }

    static JSONObject call(Context c, String method, String path, JSONObject body, int readTimeoutMs) throws IOException {
        return call(Prefs.server(c), Prefs.agentId(c), Prefs.secret(c), method, path, body, readTimeoutMs, null);
    }

    static JSONObject call(Context c, String method, String path, JSONObject body, int readTimeoutMs, Call holder) throws IOException {
        return call(Prefs.server(c), Prefs.agentId(c), Prefs.secret(c), method, path, body, readTimeoutMs, holder);
    }

    static JSONObject call(String server, String agentId, String secret, String method, String path, JSONObject body, int readTimeoutMs)
            throws IOException {
        return call(server, agentId, secret, method, path, body, readTimeoutMs, null);
    }

    static JSONObject call(String server, String agentId, String secret, String method, String path, JSONObject body, int readTimeoutMs,
            Call holder) throws IOException {
        HttpURLConnection h = (HttpURLConnection) new URL(server + path).openConnection();
        if (holder != null) {
            holder.h = h;
            if (holder.aborted) { h.disconnect(); throw new IOException("cancelled"); }
        }
        try {
            h.setConnectTimeout(15000);
            h.setReadTimeout(readTimeoutMs);
            h.setRequestMethod(method);
            h.setRequestProperty("Accept", "application/json");
            h.setRequestProperty("User-Agent", "HostPilotAgent-Android/" + BuildConfig.VERSION_NAME);
            if (agentId != null && !agentId.isEmpty()) {
                h.setRequestProperty("X-Agent-Id", agentId);
                h.setRequestProperty("X-Agent-Secret", secret);
                // the address this agent uses (Settings → Server address shows who still uses an old one)
                if (server != null) h.setRequestProperty("X-Agent-Server", server);
            }
            if (body != null) {
                byte[] b = body.toString().getBytes(StandardCharsets.UTF_8);
                h.setDoOutput(true);
                h.setRequestProperty("Content-Type", "application/json");
                h.setFixedLengthStreamingMode(b.length);
                try (OutputStream out = h.getOutputStream()) {
                    out.write(b);
                }
            }
            int code = h.getResponseCode();
            InputStream in = code >= 400 ? h.getErrorStream() : h.getInputStream();
            String text = in == null ? "" : readAll(in);
            JSONObject j;
            try {
                j = text.isEmpty() ? new JSONObject() : new JSONObject(text);
            } catch (JSONException e) {
                throw new IOException("The server answered, but it doesn't look like HostPilot (HTTP " + code + ")");
            }
            if (code >= 400) throw new HttpError(code, j.optString("error", "HTTP " + code));
            return j;
        } finally {
            h.disconnect();
        }
    }

    private static String readAll(InputStream in) throws IOException {
        try (InputStream s = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = s.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > 8 * 1024 * 1024) throw new IOException("Response too large");
            }
            return out.toString("UTF-8");
        }
    }
}
