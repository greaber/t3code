package codes.t3.android.data

import android.content.Context
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

private val Context.t3DataStore by preferencesDataStore(name = "t3_android_prefs")

data class T3UserPreferences(
    val alwaysOnSyncEnabled: Boolean = true,
    val notificationsEnabled: Boolean = true,
    val automaticUpdateChecks: Boolean = true,
    val t3LinkConfigJson: String = "",
)

class T3Preferences(private val context: Context) {
    private object Keys {
        val ALWAYS_ON_SYNC = booleanPreferencesKey("always_on_sync")
        val AUTOMATIC_UPDATE_CHECKS = booleanPreferencesKey("automatic_update_checks")
        val NOTIFICATIONS = booleanPreferencesKey("notifications_enabled")
        val T3_LINK_CONFIG_JSON = stringPreferencesKey("t3_link_config_json")
        const val ENVIRONMENT_ID_PREFIX = "server_environment_id."
    }

    val serverEnvironmentIds: Flow<Map<String, String>> = context.t3DataStore.data.map { prefs ->
        buildMap {
            for ((key, value) in prefs.asMap()) {
                if (key.name.startsWith(Keys.ENVIRONMENT_ID_PREFIX) && value is String) {
                    put(key.name.removePrefix(Keys.ENVIRONMENT_ID_PREFIX), value)
                }
            }
        }
    }.distinctUntilChanged()

    suspend fun setServerEnvironmentId(localId: String, environmentId: String?) {
        val key = stringPreferencesKey(Keys.ENVIRONMENT_ID_PREFIX + localId)
        context.t3DataStore.edit { prefs ->
            if (environmentId == null) prefs.remove(key) else prefs[key] = environmentId
        }
    }

    val flow: Flow<T3UserPreferences> = context.t3DataStore.data.map { prefs ->
        T3UserPreferences(
            alwaysOnSyncEnabled = prefs[Keys.ALWAYS_ON_SYNC] ?: true,
            automaticUpdateChecks = prefs[Keys.AUTOMATIC_UPDATE_CHECKS] ?: true,
            notificationsEnabled = prefs[Keys.NOTIFICATIONS] ?: true,
            t3LinkConfigJson = prefs[Keys.T3_LINK_CONFIG_JSON] ?: "",
        )
    }

    suspend fun current(): T3UserPreferences = flow.first()

    suspend fun setAlwaysOnSync(enabled: Boolean) {
        context.t3DataStore.edit { it[Keys.ALWAYS_ON_SYNC] = enabled }
    }

    suspend fun setAutomaticUpdateChecks(enabled: Boolean) {
        context.t3DataStore.edit { it[Keys.AUTOMATIC_UPDATE_CHECKS] = enabled }
    }

    suspend fun setNotificationsEnabled(enabled: Boolean) {
        context.t3DataStore.edit { it[Keys.NOTIFICATIONS] = enabled }
    }

    suspend fun setT3LinkConfigJson(configJson: String) {
        context.t3DataStore.edit { it[Keys.T3_LINK_CONFIG_JSON] = configJson.trim() }
    }
}
