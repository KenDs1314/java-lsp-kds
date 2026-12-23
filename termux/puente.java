// Escrito por KDS
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.MessageDigest;
import java.util.*;

public class Puente {
    public static void main(String[] a) throws Exception {
        try (ServerSocket ss = new ServerSocket(2087, 5, InetAddress.getByName("127.0.0.1"))) {
            System.out.println("Puente en ws://127.0.0.1:2087");
            while (true) {
                Socket s = ss.accept(); System.out.println("Conexion entrante");
                new Thread(() -> {
                    try { sesion(s); } catch (Exception e) { e.printStackTrace(); }
                }).start();
            }
        }
    }

    static String linea(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        int c;
        while ((c = in.read()) >= 0) {
            if (c == '\n') return sb.toString().replace("\r", "");
            sb.append((char) c);
        }
        return null;
    }

    static synchronized void enviar(OutputStream o, int op, byte[] d) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        b.write(0x80 | op);
        if (d.length < 126) b.write(d.length);
        else if (d.length < 65536) { b.write(126); b.write(d.length >> 8); b.write(d.length); }
        else { b.write(127); for (int i = 7; i >= 0; i--) b.write((int) (((long) d.length) >> (8 * i))); }
        b.write(d);
        o.write(b.toByteArray());
        o.flush();
    }

    static void sesion(Socket s) throws Exception {
        InputStream raw = new BufferedInputStream(s.getInputStream());
        OutputStream out = s.getOutputStream();
        String key = null, l;
        while ((l = linea(raw)) != null && !l.isEmpty())
            if (l.toLowerCase().startsWith("sec-websocket-key:")) key = l.substring(18).trim();
        if (key == null) { s.close(); return; }
        String acc = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1")
            .digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII)));
        out.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            + "Sec-WebSocket-Accept: " + acc + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
        out.flush();

        System.out.println("Acode conectado");
        String home = System.getenv("HOME");
        Path base = Path.of(home, "jdtls");
        Path jar;
        try (var ds = Files.newDirectoryStream(base.resolve("plugins"), "org.eclipse.equinox.launcher_*.jar")) {
            jar = ds.iterator().next();
        }
        Path conf = base.resolve("config_linux");
        Path arm = base.resolve("config_linux_arm");
        if (Files.isDirectory(arm) && System.getProperty("os.arch").contains("aarch64")) conf = arm;

        Process p = new ProcessBuilder("java",
            "-Declipse.application=org.eclipse.jdt.ls.core.id1",
            "-Dosgi.bundles.defaultStartLevel=4",
            "-Declipse.product=org.eclipse.jdt.ls.core.product",
            "-Xmx512m", "--add-modules=ALL-SYSTEM",
            "--add-opens", "java.base/java.util=ALL-UNNAMED",
            "--add-opens", "java.base/java.lang=ALL-UNNAMED",
            "-jar", jar.toString(), "-configuration", conf.toString(),
            "-data", home + "/.cache/jdtls-ws")
            .redirectError(ProcessBuilder.Redirect.INHERIT).start();

        new Thread(() -> {
            try {
                InputStream in = new BufferedInputStream(p.getInputStream());
                while (true) {
                    int n = -1;
                    String h;
                    while ((h = linea(in)) != null && !h.isEmpty())
                        if (h.toLowerCase().startsWith("content-length:")) n = Integer.parseInt(h.substring(15).trim());
                    if (h == null || n < 0) break;
                    enviar(out, 1, in.readNBytes(n));
                }
            } catch (Exception e) { }
        }).start();

        DataInputStream in = new DataInputStream(raw);
        OutputStream stdin = p.getOutputStream();
        ByteArrayOutputStream msg = new ByteArrayOutputStream();
        try {
            while (true) {
                int b0 = in.read();
                if (b0 < 0) break;
                int op = b0 & 0x0f;
                boolean fin = (b0 & 0x80) != 0;
                int b1 = in.read();
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7f;
                if (len == 126) len = in.readUnsignedShort();
                else if (len == 127) len = in.readLong();
                byte[] mask = new byte[4];
                if (masked) in.readFully(mask);
                byte[] d = new byte[(int) len];
                in.readFully(d);
                if (masked) for (int i = 0; i < d.length; i++) d[i] ^= mask[i % 4];
                if (op == 8) break;
                if (op == 9) { enviar(out, 10, d); continue; }
                if (op == 0 || op == 1 || op == 2) {
                    msg.write(d);
                    if (fin) {
                        byte[] m = msg.toByteArray();
                        msg.reset();
                        stdin.write(("Content-Length: " + m.length + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                        stdin.write(m);
                        stdin.flush();
                    }
                }
            }
        } finally {
            p.destroy();
            s.close();
        }
    }
}
