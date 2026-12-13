package app.hapi.data.auth

import android.content.SharedPreferences
import app.hapi.data.RecordingAuthEvents
import app.hapi.data.fakeJwt
import app.hapi.data.push.EncryptedPrefsPushIdentityStore
import app.hapi.data.push.PushIdentity
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStoreException
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.AEADBadTagException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

private class InvalidProtocolBufferException(message: String) : IOException(message)
private class KeyPermanentlyInvalidatedException(message: String) : GeneralSecurityException(message)
private class UserNotAuthenticatedException(message: String) : GeneralSecurityException(message)

/**
 * Verifies Keystore / EncryptedSharedPreferences recovery semantics on pure JVM
 * without relying on Android framework stubs:
 * - Permanent corruption wipes the broken XML and rebuilds an empty store.
 * - Transient lockscreen / Keystore unavailability preserves the file, never
 *   caches the failed initialization, and recovers cleanly once unlocked.
 * - [TokenAuthenticator] never crashes or falsely emits terminal auth loss when
 *   the backing [CredentialStore] throws a transient security exception.
 */
class EncryptedPrefsRecoveryTest {

    // --------------------------------------------------- failure classifier --

    @Test
    fun `classifies permanent corruption exceptions including wrapped forms`() {
        assertEquals(
            EncryptedPrefsFailureKind.PERMANENT_CORRUPTION,
            classifyEncryptedPrefsFailure(AEADBadTagException("bad tag")),
        )
        assertEquals(
            EncryptedPrefsFailureKind.PERMANENT_CORRUPTION,
            classifyEncryptedPrefsFailure(KeyPermanentlyInvalidatedException("key rotated")),
        )
        assertEquals(
            EncryptedPrefsFailureKind.PERMANENT_CORRUPTION,
            classifyEncryptedPrefsFailure(InvalidProtocolBufferException("truncated keyset")),
        )
        assertEquals(
            EncryptedPrefsFailureKind.PERMANENT_CORRUPTION,
            classifyEncryptedPrefsFailure(GeneralSecurityException("decryption failed")),
        )
        assertEquals(
            EncryptedPrefsFailureKind.PERMANENT_CORRUPTION,
            classifyEncryptedPrefsFailure(
                SecurityException("Could not decrypt value", AEADBadTagException("tag mismatch")),
            ),
        )
        assertEquals(
            EncryptedPrefsFailureKind.PERMANENT_CORRUPTION,
            classifyEncryptedPrefsFailure(
                SecurityException("Could not decrypt key", GeneralSecurityException("decryption failed")),
            ),
        )
        assertEquals(
            EncryptedPrefsFailureKind.PERMANENT_CORRUPTION,
            classifyEncryptedPrefsFailure(
                KeyStoreException("wrapped", KeyPermanentlyInvalidatedException("invalidated")),
            ),
        )
    }

    @Test
    fun `classifies lockscreen and keystore unavailability as transient`() {
        assertEquals(
            EncryptedPrefsFailureKind.TRANSIENT_UNAVAILABLE,
            classifyEncryptedPrefsFailure(UserNotAuthenticatedException("device locked")),
        )
        assertEquals(
            EncryptedPrefsFailureKind.TRANSIENT_UNAVAILABLE,
            classifyEncryptedPrefsFailure(
                SecurityException("locked", UserNotAuthenticatedException("unlock required")),
            ),
        )
        assertEquals(
            EncryptedPrefsFailureKind.TRANSIENT_UNAVAILABLE,
            classifyEncryptedPrefsFailure(KeyStoreException("keystore daemon busy")),
        )
        assertEquals(
            EncryptedPrefsFailureKind.TRANSIENT_UNAVAILABLE,
            classifyEncryptedPrefsFailure(SecurityException("caller not allowed while locked")),
        )
    }

    // -------------------------------------- EncryptedPrefsCredentialStore --

    @Test
    fun `credential store transient lockscreen error preserves file and retries after unlock`() {
        val backing = FakeSharedPreferences()
        val hubUrl = "https://hub.example.test"
        val initialCreds = HubCredentials(hubUrl = hubUrl, accessToken = "secret-a", jwt = "jwt-a")
        backing.putRaw(credentialKey(hubUrl), """{"hubUrl":"$hubUrl","accessToken":"secret-a","jwt":"jwt-a"}""")

        var locked = true
        val opens = AtomicInteger(0)
        val deletes = AtomicInteger(0)

        val store = EncryptedPrefsCredentialStore(
            openPrefs = {
                opens.incrementAndGet()
                if (locked) throw UserNotAuthenticatedException("screen locked")
                backing
            },
            deleteCorruptedFile = { deletes.incrementAndGet() },
        )

        // While locked: returns null, does NOT delete file, does NOT cache failure.
        assertNull(store.get(hubUrl))
        assertEquals(0, deletes.get())
        assertEquals(1, opens.get())

        // Still locked on second call: retries open rather than caching failure.
        assertNull(store.get(hubUrl))
        assertEquals(0, deletes.get())
        assertEquals(2, opens.get())

        // After unlock: opens cleanly and returns the preserved credentials.
        locked = false
        assertEquals(initialCreds, store.get(hubUrl))
        assertEquals(0, deletes.get())
        assertEquals(3, opens.get())

        // Subsequent reads reuse the synchronized cached instance.
        assertEquals(initialCreds, store.get(hubUrl))
        assertEquals(3, opens.get())
    }

    @Test
    fun `credential store permanent corruption wipes xml, rebuilds empty store, and allows new writes`() {
        var corrupted = true
        var backing = FakeSharedPreferences()
        val deletes = AtomicInteger(0)
        val masterKeyDeletes = AtomicInteger(0)

        val store = EncryptedPrefsCredentialStore(
            openPrefs = {
                if (corrupted) throw AEADBadTagException("restored from another device")
                backing
            },
            deleteCorruptedFile = {
                deletes.incrementAndGet()
                corrupted = false
                backing = FakeSharedPreferences()
            },
            deleteCorruptedMasterKey = { masterKeyDeletes.incrementAndGet() },
        )

        val hubUrl = "https://hub.example.test"
        assertNull(store.get(hubUrl))
        assertEquals(1, deletes.get())
        assertEquals(0, masterKeyDeletes.get())

        val fresh = HubCredentials(hubUrl = hubUrl, accessToken = "fresh-secret", jwt = "fresh-jwt")
        store.set(fresh)
        assertEquals(fresh, store.get(hubUrl))
    }

    @Test
    fun `credential store invalid protobuf and key permanent invalidation both recover`() {
        var failWith: Throwable? = KeyPermanentlyInvalidatedException("biometrics changed")
        var backing = FakeSharedPreferences()
        val fileDeletes = AtomicInteger(0)
        val keyDeletes = AtomicInteger(0)

        val store = EncryptedPrefsCredentialStore(
            openPrefs = {
                failWith?.let { throw it }
                backing
            },
            deleteCorruptedFile = {
                fileDeletes.incrementAndGet()
                failWith = null
                backing = FakeSharedPreferences()
            },
            deleteCorruptedMasterKey = { keyDeletes.incrementAndGet() },
        )

        assertNull(store.get("https://hub.example.test"))
        assertEquals(1, fileDeletes.get())
        assertEquals(1, keyDeletes.get())

        // Simulate mid-read wrapped corruption (Tink AeadWrapper -> SecurityException).
        backing.readFailure = SecurityException("Could not decrypt value", InvalidProtocolBufferException("bad proto"))
        assertNull(store.get("https://hub.example.test"))
        assertEquals(2, fileDeletes.get())
    }

    // ------------------------------------ EncryptedPrefsPushIdentityStore --

    @Test
    fun `push identity store recovers from permanent corruption and preserves file on transient lock`() {
        var locked = true
        var backing = FakeSharedPreferences()
        val deletes = AtomicInteger(0)
        val identity = PushIdentity(
            deviceId = "dev-1",
            pushKey = "QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUE=",
        )

        val store = EncryptedPrefsPushIdentityStore(
            openPrefs = {
                if (locked) throw KeyStoreException("keystore locked")
                backing
            },
            deleteCorruptedFile = {
                deletes.incrementAndGet()
                backing = FakeSharedPreferences()
            },
        )

        // Transient failure on read: returns null without deleting file.
        assertNull(store.read())
        assertEquals(0, deletes.get())

        // Transient failure on write: throws IOException without deleting file.
        assertFailsWith<IOException> { store.write(identity) }
        assertEquals(0, deletes.get())

        // Unlock: write and read succeed.
        locked = false
        store.write(identity)
        assertEquals(identity, store.read())

        // Permanent corruption during read wipes and rebuilds cleanly.
        backing.readFailure = SecurityException("Could not decrypt value", AEADBadTagException("corrupt"))
        assertNull(store.read())
        assertEquals(1, deletes.get())

        // Rebuilt empty store accepts fresh writes.
        store.write(identity)
        assertEquals(identity, store.read())
    }

    // ----------------------------------------- TokenAuthenticator safety --

    @Test
    fun `token authenticator absorbs credential store security exceptions without crashing or signing out`() {
        val server = MockWebServer()
        server.start()
        try {
            val hubUrl = server.url("/").toString().removeSuffix("/")
            val events = RecordingAuthEvents()
            val failingGetStore = object : CredentialStore {
                override fun get(hubUrl: String): HubCredentials? {
                    throw SecurityException("keystore locked")
                }

                override fun set(credentials: HubCredentials) = Unit
                override fun delete(hubUrl: String) = Unit
            }

            val authenticator = TokenAuthenticator(hubUrl, failingGetStore, OkHttpClient(), events)
            assertNull(authenticator.currentJwt())
            assertNull(runBlocking { authenticator.ensureFreshToken() })
            assertTrue(events.events.isEmpty(), "transient store exception must not emit MISSING_CREDENTIALS")
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `token authenticator keeps refreshed jwt in memory when credential store set throws`() {
        val server = MockWebServer()
        server.start()
        try {
            val hubUrl = server.url("/").toString().removeSuffix("/")
            val freshJwt = fakeJwt(expSeconds = 4_100_000_000)
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "application/json")
                    .setBody("""{"token":"$freshJwt","user":{"id":1,"firstName":"User"}}"""),
            )
            val events = RecordingAuthEvents()
            val creds = HubCredentials(hubUrl = hubUrl, accessToken = "pair-secret", jwt = "stale")
            val writeFailingStore = object : CredentialStore {
                override fun get(hubUrl: String): HubCredentials = creds
                override fun set(credentials: HubCredentials) {
                    throw SecurityException("transient write failure")
                }

                override fun delete(hubUrl: String) = Unit
            }

            val authenticator = TokenAuthenticator(hubUrl, writeFailingStore, OkHttpClient(), events)
            val refreshed = runBlocking { authenticator.ensureFreshToken() }

            assertNotNull(refreshed)
            assertEquals(freshJwt, refreshed)
            assertEquals(freshJwt, authenticator.currentJwt())
            assertTrue(events.events.isEmpty())
        } finally {
            server.shutdown()
        }
    }
}

/** Minimal pure-JVM [SharedPreferences] fake with injectable read/write failures. */
private class FakeSharedPreferences : SharedPreferences {
    private val map = LinkedHashMap<String, Any?>()
    var readFailure: Throwable? = null
    var writeFailure: Throwable? = null

    fun putRaw(key: String, value: String) {
        map[key] = value
    }

    override fun getAll(): MutableMap<String, *> = LinkedHashMap(map)

    override fun getString(key: String?, defValue: String?): String? {
        readFailure?.let { throw it }
        return (map[key] as? String) ?: defValue
    }

    @Suppress("UNCHECKED_CAST")
    override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
        (map[key] as? MutableSet<String>) ?: defValues

    override fun getInt(key: String?, defValue: Int): Int = (map[key] as? Int) ?: defValue
    override fun getLong(key: String?, defValue: Long): Long = (map[key] as? Long) ?: defValue
    override fun getFloat(key: String?, defValue: Float): Float = (map[key] as? Float) ?: defValue
    override fun getBoolean(key: String?, defValue: Boolean): Boolean = (map[key] as? Boolean) ?: defValue
    override fun contains(key: String?): Boolean = map.containsKey(key)

    override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
        private val pending = LinkedHashMap<String, Any?>()
        private val removals = HashSet<String>()
        private var clearAll = false

        override fun putString(key: String?, value: String?): SharedPreferences.Editor = apply {
            if (key != null) {
                pending[key] = value
                removals.remove(key)
            }
        }

        override fun putStringSet(key: String?, values: MutableSet<String>?): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = values
        }

        override fun putInt(key: String?, value: Int): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = value
        }

        override fun putLong(key: String?, value: Long): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = value
        }

        override fun putFloat(key: String?, value: Float): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = value
        }

        override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = value
        }

        override fun remove(key: String?): SharedPreferences.Editor = apply {
            if (key != null) {
                removals.add(key)
                pending.remove(key)
            }
        }

        override fun clear(): SharedPreferences.Editor = apply {
            clearAll = true
            pending.clear()
            removals.clear()
        }

        override fun commit(): Boolean {
            writeFailure?.let { throw it }
            if (clearAll) map.clear()
            removals.forEach { map.remove(it) }
            map.putAll(pending)
            return true
        }

        override fun apply() {
            commit()
        }
    }

    override fun registerOnSharedPreferenceChangeListener(
        listener: SharedPreferences.OnSharedPreferenceChangeListener?,
    ) = Unit

    override fun unregisterOnSharedPreferenceChangeListener(
        listener: SharedPreferences.OnSharedPreferenceChangeListener?,
    ) = Unit
}
