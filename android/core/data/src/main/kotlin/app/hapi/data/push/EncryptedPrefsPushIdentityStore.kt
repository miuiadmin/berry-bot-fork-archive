@file:Suppress("DEPRECATION")

package app.hapi.data.push

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import app.hapi.data.auth.ResilientEncryptedPrefs
import app.hapi.data.auth.deleteAndroidKeystoreEntry
import app.hapi.data.auth.deleteEncryptedPrefsXml
import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.encodeToString

/** Dedicated Keystore alias and preferences, excluded from cloud backup and device transfer. */
class EncryptedPrefsPushIdentityStore private constructor(
    private val store: ResilientEncryptedPrefs,
) : PushIdentityStore {

    constructor(context: Context) : this(
        store = createResilientPrefs(context.applicationContext),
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

    override fun read(): PushIdentity? {
        val raw = store.read { prefs -> prefs.getString(IDENTITY_KEY, null) } ?: return null
        return try {
            HapiJson.decodeFromString<PushIdentity>(raw)
        } catch (_: Exception) {
            null
        }
    }

    override fun write(identity: PushIdentity) {
        val encoded = HapiJson.encodeToString(identity)
        store.writeOrThrowIo("Could not persist push identity") { prefs ->
            prefs.edit().putString(IDENTITY_KEY, encoded).commit()
        }
    }

    companion object {
        // Keep the two backup rule XML files in sync with this filename.
        const val FILE_NAME = "hapi_push_identity"
        private const val MASTER_KEY_ALIAS = "hapi_push_identity_master_key"
        private const val IDENTITY_KEY = "identity"

        private fun createResilientPrefs(appContext: Context): ResilientEncryptedPrefs =
            ResilientEncryptedPrefs(
                openPrefs = {
                    val masterKey = MasterKey.Builder(appContext, MASTER_KEY_ALIAS)
                        .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                        .build()
                    EncryptedSharedPreferences.create(
                        appContext,
                        FILE_NAME,
                        masterKey,
                        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
                    )
                },
                deleteCorruptedFile = { deleteEncryptedPrefsXml(appContext, FILE_NAME) },
                deleteCorruptedMasterKey = { deleteAndroidKeystoreEntry(MASTER_KEY_ALIAS) },
            )
    }
}
