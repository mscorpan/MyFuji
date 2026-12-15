package md.scorpan.myfuji

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.os.Build
import android.util.Base64
import android.webkit.JavascriptInterface
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Native USB for the web app. Android WebView has no WebUSB, so the page calls
 * MyFujiUSB.call(id, method, argsJson) and receives window.__usbCb(id, ok, payload).
 * Methods mirror the WebUSB calls used by the PTP transport: list, permission, open,
 * transferOut, transferIn, close.
 */
class UsbBridge(private val act: MainActivity) {

    private val mgr = act.getSystemService(Context.USB_SERVICE) as UsbManager
    private val exec = Executors.newSingleThreadExecutor()
    private var conn: UsbDeviceConnection? = null
    private var iface: UsbInterface? = null
    private var device: UsbDevice? = null
    private var permFuture: CompletableFuture<Boolean>? = null

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            when (i.action) {
                ACTION_PERMISSION -> permFuture?.complete(i.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false))
                UsbManager.ACTION_USB_DEVICE_DETACHED -> {
                    val d = devExtra(i)
                    if (d != null && d.deviceName == device?.deviceName) {
                        exec.execute { closeNow() }
                        act.js("window.__usbEvent && window.__usbEvent('disconnect')")
                    }
                }
            }
        }
    }

    init {
        val f = IntentFilter().apply {
            addAction(ACTION_PERMISSION)
            addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
        }
        ContextCompat.registerReceiver(act, receiver, f, ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    @JavascriptInterface
    fun call(id: String, method: String, argsJson: String) {
        exec.execute {
            try {
                val a = JSONArray(argsJson)
                val result: String = when (method) {
                    "list" -> list()
                    "listAll" -> listAll()
                    "permission" -> permission(a.getString(0)).toString()
                    "open" -> open(a.getString(0))
                    "transferOut" -> transferOut(a.getInt(0), a.getString(1)).toString()
                    "transferIn" -> JSONObject.quote(transferIn(a.getInt(0), a.getInt(1), a.optInt(2, TIMEOUT_MS)))
                    "close" -> { closeNow(); "true" }
                    else -> throw IllegalArgumentException("unknown method $method")
                }
                reply(id, true, result)
            } catch (e: Exception) {
                reply(id, false, JSONObject.quote(e.message ?: e.toString()))
            }
        }
    }

    private fun reply(id: String, ok: Boolean, jsonPayload: String) {
        // payload is passed to JS as a string; the JS side JSON-parses it
        act.js("window.__usbCb && window.__usbCb(${JSONObject.quote(id)}, $ok, ${JSONObject.quote(jsonPayload)})")
    }

    private fun list(): String {
        val arr = JSONArray()
        mgr.deviceList.values.filter { it.vendorId == FUJI_VENDOR }.forEach {
            arr.put(JSONObject().apply {
                put("name", it.deviceName)
                put("productName", it.productName ?: "FUJIFILM")
                put("productId", it.productId)
                put("vendorId", it.vendorId)
            })
        }
        return arr.toString()
    }

    /** Every USB device Android sees, for diagnostics when the camera is not found. */
    private fun listAll(): String {
        val arr = JSONArray()
        mgr.deviceList.values.forEach {
            arr.put(String.format("%04X:%04X %s %s (класс %d, интерфейсов %d)", it.vendorId, it.productId,
                it.manufacturerName ?: "", it.productName ?: "", it.deviceClass, it.interfaceCount))
        }
        return arr.toString()
    }

    private fun find(name: String): UsbDevice =
        mgr.deviceList[name] ?: throw IllegalStateException("Камера отключена")

    private fun permission(name: String): Boolean {
        val d = find(name)
        if (mgr.hasPermission(d)) return true
        val f = CompletableFuture<Boolean>()
        permFuture = f
        val flags = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
        val pi = PendingIntent.getBroadcast(act, 0, Intent(ACTION_PERMISSION).setPackage(act.packageName), flags)
        mgr.requestPermission(d, pi)
        return try { f.get(120, TimeUnit.SECONDS) } catch (e: Exception) { false } finally { permFuture = null }
    }

    private fun open(name: String): String {
        closeNow()
        val d = find(name)
        // PTP/still-image interface (class 6); fall back to interface 0 as FilmKit does
        val itf = (0 until d.interfaceCount).map { d.getInterface(it) }
            .firstOrNull { it.interfaceClass == UsbConstants.USB_CLASS_STILL_IMAGE } ?: d.getInterface(0)
        val c = mgr.openDevice(d) ?: throw IllegalStateException("Не удалось открыть USB-устройство")
        if (!c.claimInterface(itf, true)) { c.close(); throw IllegalStateException("Интерфейс камеры занят другим приложением") }
        conn = c; iface = itf; device = d
        val eps = JSONArray()
        for (i in 0 until itf.endpointCount) {
            val e = itf.getEndpoint(i)
            eps.put(JSONObject().apply {
                put("number", e.endpointNumber)
                put("direction", if (e.direction == UsbConstants.USB_DIR_IN) "in" else "out")
                put("type", when (e.type) {
                    UsbConstants.USB_ENDPOINT_XFER_BULK -> "bulk"
                    UsbConstants.USB_ENDPOINT_XFER_INT -> "interrupt"
                    UsbConstants.USB_ENDPOINT_XFER_ISOC -> "isochronous"
                    else -> "control"
                })
            })
        }
        return eps.toString()
    }

    private fun ep(num: Int, dir: Int): UsbEndpoint {
        val itf = iface ?: throw IllegalStateException("Камера не подключена")
        for (i in 0 until itf.endpointCount) {
            val e = itf.getEndpoint(i)
            if (e.endpointNumber == num && e.direction == dir) return e
        }
        throw IllegalStateException("Нет конечной точки $num")
    }

    private fun transferOut(num: Int, b64: String): Int {
        val c = conn ?: throw IllegalStateException("Камера не подключена")
        val e = ep(num, UsbConstants.USB_DIR_OUT)
        val data = Base64.decode(b64, Base64.NO_WRAP)
        var off = 0
        while (off < data.size) {
            val n = c.bulkTransfer(e, data, off, minOf(MAX_CHUNK, data.size - off), TIMEOUT_MS)
            if (n < 0) throw IllegalStateException("Ошибка записи USB")
            off += n
        }
        if (data.isEmpty()) c.bulkTransfer(e, data, 0, 0, TIMEOUT_MS)
        return data.size
    }

    private fun transferIn(num: Int, length: Int, timeout: Int): String {
        val c = conn ?: throw IllegalStateException("Камера не подключена")
        val e = ep(num, UsbConstants.USB_DIR_IN)
        val buf = ByteArray(length)
        val n = c.bulkTransfer(e, buf, length, timeout)
        if (n < 0) throw IllegalStateException("USB read timeout (${timeout}ms)")
        return Base64.encodeToString(buf, 0, n, Base64.NO_WRAP)
    }

    private fun closeNow() {
        try { iface?.let { conn?.releaseInterface(it) } } catch (_: Exception) {}
        try { conn?.close() } catch (_: Exception) {}
        conn = null; iface = null; device = null
    }

    fun release() {
        try { act.unregisterReceiver(receiver) } catch (_: Exception) {}
        exec.execute { closeNow() }
        exec.shutdown()
    }

    @Suppress("DEPRECATION")
    private fun devExtra(i: Intent): UsbDevice? =
        if (Build.VERSION.SDK_INT >= 33) i.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
        else i.getParcelableExtra(UsbManager.EXTRA_DEVICE)

    companion object {
        const val FUJI_VENDOR = 0x04CB
        const val ACTION_PERMISSION = "md.scorpan.myfuji.USB_PERMISSION"
        const val TIMEOUT_MS = 30000
        const val MAX_CHUNK = 16384
    }
}
