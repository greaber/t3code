package codes.t3.android.data

import android.content.Context
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

private val Context.t3DataStore by preferencesDataStore(name = "t3_android_prefs")

data class T3UserPreferences(
    val alwaysOnSyncEnabled: Boolean = true,
    val notificationsEnabled: Boolean = true,
)

class T3Preferences(private val context: Context) {
    private object Keys {
        val ALWAYS_ON_SYNC = booleanPreferencesKey("always_on_sync")
        val NOTIFICATIONS = booleanPreferencesKey("notifications_enabled")
    }

    val flow: Flow<T3UserPreferences> = context.t3DataStore.data.map { prefs ->
        T3UserPreferences(
            alwaysOnSyncEnabled = prefs[Keys.ALWAYS_ON_SYNC] ?: true,
            notificationsEnabled = prefs[Keys.NOTIFICATIONS] ?: true,
        )
    }

    suspend fun current(): T3UserPreferences = flow.first()

    suspend fun setAlwaysOnSync(enabled: Boolean) {
        context.t3DataStore.edit { it[Keys.ALWAYS_ON_SYNC] = enabled }
    }

    suspend fun setNotificationsEnabled(enabled: Boolean) {
        context.t3DataStore.edit { it[Keys.NOTIFICATIONS] = enabled }
    }
}
