package com.myraa.companion.capabilities

import org.json.JSONArray
import org.json.JSONObject

/**
 * SharedMemoryModels
 * Phase 24 — Shared MYRAA Memory
 *
 * Data models and JSON serialization for cross-device shared memory:
 * - SharedMemoryItem: Canonical memory representation with device and sync metadata
 * - MemorySyncOperation: Individual offline mutation queued on Android
 * - MemorySyncBatchRequest: Batch of offline mutations sent to server
 * - MemorySyncBatchResponse: Server acknowledgement and updated canonical memory list
 * - SharedMemoryResult: Standard capability result envelope
 */

data class SharedMemoryItem(
    val id: String,
    val category: String,
    val text: String,
    val key: String? = null,
    val importance: String = "medium",
    val confidence: String = "medium",
    val source: String = "conversation_extracted",
    val deviceId: String? = null,
    val deviceType: String? = "android",
    val version: Int = 1,
    val createdAt: String = "",
    val updatedAt: String = "",
    val lastSyncedAt: String? = null,
    val clientMutationId: String? = null,
    val status: String = "active",
    val requestId: String? = null,
    val knowledgeType: String? = null,
    val projectId: String? = null,
    val memoryScope: String? = null,
    val verificationStatus: String? = null,
    val sourceUrl: String? = null,
    val publishedAt: String? = null
) {
    fun isActiveCanonical(): Boolean {
        if (
            status == "pending_approval" ||
            status == "rejected" ||
            status == "cancelled" ||
            status == "expired" ||
            status == "archived"
        ) {
            return false
        }
        // Research knowledge is only active/retrievable on companion when approved/verified
        if (knowledgeType == "research_knowledge" && verificationStatus == "unverified") {
            return false
        }
        return true
    }

    fun toJsonObject(): JSONObject = JSONObject().apply {
        put("id", id)
        put("category", category)
        put("text", text)
        if (key != null) put("key", key)
        put("importance", importance)
        put("confidence", confidence)
        put("source", source)
        if (deviceId != null) put("deviceId", deviceId)
        if (deviceType != null) put("deviceType", deviceType)
        put("version", version)
        put("createdAt", createdAt)
        put("updatedAt", updatedAt)
        if (lastSyncedAt != null) put("lastSyncedAt", lastSyncedAt)
        if (clientMutationId != null) put("clientMutationId", clientMutationId)
        put("status", status)
        if (requestId != null) put("requestId", requestId)
        if (knowledgeType != null) put("knowledgeType", knowledgeType)
        if (projectId != null) put("projectId", projectId)
        if (memoryScope != null) put("memoryScope", memoryScope)
        if (verificationStatus != null) put("verificationStatus", verificationStatus)
        if (sourceUrl != null) put("sourceUrl", sourceUrl)
        if (publishedAt != null) put("publishedAt", publishedAt)
    }

    companion object {
        fun fromJson(json: JSONObject): SharedMemoryItem {
            val provenance = json.optJSONObject("sourceProvenance")
            val attrs = json.optJSONObject("structuredAttributes")
            val resolvedSourceUrl = when {
                json.has("sourceUrl") && !json.isNull("sourceUrl") -> json.getString("sourceUrl")
                attrs != null && attrs.has("canonicalUrl") && !attrs.isNull("canonicalUrl") -> attrs.getString("canonicalUrl")
                provenance != null && provenance.has("reference") && !provenance.isNull("reference") -> provenance.getString("reference")
                else -> null
            }
            val resolvedPublishedAt = when {
                json.has("publishedAt") && !json.isNull("publishedAt") -> json.getString("publishedAt")
                attrs != null && attrs.has("publishedAt") && !attrs.isNull("publishedAt") -> attrs.getString("publishedAt")
                else -> null
            }
            return SharedMemoryItem(
                id = json.optString("id", ""),
                category = json.optString("category", "fact"),
                text = json.optString("text", ""),
                key = if (json.has("key") && !json.isNull("key")) json.getString("key") else null,
                importance = json.optString("importance", "medium"),
                confidence = json.optString("confidence", "medium"),
                source = json.optString("source", "conversation_extracted"),
                deviceId = if (json.has("deviceId") && !json.isNull("deviceId")) json.getString("deviceId") else null,
                deviceType = json.optString("deviceType", "android"),
                version = json.optInt("version", 1),
                createdAt = json.optString("createdAt", ""),
                updatedAt = json.optString("updatedAt", ""),
                lastSyncedAt = if (json.has("lastSyncedAt") && !json.isNull("lastSyncedAt")) json.getString("lastSyncedAt") else null,
                clientMutationId = if (json.has("clientMutationId") && !json.isNull("clientMutationId")) json.getString("clientMutationId") else null,
                status = json.optString("status", "active"),
                requestId = if (json.has("requestId") && !json.isNull("requestId")) json.getString("requestId") else null,
                knowledgeType = if (json.has("knowledgeType") && !json.isNull("knowledgeType")) json.getString("knowledgeType") else null,
                projectId = if (json.has("projectId") && !json.isNull("projectId")) json.getString("projectId") else null,
                memoryScope = if (json.has("memoryScope") && !json.isNull("memoryScope")) json.getString("memoryScope") else null,
                verificationStatus = if (json.has("verificationStatus") && !json.isNull("verificationStatus")) json.getString("verificationStatus") else null,
                sourceUrl = resolvedSourceUrl,
                publishedAt = resolvedPublishedAt
            )
        }
    }
}

data class MemorySyncOperation(
    val clientMutationId: String,
    val operationType: String, // "CREATE", "UPDATE", "DELETE"
    val memoryId: String? = null,
    val category: String? = null,
    val text: String? = null,
    val key: String? = null,
    val importance: String? = null,
    val confidence: String? = null,
    val source: String? = null,
    val timestamp: String,
    val clientVersion: Int? = null,
    val projectId: String? = null,
    val knowledgeType: String? = null
) {
    fun toJsonObject(): JSONObject = JSONObject().apply {
        put("clientMutationId", clientMutationId)
        put("mutationType", operationType)
        if (memoryId != null) put("memoryId", memoryId)
        put("timestamp", timestamp)
        if (clientVersion != null) put("clientVersion", clientVersion)

        val dataObj = JSONObject()
        if (category != null) dataObj.put("category", category)
        if (text != null) dataObj.put("text", text)
        if (key != null) dataObj.put("key", key)
        if (importance != null) dataObj.put("importance", importance)
        if (confidence != null) dataObj.put("confidence", confidence)
        if (source != null) dataObj.put("source", source)
        if (projectId != null) dataObj.put("projectId", projectId)
        if (knowledgeType != null) dataObj.put("knowledgeType", knowledgeType)

        if (dataObj.length() > 0) {
            put("data", dataObj)
        }
    }

    companion object {
        fun fromJson(json: JSONObject): MemorySyncOperation {
            val dataObj = json.optJSONObject("data")
            return MemorySyncOperation(
                clientMutationId = json.optString("clientMutationId", ""),
                operationType = json.optString("mutationType", json.optString("operationType", "CREATE")),
                memoryId = if (json.has("memoryId") && !json.isNull("memoryId")) json.getString("memoryId") else null,
                category = dataObj?.optString("category"),
                text = dataObj?.optString("text"),
                key = dataObj?.optString("key"),
                importance = dataObj?.optString("importance"),
                confidence = dataObj?.optString("confidence"),
                source = dataObj?.optString("source"),
                timestamp = json.optString("timestamp", ""),
                clientVersion = if (json.has("clientVersion") && !json.isNull("clientVersion")) json.getInt("clientVersion") else null,
                projectId = dataObj?.optString("projectId"),
                knowledgeType = dataObj?.optString("knowledgeType")
            )
        }
    }
}

data class MemorySyncBatchRequest(
    val deviceId: String,
    val deviceType: String = "android",
    val mutations: List<MemorySyncOperation>,
    val lastSyncTimestamp: String? = null
) {
    fun toJsonObject(): JSONObject = JSONObject().apply {
        put("deviceId", deviceId)
        put("deviceType", deviceType)
        val arr = JSONArray()
        for (m in mutations) {
            arr.put(m.toJsonObject())
        }
        put("mutations", arr)
        if (lastSyncTimestamp != null) put("lastSyncTimestamp", lastSyncTimestamp)
    }
}

data class MemorySyncBatchResponse(
    val success: Boolean,
    val appliedCount: Int,
    val conflictsResolved: Int,
    val memories: List<SharedMemoryItem>,
    val serverTimestamp: String,
    val errors: List<String> = emptyList(),
    val status: String = "committed",
    val pendingApproval: Boolean = false,
    val queuedCount: Int = 0,
    val requestIds: List<String> = emptyList()
) {
    companion object {
        fun fromJson(json: JSONObject): MemorySyncBatchResponse {
            val statusStr = json.optString("status", "")
            val isPendingApproval = statusStr == "pending_approval"

            val memoriesList = mutableListOf<SharedMemoryItem>()
            val memArr = json.optJSONArray("memories")
            if (memArr != null) {
                for (i in 0 until memArr.length()) {
                    val item = memArr.optJSONObject(i)
                    if (item != null) {
                        val parsed = SharedMemoryItem.fromJson(item)
                        if (parsed.isActiveCanonical()) {
                            memoriesList.add(parsed)
                        }
                    }
                }
            }

            val reqIds = mutableListOf<String>()
            val reqArr = json.optJSONArray("requestIds")
            if (reqArr != null) {
                for (i in 0 until reqArr.length()) {
                    val idStr = reqArr.optString(i, "")
                    if (idStr.isNotBlank()) reqIds.add(idStr)
                }
            }

            val errList = mutableListOf<String>()
            val errArr = json.optJSONArray("rejectedMutations")
            if (errArr != null) {
                for (i in 0 until errArr.length()) {
                    val errObj = errArr.optJSONObject(i)
                    val reason = errObj?.optString("reason", "Unknown error") ?: "Unknown error"
                    errList.add(reason)
                }
            }

            return MemorySyncBatchResponse(
                success = json.optBoolean("success", isPendingApproval),
                appliedCount = json.optInt("appliedCount", 0),
                conflictsResolved = json.optInt("conflictsResolved", 0),
                memories = memoriesList,
                serverTimestamp = json.optString("serverTimestamp", ""),
                errors = errList,
                status = if (statusStr.isNotBlank()) statusStr else "committed",
                pendingApproval = isPendingApproval,
                queuedCount = json.optInt("queuedCount", reqIds.size),
                requestIds = reqIds
            )
        }
    }
}

data class SharedMemoryResult(
    val success: Boolean,
    val action: String,
    val memory: SharedMemoryItem? = null,
    val memories: List<SharedMemoryItem> = emptyList(),
    val appliedCount: Int = 0,
    val conflictsResolved: Int = 0,
    val error: String? = null,
    val status: String = "committed",
    val pendingApproval: Boolean = false,
    val pendingProposals: List<SharedMemoryItem> = emptyList()
) {
    fun toJsonObject(): JSONObject = JSONObject().apply {
        put("success", success)
        put("action", action)
        put("status", status)
        put("pendingApproval", pendingApproval)
        if (memory != null) put("memory", memory.toJsonObject())
        if (memories.isNotEmpty()) {
            val arr = JSONArray()
            for (m in memories) arr.put(m.toJsonObject())
            put("memories", arr)
        }
        if (pendingProposals.isNotEmpty()) {
            val arr = JSONArray()
            for (p in pendingProposals) arr.put(p.toJsonObject())
            put("pendingProposals", arr)
        }
        if (appliedCount > 0) put("appliedCount", appliedCount)
        if (conflictsResolved > 0) put("conflictsResolved", conflictsResolved)
        if (error != null) put("error", error)
    }
}
