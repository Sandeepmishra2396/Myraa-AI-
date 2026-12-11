package com.myraa.companion.capabilities

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.util.UUID

/**
 * SharedMemoryAdapter
 * Phase 24 — Shared MYRAA Memory
 *
 * Android-side capability adapter for Shared Memory operations:
 * - Sanitizes outgoing text via MobileContextSanitizer (preventing password/OTP leaks).
 * - Handles 'get', 'create', 'update', 'delete', 'search', 'sync' capability requests.
 * - Enqueues mutations to SharedMemoryQueue when offline for deterministic batch sync.
 */
class SharedMemoryAdapter @JvmOverloads constructor(
    private val context: Context? = null,
    private val memoryQueue: SharedMemoryQueue = SharedMemoryQueue()
) {
    companion object {
        private const val TAG = "SharedMemoryAdapter"
    }

    // In-memory cache of latest server-synced canonical active memories ONLY
    private val _cachedMemories = mutableListOf<SharedMemoryItem>()
    // Separate queue/cache for unapproved pending_approval proposals (NEVER returned as active memories)
    private val _pendingProposals = mutableListOf<SharedMemoryItem>()

    fun updateCache(memories: List<SharedMemoryItem>) {
        val activeCanonical = memories.filter { it.isActiveCanonical() }
        val pendingOnly = memories.filter { it.status == "pending_approval" }
        synchronized(_cachedMemories) {
            _cachedMemories.clear()
            _cachedMemories.addAll(activeCanonical)
        }
        synchronized(_pendingProposals) {
            _pendingProposals.clear()
            _pendingProposals.addAll(pendingOnly)
        }
        Log.i(TAG, "Updated local memory cache: ${activeCanonical.size} active memories, ${pendingOnly.size} pending proposals.")
    }

    fun getCachedMemories(): List<SharedMemoryItem> {
        synchronized(_cachedMemories) {
            return _cachedMemories.filter { it.isActiveCanonical() }
        }
    }

    fun getPendingProposals(): List<SharedMemoryItem> {
        synchronized(_pendingProposals) {
            return _pendingProposals.toList()
        }
    }

    fun getQueue(): SharedMemoryQueue = memoryQueue

    /**
     * Executes a shared memory capability call.
     */
    suspend fun execute(args: JSONObject): AndroidCapabilityResult {
        val action = args.optString("action", "get").lowercase()

        return try {
            when (action) {
                "pending" -> {
                    synchronized(_pendingProposals) {
                        AndroidCapabilityResult.success(
                            SharedMemoryResult(
                                success = true,
                                action = "pending",
                                status = "pending_approval",
                                pendingApproval = _pendingProposals.isNotEmpty(),
                                pendingProposals = _pendingProposals.toList()
                            ).toJsonObject()
                        )
                    }
                }

                "get", "recall" -> {
                    val id = args.optString("id", "")
                    val projectId = args.optString("projectId", "").trim()
                    val knowledgeType = args.optString("knowledgeType", "").trim()
                    synchronized(_cachedMemories) {
                        val activeList = _cachedMemories.filter { mem ->
                            mem.isActiveCanonical() &&
                                (knowledgeType.isBlank() || mem.knowledgeType == knowledgeType) &&
                                matchesProjectScope(mem, projectId)
                        }
                        if (id.isNotBlank()) {
                            val match = activeList.find { it.id == id }
                            if (match != null) {
                                AndroidCapabilityResult.success(SharedMemoryResult(true, "get", memory = match).toJsonObject())
                            } else {
                                AndroidCapabilityResult.failure("Memory '$id' not found in active local cache.")
                            }
                        } else {
                            AndroidCapabilityResult.success(
                                SharedMemoryResult(true, "get", memories = activeList).toJsonObject()
                            )
                        }
                    }
                }

                "search" -> {
                    val query = args.optString("query", "").lowercase()
                    val category = args.optString("category", "").lowercase()
                    val projectId = args.optString("projectId", "").trim()
                    val knowledgeType = args.optString("knowledgeType", "").trim()

                    synchronized(_cachedMemories) {
                        val filtered = _cachedMemories
                            .filter { it.isActiveCanonical() }
                            .filter { mem ->
                                val matchesCat = category.isBlank() || mem.category.lowercase() == category
                                val matchesType = knowledgeType.isBlank() || mem.knowledgeType == knowledgeType
                                val matchesProject = matchesProjectScope(mem, projectId)
                                val matchesQ = query.isBlank() || mem.text.lowercase().contains(query) || (mem.key?.lowercase()?.contains(query) == true)
                                matchesCat && matchesType && matchesProject && matchesQ
                            }
                        AndroidCapabilityResult.success(
                            SharedMemoryResult(true, "search", memories = filtered).toJsonObject()
                        )
                    }
                }

                "create", "remember" -> {
                    val category = args.optString("category", "fact")
                    val rawText = args.optString("text", "")
                    val projectId = args.optString("projectId", "").trim().takeIf { it.isNotBlank() }
                    val requestedKnowledgeType = args.optString("knowledgeType", "").trim()
                    if (requestedKnowledgeType == "research_knowledge") {
                        return AndroidCapabilityResult.failure("RESEARCH_KNOWLEDGE_SERVER_ONLY: Clients cannot directly fabricate research_knowledge without server verification and human approval.")
                    }
                    if (rawText.isBlank()) {
                        return AndroidCapabilityResult.failure("MISSING_REQUIRED_FIELDS: Memory text cannot be blank.")
                    }

                    // Local DLP sanitization
                    val sanitizedText = MobileContextSanitizer.sanitizeText(rawText)
                    val mutationId = args.optString("clientMutationId", UUID.randomUUID().toString())
                    val timestamp = args.optString("timestamp", java.time.Instant.now().toString())

                    val op = MemorySyncOperation(
                        clientMutationId = mutationId,
                        operationType = "CREATE",
                        category = category,
                        text = sanitizedText,
                        key = if (args.has("key")) args.getString("key") else null,
                        importance = args.optString("importance", "medium"),
                        confidence = args.optString("confidence", "medium"),
                        timestamp = timestamp,
                        projectId = projectId
                    )

                    memoryQueue.enqueue(op)

                    // Align with backend GoverningMemoryGate: unapproved creations remain
                    // in pending_approval and MUST NOT be exposed in active _cachedMemories.
                    val pendingItem = SharedMemoryItem(
                        id = "pending_${UUID.randomUUID().toString().substring(0, 8)}",
                        category = category,
                        text = sanitizedText,
                        key = op.key,
                        importance = op.importance ?: "medium",
                        confidence = op.confidence ?: "medium",
                        source = "user_explicit",
                        deviceId = "android_companion",
                        deviceType = "android",
                        version = 1,
                        createdAt = timestamp,
                        updatedAt = timestamp,
                        clientMutationId = mutationId,
                        status = "pending_approval",
                        projectId = projectId,
                        memoryScope = if (projectId != null) "project" else "global"
                    )

                    synchronized(_pendingProposals) {
                        _pendingProposals.add(pendingItem)
                    }

                    AndroidCapabilityResult.success(
                        SharedMemoryResult(
                            success = true,
                            action = "create",
                            memory = pendingItem,
                            appliedCount = 0,
                            status = "pending_approval",
                            pendingApproval = true,
                            pendingProposals = listOf(pendingItem)
                        ).toJsonObject()
                    )
                }

                "update" -> {
                    val id = args.optString("id", "")
                    if (id.isBlank()) {
                        return AndroidCapabilityResult.failure("MISSING_MEMORY_ID: Update requires memory ID.")
                    }

                    val rawText = if (args.has("text")) args.getString("text") else null
                    val sanitizedText = rawText?.let { MobileContextSanitizer.sanitizeText(it) }
                    val mutationId = args.optString("clientMutationId", UUID.randomUUID().toString())
                    val timestamp = args.optString("timestamp", java.time.Instant.now().toString())
                    val clientVersion = if (args.has("clientVersion")) args.getInt("clientVersion") else 1

                    val op = MemorySyncOperation(
                        clientMutationId = mutationId,
                        operationType = "UPDATE",
                        memoryId = id,
                        category = if (args.has("category")) args.getString("category") else null,
                        text = sanitizedText,
                        key = if (args.has("key")) args.getString("key") else null,
                        importance = if (args.has("importance")) args.getString("importance") else null,
                        confidence = if (args.has("confidence")) args.getString("confidence") else null,
                        timestamp = timestamp,
                        clientVersion = clientVersion
                    )

                    memoryQueue.enqueue(op)

                    AndroidCapabilityResult.success(
                        SharedMemoryResult(
                            success = true,
                            action = "update",
                            appliedCount = 0,
                            status = "pending_approval",
                            pendingApproval = true
                        ).toJsonObject()
                    )
                }

                "delete" -> {
                    val id = args.optString("id", "")
                    if (id.isBlank()) {
                        return AndroidCapabilityResult.failure("MISSING_MEMORY_ID: Delete requires memory ID.")
                    }

                    val mutationId = args.optString("clientMutationId", UUID.randomUUID().toString())
                    val timestamp = args.optString("timestamp", java.time.Instant.now().toString())

                    val op = MemorySyncOperation(
                        clientMutationId = mutationId,
                        operationType = "DELETE",
                        memoryId = id,
                        timestamp = timestamp
                    )

                    memoryQueue.enqueue(op)

                    AndroidCapabilityResult.success(
                        SharedMemoryResult(
                            success = true,
                            action = "delete",
                            appliedCount = 0,
                            status = "pending_approval",
                            pendingApproval = true
                        ).toJsonObject()
                    )
                }

                "sync" -> {
                    val pending = memoryQueue.peekAll()
                    val activeCount = synchronized(_cachedMemories) { _cachedMemories.count { it.isActiveCanonical() } }
                    val pendingApprovalCount = synchronized(_pendingProposals) { _pendingProposals.size }
                    AndroidCapabilityResult.success(
                        JSONObject().apply {
                            put("success", true)
                            put("action", "sync")
                            put("pendingCount", pending.size)
                            put("pendingApprovalCount", pendingApprovalCount)
                            put("activeCount", activeCount)
                        }
                    )
                }

                else -> AndroidCapabilityResult.failure("UNSUPPORTED_ACTION: Action '$action' is not supported.")
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error executing shared memory action: $action", e)
            AndroidCapabilityResult.failure("EXECUTION_ERROR: ${e.message}")
        }
    }

    private fun matchesProjectScope(mem: SharedMemoryItem, requestedProjectId: String): Boolean {
        val memProj = mem.projectId?.trim() ?: ""
        return if (requestedProjectId.isNotBlank()) {
            if (memProj.isNotEmpty()) {
                memProj == requestedProjectId
            } else {
                // Project-scoped items without projectId never match an explicit project query
                mem.memoryScope != "project"
            }
        } else {
            // Without an explicit project context, keep project-scoped research_knowledge isolated
            !(mem.knowledgeType == "research_knowledge" && mem.memoryScope == "project" && memProj.isNotEmpty())
        }
    }
}
