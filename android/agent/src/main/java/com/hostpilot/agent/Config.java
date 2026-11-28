package com.hostpilot.agent;

import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

/**
 * Reads the server address and enrollment token that the HostPilot server stamps into the APK when it is
 * downloaded from a client's install link. They live in an extra entry (ID "HPT1") of the APK Signing Block,
 * which is outside the signed content, so the app's signature stays valid.
 */
final class Config {
    private Config() {}

    static final int ID = 0x31545048; // "HPT1" little-endian
    private static final String MAGIC = "APK Sig Block 42";

    /** {server, token} or null when the APK carries no configuration. */
    static String[] read(String apkPath) {
        try (RandomAccessFile f = new RandomAccessFile(apkPath, "r")) {
            long len = f.length();
            int tail = (int) Math.min(len, 65535 + 22);
            byte[] buf = new byte[tail];
            f.seek(len - tail);
            f.readFully(buf);
            int eocd = -1;
            for (int i = tail - 22; i >= 0; i--) {
                if (buf[i] == 0x50 && buf[i + 1] == 0x4b && buf[i + 2] == 0x05 && buf[i + 3] == 0x06) { eocd = i; break; }
            }
            if (eocd < 0) return null;
            long cdOffset = ByteBuffer.wrap(buf, eocd + 16, 4).order(ByteOrder.LITTLE_ENDIAN).getInt() & 0xffffffffL;
            if (cdOffset < 32 || cdOffset > len) return null;
            byte[] foot = new byte[24];
            f.seek(cdOffset - 24);
            f.readFully(foot);
            if (!MAGIC.equals(new String(foot, 8, 16, StandardCharsets.US_ASCII))) return null;
            long size = ByteBuffer.wrap(foot, 0, 8).order(ByteOrder.LITTLE_ENDIAN).getLong();
            long start = cdOffset - size - 8;
            if (size < 24 || size > 32L * 1024 * 1024 || start < 0) return null;
            byte[] pairs = new byte[(int) (size - 24)];
            f.seek(start + 8);
            f.readFully(pairs);
            ByteBuffer b = ByteBuffer.wrap(pairs).order(ByteOrder.LITTLE_ENDIAN);
            while (b.remaining() >= 12) {
                long plen = b.getLong();
                if (plen < 4 || plen > b.remaining()) return null;
                int id = b.getInt();
                int vlen = (int) (plen - 4);
                if (id == ID) {
                    byte[] v = new byte[vlen];
                    b.get(v);
                    String[] parts = new String(v, StandardCharsets.UTF_8).split("\n");
                    if (parts.length < 2 || parts[0].trim().isEmpty() || parts[1].trim().isEmpty()) return null;
                    return new String[] { parts[0].trim(), parts[1].trim() };
                }
                b.position(b.position() + vlen);
            }
        } catch (IOException | RuntimeException e) {
            return null;
        }
        return null;
    }
}
