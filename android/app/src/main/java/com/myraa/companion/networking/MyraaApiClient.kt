package com.myraa.companion.networking

import android.os.Build
import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * MyraaApiClient
 * Phase 16 — Android Companion Foundation
 *
 * Handles HTTP REST interactions with MYRAA Core:
 *  - 6-character PIN Device Pairing (POST /api/remote/pair)
 *  - Remote Device Revocation (POST /api/remote/revoke)
 *  - Emergency Stop Trigger/Reset (POST /api/remote/emergency-stop)
 */
class MyraaApiClient(
    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .build()
) {

    companion object {
        private const val TAG = "MyraaApiClient"
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

        fun buildBaseUrl(host: String, port: Int): String {
            val trimmed = host.trim().removeSuffix("/")
            if (trimmed.startsWith("https://", ignoreCase = true) || trimmed.startsWith("http://", ignoreCase = true)) {
                return trimmed
            }
            val cleanHost = trimmed
                .removePrefix("https://")
                .removePrefix("http://")
                .removePrefix("wss://")
                .removePrefix("ws://")
            val isLocal = cleanHost == "10.0.2.2" || cleanHost == "127.0.0.1" || cleanHost == "localhost" ||
                cleanHost.startsWith("192.168.") || cleanHost.startsWith("10.") || cleanHost.startsWith("172.")
            val includePort = port != 443 && port != 80
            if (isLocal) {
                return if (includePort) "http://$cleanHost:$port" else "http://$cleanHost"
            }
            return if (includePort) "https://$cleanHost:$port" else "https://$cleanHost"
        }

    }

    /**
     * Pair device with MYRAA desktop using 6-character alphanumeric PIN.
     */
    suspend fun pairDevice(
        code: String,
        deviceName: String,
        host: String,
        port: Int
    ): PairingResult = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/pair"

        val meta = JSONObject().apply {
            put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
            put("androidVersion", Build.VERSION.RELEASE)
            put("appVersion", "1.0.0")
        }

        val bodyJson = JSONObject().apply {
            put("code", code.trim().uppercase())
            put("deviceName", deviceName)
            put("deviceType", "mobile")
            put("deviceMeta", meta)
        }

        val request = Request.Builder()
            .url(url)
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val responseStr = response.body?.string() ?: ""
                if (!response.isSuccessful) {
                    val errMsg = try {
                        val json = JSONObject(responseStr)
                        json.optString("message", "HTTP Error ${response.code}")
                    } catch (_: Exception) {
                        "HTTP Error ${response.code}"
                    }
                    Log.w(TAG, "Pairing failed: $errMsg (Code: ${response.code})")
                    return@withContext PairingResult.Error(code = "HTTP_${response.code}", message = errMsg)
                }

                val json = JSONObject(responseStr)
                if (json.optBoolean("success", false)) {
                    val token = json.getString("token")
                    val role = json.optString("deviceRole", "standard")
                    val deviceId = json.getString("deviceId")
                    val expiresAt = if (json.has("expiresAt") && !json.isNull("expiresAt")) json.getString("expiresAt") else null
                    val accessToken = if (json.has("accessToken") && !json.isNull("accessToken")) json.getString("accessToken") else null
                    val refreshToken = if (json.has("refreshToken") && !json.isNull("refreshToken")) json.getString("refreshToken") else null
                    val expiresInSeconds = if (json.has("expiresInSeconds") && !json.isNull("expiresInSeconds")) json.getInt("expiresInSeconds") else null

                    Log.i(TAG, "Pairing successful for device $deviceId with role $role")
                    PairingResult.Success(
                        PairingSuccess(
                            token = token,
                            deviceRole = role,
                            deviceId = deviceId,
                            expiresAt = expiresAt,
                            accessToken = accessToken,
                            refreshToken = refreshToken,
                            expiresInSeconds = expiresInSeconds
                        )
                    )
                } else {
                    val error = json.optString("error", "UNKNOWN_ERROR")
                    val message = json.optString("message", "Pairing rejected by server")
                    PairingResult.Error(code = error, message = message)
                }
            }
        } catch (e: IOException) {
            Log.e(TAG, "Network error during pairing: ${e.message}")
            PairingResult.Error("NETWORK_ERROR", e.localizedMessage ?: "Failed to connect to MYRAA server")
        } catch (e: Exception) {
            Log.e(TAG, "Unexpected error during pairing: ${e.message}")
            PairingResult.Error("INTERNAL_ERROR", e.localizedMessage ?: "Unexpected error during pairing")
        }
    }

    /**
     * Revoke device session on MYRAA Core.
     */
    suspend fun revokeDevice(
        deviceId: String,
        bearerToken: String,
        host: String,
        port: Int
    ): Boolean = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/revoke"
        val bodyJson = JSONObject().apply {
            put("deviceId", deviceId)
            put("reason", "Revoked by user from Android Companion")
        }

        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                Log.i(TAG, "Revoke request response code: ${response.code}")
                response.isSuccessful
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error revoking device: ${e.message}")
            false
        }
    }

    /**
     * Rotate short-lived session access and refresh tokens.
     * Optionally includes durable deviceToken (sora_dev_...) so server restarts
     * on Render can re-establish the token family seamlessly.
     */
    suspend fun rotateSessionToken(
        compositeRefreshToken: String,
        host: String,
        port: Int,
        deviceToken: String? = null
    ): TokenRefreshResult = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/token/refresh"
        val bodyJson = JSONObject().apply {
            put("refreshToken", compositeRefreshToken)
            if (!deviceToken.isNullOrBlank()) {
                put("deviceToken", deviceToken)
            }
        }

        val request = Request.Builder()
            .url(url)
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val responseStr = response.body?.string() ?: ""
                val isReplay = response.code == 403 || responseStr.contains("REPLAY")

                if (!response.isSuccessful) {
                    val errMsg = try {
                        val json = JSONObject(responseStr)
                        json.optString("error", "Refresh failed with HTTP ${response.code}")
                    } catch (_: Exception) {
                        "Refresh failed with HTTP ${response.code}"
                    }
                    Log.w(TAG, "Token refresh rejected: $errMsg (Replay detected: $isReplay)")
                    return@withContext TokenRefreshResult.Error(errMsg, isReplay)
                }

                val json = JSONObject(responseStr)
                val at = json.getString("accessToken")
                val rf = json.getString("refreshToken")
                val exp = json.optInt("expiresInSeconds", 900)

                Log.i(TAG, "Token refresh successful. New session valid for ${exp}s.")
                TokenRefreshResult.Success(at, rf, exp)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Network error during token refresh: ${e.message}")
            TokenRefreshResult.Error(e.localizedMessage ?: "Network error during token refresh", false)
        }
    }

    /**
     * Trigger Emergency Stop killswitch on MYRAA Core.
     */
    suspend fun triggerEmergencyStop(
        reason: String,
        bearerToken: String?,
        host: String,
        port: Int
    ): Boolean = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/emergency-stop"
        val bodyJson = JSONObject().apply {
            put("reason", reason)
        }

        val builder = Request.Builder()
            .url(url)
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))

        if (!bearerToken.isNullOrBlank()) {
            builder.header("Authorization", "Bearer $bearerToken")
        }

        try {
            client.newCall(builder.build()).execute().use { response ->
                Log.w(TAG, "Emergency Stop triggered from Android! Response: ${response.code}")
                response.isSuccessful
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to trigger Emergency Stop: ${e.message}")
            false
        }
    }

    /**
     * Reset Emergency Stop on MYRAA Core (Requires admin role).
     */
    suspend fun resetEmergencyStop(
        bearerToken: String,
        host: String,
        port: Int
    ): Boolean = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/emergency-stop/reset"
        val bodyJson = JSONObject().apply {
            put("reason", "Reset by authorized Android Companion operator")
        }

        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                Log.i(TAG, "Emergency Stop reset requested. Response: ${response.code}")
                response.isSuccessful
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to reset Emergency Stop: ${e.message}")
            false
        }
    }

    /**
     * Query current Emergency Stop state.
     */
    suspend fun getEmergencyStopStatus(
        host: String,
        port: Int
    ): EmergencyStopState? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/emergency-stop"
        val request = Request.Builder().url(url).get().build()

        try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@withContext null
                val str = response.body?.string() ?: return@withContext null
                val json = JSONObject(str)
                EmergencyStopState(
                    active = json.optBoolean("active", false),
                    triggeredAt = if (json.has("triggeredAt") && !json.isNull("triggeredAt")) json.getString("triggeredAt") else null,
                    reason = if (json.has("reason") && !json.isNull("reason")) json.getString("reason") else null,
                    resetAt = if (json.has("resetAt") && !json.isNull("resetAt")) json.getString("resetAt") else null
                )
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to fetch Emergency Stop status: ${e.message}")
            null
        }
    }

    /**
     * Fetch canonical shared memories from Core.
     */
    suspend fun getSharedMemories(
        host: String,
        port: Int,
        bearerToken: String,
        category: String? = null
    ): List<com.myraa.companion.capabilities.SharedMemoryItem> = withContext(Dispatchers.IO) {
        val queryPart = if (category != null) "?category=$category" else ""
        val url = "${buildBaseUrl(host, port)}/api/remote/memory$queryPart"
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .get()
            .build()

        try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@withContext emptyList()
                val str = response.body?.string() ?: return@withContext emptyList()
                val arr = org.json.JSONArray(str)
                val list = mutableListOf<com.myraa.companion.capabilities.SharedMemoryItem>()
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i)
                    if (obj != null) {
                        val parsed = com.myraa.companion.capabilities.SharedMemoryItem.fromJson(obj)
                        if (parsed.isActiveCanonical()) {
                            list.add(parsed)
                        }
                    }
                }
                list
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to fetch shared memories: ${e.message}")
            emptyList()
        }
    }

    /**
     * Create a shared memory proposal in Core.
     * Aligns HTTP 202 { status: "pending_approval", requestId } with SharedMemoryItem.status = "pending_approval".
     */
    suspend fun createSharedMemory(
        host: String,
        port: Int,
        bearerToken: String,
        category: String,
        text: String,
        key: String? = null,
        importance: String = "medium",
        confidence: String = "medium"
    ): com.myraa.companion.capabilities.SharedMemoryItem? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/memory"
        val bodyJson = JSONObject().apply {
            put("category", category)
            put("text", text)
            if (key != null) put("key", key)
            put("importance", importance)
            put("confidence", confidence)
            put("source", "user_explicit")
        }

        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@withContext null
                val str = response.body?.string() ?: return@withContext null
                val obj = JSONObject(str)
                val statusStr = obj.optString("status", "")
                if (response.code == 202 || statusStr == "pending_approval") {
                    val reqId = obj.optString("requestId", "")
                    return@withContext com.myraa.companion.capabilities.SharedMemoryItem(
                        id = reqId.ifBlank { "pending_remote" },
                        category = category,
                        text = text,
                        key = key,
                        importance = importance,
                        confidence = confidence,
                        source = "user_explicit",
                        deviceType = "android",
                        status = "pending_approval",
                        requestId = reqId.ifBlank { null }
                    )
                }
                com.myraa.companion.capabilities.SharedMemoryItem.fromJson(obj)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to create shared memory: ${e.message}")
            null
        }
    }

    /**
     * Push batch offline mutations to Core and retrieve synchronized snapshot.
     */
    suspend fun syncSharedMemoryBatch(
        host: String,
        port: Int,
        bearerToken: String,
        batch: com.myraa.companion.capabilities.MemorySyncBatchRequest
    ): com.myraa.companion.capabilities.MemorySyncBatchResponse? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/memory/sync"
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(batch.toJsonObject().toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@withContext null
                val str = response.body?.string() ?: return@withContext null
                val obj = JSONObject(str)
                com.myraa.companion.capabilities.MemorySyncBatchResponse.fromJson(obj)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to sync shared memory batch: ${e.message}")
            null
        }
    }

    /**
     * Fetch available cross-device handoffs from Core.
     */
    suspend fun getAvailableHandoffs(
        host: String,
        port: Int,
        bearerToken: String
    ): List<com.myraa.companion.capabilities.HandoffSnapshotItem> = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/handoff"
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .get()
            .build()

        try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@withContext emptyList()
                val str = response.body?.string() ?: return@withContext emptyList()
                val arr = org.json.JSONArray(str)
                val list = mutableListOf<com.myraa.companion.capabilities.HandoffSnapshotItem>()
                for (i in 0 until arr.length()) {
                    list.add(com.myraa.companion.capabilities.HandoffSnapshotItem.fromJson(arr.getJSONObject(i)))
                }
                list
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to fetch available handoffs: ${e.message}")
            emptyList()
        }
    }

    /**
     * Accept a cross-device handoff.
     */
    suspend fun acceptHandoff(
        host: String,
        port: Int,
        bearerToken: String,
        handoffId: String,
        token: String
    ): Boolean = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/handoff/$handoffId/accept"
        val bodyJson = JSONObject().apply {
            put("token", token)
        }
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                response.isSuccessful
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to accept handoff: ${e.message}")
            false
        }
    }

    /**
     * Resume a cross-device handoff task/conversation.
     */
    suspend fun resumeHandoff(
        host: String,
        port: Int,
        bearerToken: String,
        handoffId: String,
        token: String,
        confirmResume: Boolean = false
    ): Boolean = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/handoff/$handoffId/resume"
        val bodyJson = JSONObject().apply {
            put("token", token)
            put("confirmResume", confirmResume)
        }
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                response.isSuccessful
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to resume handoff: ${e.message}")
            false
        }
    }

    // ---------------------------------------------------------------------------
    // Phase 26 — Mobile Proactive Companion API
    // ---------------------------------------------------------------------------

    /**
     * Subscribe Android companion to receive proactive notifications.
     */
    suspend fun subscribeProactive(
        host: String,
        port: Int,
        bearerToken: String,
        deviceId: String,
        preferences: JSONObject? = null
    ): Boolean = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/proactive/subscribe"
        val bodyJson = JSONObject().apply {
            put("deviceId", deviceId)
            if (preferences != null) put("preferences", preferences)
        }
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                response.isSuccessful
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to subscribe to proactive notifications: ${e.message}")
            false
        }
    }

    /**
     * Fetch device proactive notification preferences from server.
     */
    suspend fun getProactivePreferences(
        host: String,
        port: Int,
        bearerToken: String,
        deviceId: String
    ): JSONObject? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/proactive/preferences?deviceId=$deviceId"
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .get()
            .build()

        try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@use null
                val raw = response.body?.string() ?: return@use null
                JSONObject(raw).optJSONObject("preferences")
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to fetch proactive preferences: ${e.message}")
            null
        }
    }

    /**
     * Update device proactive notification preferences on server.
     */
    suspend fun updateProactivePreferences(
        host: String,
        port: Int,
        bearerToken: String,
        patch: JSONObject
    ): Boolean = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/proactive/preferences"
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .put(patch.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                response.isSuccessful
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to update proactive preferences: ${e.message}")
            false
        }
    }

    /**
     * Drain pending queued proactive notifications from server.
     */
    suspend fun drainPendingProactiveNotifications(
        host: String,
        port: Int,
        bearerToken: String,
        deviceId: String
    ): List<com.myraa.companion.capabilities.MobileProactiveEvent> = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/proactive/pending?deviceId=$deviceId"
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .get()
            .build()

        try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@use emptyList()
                val raw = response.body?.string() ?: return@use emptyList()
                val json = JSONObject(raw)
                val notifArray = json.optJSONArray("notifications") ?: return@use emptyList()
                val resultList = mutableListOf<com.myraa.companion.capabilities.MobileProactiveEvent>()
                for (i in 0 until notifArray.length()) {
                    val notifObj = notifArray.optJSONObject(i)
                    if (notifObj != null) {
                        resultList.add(com.myraa.companion.capabilities.MobileProactiveEvent.fromJson(notifObj))
                    }
                }
                resultList
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to drain pending proactive notifications: ${e.message}")
            emptyList()
        }
    }

    /**
     * Phase 27 — Execute voice autonomous workflow on MYRAA Core.
     */
    suspend fun executeWorkflow(
        host: String,
        port: Int,
        bearerToken: String,
        query: String,
        preferredLanguage: String = "hinglish",
        autoExecute: Boolean = true
    ): com.myraa.companion.capabilities.WorkflowResponse? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/workflow/execute"
        val bodyJson = JSONObject().apply {
            put("query", query)
            put("preferredLanguage", preferredLanguage)
            put("autoExecute", autoExecute)
        }
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use null
                val json = JSONObject(raw)
                com.myraa.companion.capabilities.WorkflowResponse.fromJson(json)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to execute workflow: ${e.message}")
            null
        }
    }

    /**
     * Phase 27 — Get status of autonomous workflow plan.
     */
    suspend fun getWorkflowStatus(
        host: String,
        port: Int,
        bearerToken: String,
        planId: String
    ): com.myraa.companion.capabilities.WorkflowResponse? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/workflow/$planId"
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .get()
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use null
                val json = JSONObject(raw)
                com.myraa.companion.capabilities.WorkflowResponse.fromJson(json)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to get workflow status: ${e.message}")
            null
        }
    }

    /**
     * Phase 27 — Confirm or reject pending workflow checkpoint.
     */
    suspend fun confirmWorkflowCheckpoint(
        host: String,
        port: Int,
        bearerToken: String,
        planId: String,
        checkpointId: String,
        approved: Boolean,
        userFeedback: String? = null
    ): com.myraa.companion.capabilities.WorkflowResponse? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/workflow/$planId/confirm"
        val bodyJson = JSONObject().apply {
            put("checkpointId", checkpointId)
            put("approved", approved)
            if (userFeedback != null) put("userFeedback", userFeedback)
        }
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use null
                val json = JSONObject(raw)
                com.myraa.companion.capabilities.WorkflowResponse.fromJson(json)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to confirm workflow checkpoint: ${e.message}")
            null
        }
    }

    // ── Phase 28 — Mobile Emergency & Security Methods ─────────────────────

    suspend fun getSecurityStatus(
        host: String,
        port: Int,
        bearerToken: String
    ): com.myraa.companion.capabilities.SecurityStatusData? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/security/status"
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .get()
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use null
                val json = JSONObject(raw)
                val statusObj = json.optJSONObject("status") ?: json
                com.myraa.companion.capabilities.SecurityStatusData.fromJson(statusObj)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to get security status: ${e.message}")
            null
        }
    }

    suspend fun triggerLockdown(
        host: String,
        port: Int,
        bearerToken: String,
        reason: String? = null
    ): com.myraa.companion.capabilities.SecurityControlOutcome? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/security/lockdown"
        val bodyJson = JSONObject().apply {
            if (reason != null) put("reason", reason)
        }
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use null
                com.myraa.companion.capabilities.SecurityControlOutcome.fromJson(JSONObject(raw))
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to trigger lockdown: ${e.message}")
            null
        }
    }

    suspend fun recoverFromLockdown(
        host: String,
        port: Int,
        bearerToken: String
    ): com.myraa.companion.capabilities.SecurityControlOutcome? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/security/lockdown/recover"
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(JSONObject().toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use null
                com.myraa.companion.capabilities.SecurityControlOutcome.fromJson(JSONObject(raw))
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to recover from lockdown: ${e.message}")
            null
        }
    }

    suspend fun enableLostDevice(
        host: String,
        port: Int,
        bearerToken: String,
        deviceId: String,
        reason: String? = null
    ): com.myraa.companion.capabilities.SecurityControlOutcome? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/security/lost-device/enable"
        val bodyJson = JSONObject().apply {
            put("deviceId", deviceId)
            if (reason != null) put("reason", reason)
        }
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use null
                com.myraa.companion.capabilities.SecurityControlOutcome.fromJson(JSONObject(raw))
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to enable lost-device mode: ${e.message}")
            null
        }
    }

    suspend fun recoverLostDevice(
        host: String,
        port: Int,
        bearerToken: String,
        deviceId: String
    ): com.myraa.companion.capabilities.SecurityControlOutcome? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/security/lost-device/recover"
        val bodyJson = JSONObject().apply {
            put("deviceId", deviceId)
        }
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use null
                com.myraa.companion.capabilities.SecurityControlOutcome.fromJson(JSONObject(raw))
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to recover lost device: ${e.message}")
            null
        }
    }

    suspend fun logoutAllDevices(
        host: String,
        port: Int,
        bearerToken: String,
        reason: String? = null
    ): com.myraa.companion.capabilities.SecurityControlOutcome? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/security/logout-all"
        val bodyJson = JSONObject().apply {
            if (reason != null) put("reason", reason)
        }
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use null
                com.myraa.companion.capabilities.SecurityControlOutcome.fromJson(JSONObject(raw))
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to logout all devices: ${e.message}")
            null
        }
    }

    suspend fun getActiveSessions(
        host: String,
        port: Int,
        bearerToken: String
    ): List<com.myraa.companion.capabilities.ActiveSessionItem> = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/security/sessions"
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .get()
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use emptyList()
                val json = JSONObject(raw)
                val arr = json.optJSONArray("sessions") ?: return@use emptyList()
                val list = mutableListOf<com.myraa.companion.capabilities.ActiveSessionItem>()
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i)
                    if (obj != null) {
                        list.add(com.myraa.companion.capabilities.ActiveSessionItem.fromJson(obj))
                    }
                }
                list
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to get active sessions: ${e.message}")
            emptyList()
        }
    }

    suspend fun terminateSession(
        host: String,
        port: Int,
        bearerToken: String,
        sessionId: String,
        reason: String? = null
    ): com.myraa.companion.capabilities.SecurityControlOutcome? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/security/sessions/$sessionId"
        val bodyJson = JSONObject().apply {
            if (reason != null) put("reason", reason)
        }
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .delete(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use null
                com.myraa.companion.capabilities.SecurityControlOutcome.fromJson(JSONObject(raw))
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to terminate session: ${e.message}")
            null
        }
    }

    suspend fun terminateAllSessions(
        host: String,
        port: Int,
        bearerToken: String,
        reason: String? = null
    ): com.myraa.companion.capabilities.SecurityControlOutcome? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/remote/security/sessions"
        val bodyJson = JSONObject().apply {
            if (reason != null) put("reason", reason)
        }
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .delete(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string() ?: return@use null
                com.myraa.companion.capabilities.SecurityControlOutcome.fromJson(JSONObject(raw))
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to terminate all sessions: ${e.message}")
            null
        }
    }

    // ── Phase 13A — Standalone Mobile AI Assistant Cloud UX Endpoints ──────

    data class StandaloneVoiceResponse(
        val sessionId: String,
        val deviceId: String,
        val transcript: String,
        val responseText: String,
        val language: String,
        val requiresDesktopPairing: Boolean,
        val activeMode: String
    )

    /**
     * Execute a standalone mobile AI voice/text turn via HTTPS without requiring Desktop pairing.
     */
    suspend fun submitStandaloneMobileVoice(
        host: String,
        port: Int,
        deviceId: String,
        transcript: String,
        language: String = "en-IN"
    ): StandaloneVoiceResponse? = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/ux/mobile/voice"
        val bodyJson = JSONObject().apply {
            put("deviceId", deviceId)
            put("utterance", transcript)
            put("transcript", transcript)
            put("language", language)
        }
        val request = Request.Builder()
            .url(url)
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@use null
                val raw = response.body?.string() ?: return@use null
                val json = JSONObject(raw)
                val turnObj = json.optJSONObject("turn") ?: json.optJSONObject("session") ?: json
                StandaloneVoiceResponse(
                    sessionId = turnObj.optString("turnId", turnObj.optString("sessionId", "mob_voice_local")),
                    deviceId = turnObj.optString("originDeviceId", turnObj.optString("deviceId", deviceId)),
                    transcript = turnObj.optString("utterance", turnObj.optString("transcript", transcript)),
                    responseText = turnObj.optString("responseText", ""),
                    language = turnObj.optString("language", language),
                    requiresDesktopPairing = false,
                    activeMode = "standalone"
                )
            }
        } catch (e: Exception) {
            Log.w(TAG, "Standalone cloud voice fallback (offline/unreachable): ${e.message}")
            null
        }
    }

    /**
     * Record standalone mobile onboarding completion with MYRAA Cloud (optional/non-blocking).
     */
    suspend fun completeMobileOnboarding(
        host: String,
        port: Int,
        deviceId: String,
        accountId: String? = null,
        permissionsGranted: Map<String, Boolean> = emptyMap()
    ): Boolean = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/ux/mobile/onboarding"
        val permsJson = JSONObject()
        permissionsGranted.forEach { (k, v) -> permsJson.put(k, v) }
        val bodyJson = JSONObject().apply {
            put("deviceId", deviceId)
            put("completeAll", true)
            if (!accountId.isNullOrBlank()) put("accountId", accountId)
            put("permissionsGranted", permsJson)
        }
        val request = Request.Builder()
            .url(url)
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                response.isSuccessful
            }
        } catch (e: Exception) {
            Log.w(TAG, "Mobile onboarding sync deferred (offline): ${e.message}")
            false
        }
    }

    /**
     * Sync standalone mobile privacy & assistant settings with MYRAA Cloud.
     */
    suspend fun syncMobileSettings(
        host: String,
        port: Int,
        deviceId: String,
        privacyShieldEnabled: Boolean,
        localOnlyMode: Boolean,
        preferredLanguage: String
    ): Boolean = withContext(Dispatchers.IO) {
        val url = "${buildBaseUrl(host, port)}/api/ux/mobile/settings"
        val bodyJson = JSONObject().apply {
            put("deviceId", deviceId)
            put("privacyShieldEnabled", privacyShieldEnabled)
            put("localOnlyMode", localOnlyMode)
            put("preferredLanguage", preferredLanguage)
        }
        val request = Request.Builder()
            .url(url)
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            client.newCall(request).execute().use { response ->
                response.isSuccessful
            }
        } catch (e: Exception) {
            Log.w(TAG, "Mobile settings sync deferred: ${e.message}")
            false
        }
    }
}


