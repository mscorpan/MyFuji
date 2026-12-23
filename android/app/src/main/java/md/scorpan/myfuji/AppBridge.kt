package md.scorpan.myfuji

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import org.json.JSONArray
import java.io.OutputStream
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

    // ── Folder for pictures downloaded over Wi-Fi ──
    private val prefs = act.getSharedPreferences("myfuji", Context.MODE_PRIVATE)
    private val writers = HashMap<String, Triple<OutputStream, Uri, String>>()
    private var wseq = 0

    private fun tree(): Uri? = prefs.getString("importTree", null)?.let { Uri.parse(it) }?.takeIf { u ->
        act.contentResolver.persistedUriPermissions.any { it.uri == u && it.isWritePermission }
    }
    private fun treeDoc(t: Uri): Uri = DocumentsContract.buildDocumentUriUsingTree(t, DocumentsContract.getTreeDocumentId(t))

    @JavascriptInterface
    fun folderPick() {
        act.pickFolder { uri ->
            if (uri != null) {
                try {
                    act.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                    prefs.edit().putString("importTree", uri.toString()).apply()
                } catch (_: Exception) { }
            }
            val n = folderName().replace("\\", "\\\\").replace("'", "\\'")
            act.js("window.__folderCb && window.__folderCb('$n')")
        }
    }

    /** Readable path of the chosen folder, e.g. "DCIM/Fujifilm", or "" if none. */
    @JavascriptInterface
    fun folderName(): String {
        val t = tree() ?: return ""
        val id = DocumentsContract.getTreeDocumentId(t)
        val p = id.substringAfter(':', id)
        val vol = id.substringBefore(':', "")
        return if (vol == "primary" || vol.isEmpty()) p.ifEmpty { "/" } else "$vol/$p"
    }

    @JavascriptInterface
    fun folderList(): String {
        val t = tree() ?: return "[]"
        val arr = JSONArray()
        val kids = DocumentsContract.buildChildDocumentsUriUsingTree(t, DocumentsContract.getTreeDocumentId(t))
        try {
            act.contentResolver.query(kids, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { c ->
                while (c.moveToNext()) arr.put(c.getString(0))
            }
        } catch (_: Exception) { }
        return arr.toString()
    }

    /** Starts a file as "<name>.part"; it gets its real name in fileEnd, so sync tools never see half a file. */
    @JavascriptInterface
    fun fileBegin(name: String, mime: String): String {
        val t = tree() ?: return ""
        return try {
            val doc = DocumentsContract.createDocument(act.contentResolver, treeDoc(t), "application/octet-stream", "$name.part") ?: return ""
            val os = act.contentResolver.openOutputStream(doc, "w") ?: return ""
            val id = "f" + (++wseq)
            synchronized(writers) { writers[id] = Triple(os, doc, name) }
            id
        } catch (_: Exception) { "" }
    }

    @JavascriptInterface
    fun fileAppend(token: String, base64: String): Boolean {
        val w = synchronized(writers) { writers[token] } ?: return false
        return try { w.first.write(Base64.decode(base64, Base64.NO_WRAP)); true } catch (_: Exception) { false }
    }

    @JavascriptInterface
    fun fileEnd(token: String): Boolean {
        val w = synchronized(writers) { writers.remove(token) } ?: return false
        return try {
            w.first.close()
            DocumentsContract.renameDocument(act.contentResolver, w.second, w.third) != null
        } catch (_: Exception) { false }
    }
}
