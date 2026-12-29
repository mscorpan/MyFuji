package md.scorpan.myfuji

import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.widget.Toast
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import android.content.pm.PackageManager
import android.os.Build
import java.security.MessageDigest
import kotlin.concurrent.thread

/**
 * Auto-update from GitHub Releases (repo mscorpan/myfuji).
 * Release tags are "v<versionCode>"; the asset is MyFuji.apk signed with the same key,
 * so Android installs it over the current app and keeps all data.
 */
class Updater(private val act: MainActivity) {

    private var busy = false

    fun check(silent: Boolean) {
        if (busy) return
        busy = true
        thread {
            try {
                val c = URL("https://api.github.com/repos/${BuildConfig.UPDATE_REPO}/releases/latest").openConnection() as HttpURLConnection
                c.setRequestProperty("Accept", "application/vnd.github+json")
                c.connectTimeout = 10000; c.readTimeout = 15000
                if (c.responseCode != 200) throw IllegalStateException("HTTP ${c.responseCode}")
                val j = JSONObject(c.inputStream.bufferedReader().readText())
                val code = releaseCode(j.getString("tag_name")) ?: 0
                val name = j.optString("name", j.getString("tag_name"))
                val notes = j.optString("body", "").take(600)
                val assets = j.getJSONArray("assets")
                var apkUrl: String? = null
                var shaUrl: String? = null
                for (i in 0 until assets.length()) {
                    val a = assets.getJSONObject(i)
                    val n = a.getString("name")
                    if (n.endsWith(".apk")) apkUrl = a.getString("browser_download_url")
                    if (n.endsWith(".apk.sha256")) shaUrl = a.getString("browser_download_url")
                }
                if (code > BuildConfig.VERSION_CODE && apkUrl != null) {
                    act.runOnUiThread { offer(name, notes, apkUrl, shaUrl, code) }
                } else if (!silent) toast("Установлена последняя версия (${BuildConfig.VERSION_NAME})")
            } catch (e: Exception) {
                if (!silent) toast("Не удалось проверить обновления: ${e.message}")
            } finally { busy = false }
        }
    }

    private fun offer(name: String, notes: String, url: String, shaUrl: String?, code: Int) {
        AlertDialog.Builder(act)
            .setTitle("Доступно обновление")
            .setMessage("MyFuji $name\n\n$notes".trim())
            .setPositiveButton("Обновить") { _, _ -> download(url, shaUrl, code) }
            .setNegativeButton("Позже", null)
            .show()
    }

    private fun open(url: String, timeout: Int): HttpURLConnection {
        var u = URL(url)
        var hops = 0
        while (true) {
            val c = u.openConnection() as HttpURLConnection
            c.instanceFollowRedirects = false
            c.connectTimeout = 15000; c.readTimeout = timeout
            val rc = c.responseCode
            if (rc in 300..399 && hops++ < 5) { u = URL(u, c.getHeaderField("Location")); c.disconnect(); continue }
            if (rc != 200) throw IllegalStateException("HTTP $rc")
            return c
        }
    }

    private fun sha256(f: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        f.inputStream().use { i -> val b = ByteArray(1 shl 16); while (true) { val n = i.read(b); if (n < 0) break; md.update(b, 0, n) } }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    @Suppress("DEPRECATION")
    private fun certs(pkgSigs: android.content.pm.PackageInfo?): Set<String> {
        if (pkgSigs == null) return emptySet()
        val sigs = if (Build.VERSION.SDK_INT >= 28) pkgSigs.signingInfo?.apkContentsSigners else pkgSigs.signatures
        return sigs?.map { s -> MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) } }?.toSet() ?: emptySet()
    }

    /**
     * The downloaded file is installed only if: its SHA-256 matches the checksum published
     * with the release, it is this app (same package), newer, and signed with the same key.
     */
    private fun verify(f: File, expectedSha: String?, code: Int) {
        if (expectedSha != null && !sha256(f).equals(expectedSha, ignoreCase = true)) throw SecurityException("контрольная сумма не совпадает")
        val pm = act.packageManager
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else @Suppress("DEPRECATION") PackageManager.GET_SIGNATURES
        val apk = pm.getPackageArchiveInfo(f.path, flags) ?: throw SecurityException("файл не является приложением")
        if (apk.packageName != act.packageName) throw SecurityException("другое приложение")
        val apkCode = if (Build.VERSION.SDK_INT >= 28) apk.longVersionCode.toInt() else @Suppress("DEPRECATION") apk.versionCode
        if (apkCode < code || apkCode <= BuildConfig.VERSION_CODE) throw SecurityException("версия не новее установленной")
        val mine = certs(pm.getPackageInfo(act.packageName, flags))
        val theirs = certs(apk)
        if (mine.isEmpty() || theirs.isEmpty() || mine != theirs) throw SecurityException("подпись не совпадает")
    }

    private fun download(url: String, shaUrl: String?, code: Int) {
        toast("Загрузка обновления…")
        thread {
            try {
                val expected = shaUrl?.let { open(it, 15000).inputStream.bufferedReader().readText().trim().take(64) }
                val dir = File(act.getExternalFilesDir(null), "updates").apply { mkdirs() }
                val f = File(dir, "MyFuji.apk")
                var u = URL(url)
                var c: HttpURLConnection
                var hops = 0
                while (true) {
                    c = u.openConnection() as HttpURLConnection
                    c.instanceFollowRedirects = false
                    c.connectTimeout = 15000; c.readTimeout = 60000
                    val rc = c.responseCode
                    if (rc in 300..399 && hops++ < 5) { u = URL(u, c.getHeaderField("Location")); c.disconnect(); continue }
                    if (rc != 200) throw IllegalStateException("HTTP $rc")
                    break
                }
                c.inputStream.use { inp -> f.outputStream().use { inp.copyTo(it) } }
                try { verify(f, expected, code) } catch (e: SecurityException) {
                    f.delete(); toast("Обновление отклонено: ${e.message}"); return@thread
                }
                act.runOnUiThread { install(f) }
            } catch (e: Exception) {
                toast("Ошибка загрузки: ${e.message}")
            }
        }
    }

    private fun install(f: File) {
        if (!act.packageManager.canRequestPackageInstalls()) {
            toast("Разрешите MyFuji устанавливать приложения, затем снова нажмите «Обновить»")
            act.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + act.packageName)))
            return
        }
        val uri = FileProvider.getUriForFile(act, act.packageName + ".files", f)
        act.startActivity(Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        })
    }

    private fun toast(s: String) = act.runOnUiThread { Toast.makeText(act, s, Toast.LENGTH_LONG).show() }
}

internal fun releaseCode(tag: String): Int? {
    val prefix = "v"
    if (!tag.startsWith(prefix, ignoreCase = true)) return null
    val digits = tag.drop(prefix.length)
    if (digits.any { it !in '0'..'9' }) return null
    return digits.toIntOrNull()?.takeIf { it > 0 }
}
