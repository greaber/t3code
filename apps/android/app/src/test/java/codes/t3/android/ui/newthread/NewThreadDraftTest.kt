package codes.t3.android.ui.newthread

import codes.t3.android.protocol.ProviderEffortChoice
import codes.t3.android.protocol.ProviderReasoningEffort
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NewThreadDraftTest {
    private val efforts = ProviderReasoningEffort("effort", listOf("low", "high").map { ProviderEffortChoice(it, it) }, "high")

    @Test
    fun defaultsSettleOnceAProviderIsReadyAndThenStay() {
        val draft = NewThreadDraft()
        draft.keepDefaults("hetz", "alpha", null, null)
        assertNull(draft.instanceId)
        draft.keepDefaults("hetz", "alpha", "claude", "opus")
        draft.keepDefaults("hetz", "beta", "codex", "astra")
        assertEquals(listOf("hetz", "alpha", "claude", "opus"), listOf(draft.environmentId, draft.projectId, draft.instanceId, draft.model))
    }

    @Test
    fun anotherServerStartsFromItsOwnDefaults() {
        val draft = NewThreadDraft()
        draft.keepDefaults("hetz", "alpha", "codex", "astra")
        draft.selectEffort("codex", "astra", "low")
        draft.selectEnvironment("hetz")
        assertEquals("low", draft.effort("codex", "astra", efforts))
        assertEquals("high", draft.effort("codex", "astra", efforts.copy(choices = efforts.choices.drop(1))))
        draft.selectEnvironment("mac")
        assertEquals("high", draft.effort("codex", "astra", efforts))
        assertNull(draft.projectId)
        assertNull(draft.instanceId)
    }
}
