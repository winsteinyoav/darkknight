package com.darkknight.app

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.URL
import java.net.URLEncoder
import java.net.UnknownHostException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.HttpsURLConnection

/**
 * Hardware-backed AndroidKeyStore AES-256-GCM OAuth vault + VPN-proof Chrome Custom Tabs
 * PKCE S256 loopback OAuth bridge for DarkKnight (`window.DarkKnightAuth`).
 *
 * Security invariants:
 * - `refreshToken` and `clientSecret` NEVER leave Kotlin (never returned to WebView JS,
 *   never written to localStorage or SQLite, never logged).
 * - Encrypted vault file is stored inside `noBackupFilesDir` so Android Auto Backup never
 *   migrates ciphertext onto a different device keystore (avoiding AEADBadTagException).
 * - Binary envelope format: `[version=1 (1B)][iv (12B)][ciphertext + 16B GCM auth tag]`.
 */
class AndroidAuthVault(
    private val activity: MainActivity,
) {
    companion object {
        private const val TAG = "DarkKnightAuth"
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "darkknight_google_oauth_v1"
        private const val CIPHER_TRANSFORMATION = "AES/GCM/NoPadding"
        private const val VAULT_FILENAME = "dk_oauth_vault.bin"
        private const val VAULT_VERSION: Byte = 1
        private const val GCM_IV_LEN = 12
        private const val GCM_TAG_BITS = 128
        private const val GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth"
        private const val GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
        private const val LOOPBACK_TIMEOUT_MS = 180_000
        private const val ACCESS_TOKEN_FRESH_MARGIN_MS = 120_000L
        private const val HTTP_CONNECT_TIMEOUT_MS = 20_000
        private const val HTTP_READ_TIMEOUT_MS = 25_000
        private const val DEFAULT_SCOPE = "https://www.googleapis.com/auth/drive"
    }

    private data class VaultData(
        val clientId: String = "",
        val clientSecret: String = "",
        val refreshToken: String = "",
        val accessToken: String = "",
        val expiresAtMs: Long = 0L,
        val scopes: String = "",
    )

    private data class PendingOAuthFlow(
        val reqId: String,
        val state: String,
        val codeVerifier: String,
        val redirectUri: String,
        val scopes: String,
        val clientId: String,
        val clientSecret: String,
        val completed: AtomicBoolean = AtomicBoolean(false),
    )

    private val vaultLock = Any()
    private val refreshLock = Any()
    private val ioExecutor = Executors.newCachedThreadPool()
    private val secureRandom = SecureRandom()

    @Volatile
    private var webViewRef: WebView? = null

    private val activeServerSocket = AtomicReference<ServerSocket?>(null)
    private val pendingFlowRef = AtomicReference<PendingOAuthFlow?>(null)
    private val foregroundResumedLatch = AtomicReference<CountDownLatch?>(null)

    @Volatile
    private var isActivityForeground: Boolean = true

    fun attachWebView(webView: WebView) {
        webViewRef = webView
    }

    fun onActivityResumed() {
        isActivityForeground = true
        foregroundResumedLatch.getAndSet(null)?.countDown()
    }

    fun onActivityPaused() {
        isActivityForeground = false
    }

    fun destroy() {
        closeActiveLoopbackServer()
        pendingFlowRef.set(null)
        foregroundResumedLatch.getAndSet(null)?.countDown()
    }

    /**
     * Handles redirect intents forwarded from `MainActivity.onNewIntent`.
     * - `darkknight://oauth-done`: brings MainActivity cleanly back to foreground after
     *   the local loopback 302 redirect closes the Chrome Custom Tab.
     * - `com.darkknight.app:/oauth2redirect?code=...&state=...`: optional fallback if an
     *   Android-type OAuth client ID is ever used.
     */
    fun onOAuthRedirectIntent(uri: Uri?) {
        if (uri == null) return
        val scheme = uri.scheme?.lowercase() ?: return
        if (scheme == "darkknight" && uri.host.equals("oauth-done", ignoreCase = true)) {
            Log.d(TAG, "OAuth Custom Tab returned to DarkKnight cleanly")
            isActivityForeground = true
            foregroundResumedLatch.getAndSet(null)?.countDown()
            return
        }
        if (scheme == "com.darkknight.app") {
            val flow = pendingFlowRef.get() ?: return
            val oauthError = uri.getQueryParameter("error")
            val oauthErrorDesc = uri.getQueryParameter("error_description")
            val code = uri.getQueryParameter("code")
            val returnedState = uri.getQueryParameter("state")
            if (oauthError == null && code.isNullOrBlank()) return
            if (!flow.completed.compareAndSet(false, true)) return
            pendingFlowRef.compareAndSet(flow, null)
            closeActiveLoopbackServer()
            ioExecutor.execute {
                completeAuthorizationCodeExchange(
                    flow = flow,
                    code = code,
                    returnedState = returnedState,
                    oauthError = oauthError,
                    oauthErrorDesc = oauthErrorDesc,
                )
            }
        }
    }

    // -------------------------------------------------------------------------
    // Exposed @JavascriptInterface API (`window.DarkKnightAuth`)
    // -------------------------------------------------------------------------

    @JavascriptInterface
    fun getAuthStatus(): String {
        val data = readVaultSafe()
        val now = System.currentTimeMillis()
        val connected = data.refreshToken.isNotBlank() ||
            (data.accessToken.isNotBlank() && data.expiresAtMs > now + 30_000L)
        return JSONObject()
            .put("hasClientConfig", data.clientId.isNotBlank())
            .put("isBundledConfig", BundledOAuthConfig.IS_BUNDLED && data.clientId == BundledOAuthConfig.CLIENT_ID)
            .put("clientId", data.clientId)
            .put("connected", connected)
            .put("scopes", data.scopes)
            .put("tokenStorage", "android-keystore-aes256gcm")
            .put("expiresAtMs", data.expiresAtMs)
            .toString()
    }

    @JavascriptInterface
    fun saveClientConfig(clientId: String, clientSecret: String): String {
        val cleanId = clientId.trim()
        val cleanSecret = clientSecret.trim()
        if (cleanId.isBlank()) {
            return JSONObject()
                .put("ok", false)
                .put("clientId", "")
                .put("hasClientSecret", false)
                .put("error", "OAuth Client ID cannot be empty")
                .toString()
        }
        return try {
            synchronized(vaultLock) {
                val existing = readVaultLocked()
                val sameClient = existing.clientId == cleanId
                val updated = if (sameClient) {
                    existing.copy(clientId = cleanId, clientSecret = cleanSecret)
                } else {
                    VaultData(clientId = cleanId, clientSecret = cleanSecret)
                }
                writeVaultLocked(updated)
            }
            JSONObject()
                .put("ok", true)
                .put("clientId", cleanId)
                .put("hasClientSecret", cleanSecret.isNotBlank())
                .toString()
        } catch (e: Exception) {
            Log.e(TAG, "saveClientConfig failed: ${e.message}")
            JSONObject()
                .put("ok", false)
                .put("clientId", "")
                .put("hasClientSecret", false)
                .put("error", "Failed to save OAuth configuration securely: ${e.message}")
                .toString()
        }
    }

    @JavascriptInterface
    fun importClientSecretJson(jsonStr: String): String {
        return try {
            val trimmed = jsonStr.trim()
            if (trimmed.isBlank()) {
                return JSONObject()
                    .put("ok", false)
                    .put("error", "Empty JSON input")
                    .toString()
            }
            val root = JSONObject(trimmed)
            val (node, clientType) = when {
                root.has("installed") && root.optJSONObject("installed") != null ->
                    root.getJSONObject("installed") to "installed"
                root.has("web") && root.optJSONObject("web") != null ->
                    root.getJSONObject("web") to "web"
                else -> root to "direct"
            }
            val clientId = node.optString("client_id", "").trim()
            val clientSecret = node.optString("client_secret", "").trim()
            if (clientId.isBlank()) {
                return JSONObject()
                    .put("ok", false)
                    .put("error", "Missing client_id in Google OAuth JSON")
                    .toString()
            }
            synchronized(vaultLock) {
                val existing = readVaultLocked()
                val sameClient = existing.clientId == clientId
                val updated = if (sameClient) {
                    existing.copy(clientId = clientId, clientSecret = clientSecret)
                } else {
                    VaultData(clientId = clientId, clientSecret = clientSecret)
                }
                writeVaultLocked(updated)
            }
            JSONObject()
                .put("ok", true)
                .put("clientId", clientId)
                .put("hasClientSecret", clientSecret.isNotBlank())
                .put("clientType", clientType)
                .toString()
        } catch (e: Exception) {
            Log.w(TAG, "importClientSecretJson failed: ${e.message}")
            JSONObject()
                .put("ok", false)
                .put("error", "Invalid Google client_secret JSON: ${e.message}")
                .toString()
        }
    }

    @JavascriptInterface
    fun startOAuthFlow(reqId: String, scopesCsv: String) {
        ioExecutor.execute {
            try {
                val vault = readVaultSafe()
                if (vault.clientId.isBlank()) {
                    dispatchAuthCallback(
                        reqId,
                        JSONObject()
                            .put("ok", false)
                            .put("error", "Google OAuth Client ID is not configured"),
                    )
                    return@execute
                }

                // Close any stale loopback server before opening a fresh flow
                closeActiveLoopbackServer()
                pendingFlowRef.getAndSet(null)?.let { prev ->
                    if (prev.completed.compareAndSet(false, true)) {
                        dispatchAuthCallback(
                            prev.reqId,
                            JSONObject()
                                .put("ok", false)
                                .put("error", "OAuth sign-in superseded by a newer request"),
                        )
                    }
                }

                val codeVerifier = generateUrlSafeToken(48) // 64 URL-safe chars
                val codeChallenge = sha256Base64Url(codeVerifier)
                val state = generateUrlSafeToken(24) // 32 URL-safe chars
                val normalizedScopes = normalizeScopes(scopesCsv)

                val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).apply {
                    soTimeout = LOOPBACK_TIMEOUT_MS
                }
                activeServerSocket.set(server)
                val localPort = server.localPort
                val redirectUri = "http://127.0.0.1:$localPort/callback"

                val flow = PendingOAuthFlow(
                    reqId = reqId,
                    state = state,
                    codeVerifier = codeVerifier,
                    redirectUri = redirectUri,
                    scopes = normalizedScopes,
                    clientId = vault.clientId,
                    clientSecret = vault.clientSecret,
                )
                pendingFlowRef.set(flow)

                val authUrl = buildGoogleAuthUrl(
                    clientId = vault.clientId,
                    redirectUri = redirectUri,
                    scopes = normalizedScopes,
                    state = state,
                    codeChallenge = codeChallenge,
                )

                val launched = launchCustomTabOrBrowser(authUrl)
                if (!launched) {
                    if (flow.completed.compareAndSet(false, true)) {
                        pendingFlowRef.compareAndSet(flow, null)
                        closeServerQuietly(server)
                        dispatchAuthCallback(
                            reqId,
                            JSONObject()
                                .put("ok", false)
                                .put("error", "No browser available to open Google Sign-In"),
                        )
                    }
                    return@execute
                }

                // Wait for Google's loopback redirect while ignoring /favicon.ico or empty preconnects
                val deadlineMs = System.currentTimeMillis() + LOOPBACK_TIMEOUT_MS.toLong()
                try {
                    while (!flow.completed.get()) {
                        val remainingMs = (deadlineMs - System.currentTimeMillis()).toInt()
                        if (remainingMs <= 0) {
                            throw SocketTimeoutException("OAuth sign-in timed out")
                        }
                        server.soTimeout = remainingMs
                        val clientSocket = server.accept()
                        clientSocket.soTimeout = 5_000
                        var callbackUri: Uri? = null
                        try {
                            val reader = BufferedReader(
                                InputStreamReader(clientSocket.getInputStream(), Charsets.UTF_8)
                            )
                            val requestLine = reader.readLine() ?: ""
                            // Consume headers so Chrome reads our response cleanly without TCP RST
                            while (true) {
                                val headerLine = reader.readLine() ?: break
                                if (headerLine.isEmpty()) break
                            }

                            val parts = requestLine.split(" ")
                            val target = if (parts.size >= 2) parts[1] else "/"

                            if (target.startsWith("/callback")) {
                                callbackUri = Uri.parse("http://127.0.0.1$target")
                                // Arm foreground latch before sending 302 so token exchange waits until
                                // MainActivity is back in foreground and Android netd allows DNS lookup.
                                if (!isActivityForeground) {
                                    foregroundResumedLatch.set(CountDownLatch(1))
                                }
                                val response =
                                    "HTTP/1.1 302 Found\r\n" +
                                    "Location: darkknight://oauth-done\r\n" +
                                    "Content-Length: 0\r\n" +
                                    "Connection: close\r\n\r\n"
                                clientSocket.getOutputStream().write(response.toByteArray(Charsets.US_ASCII))
                                clientSocket.getOutputStream().flush()
                            } else {
                                val notFound =
                                    "HTTP/1.1 404 Not Found\r\n" +
                                    "Content-Length: 0\r\n" +
                                    "Connection: close\r\n\r\n"
                                clientSocket.getOutputStream().write(notFound.toByteArray(Charsets.US_ASCII))
                                clientSocket.getOutputStream().flush()
                            }
                        } catch (_: Exception) {
                            // Ignore stray preconnect/reset sockets and keep waiting for /callback
                        } finally {
                            try {
                                clientSocket.close()
                            } catch (_: Exception) {
                            }
                        }

                        if (callbackUri != null) {
                            if (flow.completed.compareAndSet(false, true)) {
                                pendingFlowRef.compareAndSet(flow, null)
                                closeServerQuietly(server)
                                completeAuthorizationCodeExchange(
                                    flow = flow,
                                    code = callbackUri.getQueryParameter("code"),
                                    returnedState = callbackUri.getQueryParameter("state"),
                                    oauthError = callbackUri.getQueryParameter("error"),
                                    oauthErrorDesc = callbackUri.getQueryParameter("error_description"),
                                )
                            }
                            break
                        }
                    }
                } catch (_: SocketTimeoutException) {
                    if (flow.completed.compareAndSet(false, true)) {
                        pendingFlowRef.compareAndSet(flow, null)
                        dispatchAuthCallback(
                            reqId,
                            JSONObject()
                                .put("ok", false)
                                .put("error", "Google Sign-In timed out after 3 minutes"),
                        )
                    }
                } catch (e: Exception) {
                    if (flow.completed.compareAndSet(false, true)) {
                        pendingFlowRef.compareAndSet(flow, null)
                        dispatchAuthCallback(
                            reqId,
                            JSONObject()
                                .put("ok", false)
                                .put("error", "Google Sign-In cancelled or interrupted: ${e.message}"),
                        )
                    }
                } finally {
                    closeServerQuietly(server)
                    activeServerSocket.compareAndSet(server, null)
                }
            } catch (e: Exception) {
                Log.e(TAG, "startOAuthFlow failed: ${e.message}")
                dispatchAuthCallback(
                    reqId,
                    JSONObject()
                        .put("ok", false)
                        .put("error", "Failed to start Google Sign-In: ${e.message}"),
                )
            }
        }
    }

    @JavascriptInterface
    fun getFreshAccessToken(reqId: String, forceRefresh: Boolean) {
        ioExecutor.execute {
            try {
                val now = System.currentTimeMillis()
                val initial = readVaultSafe()
                if (!forceRefresh &&
                    initial.accessToken.isNotBlank() &&
                    initial.expiresAtMs > now + ACCESS_TOKEN_FRESH_MARGIN_MS
                ) {
                    val remainingSec = ((initial.expiresAtMs - now) / 1000L).coerceAtLeast(1L)
                    dispatchAuthCallback(
                        reqId,
                        JSONObject()
                            .put("ok", true)
                            .put("accessToken", initial.accessToken)
                            .put("expiresInSec", remainingSec),
                    )
                    return@execute
                }

                synchronized(refreshLock) {
                    val current = readVaultSafe()
                    val refreshedNow = System.currentTimeMillis()
                    if (!forceRefresh &&
                        current.accessToken.isNotBlank() &&
                        current.expiresAtMs > refreshedNow + ACCESS_TOKEN_FRESH_MARGIN_MS
                    ) {
                        val remainingSec = ((current.expiresAtMs - refreshedNow) / 1000L).coerceAtLeast(1L)
                        dispatchAuthCallback(
                            reqId,
                            JSONObject()
                                .put("ok", true)
                                .put("accessToken", current.accessToken)
                                .put("expiresInSec", remainingSec),
                        )
                        return@execute
                    }

                    if (current.clientId.isBlank() || current.refreshToken.isBlank()) {
                        dispatchAuthCallback(
                            reqId,
                            JSONObject()
                                .put("ok", false)
                                .put("needsReauth", true)
                                .put("error", "Not signed in to Google. Please sign in again."),
                        )
                        return@execute
                    }

                    val params = linkedMapOf(
                        "grant_type" to "refresh_token",
                        "refresh_token" to current.refreshToken,
                        "client_id" to current.clientId,
                    )
                    if (current.clientSecret.isNotBlank()) {
                        params["client_secret"] = current.clientSecret
                    }

                    // Wait briefly for DarkKnight to return to foreground after Chrome Custom Tab closes
            // so Android 12-17 background UID network/DNS restrictions are lifted before token exchange.
            val fgLatch = foregroundResumedLatch.get()
            if (fgLatch != null) {
                try {
                    fgLatch.await(2_500, TimeUnit.MILLISECONDS)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
                foregroundResumedLatch.compareAndSet(fgLatch, null)
                try {
                    Thread.sleep(250)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            }

            val (httpCode, body) = postForm(GOOGLE_TOKEN_ENDPOINT, params)
                    val json = try {
                        JSONObject(body)
                    } catch (_: Exception) {
                        JSONObject()
                    }

                    if (httpCode in 200..299) {
                        val newAccessToken = json.optString("access_token", "").trim()
                        if (newAccessToken.isBlank()) {
                            dispatchAuthCallback(
                                reqId,
                                JSONObject()
                                    .put("ok", false)
                                    .put("error", "Google token refresh returned no access_token"),
                            )
                            return@execute
                        }
                        val expiresInSec = json.optLong("expires_in", 3600L).coerceAtLeast(60L)
                        val rotatedRefresh = json.optString("refresh_token", "").trim()
                        val updatedScope = json.optString("scope", "").trim()
                        val newExpiresAtMs = System.currentTimeMillis() + expiresInSec * 1000L

                        synchronized(vaultLock) {
                            val latest = readVaultLocked()
                            writeVaultLocked(
                                latest.copy(
                                    accessToken = newAccessToken,
                                    refreshToken = if (rotatedRefresh.isNotBlank()) rotatedRefresh else latest.refreshToken,
                                    expiresAtMs = newExpiresAtMs,
                                    scopes = if (updatedScope.isNotBlank()) updatedScope else latest.scopes,
                                )
                            )
                        }

                        dispatchAuthCallback(
                            reqId,
                            JSONObject()
                                .put("ok", true)
                                .put("accessToken", newAccessToken)
                                .put("expiresInSec", expiresInSec),
                        )
                    } else {
                        val errCode = json.optString("error", "")
                        val errDesc = json.optString("error_description", "").ifBlank { errCode }
                        val isInvalidGrant = errCode == "invalid_grant"
                        if (isInvalidGrant) {
                            // Token was revoked by user or expired — clear tokens but preserve clientId/clientSecret
                            synchronized(vaultLock) {
                                val latest = readVaultLocked()
                                writeVaultLocked(
                                    latest.copy(
                                        accessToken = "",
                                        refreshToken = "",
                                        expiresAtMs = 0L,
                                    )
                                )
                            }
                        }
                        dispatchAuthCallback(
                            reqId,
                            JSONObject()
                                .put("ok", false)
                                .put("needsReauth", isInvalidGrant)
                                .put(
                                    "error",
                                    if (errDesc.isNotBlank()) {
                                        "Google token refresh failed ($httpCode): $errDesc"
                                    } else {
                                        "Google token refresh failed (HTTP $httpCode)"
                                    }
                                ),
                        )
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "getFreshAccessToken failed: ${e.message}")
                dispatchAuthCallback(
                    reqId,
                    JSONObject()
                        .put("ok", false)
                        .put("error", "Token refresh error: ${e.message}"),
                )
            }
        }
    }

    @JavascriptInterface
    fun signOut(): String {
        return try {
            synchronized(vaultLock) {
                val existing = readVaultLocked()
                if (existing.clientId.isNotBlank() || existing.clientSecret.isNotBlank()) {
                    writeVaultLocked(
                        existing.copy(
                            refreshToken = "",
                            accessToken = "",
                            expiresAtMs = 0L,
                            scopes = "",
                        )
                    )
                } else {
                    deleteVaultFilesLocked()
                }
            }
            JSONObject().put("ok", true).toString()
        } catch (e: Exception) {
            Log.w(TAG, "signOut failed: ${e.message}")
            JSONObject().put("ok", false).put("error", e.message ?: "Sign-out failed").toString()
        }
    }

    @JavascriptInterface
    fun clearAll(): String {
        return try {
            closeActiveLoopbackServer()
            synchronized(vaultLock) {
                deleteVaultFilesLocked()
            }
            JSONObject().put("ok", true).toString()
        } catch (e: Exception) {
            Log.w(TAG, "clearAll failed: ${e.message}")
            JSONObject().put("ok", false).put("error", e.message ?: "Failed to clear vault").toString()
        }
    }

    @JavascriptInterface
    fun testVaultRoundTrip(): String {
        return try {
            val probe = "dk_vault_probe_${System.currentTimeMillis()}_${generateUrlSafeToken(12)}"
            val plaintext = probe.toByteArray(Charsets.UTF_8)
            val encrypted = encryptBytes(plaintext)
            val decrypted = decryptBytes(encrypted)
            val match = plaintext.contentEquals(decrypted)
            if (!match) {
                return JSONObject()
                    .put("ok", false)
                    .put("error", "Decrypted payload mismatch")
                    .toString()
            }
            JSONObject()
                .put("ok", true)
                .put("cipher", CIPHER_TRANSFORMATION)
                .put("backing", KEYSTORE_PROVIDER)
                .toString()
        } catch (e: Exception) {
            Log.w(TAG, "testVaultRoundTrip failed: ${e.message}")
            JSONObject()
                .put("ok", false)
                .put("error", "Keystore self-test failed: ${e.message}")
                .toString()
        }
    }

    // -------------------------------------------------------------------------
    // OAuth Token Exchange & Custom Tabs Launch
    // -------------------------------------------------------------------------

    private fun completeAuthorizationCodeExchange(
        flow: PendingOAuthFlow,
        code: String?,
        returnedState: String?,
        oauthError: String?,
        oauthErrorDesc: String?,
    ) {
        try {
            if (!oauthError.isNullOrBlank()) {
                val msg = if (!oauthErrorDesc.isNullOrBlank()) "$oauthError: $oauthErrorDesc" else oauthError
                dispatchAuthCallback(
                    flow.reqId,
                    JSONObject().put("ok", false).put("error", "Google Sign-In declined ($msg)"),
                )
                return
            }
            if (returnedState != flow.state) {
                dispatchAuthCallback(
                    flow.reqId,
                    JSONObject().put("ok", false).put("error", "OAuth state mismatch (CSRF check failed)"),
                )
                return
            }
            if (code.isNullOrBlank()) {
                dispatchAuthCallback(
                    flow.reqId,
                    JSONObject().put("ok", false).put("error", "Google OAuth callback missing authorization code"),
                )
                return
            }

            val params = linkedMapOf(
                "grant_type" to "authorization_code",
                "code" to code,
                "code_verifier" to flow.codeVerifier,
                "redirect_uri" to flow.redirectUri,
                "client_id" to flow.clientId,
            )
            if (flow.clientSecret.isNotBlank()) {
                params["client_secret"] = flow.clientSecret
            }

            // Wait briefly for DarkKnight to return to foreground after Chrome Custom Tab closes
            // so Android 12-17 background UID network/DNS restrictions are lifted before token exchange.
            val fgLatch = foregroundResumedLatch.get()
            if (fgLatch != null) {
                try {
                    fgLatch.await(2_500, TimeUnit.MILLISECONDS)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
                foregroundResumedLatch.compareAndSet(fgLatch, null)
                try {
                    Thread.sleep(250)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            }

            val (httpCode, body) = postForm(GOOGLE_TOKEN_ENDPOINT, params)
            val json = try {
                JSONObject(body)
            } catch (_: Exception) {
                JSONObject()
            }

            if (httpCode !in 200..299) {
                val err = json.optString("error_description", "").ifBlank {
                    json.optString("error", "HTTP $httpCode")
                }
                dispatchAuthCallback(
                    flow.reqId,
                    JSONObject()
                        .put("ok", false)
                        .put("error", "Google token exchange failed: $err"),
                )
                return
            }

            val accessToken = json.optString("access_token", "").trim()
            val refreshToken = json.optString("refresh_token", "").trim()
            val expiresInSec = json.optLong("expires_in", 3600L).coerceAtLeast(60L)
            val grantedScopes = json.optString("scope", "").trim().ifBlank { flow.scopes }
            if (accessToken.isBlank()) {
                dispatchAuthCallback(
                    flow.reqId,
                    JSONObject()
                        .put("ok", false)
                        .put("error", "Google token exchange returned no access_token"),
                )
                return
            }

            val expiresAtMs = System.currentTimeMillis() + expiresInSec * 1000L
            synchronized(vaultLock) {
                val existing = readVaultLocked()
                val preservedRefresh = when {
                    refreshToken.isNotBlank() -> refreshToken
                    existing.clientId == flow.clientId -> existing.refreshToken
                    else -> ""
                }
                writeVaultLocked(
                    VaultData(
                        clientId = flow.clientId,
                        clientSecret = flow.clientSecret,
                        refreshToken = preservedRefresh,
                        accessToken = accessToken,
                        expiresAtMs = expiresAtMs,
                        scopes = grantedScopes,
                    )
                )
            }

            dispatchAuthCallback(
                flow.reqId,
                JSONObject()
                    .put("ok", true)
                    .put("connected", true)
                    .put("clientId", flow.clientId)
                    .put("scopes", grantedScopes)
                    .put("expiresAtMs", expiresAtMs),
            )
        } catch (e: Exception) {
            Log.e(TAG, "OAuth token exchange failed: ${e.message}")
            dispatchAuthCallback(
                flow.reqId,
                JSONObject()
                    .put("ok", false)
                    .put("error", "Google token exchange error: ${e.message}"),
            )
        }
    }

    private fun launchCustomTabOrBrowser(authUrl: String): Boolean {
        val uri = Uri.parse(authUrl)
        val launched = AtomicBoolean(false)
        val latch = java.util.concurrent.CountDownLatch(1)
        activity.runOnUiThread {
            try {
                val customTabPkg = resolveCustomTabsPackage()
                val customTabIntent = Intent(Intent.ACTION_VIEW, uri).apply {
                    val extras = Bundle()
                    extras.putBinder("android.support.customtabs.extra.SESSION", null)
                    putExtras(extras)
                    putExtra("android.support.customtabs.extra.TOOLBAR_COLOR", 0xFF0A0B0E.toInt())
                    putExtra("android.support.customtabs.extra.TITLE_VISIBILITY", 1)
                    putExtra("androidx.browser.customtabs.extra.COLOR_SCHEME", 2)
                    if (customTabPkg != null) {
                        setPackage(customTabPkg)
                    }
                }
                try {
                    activity.startActivity(customTabIntent)
                    launched.set(true)
                } catch (_: Exception) {
                    val fallbackIntent = Intent(Intent.ACTION_VIEW, uri)
                    activity.startActivity(fallbackIntent)
                    launched.set(true)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Failed to launch browser for OAuth: ${e.message}")
                launched.set(false)
            } finally {
                latch.countDown()
            }
        }
        try {
            latch.await()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        return launched.get()
    }

    private fun resolveCustomTabsPackage(): String? {
        return try {
            val serviceIntent = Intent("android.support.customtabs.action.CustomTabsService")
            val resolved = activity.packageManager.queryIntentServices(serviceIntent, 0)
            val packages = resolved.mapNotNull { it.serviceInfo?.packageName }
            when {
                "com.android.chrome" in packages -> "com.android.chrome"
                "com.chrome.beta" in packages -> "com.chrome.beta"
                packages.isNotEmpty() -> packages.first()
                else -> null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun buildGoogleAuthUrl(
        clientId: String,
        redirectUri: String,
        scopes: String,
        state: String,
        codeChallenge: String,
    ): String {
        return Uri.parse(GOOGLE_AUTH_ENDPOINT).buildUpon()
            .appendQueryParameter("client_id", clientId)
            .appendQueryParameter("redirect_uri", redirectUri)
            .appendQueryParameter("response_type", "code")
            .appendQueryParameter("scope", scopes)
            .appendQueryParameter("state", state)
            .appendQueryParameter("code_challenge", codeChallenge)
            .appendQueryParameter("code_challenge_method", "S256")
            .appendQueryParameter("access_type", "offline")
            .appendQueryParameter("prompt", "consent")
            .build()
            .toString()
    }

    private fun openHttpsConnection(endpoint: String, attempt: Int): HttpsURLConnection {
        val url = URL(endpoint)
        val cm = try {
            activity.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        } catch (_: Exception) {
            null
        }
        if (cm != null) {
            // Attempt 0..1: prefer Android's activeNetwork directly (respects active Wi-Fi/VPN cleanly)
            if (attempt <= 1) {
                val active = cm.activeNetwork
                if (active != null) {
                    try {
                        val opened = active.openConnection(url)
                        if (opened is HttpsURLConnection) return opened
                    } catch (_: Exception) {
                    }
                }
            } else {
                // Later retries after UnknownHostException: try any validated internet network
                // (helps when a VPN tunnel drops DNS briefly during foreground switch)
                val candidates = mutableListOf<Network>()
                cm.activeNetwork?.let { candidates.add(it) }
                try {
                    @Suppress("DEPRECATION")
                    for (net in cm.allNetworks) {
                        if (net !in candidates) {
                            val caps = cm.getNetworkCapabilities(net) ?: continue
                            if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                            ) {
                                candidates.add(net)
                            }
                        }
                    }
                } catch (_: Exception) {
                }
                val pick = candidates.getOrNull((attempt - 1) % candidates.size.coerceAtLeast(1))
                if (pick != null) {
                    try {
                        val opened = pick.openConnection(url)
                        if (opened is HttpsURLConnection) return opened
                    } catch (_: Exception) {
                    }
                }
            }
        }
        return url.openConnection() as HttpsURLConnection
    }

    private fun postForm(endpoint: String, params: Map<String, String>): Pair<Int, String> {
        val formBody = params.entries.joinToString("&") { (k, v) ->
            "${URLEncoder.encode(k, "UTF-8")}=${URLEncoder.encode(v, "UTF-8")}"
        }
        val bytes = formBody.toByteArray(Charsets.UTF_8)
        val backoffMs = longArrayOf(0L, 450L, 1_000L, 1_800L, 2_600L)
        var lastErr: Exception? = null

        for (attempt in backoffMs.indices) {
            if (backoffMs[attempt] > 0L) {
                try {
                    Thread.sleep(backoffMs[attempt])
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    break
                }
            }
            val conn = openHttpsConnection(endpoint, attempt).apply {
                requestMethod = "POST"
                connectTimeout = HTTP_CONNECT_TIMEOUT_MS
                readTimeout = HTTP_READ_TIMEOUT_MS
                doOutput = true
                useCaches = false
                setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
                setRequestProperty("Accept", "application/json")
            }
            try {
                conn.setFixedLengthStreamingMode(bytes.size)
                conn.outputStream.use { out ->
                    out.write(bytes)
                    out.flush()
                }
                val code = conn.responseCode
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                val responseText = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                return code to responseText
            } catch (e: UnknownHostException) {
                lastErr = e
                Log.w(TAG, "postForm DNS retry ${attempt + 1}/${backoffMs.size} for $endpoint: ${e.message}")
            } catch (e: IOException) {
                lastErr = e
                Log.w(TAG, "postForm IO retry ${attempt + 1}/${backoffMs.size} for $endpoint: ${e.message}")
            } finally {
                conn.disconnect()
            }
        }
        throw lastErr ?: IOException("Network request to $endpoint failed after retries")
    }

    private fun dispatchAuthCallback(reqId: String, payload: JSONObject) {
        val wv = webViewRef ?: return
        val safeReqId = JSONObject.quote(reqId)
        val safeJson = JSONObject.quote(payload.toString())
        val script = "window.__DK_ANDROID_AUTH_CB__ && window.__DK_ANDROID_AUTH_CB__($safeReqId, $safeJson);"
        activity.runOnUiThread {
            try {
                wv.evaluateJavascript(script, null)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to dispatch auth callback for $reqId: ${e.message}")
            }
        }
    }

    private fun closeActiveLoopbackServer() {
        val prev = activeServerSocket.getAndSet(null)
        closeServerQuietly(prev)
    }

    private fun closeServerQuietly(server: ServerSocket?) {
        if (server == null) return
        try {
            server.close()
        } catch (_: Exception) {
        }
    }

    private fun normalizeScopes(scopesCsv: String): String {
        val tokens = scopesCsv
            .split(',', ' ', '\n', '\r', '\t')
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .distinct()
        return if (tokens.isEmpty()) DEFAULT_SCOPE else tokens.joinToString(" ")
    }

    private fun generateUrlSafeToken(numBytes: Int): String {
        val buf = ByteArray(numBytes)
        secureRandom.nextBytes(buf)
        return Base64.encodeToString(buf, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    }

    private fun sha256Base64Url(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.US_ASCII))
        return Base64.encodeToString(digest, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    }

    // -------------------------------------------------------------------------
    // Hardware-Backed AndroidKeyStore AES-256-GCM Encrypted Vault Persistence
    // -------------------------------------------------------------------------

    private fun vaultFile(): File = File(activity.noBackupFilesDir, VAULT_FILENAME)

    private fun vaultTempFile(): File = File(activity.noBackupFilesDir, "$VAULT_FILENAME.tmp")

    private fun readVaultSafe(): VaultData {
        synchronized(vaultLock) {
            return readVaultLocked()
        }
    }

    private fun applyBundledFallback(data: VaultData): VaultData {
        if (data.clientId.isBlank() && BundledOAuthConfig.IS_BUNDLED && BundledOAuthConfig.CLIENT_ID.isNotBlank()) {
            return data.copy(
                clientId = BundledOAuthConfig.CLIENT_ID,
                clientSecret = BundledOAuthConfig.CLIENT_SECRET,
            )
        }
        return data
    }

    private fun readVaultLocked(): VaultData {
        val file = vaultFile()
        if (!file.isFile || file.length() == 0L) return applyBundledFallback(VaultData())
        return try {
            val raw = file.readBytes()
            val plaintext = decryptBytes(raw)
            val json = JSONObject(String(plaintext, Charsets.UTF_8))
            applyBundledFallback(
                VaultData(
                    clientId = json.optString("clientId", ""),
                    clientSecret = json.optString("clientSecret", ""),
                    refreshToken = json.optString("refreshToken", ""),
                    accessToken = json.optString("accessToken", ""),
                    expiresAtMs = json.optLong("expiresAtMs", 0L),
                    scopes = json.optString("scopes", ""),
                )
            )
        } catch (e: Exception) {
            // Keystore invalidated, tampered, or corrupted blob — wipe cleanly and never crash
            Log.w(TAG, "OAuth vault unreadable or invalidated; resetting vault cleanly: ${e.javaClass.simpleName}")
            deleteVaultFilesLocked()
            applyBundledFallback(VaultData())
        }
    }

    private fun writeVaultLocked(data: VaultData) {
        val json = JSONObject()
            .put("clientId", data.clientId)
            .put("clientSecret", data.clientSecret)
            .put("refreshToken", data.refreshToken)
            .put("accessToken", data.accessToken)
            .put("expiresAtMs", data.expiresAtMs)
            .put("scopes", data.scopes)
        val plaintext = json.toString().toByteArray(Charsets.UTF_8)
        val envelope = try {
            encryptBytes(plaintext)
        } catch (firstErr: Exception) {
            // If keystore entry was invalidated, regenerate key alias once and retry
            Log.w(TAG, "Keystore encrypt failed (${firstErr.javaClass.simpleName}); regenerating key alias")
            deleteKeyAliasQuietly()
            encryptBytes(plaintext)
        }

        val dir = activity.noBackupFilesDir
        if (!dir.exists()) dir.mkdirs()
        val tmp = vaultTempFile()
        val dest = vaultFile()
        FileOutputStream(tmp).use { fos ->
            fos.write(envelope)
            fos.flush()
            try {
                fos.fd.sync()
            } catch (_: Exception) {
            }
        }
        if (dest.exists()) dest.delete()
        if (!tmp.renameTo(dest)) {
            tmp.copyTo(dest, overwrite = true)
            tmp.delete()
        }
    }

    private fun deleteVaultFilesLocked() {
        try {
            vaultFile().delete()
        } catch (_: Exception) {
        }
        try {
            vaultTempFile().delete()
        } catch (_: Exception) {
        }
    }

    private fun getOrCreateSecretKey(): SecretKey {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        val existing = try {
            ks.getKey(KEY_ALIAS, null) as? SecretKey
        } catch (_: Exception) {
            null
        }
        if (existing != null) return existing

        val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        keyGen.init(spec)
        return keyGen.generateKey()
    }

    private fun deleteKeyAliasQuietly() {
        try {
            val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            if (ks.containsAlias(KEY_ALIAS)) {
                ks.deleteEntry(KEY_ALIAS)
            }
        } catch (_: Exception) {
        }
    }

    private fun encryptBytes(plaintext: ByteArray): ByteArray {
        val secretKey = getOrCreateSecretKey()
        val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey)
        val iv = cipher.iv
        require(iv != null && iv.size == GCM_IV_LEN) {
            "Unexpected AES-GCM IV length: ${iv?.size ?: 0}"
        }
        val ciphertext = cipher.doFinal(plaintext)
        val out = ByteArray(1 + GCM_IV_LEN + ciphertext.size)
        out[0] = VAULT_VERSION
        System.arraycopy(iv, 0, out, 1, GCM_IV_LEN)
        System.arraycopy(ciphertext, 0, out, 1 + GCM_IV_LEN, ciphertext.size)
        return out
    }

    private fun decryptBytes(envelope: ByteArray): ByteArray {
        require(envelope.size > 1 + GCM_IV_LEN + 16) { "Vault envelope truncated" }
        require(envelope[0] == VAULT_VERSION) { "Unsupported vault version: ${envelope[0]}" }
        val iv = envelope.copyOfRange(1, 1 + GCM_IV_LEN)
        val ciphertext = envelope.copyOfRange(1 + GCM_IV_LEN, envelope.size)
        val secretKey = getOrCreateSecretKey()
        val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(GCM_TAG_BITS, iv))
        return cipher.doFinal(ciphertext)
    }
}
