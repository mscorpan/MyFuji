package md.scorpan.myfuji

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.util.Base64
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONObject
import java.io.DataInputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * TCP sockets for Wi-Fi tethering (window.MyFujiNetNative). The page calls
 * call(id, method, argsJson) and gets window.__netCb(id, ok, payloadJson).
 * 'frames' sockets have a reader thread that keeps only the newest length-prefixed packet
 * (used for the live view JPEG pipe and the event pipe).
 */
class NetBridge(private val act: MainActivity) {

    private class Conn(val s: Socket) {
        val inp: InputStream = s.getInputStream()
        val out: OutputStream = s.getOutputStream()
        val latest = AtomicReference<ByteArray?>(null)
        @Volatile var reader: Thread? = null
    }

    private val conns = ConcurrentHashMap<String, Conn>()
    private val pool = Executors.newCachedThreadPool()
    private var seq = 0

    @JavascriptInterface
    fun call(id: String, method: String, argsJson: String) {
        pool.execute {
            try {
                val a = JSONArray(argsJson)
                val r: String = when (method) {
                    "open" -> JSONObject.quote(open(a.getString(0), a.getInt(1), a.getString(2), a.getInt(3)))
                    "write" -> { write(a.getString(0), a.getString(1)); "true" }
                    "readExact" -> JSONObject.quote(readExact(a.getString(0), a.getInt(1), a.getInt(2)))
                    "latest" -> JSONObject.quote(latest(a.getString(0)))
                    "close" -> { close(a.getString(0)); "true" }
                    "scan" -> scan(a.getInt(0), a.getInt(1))
                    "invite" -> invite(a.getInt(0))
                    "inviteCancel" -> { try { inviteServer?.close() } catch (_: Exception) { }; "true" }
                    else -> throw IllegalArgumentException("unknown $method")
                }
                reply(id, true, r)
            } catch (e: Exception) {
                reply(id, false, JSONObject.quote(e.message ?: e.toString()))
            }
        }
    }

    private fun reply(id: String, ok: Boolean, json: String) =
        act.js("window.__netCb && window.__netCb(${JSONObject.quote(id)}, $ok, ${JSONObject.quote(json)})")

    @Synchronized private fun nextId() = "s" + (++seq)

    private fun open(host: String, port: Int, mode: String, timeout: Int): String {
        val s = Socket()
        s.tcpNoDelay = true
        s.connect(InetSocketAddress(host, port), timeout)
        val c = Conn(s)
        val id = nextId()
        conns[id] = c
        if (mode == "frames") {
            c.reader = Thread {
                try {
                    val din = DataInputStream(c.inp)
                    val hdr = ByteArray(4)
                    while (!s.isClosed) {
                        din.readFully(hdr)
                        val len = (hdr[0].toInt() and 0xFF) or ((hdr[1].toInt() and 0xFF) shl 8) or
                            ((hdr[2].toInt() and 0xFF) shl 16) or ((hdr[3].toInt() and 0xFF) shl 24)
                        if (len < 4 || len > 64 * 1024 * 1024) break
                        val body = ByteArray(len - 4)
                        din.readFully(body)
                        c.latest.set(body)
                    }
                } catch (_: Exception) {
                }
            }.apply { isDaemon = true; start() }
        }
        return id
    }

    private fun conn(id: String) = conns[id] ?: throw IllegalStateException("Соединение закрыто")

    private fun write(id: String, b64: String) {
        val c = conn(id)
        c.out.write(Base64.decode(b64, Base64.NO_WRAP))
        c.out.flush()
    }

    private fun readExact(id: String, n: Int, timeout: Int): String {
        val c = conn(id)
        c.s.soTimeout = timeout
        val buf = ByteArray(n)
        var off = 0
        while (off < n) {
            val r = c.inp.read(buf, off, n - off)
            if (r < 0) throw IllegalStateException("Камера закрыла соединение")
            off += r
        }
        return Base64.encodeToString(buf, Base64.NO_WRAP)
    }

    private fun latest(id: String): String {
        val b = conn(id).latest.getAndSet(null) ?: return ""
        return Base64.encodeToString(b, Base64.NO_WRAP)
    }

    private fun close(id: String) {
        val c = conns.remove(id) ?: return
        try { c.s.close() } catch (_: Exception) {}
    }

    /** Tries every address of the current Wi-Fi /24 network on the port. */
    /** Scans every local /24 IPv4 network: Wi-Fi client and this phone's own hotspot (ap0/swlan0). */
    private fun scan(port: Int, timeout: Int): String {
        val mine = mutableSetOf<String>()
        val prefixes = linkedSetOf<String>()
        try {
            val cm = act.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val lp: LinkProperties? = cm.getLinkProperties(cm.activeNetwork)
            lp?.linkAddresses?.map { it.address }?.filterIsInstance<Inet4Address>()?.forEach { mine.add(it.hostAddress ?: ""); prefixes.add(pre(it)) }
        } catch (_: Exception) { }
        try {
            for (ni in java.net.NetworkInterface.getNetworkInterfaces()) {
                if (!ni.isUp || ni.isLoopback) continue
                for (a in ni.inetAddresses) if (a is Inet4Address && a.isSiteLocalAddress) { mine.add(a.hostAddress ?: ""); prefixes.add(pre(a)) }
            }
        } catch (_: Exception) { }
        val ex = Executors.newFixedThreadPool(64)
        val found = java.util.Collections.synchronizedList(mutableListOf<String>())
        for (prefix in prefixes) for (i in 1..254) {
            val h = prefix + i
            if (h in mine) continue
            ex.execute {
                try { Socket().use { it.connect(InetSocketAddress(h, port), timeout); found.add(h) } } catch (_: Exception) {}
            }
        }
        ex.shutdown()
        ex.awaitTermination(45, TimeUnit.SECONDS)
        return JSONArray(found.distinct().sorted()).toString()
    }

    @Volatile private var inviteServer: java.net.ServerSocket? = null

    /**
     * Fujifilm wireless tether discovery (libfuji discovery.c): announce "PCSS/1.0" by UDP broadcast
     * on port 51562 and wait for the camera to connect to TCP 51560. The camera says where its
     * command port is (DSC/DSCPORT); we answer 200 OK and then connect to it as usual.
     */
    private fun invite(timeoutMs: Int): String {
        try { inviteServer?.close() } catch (_: Exception) { }
        val locals = mutableListOf<Inet4Address>()
        for (ni in java.net.NetworkInterface.getNetworkInterfaces()) {
            if (!ni.isUp || ni.isLoopback) continue
            for (a in ni.inetAddresses) if (a is Inet4Address && a.isSiteLocalAddress) locals.add(a)
        }
        if (locals.isEmpty()) throw IllegalStateException("нет локальной сети")
        val server = java.net.ServerSocket()
        server.reuseAddress = true
        server.bind(InetSocketAddress(51560))
        inviteServer = server
        val stop = java.util.concurrent.atomic.AtomicBoolean(false)
        val sender = Thread {
            val socks = locals.mapNotNull { la ->
                try { java.net.DatagramSocket(InetSocketAddress(la, 0)).apply { broadcast = true } to la } catch (_: Exception) { null }
            }
            try {
                while (!stop.get()) {
                    for ((ds, la) in socks) {
                        val msg = "DISCOVERY * HTTP/1.1\r\nHOST: ${la.hostAddress}\r\nMX: 5\r\nSERVICE: PCSS/1.0\r\n".toByteArray() + byteArrayOf(0)
                        for (dst in listOf(pre(la) + "255", "255.255.255.255")) {
                            try { ds.send(java.net.DatagramPacket(msg, msg.size, java.net.InetAddress.getByName(dst), 51562)) } catch (_: Exception) { }
                        }
                    }
                    Thread.sleep(1000)
                }
            } catch (_: Exception) { } finally { socks.forEach { it.first.close() } }
        }.apply { isDaemon = true; start() }
        try {
            server.soTimeout = timeoutMs
            server.accept().use { c ->
                c.soTimeout = 1000
                // read the whole invitation (it ends with the SERVICE line)
                val sb = StringBuilder()
                val buf = ByteArray(2048)
                val t0 = System.currentTimeMillis()
                while (System.currentTimeMillis() - t0 < 3000) {
                    val n = try { c.getInputStream().read(buf) } catch (_: java.net.SocketTimeoutException) { 0 }
                    if (n < 0) break
                    if (n > 0) sb.append(String(buf, 0, n, Charsets.ISO_8859_1))
                    if (Regex("(?im)^SERVICE\\s*:.*\\r?\\n").containsMatchIn(sb)) break
                }
                val text = sb.toString()
                // exact acknowledgment, trailing NUL included (libfuji / openfugaku)
                c.getOutputStream().write("HTTP/1.1 200 OK\r\n".toByteArray() + byteArrayOf(0)); c.getOutputStream().flush()
                fun field(k: String) = Regex("(?im)^\\s*$k\\s*:\\s*(\\S+)").find(text)?.groupValues?.get(1)
                val ip = field("DSC") ?: c.inetAddress.hostAddress ?: ""
                val port = field("DSCPORT")?.toIntOrNull() ?: 55740
                val name = field("CAMERANAME") ?: ""
                Thread.sleep(150)
                return JSONObject().put("ip", ip).put("port", port).put("name", name).put("raw", text.take(400)).toString()
            }
        } catch (e: java.net.SocketTimeoutException) {
            throw IllegalStateException("камера не ответила")
        } finally {
            stop.set(true)
            try { server.close() } catch (_: Exception) { }
            inviteServer = null
            sender.interrupt()
        }
    }

    private fun pre(a: Inet4Address): String {
        val b = a.address
        return "${b[0].toInt() and 0xFF}.${b[1].toInt() and 0xFF}.${b[2].toInt() and 0xFF}."
    }

    fun release() {
        conns.keys.toList().forEach { close(it) }
        pool.shutdownNow()
    }
}
