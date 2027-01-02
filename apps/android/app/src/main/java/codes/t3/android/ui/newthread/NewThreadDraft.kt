package codes.t3.android.ui.newthread

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.input.TextFieldValue
import codes.t3.android.protocol.ProviderReasoningEffort
import codes.t3.android.protocol.ThreadLaunchAttempt

/** A thread the user hasn't started yet. It outlives the sheet, so closing the sheet keeps the text. */
internal class NewThreadDraft {
    var prompt by mutableStateOf(TextFieldValue())
    var runtimeMode by mutableStateOf("full-access")
    var useWorktree by mutableStateOf(false)
    val attempt = ThreadLaunchAttempt()

    var environmentId by mutableStateOf<String?>(null)
        private set
    var projectId by mutableStateOf<String?>(null)
    var instanceId by mutableStateOf<String?>(null)
        private set
    var model by mutableStateOf<String?>(null)
        private set
    private val efforts = mutableStateMapOf<Pair<String, String>, String?>()

    fun selectEnvironment(id: String) {
        if (id == environmentId) return
        environmentId = id
        projectId = null
        instanceId = null
        model = null
        efforts.clear()
    }

    fun selectModel(instance: String, slug: String?) {
        instanceId = instance
        model = slug
    }

    fun effort(instance: String, model: String, offered: ProviderReasoningEffort): String? {
        val key = instance to model
        val chosen = efforts[key]
        val available = key in efforts && (chosen == null || offered.choices.any { it.id == chosen })
        return if (available) chosen else offered.initialValue
    }

    fun selectEffort(instance: String, model: String, value: String?) {
        efforts[instance to model] = value
    }

    /**
     * Settles the defaults on screen, so a later server update can't swap them while the user types.
     * [instance] is null while no provider is ready, which leaves the choice open.
     */
    fun keepDefaults(environment: String?, project: String?, instance: String?, slug: String?) {
        if (environmentId == null) environmentId = environment
        if (environmentId != environment) return
        if (projectId == null) projectId = project
        if (instanceId == null) instanceId = instance
        if (instance != null && instanceId == instance && model == null) model = slug
    }
}
