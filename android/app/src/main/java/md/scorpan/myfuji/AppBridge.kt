package md.scorpan.myfuji

import android.content.ContentValues
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.widget.Toast
import java.io.File

/** Small native helpers for the page: saving files, update check, version. */
class AppBridge(private val act: MainActivity, private val updater: Updater) {

    @JavascriptInterface
    fun version(): String = BuildConfig.VERSION_NAME

    @JavascriptInterface
    fun checkUpdates() = updater.check(silent = false)

    /** Saves into Download/MyFuji so backups and exports are easy to find in the file manager. */
    @JavascriptInterface
    fun saveFile(name: String, mime: String, base64: String) {
        val bytes = Base64.decode(base64, Base64.NO_WRAP)
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                val v = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(MediaStore.MediaColumns.MIME_TYPE, mime)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/MyFuji")
                }
                val uri = act.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v)
                    ?: throw IllegalStateException("MediaStore")
                act.contentResolver.openOutputStream(uri)!!.use { it.write(bytes) }
            } else {
                @Suppress("DEPRECATION")
                val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "MyFuji")
                dir.mkdirs(); File(dir, name).writeBytes(bytes)
            }
        } catch (e: Exception) {
            act.runOnUiThread { Toast.makeText(act, "Не удалось сохранить файл: ${e.message}", Toast.LENGTH_LONG).show() }
        }
    }
}
