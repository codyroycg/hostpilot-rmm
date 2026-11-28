package com.hostpilot.agent;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Base64;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/** Minimal RFC 6455 WebSocket client (ws:// and wss://), enough for the remote-control relay. */
final class Ws {
    interface Listener {
        void onText(String s);
        void onClose();
    }

    private static final int MAX_MESSAGE = 4 * 1024 * 1024;
    private final Socket sock;
    private final InputStream in;
    private final OutputStream out;
    private final SecureRandom rnd = new SecureRandom();
    private volatile boolean closed;

    private Ws(Socket s) throws IOException {
        sock = s;
        in = new BufferedInputStream(s.getInputStream(), 16384);
        out = s.getOutputStream();
    }

    static Ws connect(String url) throws IOException {
        URI u = URI.create(url);
        boolean tls = "wss".equalsIgnoreCase(u.getScheme());
        String host = u.getHost();
        int port = u.getPort() > 0 ? u.getPort() : tls ? 443 : 80;
        Socket raw = new Socket();
        raw.connect(new InetSocketAddress(host, port), 15000);
        Socket s = raw;
        if (tls) {
            SSLSocket ss = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault()).createSocket(raw, host, port, true);
            ss.startHandshake();
            // raw TLS sockets don't check the certificate's name by themselves
            if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(host, ss.getSession())) {
                ss.close();
                throw new SSLPeerUnverifiedException("The server's certificate isn't for " + host);
            }
            s = ss;
        }
        s.setTcpNoDelay(true);
        s.setSoTimeout(0);
        Ws w = new Ws(s);
        String path = (u.getRawPath() == null || u.getRawPath().isEmpty() ? "/" : u.getRawPath()) + (u.getRawQuery() != null ? "?" + u.getRawQuery() : "");
        w.handshake(host + ((tls && port == 443) || (!tls && port == 80) ? "" : ":" + port), path);
        return w;
    }

    private void handshake(String hostHeader, String path) throws IOException {
        byte[] k = new byte[16];
        rnd.nextBytes(k);
        String req = "GET " + path + " HTTP/1.1\r\nHost: " + hostHeader + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                + "Sec-WebSocket-Key: " + Base64.getEncoder().encodeToString(k) + "\r\nSec-WebSocket-Version: 13\r\n"
                + "User-Agent: HostPilotAgent-Android/" + BuildConfig.VERSION_NAME + "\r\n\r\n";
        out.write(req.getBytes(StandardCharsets.US_ASCII));
        out.flush();
        StringBuilder head = new StringBuilder();
        while (!head.toString().endsWith("\r\n\r\n")) {
            int c = in.read();
            if (c < 0) throw new EOFException("The server closed the connection");
            head.append((char) c);
            if (head.length() > 8192) throw new IOException("Bad WebSocket response");
        }
        String status = head.substring(0, Math.max(0, head.indexOf("\r\n")));
        if (!status.contains(" 101")) throw new IOException("The server refused the remote session (" + status + ")");
    }

    synchronized void sendText(String s) throws IOException { frame(1, s.getBytes(StandardCharsets.UTF_8)); }

    synchronized void sendBinary(byte[] b) throws IOException { frame(2, b); }

    private void frame(int op, byte[] p) throws IOException {
        if (closed) throw new IOException("closed");
        int len = p.length;
        int hl = len < 126 ? 2 : len < 65536 ? 4 : 10;
        byte[] f = new byte[hl + 4 + len];
        f[0] = (byte) (0x80 | op);
        if (len < 126) f[1] = (byte) (0x80 | len);
        else if (len < 65536) { f[1] = (byte) (0x80 | 126); f[2] = (byte) (len >>> 8); f[3] = (byte) len; }
        else { f[1] = (byte) (0x80 | 127); for (int i = 0; i < 8; i++) f[2 + i] = (byte) ((long) len >>> (56 - 8 * i)); }
        byte[] mask = new byte[4];
        rnd.nextBytes(mask);
        System.arraycopy(mask, 0, f, hl, 4);
        for (int i = 0; i < len; i++) f[hl + 4 + i] = (byte) (p[i] ^ mask[i & 3]);
        out.write(f);
        out.flush();
    }

    /** Reads messages until the connection closes; calls the listener on this thread. */
    void readLoop(Listener l) {
        ByteArrayOutputStream frag = null;
        int fragOp = 0;
        try {
            while (!closed) {
                int b0 = in.read();
                if (b0 < 0) break;
                int b1 = read1();
                boolean fin = (b0 & 0x80) != 0;
                int op = b0 & 0x0f;
                long len = b1 & 0x7f;
                if (len == 126) len = (read1() << 8) | read1();
                else if (len == 127) { len = 0; for (int i = 0; i < 8; i++) len = (len << 8) | read1(); }
                if (len > MAX_MESSAGE) throw new IOException("message too big");
                byte[] mask = (b1 & 0x80) != 0 ? readN(4) : null;
                byte[] p = readN((int) len);
                if (mask != null) for (int i = 0; i < p.length; i++) p[i] ^= mask[i & 3];
                if (op == 9) { synchronized (this) { frame(10, p); } continue; }
                if (op == 10) continue;
                if (op == 8) break;
                if (op == 0) {
                    if (frag == null) continue;
                    frag.write(p);
                    if (fin) { if (fragOp == 1) l.onText(new String(frag.toByteArray(), StandardCharsets.UTF_8)); frag = null; }
                    continue;
                }
                if (!fin) { frag = new ByteArrayOutputStream(); frag.write(p); fragOp = op; continue; }
                if (op == 1) l.onText(new String(p, StandardCharsets.UTF_8));
            }
        } catch (IOException ignored) {
        } finally {
            close();
            l.onClose();
        }
    }

    private int read1() throws IOException {
        int c = in.read();
        if (c < 0) throw new EOFException();
        return c;
    }

    private byte[] readN(int n) throws IOException {
        byte[] b = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(b, off, n - off);
            if (r < 0) throw new EOFException();
            off += r;
        }
        return b;
    }

    void close() {
        if (closed) return;
        closed = true;
        try {
            synchronized (this) {
                byte[] f = { (byte) 0x88, (byte) 0x82, 0, 0, 0, 0, 0x03, (byte) 0xe8 }; // close 1000, zero mask
                out.write(f);
                out.flush();
            }
        } catch (IOException ignored) { }
        try { sock.close(); } catch (IOException ignored) { }
    }

    boolean isOpen() { return !closed; }
}
