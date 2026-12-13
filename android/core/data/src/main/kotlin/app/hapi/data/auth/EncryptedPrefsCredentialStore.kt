// security-crypto 1.1.0 deprecated the whole artifact with no AndroidX
// replacement; it remains the sanctioned Keystore-backed prefs wrapper, and
// the CredentialStore seam is exactly the swap point when we outgrow it.
@file:Suppress("DEPRECATION")

package app.hapi.data.auth

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.UserNotAuthenticatedException
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import app.hapi.protocol.wire.HapiJson
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.KeyStoreException
import javax.crypto.AEADBadTagException
import kotlinx.serialization.encodeToString

/**
 * Classifies exceptions thrown while opening or accessing an
 * [EncryptedSharedPreferences] file.
 */
internal enum class EncryptedPrefsFailureKind {
    /** Permanent ciphertext, Tink keyset protobuf, or Keystore key invalidation. */
    PERMANENT_CORRUPTION,

    /** Transient lockscreen / Keystore daemon unavailability — preserve file and retry later. */
    TRANSIENT_UNAVAILABLE,
}

/**
 * Inspects [throwable] and its cause chain to distinguish permanent encrypted-prefs
 * corruption from transient Keystore / lockscreen unavailability.
 *
 * Precedence matters because:
 * - [UserNotAuthenticatedException] and [KeyStoreException] both subclass
 *   [GeneralSecurityException], yet represent transient unavailability.
 * - `EncryptedSharedPreferences` wraps Tink's [GeneralSecurityException]
 *   (including [AEADBadTagException] and `AeadWrapper` `"decryption failed"`)
 *   inside a [SecurityException], so permanent corruption causes must take
 *   precedence over an outer [SecurityException].
 */
internal fun classifyEncryptedPrefsFailure(throwable: Throwable): EncryptedPrefsFailureKind? {
    val chain = causeChain(throwable)
    if (chain.any { it.isUserNotAuthenticated() }) {
        return EncryptedPrefsFailureKind.TRANSIENT_UNAVAILABLE
    }
    if (chain.any { it.isExplicitPermanentCorruption() }) {
        return EncryptedPrefsFailureKind.PERMANENT_CORRUPTION
    }
    if (chain.any { it.isKeyStoreException() }) {
        return EncryptedPrefsFailureKind.TRANSIENT_UNAVAILABLE
    }
    if (chain.any { it is GeneralSecurityException }) {
        return EncryptedPrefsFailureKind.PERMANENT_CORRUPTION
    }
    if (chain.any { it is SecurityException }) {
        return EncryptedPrefsFailureKind.TRANSIENT_UNAVAILABLE
    }
    return null
}

private fun causeChain(root: Throwable): List<Throwable> {
    val seen = LinkedHashSet<Throwable>()
    val result = ArrayList<Throwable>(4)
    var current: Throwable? = root
    while (current != null && seen.add(current) && result.size < 16) {
        result.add(current)
        current = current.cause
    }
    return result
}

private fun Throwable.isUserNotAuthenticated(): Boolean =
    this is UserNotAuthenticatedException || javaClass.simpleName == "UserNotAuthenticatedException"

private fun Throwable.isKeyPermanentlyInvalidated(): Boolean =
    this is KeyPermanentlyInvalidatedException || javaClass.simpleName == "KeyPermanentlyInvalidatedException"

private fun Throwable.isExplicitPermanentCorruption(): Boolean =
    this is AEADBadTagException ||
        isKeyPermanentlyInvalidated() ||
        javaClass.simpleName == "InvalidProtocolBufferException"

private fun Throwable.isKeyStoreException(): Boolean =
    this is KeyStoreException || javaClass.simpleName == "KeyStoreException"

internal fun deleteEncryptedPrefsXml(context: Context, fileName: String) {
    runCatching { context.deleteSharedPreferences(fileName) }
    val prefsDir = File(context.dataDir, "shared_prefs")
    runCatching { File(prefsDir, "$fileName.xml").delete() }
    runCatching { File(prefsDir, "$fileName.xml.bak").delete() }
}

internal fun deleteAndroidKeystoreEntry(alias: String) {
    runCatching {
        val keyStore = KeyStore.getInstance("AndroidKeyStore")
        keyStore.load(null)
        if (keyStore.containsAlias(alias)) {
            keyStore.deleteEntry(alias)
        }
    }
}

/**
 * Synchronized lazy wrapper around [EncryptedSharedPreferences] that replaces
 * `by lazy`:
 * - Never caches a failed open attempt (subsequent calls after unlock retry cleanly).
 * - On [EncryptedPrefsFailureKind.PERMANENT_CORRUPTION], deletes the corrupted
 *   `shared_prefs/<fileName>.xml`, rebuilds an empty encrypted store, and returns
 *   `null` on reads (or retries once on writes).
 * - On [EncryptedPrefsFailureKind.TRANSIENT_UNAVAILABLE], preserves the file on
 *   disk, clears any in-memory handle without caching failure, and returns `null`
 *   on reads.
 */
internal class ResilientEncryptedPrefs(
    private val openPrefs: () -> SharedPreferences,
    private val deleteCorruptedFile: () -> Unit,
    private val deleteCorruptedMasterKey: () -> Unit = {},
) {
    private val lock = Any()
    private var cached: SharedPreferences? = null

    private fun getOrCreateLocked(): SharedPreferences {
        cached?.let { return it }
        return openPrefs().also { cached = it }
    }

    private fun resetAndRebuildLocked(cause: Throwable): SharedPreferences? {
        cached = null
        runCatching { deleteCorruptedFile() }
        if (causeChain(cause).any { it.isKeyPermanentlyInvalidated() }) {
            runCatching { deleteCorruptedMasterKey() }
        }
        return try {
            openPrefs().also { cached = it }
        } catch (rebuildError: Throwable) {
            if (classifyEncryptedPrefsFailure(rebuildError) == EncryptedPrefsFailureKind.PERMANENT_CORRUPTION) {
                runCatching { deleteCorruptedFile() }
                runCatching { deleteCorruptedMasterKey() }
                runCatching { openPrefs() }.getOrNull()?.also { cached = it }
            } else {
                null
            }
        }
    }

    fun <T> read(block: (SharedPreferences) -> T?): T? = synchronized(lock) {
        try {
            block(getOrCreateLocked())
        } catch (t: Throwable) {
            when (classifyEncryptedPrefsFailure(t)) {
                EncryptedPrefsFailureKind.PERMANENT_CORRUPTION -> {
                    resetAndRebuildLocked(t)
                    null
                }
                EncryptedPrefsFailureKind.TRANSIENT_UNAVAILABLE -> {
                    cached = null
                    null
                }
                null -> throw t
            }
        }
    }

    fun write(block: (SharedPreferences) -> Boolean): Boolean = synchronized(lock) {
        try {
            block(getOrCreateLocked())
        } catch (t: Throwable) {
            when (classifyEncryptedPrefsFailure(t)) {
                EncryptedPrefsFailureKind.PERMANENT_CORRUPTION -> {
                    val rebuilt = resetAndRebuildLocked(t) ?: return false
                    try {
                        block(rebuilt)
                    } catch (retryError: Throwable) {
                        if (classifyEncryptedPrefsFailure(retryError) != null) false else throw retryError
                    }
                }
                EncryptedPrefsFailureKind.TRANSIENT_UNAVAILABLE -> {
                    cached = null
                    false
                }
                null -> throw t
            }
        }
    }

    fun writeOrThrowIo(failureMessage: String, block: (SharedPreferences) -> Boolean) {
        synchronized(lock) {
            val committed = try {
                block(getOrCreateLocked())
            } catch (t: Throwable) {
                when (classifyEncryptedPrefsFailure(t)) {
                    EncryptedPrefsFailureKind.PERMANENT_CORRUPTION -> {
                        val rebuilt = resetAndRebuildLocked(t)
                            ?: throw IOException(failureMessage, t)
                        try {
                            block(rebuilt)
                        } catch (retryError: Throwable) {
                            if (classifyEncryptedPrefsFailure(retryError) != null) {
                                throw IOException(failureMessage, retryError)
                            }
                            throw retryError
                        }
                    }
                    EncryptedPrefsFailureKind.TRANSIENT_UNAVAILABLE -> {
                        cached = null
                        throw IOException(failureMessage, t)
                    }
                    null -> throw t
                }
            }
            if (!committed) throw IOException(failureMessage)
        }
    }
}

/**
 * [CredentialStore] backed by `EncryptedSharedPreferences` (AES256-GCM values,
 * AES256-SIV keys, Keystore-held master key), per the contract's storage
 * guidance (`docs/api/client-contract/auth.md#credential-storage-guidance`).
 *
 * One preference entry per hub: key = normalized hub origin, value =
 * [HubCredentials] as JSON. Construction of the underlying prefs (Keystore
 * access + file decrypt) is deferred to first use and can block — like every
 * [CredentialStore] operation, call from a background thread.
 *
 * Writes use `commit()` (synchronous) on purpose: a lost credential write
 * costs a re-pair, which is far worse than the few ms of blocking on the
 * calling (already-background) thread.
 */
class EncryptedPrefsCredentialStore private constructor(
    private val store: ResilientEncryptedPrefs,
) : CredentialStore {

    constructor(
        context: Context,
        fileName: String = DEFAULT_FILE_NAME,
    ) : this(
        store = createResilientPrefs(context.applicationContext, fileName),
    )

    internal constructor(
        openPrefs: () -> SharedPreferences,
        deleteCorruptedFile: () -> Unit,
        deleteCorruptedMasterKey: () -> Unit = {},
    ) : this(
        store = ResilientEncryptedPrefs(
            openPrefs = openPrefs,
            deleteCorruptedFile = deleteCorruptedFile,
            deleteCorruptedMasterKey = deleteCorruptedMasterKey,
        ),
    )

    override fun get(hubUrl: String): HubCredentials? {
        val raw = store.read { prefs -> prefs.getString(credentialKey(hubUrl), null) } ?: return null
        return try {
            HapiJson.decodeFromString<HubCredentials>(raw)
        } catch (_: Exception) {
            null
        }
    }

    override fun set(credentials: HubCredentials) {
        val key = credentialKey(credentials.hubUrl)
        val encoded = HapiJson.encodeToString(credentials)
        store.write { prefs ->
            prefs.edit().putString(key, encoded).commit()
        }
    }

    override fun delete(hubUrl: String) {
        val key = credentialKey(hubUrl)
        store.write { prefs ->
            prefs.edit().remove(key).commit()
        }
    }

    companion object {
        // Keep the two backup rule XML files in sync with this filename.
        const val DEFAULT_FILE_NAME: String = "hapi_credentials"

        private fun createResilientPrefs(
            appContext: Context,
            fileName: String,
        ): ResilientEncryptedPrefs = ResilientEncryptedPrefs(
            openPrefs = {
                val masterKey = MasterKey.Builder(appContext)
                    .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                    .build()
                EncryptedSharedPreferences.create(
                    appContext,
                    fileName,
                    masterKey,
                    EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                    EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
                )
            },
            deleteCorruptedFile = { deleteEncryptedPrefsXml(appContext, fileName) },
            deleteCorruptedMasterKey = { deleteAndroidKeystoreEntry(MasterKey.DEFAULT_MASTER_KEY_ALIAS) },
        )
    }
}
