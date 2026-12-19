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
                val j = latestRelease(BuildConfig.UPDATE_REPO)
                val code = releaseCode(j.getString("tag_name")) ?: 0
                val name = j.optString("name", j.getString("tag_name"))
                val notes = j.optString("body", "").take(600)
                val assets = j.getJSONArray("assets")
                var apkUrl: String? = null
                for (i in 0 until assets.length()) {
                    val a = assets.getJSONObject(i)
                    if (a.getString("name").endsWith(".apk")) { apkUrl = a.getString("browser_download_url"); break }
                }
                if (code > BuildConfig.VERSION_CODE && apkUrl != null) {
                    act.runOnUiThread { offer(name, notes, apkUrl) }
                } else if (!silent) toast("Установлена последняя версия (${BuildConfig.VERSION_NAME})")
            } catch (e: Exception) {
                if (!silent) toast("Не удалось проверить обновления: ${e.message}")
            } finally { busy = false }
        }
    }

    private fun offer(name: String, notes: String, url: String) {
        AlertDialog.Builder(act)
            .setTitle("Доступно обновление")
            .setMessage("MyFuji $name\n\n$notes".trim())
            .setPositiveButton("Обновить") { _, _ -> download(url) }
            .setNegativeButton("Позже", null)
            .show()
    }

    private fun download(url: String) {
        toast("Загрузка обновления…")
        thread {
            try {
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

internal fun needsReleasePage(status: Int): Boolean = status == 403 || status == 429

internal fun redirectedTag(repo: String, location: String?): String? {
    val prefix = "https://github.com/$repo/releases/tag/"
    if (location == null || !location.startsWith(prefix)) return null
    return location.removePrefix(prefix).takeIf { releaseCode(it) != null }
}

private fun latestRelease(repo: String): JSONObject {
    val api = URL("https://api.github.com/repos/$repo/releases/latest").openConnection() as HttpURLConnection
    try {
        api.connectTimeout = 10000
        api.readTimeout = 15000
        api.setRequestProperty("Accept", "application/vnd.github+json")
        val status = api.responseCode
        if (status == 200) return JSONObject(api.inputStream.bufferedReader().use { it.readText() })
        if (!needsReleasePage(status)) throw java.io.IOException("HTTP $status")
    } finally {
        api.disconnect()
    }

    // Public releases/latest redirects to the exact tag even when API requests are limited.
    val page = URL("https://github.com/$repo/releases/latest").openConnection() as HttpURLConnection
    try {
        page.instanceFollowRedirects = false
        page.connectTimeout = 10000
        page.readTimeout = 15000
        if (page.responseCode !in 301..303 && page.responseCode !in 307..308) {
            throw java.io.IOException("HTTP ${page.responseCode}")
        }
        val tag = redirectedTag(repo, page.getHeaderField("Location"))
            ?: throw java.io.IOException("Invalid release redirect")
        val apk = repo.substringAfter('/') + ".apk"
        val asset = JSONObject().put("name", apk)
            .put("browser_download_url", "https://github.com/$repo/releases/download/$tag/$apk")
        return JSONObject().put("tag_name", tag).put("assets", org.json.JSONArray().put(asset))
    } finally {
        page.disconnect()
    }
}
