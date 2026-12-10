package com.darkknight.app

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ContentUris
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.IntentSenderRequest
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference

/**
 * Native Android Scoped Storage / MediaStore bridge for DarkKnight.
 *
 * Capabilities:
 * - Zero-permission Scoped Storage full-res JPEG / Ultra HDR export to `Pictures/DarkKnight`
 *   (unlimited batch size, atomic `IS_PENDING`, byte-exact EXIF/GPS/XMP/ICC preservation).
 * - Local Gallery & RAW (.CR3/.DNG/.ARW/.NEF/.RAF/.ORF/.RW2/HEIC/JPEG) scan & SAF picker
 *   into private app staging storage for full-speed native Rust decoding & SQLite cataloging.
 * - Android 11+ native `MediaStore.createTrashRequest()` 30-day recoverable Trash.
 */
class AndroidGalleryBridge(
    private val activity: MainActivity,
    private val permissionLauncher: ActivityResultLauncher<Array<String>>,
    private val openDocsLauncher: ActivityResultLauncher<Intent>,
    private val openTreeLauncher: ActivityResultLauncher<Intent>,
    private val trashSenderLauncher: ActivityResultLauncher<IntentSenderRequest>,
) {
    companion object {
        private const val TAG = "DarkKnightAndroid"
        private const val DEFAULT_ALBUM = "DarkKnight"
        private const val IMPORTS_SUBDIR = "android-imports"
        private const val MEDIA_MAP_FILE = "android-media-map.json"
        private val SUPPORTED_EXTENSIONS = setOf(
            "jpg", "jpeg", "png", "webp", "bmp", "gif", "tif", "tiff", "avif",
            "heic", "heif", "hif",
            "cr3", "cr2", "dng", "arw", "nef", "raf", "orf", "rw2", "pef", "srw"
        )
    }

    private val ioExecutor = Executors.newFixedThreadPool(2)
    @Volatile
    private var webViewRef: WebView? = null

    private val pendingPermissionCall = AtomicReference<String?>(null)
    private val pendingOpenDocsCall = AtomicReference<String?>(null)
    private val pendingOpenTreeCall = AtomicReference<String?>(null)
    private val pendingTrashContext = AtomicReference<PendingTrashRequest?>(null)

    private data class PendingTrashRequest(
        val callId: String,
        val mediaStorePaths: List<String>,
        val privateOnlyPaths: List<String>,
        val missingPaths: List<String>,
    )

    fun attachWebView(webView: WebView) {
        webViewRef = webView
    }

    fun getImportsDir(): File {
        val dir = File(activity.filesDir, IMPORTS_SUBDIR)
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    fun getExportsCacheDir(): File {
        val dir = File(activity.cacheDir, "android-exports")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    private fun hasMediaReadPermission(): Boolean {
        return when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> {
                ContextCompat.checkSelfPermission(activity, Manifest.permission.READ_MEDIA_IMAGES) ==
                    PackageManager.PERMISSION_GRANTED ||
                    ContextCompat.checkSelfPermission(
                        activity,
                        Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
                    ) == PackageManager.PERMISSION_GRANTED
            }
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> {
                ContextCompat.checkSelfPermission(activity, Manifest.permission.READ_MEDIA_IMAGES) ==
                    PackageManager.PERMISSION_GRANTED
            }
            else -> {
                ContextCompat.checkSelfPermission(
                    activity,
                    Manifest.permission.READ_EXTERNAL_STORAGE
                ) == PackageManager.PERMISSION_GRANTED
            }
        }
    }

    private fun hasFullMediaReadPermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(activity, Manifest.permission.READ_MEDIA_IMAGES) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            ContextCompat.checkSelfPermission(
                activity,
                Manifest.permission.READ_EXTERNAL_STORAGE
            ) == PackageManager.PERMISSION_GRANTED
        }
    }

    private fun requiredReadPermissions(): Array<String> {
        return when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> arrayOf(
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED,
            )
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> arrayOf(
                Manifest.permission.READ_MEDIA_IMAGES,
            )
            else -> arrayOf(
                Manifest.permission.READ_EXTERNAL_STORAGE,
            )
        }
    }

    private fun resolveJs(callId: String, ok: Boolean, payload: JSONObject) {
        val wv = webViewRef ?: return
        val safeId = JSONObject.quote(callId)
        val safePayload = JSONObject.quote(payload.toString())
        val script = "window.__DK_ANDROID_RESOLVE__ && window.__DK_ANDROID_RESOLVE__($safeId, $ok, $safePayload);"
        activity.runOnUiThread {
            try {
                wv.evaluateJavascript(script, null)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to dispatch JS callback for $callId: ${e.message}")
            }
        }
    }

    private fun failJs(callId: String, message: String) {
        resolveJs(callId, false, JSONObject().put("error", message))
    }

    @JavascriptInterface
    fun getDeviceInfo(): String {
        val obj = JSONObject()
        obj.put("platform", "android")
        obj.put("sdkInt", Build.VERSION.SDK_INT)
        obj.put("model", Build.MODEL ?: "Android")
        obj.put("manufacturer", Build.MANUFACTURER ?: "")
        obj.put("importsDir", getImportsDir().absolutePath)
        obj.put("exportsDir", getExportsCacheDir().absolutePath)
        obj.put("hasMediaReadPermission", hasMediaReadPermission())
        obj.put("hasFullMediaReadPermission", hasFullMediaReadPermission())
        obj.put("albumSubdir", "Pictures/$DEFAULT_ALBUM")
        return obj.toString()
    }

    @JavascriptInterface
    fun ensureMediaPermission(callId: String) {
        if (hasMediaReadPermission()) {
            resolveJs(
                callId,
                true,
                JSONObject()
                    .put("granted", true)
                    .put("partial", !hasFullMediaReadPermission())
            )
            return
        }
        val prev = pendingPermissionCall.getAndSet(callId)
        if (prev != null) {
            failJs(prev, "Superseded by newer permission request")
        }
        activity.runOnUiThread {
            try {
                permissionLauncher.launch(requiredReadPermissions())
            } catch (e: Exception) {
                pendingPermissionCall.set(null)
                failJs(callId, "Failed to request media permission: ${e.message}")
            }
        }
    }

    fun onPermissionsResult(results: Map<String, Boolean>) {
        val callId = pendingPermissionCall.getAndSet(null) ?: return
        val granted = hasMediaReadPermission() || results.values.any { it }
        resolveJs(
            callId,
            true,
            JSONObject()
                .put("granted", granted)
                .put("partial", granted && !hasFullMediaReadPermission())
        )
    }

    @JavascriptInterface
    fun scanDeviceGallery(callId: String, optionsJson: String?) {
        ioExecutor.execute {
            try {
                val opts = if (!optionsJson.isNullOrBlank()) JSONObject(optionsJson) else JSONObject()
                val maxItems = opts.optInt("maxItems", 500).coerceIn(1, 5000)
                val folderFilter = opts.optString("folderFilter", "").trim().lowercase()

                if (!hasMediaReadPermission()) {
                    failJs(callId, "Media permission not granted. Call ensureMediaPermission first.")
                    return@execute
                }

                val importsDir = getImportsDir()
                val mediaMap = loadMediaMap()
                val stagedPaths = mutableListOf<String>()
                var stagedCount = 0
                var skippedCount = 0
                var totalFound = 0
                val seenMediaIds = HashSet<Long>()

                // Query 1: MediaStore.Images (JPEG, PNG, HEIC, WEBP, DNG, etc.)
                scanMediaStoreCollection(
                    collectionUri = MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    isImagesTable = true,
                    maxItems = maxItems,
                    folderFilter = folderFilter,
                    importsDir = importsDir,
                    mediaMap = mediaMap,
                    seenMediaIds = seenMediaIds,
                    onFound = { totalFound++ },
                    onStaged = { path -> stagedCount++; stagedPaths.add(path) },
                    onSkipped = { path -> skippedCount++; stagedPaths.add(path) },
                )

                // Query 2: MediaStore.Files for RAW files (.CR3, .ARW, .NEF, .RAF, .ORF, .RW2, .DNG)
                if (totalFound < maxItems) {
                    scanMediaStoreCollection(
                        collectionUri = MediaStore.Files.getContentUri("external"),
                        isImagesTable = false,
                        maxItems = maxItems - totalFound,
                        folderFilter = folderFilter,
                        importsDir = importsDir,
                        mediaMap = mediaMap,
                        seenMediaIds = seenMediaIds,
                        onFound = { totalFound++ },
                        onStaged = { path -> stagedCount++; stagedPaths.add(path) },
                        onSkipped = { path -> skippedCount++; stagedPaths.add(path) },
                    )
                }

                // Query 3: Direct DCIM/Pictures/Download RAW scan when All-Files access is granted
                // (Android 13+ MediaStore assigns .CR3 mime=application/octet-stream & media_type=0)
                if (totalFound < maxItems &&
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
                    Environment.isExternalStorageManager()
                ) {
                    val seenNames = stagedPaths.map { File(it).name.lowercase() }.toMutableSet()
                    val roots = listOf(
                        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM),
                        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES),
                        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                    )
                    val rawExts = setOf("cr3", "cr2", "dng", "arw", "nef", "raf", "orf", "rw2", "pef", "srw")
                    for (root in roots) {
                        if (!root.isDirectory || totalFound >= maxItems) continue
                        val stack = ArrayDeque<File>()
                        stack.add(root)
                        while (stack.isNotEmpty() && totalFound < maxItems) {
                            val dir = stack.removeFirst()
                            val pathLower = dir.absolutePath.lowercase()
                            if (pathLower.contains("/pictures/darkknight") || dir.name.startsWith(".")) continue
                            val children = dir.listFiles() ?: continue
                            for (child in children) {
                                if (totalFound >= maxItems) break
                                if (child.isDirectory) {
                                    if (!child.name.startsWith(".")) stack.add(child)
                                    continue
                                }
                                val ext = child.extension.lowercase()
                                if (ext !in rawExts) continue
                                if (folderFilter.isNotEmpty() && !child.absolutePath.lowercase().contains(folderFilter)) continue
                                val safeName = sanitizeFileName(child.name)
                                val subDir = File(importsDir, "fs_${shortHash(child.absolutePath)}")
                                subDir.mkdirs()
                                if (seenNames.contains(safeName.lowercase())) continue
                                val destFile = File(subDir, safeName)
                                totalFound++
                                seenNames.add(safeName.lowercase())
                                if (destFile.exists() && destFile.length() == child.length()) {
                                    skippedCount++
                                    stagedPaths.add(destFile.absolutePath)
                                } else {
                                    try {
                                        child.copyTo(destFile, overwrite = true)
                                        stagedCount++
                                        stagedPaths.add(destFile.absolutePath)
                                    } catch (copyErr: Exception) {
                                        Log.w(TAG, "Failed to stage raw ${child.name}: ${copyErr.message}")
                                    }
                                }
                            }
                        }
                    }
                }

                saveMediaMap(mediaMap)

                val arr = JSONArray()
                for (p in stagedPaths) arr.put(p)
                resolveJs(
                    callId,
                    true,
                    JSONObject()
                        .put("importsDir", importsDir.absolutePath)
                        .put("stagedCount", stagedCount)
                        .put("skippedCount", skippedCount)
                        .put("totalFound", totalFound)
                        .put("paths", arr)
                )
            } catch (e: Exception) {
                Log.e(TAG, "scanDeviceGallery failed", e)
                failJs(callId, "Gallery scan failed: ${e.message}")
            }
        }
    }

    private fun scanMediaStoreCollection(
        collectionUri: Uri,
        isImagesTable: Boolean,
        maxItems: Int,
        folderFilter: String,
        importsDir: File,
        mediaMap: MutableMap<String, String>,
        seenMediaIds: MutableSet<Long>,
        onFound: () -> Unit,
        onStaged: (String) -> Unit,
        onSkipped: (String) -> Unit,
    ) {
        val projection = mutableListOf(
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_TAKEN,
            MediaStore.MediaColumns.DATE_MODIFIED,
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            projection.add(MediaStore.MediaColumns.RELATIVE_PATH)
        }
        val sortOrder = "${MediaStore.MediaColumns.DATE_MODIFIED} DESC"
        var collected = 0

        activity.contentResolver.query(
            collectionUri,
            projection.toTypedArray(),
            null,
            null,
            sortOrder
        )?.use { cursor ->
            val idCol = cursor.getColumnIndex(MediaStore.MediaColumns._ID)
            val nameCol = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
            val sizeCol = cursor.getColumnIndex(MediaStore.MediaColumns.SIZE)
            val relCol = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                cursor.getColumnIndex(MediaStore.MediaColumns.RELATIVE_PATH)
            } else {
                -1
            }

            while (cursor.moveToNext() && collected < maxItems) {
                if (idCol < 0 || nameCol < 0) continue
                val id = cursor.getLong(idCol)
                val displayName = cursor.getString(nameCol) ?: continue
                val ext = displayName.substringAfterLast('.', "").lowercase()
                if (ext !in SUPPORTED_EXTENSIONS) continue

                val relPath = if (relCol >= 0) (cursor.getString(relCol) ?: "") else ""
                val relLower = relPath.lowercase()
                // Never re-import DarkKnight's own exported output folder!
                if (relLower.contains("pictures/darkknight") || relLower.contains("darkknight/")) {
                    continue
                }
                if (folderFilter.isNotEmpty() && !relLower.contains(folderFilter)) {
                    continue
                }
                // For MediaStore.Files second pass, only include RAW/photo extensions not already seen
                if (!isImagesTable && ext !in setOf("cr3", "cr2", "dng", "arw", "nef", "raf", "orf", "rw2", "pef", "srw")) {
                    continue
                }
                if (!seenMediaIds.add(id)) continue

                val expectedSize = if (sizeCol >= 0) cursor.getLong(sizeCol) else -1L
                val contentUri = ContentUris.withAppendedId(collectionUri, id)
                val safeName = sanitizeFileName(displayName)
                val subDir = File(importsDir, "ms_$id")
                subDir.mkdirs()
                val destFile = File(subDir, safeName)

                onFound()
                collected++

                if (destFile.exists() && destFile.length() > 0 && (expectedSize <= 0 || destFile.length() == expectedSize)) {
                    mediaMap[destFile.absolutePath] = contentUri.toString()
                    onSkipped(destFile.absolutePath)
                    continue
                }

                if (copyUriToFile(contentUri, destFile)) {
                    mediaMap[destFile.absolutePath] = contentUri.toString()
                    onStaged(destFile.absolutePath)
                }
            }
        }
    }

    @JavascriptInterface
    fun pickDevicePhotos(callId: String) {
        val prev = pendingOpenDocsCall.getAndSet(callId)
        if (prev != null) failJs(prev, "Superseded by newer file picker")
        activity.runOnUiThread {
            try {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    putExtra(
                        Intent.EXTRA_MIME_TYPES,
                        arrayOf("image/*", "application/octet-stream")
                    )
                }
                openDocsLauncher.launch(intent)
            } catch (e: Exception) {
                pendingOpenDocsCall.set(null)
                failJs(callId, "Failed to open photo picker: ${e.message}")
            }
        }
    }

    fun onOpenDocsResult(resultCode: Int, data: Intent?) {
        val callId = pendingOpenDocsCall.getAndSet(null) ?: return
        if (resultCode != Activity.RESULT_OK || data == null) {
            resolveJs(
                callId,
                true,
                JSONObject()
                    .put("importsDir", getImportsDir().absolutePath)
                    .put("stagedCount", 0)
                    .put("cancelled", true)
                    .put("paths", JSONArray())
            )
            return
        }

        val uris = mutableListOf<Uri>()
        data.clipData?.let { clip ->
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { uris.add(it) }
            }
        }
        if (uris.isEmpty()) {
            data.data?.let { uris.add(it) }
        }

        ioExecutor.execute {
            try {
                val importsDir = getImportsDir()
                val mediaMap = loadMediaMap()
                val paths = JSONArray()
                var staged = 0
                for (uri in uris) {
                    val name = queryDisplayName(uri) ?: "photo_${shortHash(uri.toString())}.jpg"
                    val ext = name.substringAfterLast('.', "").lowercase()
                    if (ext !in SUPPORTED_EXTENSIONS) continue
                    val subDir = File(importsDir, "pick_${shortHash(uri.toString())}")
                    subDir.mkdirs()
                    val destFile = File(subDir, sanitizeFileName(name))
                    if (destFile.exists() && destFile.length() > 0 || copyUriToFile(uri, destFile)) {
                        mediaMap[destFile.absolutePath] = uri.toString()
                        paths.put(destFile.absolutePath)
                        staged++
                    }
                }
                saveMediaMap(mediaMap)
                resolveJs(
                    callId,
                    true,
                    JSONObject()
                        .put("importsDir", importsDir.absolutePath)
                        .put("stagedCount", staged)
                        .put("cancelled", false)
                        .put("paths", paths)
                )
            } catch (e: Exception) {
                Log.e(TAG, "onOpenDocsResult failed", e)
                failJs(callId, "Failed to import selected photos: ${e.message}")
            }
        }
    }

    @JavascriptInterface
    fun pickDeviceFolder(callId: String) {
        val prev = pendingOpenTreeCall.getAndSet(callId)
        if (prev != null) failJs(prev, "Superseded by newer folder picker")
        activity.runOnUiThread {
            try {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                    addFlags(
                        Intent.FLAG_GRANT_READ_URI_PERMISSION or
                            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                    )
                }
                openTreeLauncher.launch(intent)
            } catch (e: Exception) {
                pendingOpenTreeCall.set(null)
                failJs(callId, "Failed to open folder picker: ${e.message}")
            }
        }
    }

    fun onOpenTreeResult(resultCode: Int, data: Intent?) {
        val callId = pendingOpenTreeCall.getAndSet(null) ?: return
        val treeUri = if (resultCode == Activity.RESULT_OK) data?.data else null
        if (treeUri == null) {
            resolveJs(
                callId,
                true,
                JSONObject()
                    .put("importsDir", getImportsDir().absolutePath)
                    .put("stagedCount", 0)
                    .put("cancelled", true)
                    .put("paths", JSONArray())
            )
            return
        }

        try {
            activity.contentResolver.takePersistableUriPermission(
                treeUri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION
            )
        } catch (_: Exception) {
            // Non-persistable provider is still readable during this session
        }

        ioExecutor.execute {
            try {
                val importsDir = getImportsDir()
                val treeDir = File(importsDir, "tree_${shortHash(treeUri.toString())}")
                treeDir.mkdirs()
                val mediaMap = loadMediaMap()
                val paths = JSONArray()
                var staged = 0

                val rootDocId = DocumentsContract.getTreeDocumentId(treeUri)
                val queue = ArrayDeque<String>()
                queue.add(rootDocId)
                var visited = 0
                val maxFiles = 2000

                while (queue.isNotEmpty() && visited < maxFiles) {
                    val parentDocId = queue.removeFirst()
                    val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId)
                    activity.contentResolver.query(
                        childrenUri,
                        arrayOf(
                            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                            DocumentsContract.Document.COLUMN_MIME_TYPE,
                            DocumentsContract.Document.COLUMN_SIZE,
                        ),
                        null,
                        null,
                        null
                    )?.use { c ->
                        val idIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
                        val nameIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
                        val mimeIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
                        val sizeIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE)
                        while (c.moveToNext() && visited < maxFiles) {
                            val docId = if (idIdx >= 0) c.getString(idIdx) else continue
                            val name = if (nameIdx >= 0) c.getString(nameIdx) else continue
                            val mime = if (mimeIdx >= 0) c.getString(mimeIdx) else ""
                            if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                                if (!name.startsWith(".")) queue.add(docId)
                                continue
                            }
                            val ext = name.substringAfterLast('.', "").lowercase()
                            if (ext !in SUPPORTED_EXTENSIONS) continue
                            visited++
                            val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
                            val expectedSize = if (sizeIdx >= 0) c.getLong(sizeIdx) else -1L
                            val itemDir = File(treeDir, shortHash(docId))
                            if (!itemDir.exists()) itemDir.mkdirs()
                            val destFile = File(itemDir, sanitizeFileName(name))
                            val ok = if (destFile.exists() && destFile.length() > 0 && (expectedSize <= 0 || destFile.length() == expectedSize)) {
                                true
                            } else {
                                copyUriToFile(docUri, destFile)
                            }
                            if (ok) {
                                mediaMap[destFile.absolutePath] = docUri.toString()
                                paths.put(destFile.absolutePath)
                                staged++
                            }
                        }
                    }
                }

                saveMediaMap(mediaMap)
                resolveJs(
                    callId,
                    true,
                    JSONObject()
                        .put("importsDir", treeDir.absolutePath)
                        .put("folderName", rootDocId.substringAfterLast(':'))
                        .put("stagedCount", staged)
                        .put("cancelled", false)
                        .put("paths", paths)
                )
            } catch (e: Exception) {
                Log.e(TAG, "onOpenTreeResult failed", e)
                failJs(callId, "Failed to scan selected folder: ${e.message}")
            }
        }
    }

    /**
     * Streams a full-resolution exported file (e.g. 54 MP 4:4:4 JPEG or Ultra HDR JPEG rendered by Rust)
     * byte-for-byte directly into Android's `MediaStore.Images.Media` (`Pictures/DarkKnight`).
     * Requires ZERO storage permissions on Android 10-16 (API 29+) and supports unlimited batch sizes!
     */
    @JavascriptInterface
    fun saveFileToGallery(
        callId: String,
        srcPath: String,
        displayName: String,
        mimeType: String,
        albumSubdir: String?,
    ) {
        ioExecutor.execute {
            try {
                val srcFile = File(srcPath).canonicalFile
                val allowedFiles = activity.filesDir.canonicalPath
                val allowedCache = activity.cacheDir.canonicalPath
                if (!srcFile.path.startsWith(allowedFiles) && !srcFile.path.startsWith(allowedCache)) {
                    failJs(callId, "Refused to read export file outside app private storage")
                    return@execute
                }
                if (!srcFile.isFile || srcFile.length() <= 0) {
                    failJs(callId, "Exported source file missing or empty: ${srcFile.name}")
                    return@execute
                }

                val safeDisplay = sanitizeFileName(
                    if (displayName.isBlank()) srcFile.name else displayName
                )
                val safeMime = if (mimeType.isBlank()) "image/jpeg" else mimeType.trim()
                val cleanAlbum = (albumSubdir ?: DEFAULT_ALBUM)
                    .trim()
                    .replace(Regex("[^A-Za-z0-9 _-]"), "")
                    .ifBlank { DEFAULT_ALBUM }
                val relativePath = "${Environment.DIRECTORY_PICTURES}/$cleanAlbum"

                val resolver = activity.contentResolver
                val values = ContentValues().apply {
                    put(MediaStore.Images.Media.DISPLAY_NAME, safeDisplay)
                    put(MediaStore.Images.Media.MIME_TYPE, safeMime)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        put(MediaStore.Images.Media.RELATIVE_PATH, relativePath)
                        put(MediaStore.Images.Media.IS_PENDING, 1)
                    }
                }

                val collection = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                } else {
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                }

                val insertedUri = resolver.insert(collection, values)
                    ?: throw IllegalStateException("MediaStore.insert returned null for $safeDisplay")

                var bytesWritten = 0L
                try {
                    resolver.openOutputStream(insertedUri, "w")?.use { out ->
                        FileInputStream(srcFile).use { input ->
                            val buf = ByteArray(256 * 1024)
                            while (true) {
                                val n = input.read(buf)
                                if (n <= 0) break
                                out.write(buf, 0, n)
                                bytesWritten += n
                            }
                            out.flush()
                        }
                    } ?: throw IllegalStateException("Failed to open MediaStore OutputStream")

                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        val publishValues = ContentValues().apply {
                            put(MediaStore.Images.Media.IS_PENDING, 0)
                        }
                        resolver.update(insertedUri, publishValues, null, null)
                    }
                } catch (writeErr: Exception) {
                    try {
                        resolver.delete(insertedUri, null, null)
                    } catch (_: Exception) {
                    }
                    throw writeErr
                }

                // Clean up temporary export file once durably flushed into MediaStore
                if (srcFile.path.startsWith(allowedCache) || srcFile.path.contains("${File.separator}android-exports${File.separator}")) {
                    srcFile.delete()
                }

                resolveJs(
                    callId,
                    true,
                    JSONObject()
                        .put("ok", true)
                        .put("contentUri", insertedUri.toString())
                        .put("relativePath", relativePath)
                        .put("displayName", safeDisplay)
                        .put("bytesWritten", bytesWritten)
                )
            } catch (e: Exception) {
                Log.e(TAG, "saveFileToGallery failed", e)
                failJs(callId, "Failed to save to Android Gallery: ${e.message}")
            }
        }
    }

    /**
     * Shares an exported image file via Android's native system Sharesheet (`ACTION_SEND`)
     * using `FileProvider` from `cacheDir/shared-exports`.
     */
    @JavascriptInterface
    fun shareFileToSheet(
        callId: String,
        srcPath: String,
        displayName: String,
        mimeType: String,
    ) {
        ioExecutor.execute {
            try {
                val srcFile = File(srcPath).canonicalFile
                val allowedFiles = activity.filesDir.canonicalPath
                val allowedCache = activity.cacheDir.canonicalPath
                if (!srcFile.path.startsWith(allowedFiles) && !srcFile.path.startsWith(allowedCache)) {
                    failJs(callId, "Refused to share file outside app private storage")
                    return@execute
                }
                if (!srcFile.isFile || srcFile.length() <= 0) {
                    failJs(callId, "Share source file missing or empty: ${srcFile.name}")
                    return@execute
                }

                val safeDisplay = sanitizeFileName(
                    if (displayName.isBlank()) srcFile.name else displayName
                )
                val safeMime = if (mimeType.isBlank()) "image/jpeg" else mimeType.trim()
                val shareDir = File(activity.cacheDir, "shared-exports")
                if (!shareDir.exists()) shareDir.mkdirs()
                val shareFile = File(shareDir, safeDisplay)

                if (srcFile.canonicalPath != shareFile.canonicalPath) {
                    val tmpFile = File(shareDir, "$safeDisplay.tmp")
                    FileInputStream(srcFile).use { input ->
                        FileOutputStream(tmpFile).use { output ->
                            val buf = ByteArray(256 * 1024)
                            while (true) {
                                val n = input.read(buf)
                                if (n <= 0) break
                                output.write(buf, 0, n)
                            }
                            output.flush()
                        }
                    }
                    if (shareFile.exists()) shareFile.delete()
                    if (!tmpFile.renameTo(shareFile)) {
                        tmpFile.copyTo(shareFile, overwrite = true)
                        tmpFile.delete()
                    }
                }

                val authority = "${activity.packageName}.fileprovider"
                val contentUri = FileProvider.getUriForFile(activity, authority, shareFile)

                activity.runOnUiThread {
                    try {
                        val sendIntent = Intent(Intent.ACTION_SEND).apply {
                            type = safeMime
                            putExtra(Intent.EXTRA_STREAM, contentUri)
                            putExtra(Intent.EXTRA_TITLE, safeDisplay)
                            clipData = ClipData.newRawUri(safeDisplay, contentUri)
                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        }
                        val chooser = Intent.createChooser(sendIntent, "Share Photo").apply {
                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        }
                        activity.startActivity(chooser)
                        resolveJs(
                            callId,
                            true,
                            JSONObject()
                                .put("ok", true)
                                .put("contentUri", contentUri.toString())
                                .put("displayName", safeDisplay)
                        )
                    } catch (uiErr: Exception) {
                        Log.e(TAG, "Failed to launch Android Sharesheet", uiErr)
                        failJs(callId, "Failed to open Android Share sheet: ${uiErr.message}")
                    }
                }
            } catch (e: Exception) {
                Log.e(TAG, "shareFileToSheet failed", e)
                failJs(callId, "Failed to prepare file for sharing: ${e.message}")
            }
        }
    }

    /**
     * Moves confirmed photos to Android's native 30-day recoverable Trash using
     * `MediaStore.createTrashRequest()` on Android 11+ (API 30+), then removes their
     * staged cache copies cleanly.
     */
    @JavascriptInterface
    fun requestTrashPhotos(callId: String, stagedPathsJson: String) {
        ioExecutor.execute {
            try {
                val arr = JSONArray(stagedPathsJson)
                val requestedPaths = mutableListOf<String>()
                for (i in 0 until arr.length()) {
                    val p = arr.optString(i, "").trim()
                    if (p.isNotEmpty()) requestedPaths.add(p)
                }

                val mediaMap = loadMediaMap()
                val mediaStoreUris = mutableListOf<Uri>()
                val seenMediaUris = HashSet<String>()
                val mediaStorePaths = mutableListOf<String>()
                val privateOnlyPaths = mutableListOf<String>()
                val missingPaths = mutableListOf<String>()

                for (path in requestedPaths) {
                    val mappedUriStr = mediaMap[path]
                    val file = File(path)
                    if (mappedUriStr != null && mappedUriStr.startsWith("content://media/")) {
                        if (seenMediaUris.add(mappedUriStr)) {
                            mediaStoreUris.add(Uri.parse(mappedUriStr))
                        }
                        mediaStorePaths.add(path)
                    } else if (file.exists()) {
                        val resolvedMediaUri = resolveMediaStoreUriForFile(file)
                        if (resolvedMediaUri != null) {
                            val uriStr = resolvedMediaUri.toString()
                            if (seenMediaUris.add(uriStr)) {
                                mediaStoreUris.add(resolvedMediaUri)
                            }
                            mediaStorePaths.add(path)
                        } else {
                            privateOnlyPaths.add(path)
                        }
                    } else {
                        missingPaths.add(path)
                    }
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && mediaStoreUris.isNotEmpty()) {
                    val pendingIntent = MediaStore.createTrashRequest(
                        activity.contentResolver,
                        mediaStoreUris,
                        true
                    )
                    val ctx = PendingTrashRequest(
                        callId = callId,
                        mediaStorePaths = mediaStorePaths,
                        privateOnlyPaths = privateOnlyPaths,
                        missingPaths = missingPaths,
                    )
                    val prev = pendingTrashContext.getAndSet(ctx)
                    if (prev != null) failJs(prev.callId, "Superseded by newer trash request")

                    activity.runOnUiThread {
                        try {
                            val req = IntentSenderRequest.Builder(pendingIntent.intentSender).build()
                            trashSenderLauncher.launch(req)
                        } catch (e: Exception) {
                            pendingTrashContext.set(null)
                            failJs(callId, "Failed to launch Android Trash confirmation: ${e.message}")
                        }
                    }
                    return@execute
                }

                // No MediaStore URIs (or API < 30): remove private staged copies directly
                finalizeTrashedPaths(
                    callId = callId,
                    trashed = privateOnlyPaths,
                    failed = mediaStorePaths + missingPaths,
                    cancelled = false,
                )
            } catch (e: Exception) {
                Log.e(TAG, "requestTrashPhotos failed", e)
                failJs(callId, "Android Trash request failed: ${e.message}")
            }
        }
    }

    fun onTrashSenderResult(resultCode: Int) {
        val ctx = pendingTrashContext.getAndSet(null) ?: return
        ioExecutor.execute {
            if (resultCode == Activity.RESULT_OK) {
                finalizeTrashedPaths(
                    callId = ctx.callId,
                    trashed = ctx.mediaStorePaths + ctx.privateOnlyPaths,
                    failed = ctx.missingPaths,
                    cancelled = false,
                )
            } else {
                resolveJs(
                    ctx.callId,
                    true,
                    JSONObject()
                        .put("ok", true)
                        .put("cancelled", true)
                        .put("trashedPaths", JSONArray())
                        .put("failedPaths", JSONArray())
                )
            }
        }
    }

    private fun finalizeTrashedPaths(
        callId: String,
        trashed: List<String>,
        failed: List<String>,
        cancelled: Boolean,
    ) {
        val mediaMap = loadMediaMap()
        val importsRootFile = getImportsDir().canonicalFile
        val importsRoot = importsRootFile.path
        val trashedArr = JSONArray()
        for (path in trashed) {
            try {
                val f = File(path).canonicalFile
                if (f.path.startsWith(importsRoot) && f.isFile) {
                    f.delete()
                    val parent = f.parentFile
                    if (parent != null && parent.canonicalPath != importsRoot && parent.listFiles()?.isEmpty() == true) {
                        parent.delete()
                    }
                }
            } catch (_: Exception) {
            }
            mediaMap.remove(path)
            trashedArr.put(path)
        }
        saveMediaMap(mediaMap)

        val failedArr = JSONArray()
        for (p in failed) failedArr.put(p)
        resolveJs(
            callId,
            true,
            JSONObject()
                .put("ok", true)
                .put("cancelled", cancelled)
                .put("trashedPaths", trashedArr)
                .put("failedPaths", failedArr)
        )
    }

    private fun resolveMediaStoreUriForFile(file: File): Uri? {
        val fileSize = file.length()
        if (fileSize <= 0L) return null
        val candidateNames = mutableListOf(file.name)
        val legacyPrefixMatch = Regex("^[0-9a-f]{12}_(.+)$").matchEntire(file.name)
        if (legacyPrefixMatch != null) {
            candidateNames.add(legacyPrefixMatch.groupValues[1])
        }
        val collections = listOf(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            MediaStore.Files.getContentUri("external"),
        )
        val projection = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            arrayOf(MediaStore.MediaColumns._ID, MediaStore.MediaColumns.RELATIVE_PATH)
        } else {
            arrayOf(MediaStore.MediaColumns._ID)
        }
        val selection =
            "${MediaStore.MediaColumns.DISPLAY_NAME} = ? AND ${MediaStore.MediaColumns.SIZE} = ?"

        for (displayName in candidateNames) {
            val selectionArgs = arrayOf(displayName, fileSize.toString())
            for (collectionUri in collections) {
                try {
                    activity.contentResolver.query(
                        collectionUri,
                        projection,
                        selection,
                        selectionArgs,
                        "${MediaStore.MediaColumns.DATE_MODIFIED} DESC"
                    )?.use { cursor ->
                        val idCol = cursor.getColumnIndex(MediaStore.MediaColumns._ID)
                        val relCol = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            cursor.getColumnIndex(MediaStore.MediaColumns.RELATIVE_PATH)
                        } else {
                            -1
                        }
                        while (cursor.moveToNext()) {
                            if (idCol < 0) continue
                            val relPath = if (relCol >= 0) (cursor.getString(relCol) ?: "") else ""
                            val relLower = relPath.lowercase()
                            // Never match DarkKnight's own exported output folder when trashing an original
                            if (relLower.contains("pictures/darkknight") || relLower.contains("darkknight/")) {
                                continue
                            }
                            val id = cursor.getLong(idCol)
                            return ContentUris.withAppendedId(collectionUri, id)
                        }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "MediaStore lookup failed for $displayName: ${e.message}")
                }
            }
        }
        return null
    }

    private fun copyUriToFile(uri: Uri, destFile: File): Boolean {
        return try {
            val tmp = File(destFile.parentFile, "${destFile.name}.tmp")
            activity.contentResolver.openInputStream(uri)?.use { input ->
                FileOutputStream(tmp).use { output ->
                    val buf = ByteArray(256 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        output.write(buf, 0, n)
                    }
                    output.flush()
                }
            } ?: return false
            if (destFile.exists()) destFile.delete()
            tmp.renameTo(destFile)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to copy $uri -> ${destFile.name}: ${e.message}")
            false
        }
    }

    private fun queryDisplayName(uri: Uri): String? {
        return try {
            activity.contentResolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME),
                null,
                null,
                null
            )?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        } catch (_: Exception) {
            null
        }
    }

    @Synchronized
    private fun loadMediaMap(): MutableMap<String, String> {
        val file = File(activity.filesDir, MEDIA_MAP_FILE)
        val map = HashMap<String, String>()
        if (!file.isFile) return map
        return try {
            val obj = JSONObject(file.readText())
            val keys = obj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                map[k] = obj.optString(k, "")
            }
            map
        } catch (_: Exception) {
            map
        }
    }

    @Synchronized
    private fun saveMediaMap(map: Map<String, String>) {
        try {
            val obj = JSONObject()
            for ((k, v) in map) obj.put(k, v)
            val file = File(activity.filesDir, MEDIA_MAP_FILE)
            val tmp = File(activity.filesDir, "$MEDIA_MAP_FILE.tmp")
            tmp.writeText(obj.toString())
            if (file.exists()) file.delete()
            tmp.renameTo(file)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to save media map: ${e.message}")
        }
    }

    private fun sanitizeFileName(raw: String): String {
        val cleaned = raw
            .replace(Regex("[/\\\\:*?\"<>|\\r\\n\\t]"), "_")
            .trim()
        return cleaned.ifBlank { "photo_${System.currentTimeMillis()}.jpg" }
    }

    private fun shortHash(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray())
        return digest.take(6).joinToString("") { "%02x".format(it) }
    }
}
