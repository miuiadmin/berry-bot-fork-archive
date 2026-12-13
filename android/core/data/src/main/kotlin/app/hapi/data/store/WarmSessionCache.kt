package app.hapi.data.store

import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.window.estimateRowBytes
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.MessagesResponse
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.encodeToStream

/** Compact index entry for one prewarmed session page (no message body loaded). */
@Serializable
data class WarmSessionIndexEntry(
    val sessionId: String,
    val version: String,
    val bytes: Long,
    val lruAt: Long,
)

/** Loaded warm cache entry returned for provisional cold paint (`coldPaint`). */
data class WarmSessionPayload(
    val sessionId: String,
    val version: String,
    val response: MessagesResponse,
    val bytes: Long,
)

@Serializable
private data class WarmIndexDocument(
    val version: Int = INDEX_VERSION,
    val entries: Map<String, WarmSessionIndexEntry> = emptyMap(),
) {
    companion object {
        const val INDEX_VERSION = 1
    }
}

/**
 * Isolated disk cache for speculative prewarmed first-paint pages (port of Web
 * `warmSessionCache.ts` + `timelineCache.ts` warm scope).
 *
 * Isolation guarantee: lives in its own directory (e.g. `warm-windows/`) and
 * NEVER reads, writes, or evicts [WindowSnapshots] (`windows/`).
 *
 * Budget enforcement: caps entries to [WARM_BUDGET] (`perScope = 50`,
 * `perWindowBytes = 1 MiB`, `totalBytes = 8 MiB`). Version checks
 * ([hasVersion]) consult the compact index file (`index.json`) only and never
 * deserialize message bodies.
 */
class WarmSessionCache(
    private val dir: File,
    private val budget: WarmBudget = WARM_BUDGET,
    private val json: Json = HapiJson,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val clockMs: () -> Long = System::currentTimeMillis,
) {
    private val mutex = Mutex()
    private var loadedIndex: MutableMap<String, WarmSessionIndexEntry>? = null
    private var lastLruAt: Long = 0L

    /** Body file deserializations completed; exposed for unit tests verifying index-only [hasVersion]. */
    @Volatile
    internal var bodyReadCount: Int = 0
        private set

    /**
     * Index-only version probe (port of Web `hasWarmSessionPage`): returns
     * `true` iff [sessionId] is present in the compact index with [version] and
     * its body file still exists on disk — WITHOUT deserializing the body.
     */
    suspend fun hasVersion(sessionId: String, version: String): Boolean = mutex.withLock {
        if (sessionId.isEmpty() || version.isEmpty()) return@withLock false
        withContext(io) {
            val index = ensureIndexLoaded()
            val entry = index[sessionId] ?: return@withContext false
            if (entry.version != version) return@withContext false
            if (!bodyFileFor(sessionId).isFile) {
                index.remove(sessionId)
                writeIndexBlocking(index)
                return@withContext false
            }
            true
        }
    }

    /** Returns compact index inventory (sessionId, version, bytes, lruAt) without reading bodies. */
    suspend fun listInventory(): List<WarmSessionIndexEntry> = mutex.withLock {
        withContext(io) {
            ensureIndexLoaded().values.sortedByDescending { it.lruAt }
        }
    }

    /**
     * Persist a speculative warm first-paint [response] for [sessionId] under
     * [version]. Rejects payloads exceeding [WarmBudget.perWindowBytes] and
     * evicts oldest LRU entries to keep count <= [WarmBudget.perScope] and
     * total bytes <= [WarmBudget.totalBytes].
     */
    suspend fun save(
        sessionId: String,
        version: String,
        response: MessagesResponse,
    ): Boolean = mutex.withLock {
        if (sessionId.isEmpty() || version.isEmpty()) return@withLock false
        val estimatedBytes = estimateWarmResponseBytes(response, budget.perWindowBytes + 1L)
        if (estimatedBytes > budget.perWindowBytes) return@withLock false
        withContext(io) {
            val encoded = json.encodeToString(MessagesResponse.serializer(), response).toByteArray(Charsets.UTF_8)
            val measuredBytes = maxOf(estimatedBytes, encoded.size.toLong())
            if (measuredBytes > budget.perWindowBytes) return@withContext false

            val index = ensureIndexLoaded()
            dir.mkdirs()
            writeBytesAtomic(bodyFileFor(sessionId), encoded)
            index[sessionId] = WarmSessionIndexEntry(
                sessionId = sessionId,
                version = version,
                bytes = measuredBytes,
                lruAt = nextLruAt(),
            )
            evictToBudgetBlocking(index, protectSessionId = sessionId)
            writeIndexBlocking(index)
            true
        }
    }

    /**
     * Load a prewarmed response for cold provisional paint (`coldPaint`).
     * Updates LRU recency on hit; cleans up corrupt or missing entries.
     */
    suspend fun load(sessionId: String): WarmSessionPayload? = mutex.withLock {
        if (sessionId.isEmpty()) return@withLock null
        withContext(io) {
            val index = ensureIndexLoaded()
            val entry = index[sessionId] ?: return@withContext null
            val file = bodyFileFor(sessionId)
            if (!file.isFile) {
                index.remove(sessionId)
                writeIndexBlocking(index)
                return@withContext null
            }
            try {
                bodyReadCount += 1
                val response = json.decodeFromString(MessagesResponse.serializer(), file.readText())
                index[sessionId] = entry.copy(lruAt = nextLruAt())
                writeIndexBlocking(index)
                WarmSessionPayload(
                    sessionId = sessionId,
                    version = entry.version,
                    response = response,
                    bytes = entry.bytes,
                )
            } catch (_: Exception) {
                file.delete()
                index.remove(sessionId)
                writeIndexBlocking(index)
                null
            }
        }
    }

    /** Remove a single session's warm entry (body + index). */
    suspend fun delete(sessionId: String) = mutex.withLock {
        withContext(io) {
            val index = ensureIndexLoaded()
            bodyFileFor(sessionId).delete()
            if (index.remove(sessionId) != null) {
                writeIndexBlocking(index)
            }
        }
    }

    /** Wipe all warm cache entries in this directory (never touches sibling snapshot dirs). */
    suspend fun clear() = mutex.withLock {
        withContext(io) {
            loadedIndex = LinkedHashMap()
            if (!dir.isDirectory) return@withContext
            dir.listFiles()?.forEach { file ->
                if (file.isFile && (file.name.endsWith(BODY_SUFFIX) || file.name == INDEX_FILE || file.name.endsWith(".tmp"))) {
                    file.delete()
                }
            }
        }
    }

    /**
     * Convenience wrapper around [fitsWarmPrefix] using this cache's [budget]
     * and compact index sizes.
     */
    suspend fun fitsPrefix(versions: Map<String, String>, sessionId: String): Boolean {
        val sizes = listInventory().associate { it.sessionId to it.bytes }
        return fitsWarmPrefix(versions, sizes, sessionId, budget)
    }

    private fun nextLruAt(): Long {
        lastLruAt = maxOf(clockMs(), lastLruAt + 1L)
        return lastLruAt
    }

    private fun ensureIndexLoaded(): MutableMap<String, WarmSessionIndexEntry> {
        loadedIndex?.let { return it }
        val file = File(dir, INDEX_FILE)
        val parsed = if (file.isFile) {
            runCatching {
                json.decodeFromString(WarmIndexDocument.serializer(), file.readText()).entries
            }.getOrNull()
        } else {
            null
        }
        val map = LinkedHashMap<String, WarmSessionIndexEntry>()
        if (parsed != null) {
            for ((k, v) in parsed) {
                map[k] = v
                if (v.lruAt > lastLruAt) lastLruAt = v.lruAt
            }
        }
        loadedIndex = map
        return map
    }

    private fun evictToBudgetBlocking(
        index: MutableMap<String, WarmSessionIndexEntry>,
        protectSessionId: String,
    ) {
        var totalBytes = index.values.sumOf { it.bytes }
        if (index.size <= budget.perScope && totalBytes <= budget.totalBytes) return
        val victims = index.values
            .filter { it.sessionId != protectSessionId }
            .sortedBy { it.lruAt }
        for (victim in victims) {
            if (index.size <= budget.perScope && totalBytes <= budget.totalBytes) break
            index.remove(victim.sessionId)
            bodyFileFor(victim.sessionId).delete()
            totalBytes -= victim.bytes
        }
    }

    @OptIn(ExperimentalSerializationApi::class)
    private fun writeIndexBlocking(index: Map<String, WarmSessionIndexEntry>) {
        dir.mkdirs()
        val target = File(dir, INDEX_FILE)
        val temp = File(dir, "$INDEX_FILE.tmp")
        BufferedOutputStream(FileOutputStream(temp)).use { stream ->
            json.encodeToStream(WarmIndexDocument.serializer(), WarmIndexDocument(entries = index), stream)
            stream.flush()
        }
        swapAtomic(temp, target)
    }

    private fun writeBytesAtomic(target: File, bytes: ByteArray) {
        val temp = File(dir, "${target.name}.tmp")
        FileOutputStream(temp).use { out ->
            out.write(bytes)
            out.flush()
        }
        swapAtomic(temp, target)
    }

    private fun swapAtomic(temp: File, target: File) {
        if (!temp.renameTo(target)) {
            target.delete()
            temp.renameTo(target)
        }
    }

    private fun bodyFileFor(sessionId: String): File {
        val digest = MessageDigest.getInstance("SHA-256").digest(sessionId.toByteArray())
        val name = digest.joinToString("") { "%02x".format(it) }.take(32)
        return File(dir, name + BODY_SUFFIX)
    }

    companion object {
        private const val INDEX_FILE = "index.json"
        private const val BODY_SUFFIX = ".warm.json"

        /** Structured UTF-16 byte estimate matching Web `estimateStructuredBytes` on [MessagesResponse]. */
        fun estimateWarmResponseBytes(response: MessagesResponse, cap: Long = WARM_BUDGET.perWindowBytes + 1L): Long {
            var total = 128L // MessagesResponse + MessagesPage envelope
            val rowCap = cap.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
            for (wire in response.messages) {
                total += estimateRowBytes(wire.asWindowMessage(), rowCap).toLong()
                if (total > cap) return total
            }
            return total
        }
    }
}
