package codes.t3.android.ui.thread

import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import codes.t3.android.T3Application
import codes.t3.android.ui.components.MarkdownLink
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class ConversationLinksTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun threadAndFileLinksOpenOnTheServerTheyBelongTo() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as T3Application
        val env = UUID.randomUUID().toString()
        val opened = mutableListOf<Any>()
        lateinit var links: UriHandler
        lateinit var composer: ThreadComposerDraft
        compose.setContent {
            composer = threadComposerDraft(env, "thread")
            ConversationLinks(
                env, "thread", app.syncManager,
                onOpenThread = { server, thread -> opened += server to thread },
                onOpenFile = { server, _, file -> opened += server to file },
            ) { links = LocalUriHandler.current }
        }
        fun open(uri: String) {
            compose.runOnIdle { links.openUri(uri) }
            compose.waitForIdle()
        }
        open("t3-thread://v1/here")
        compose.waitUntil { opened.size == 1 }
        open("/d/repo/a.kt:42")
        compose.waitUntil { opened.size == 2 }
        compose.runOnIdle { composer.sendingAudio.value = true }
        open("t3-thread://v1/here")
        assertEquals(listOf(env to "here", env to MarkdownLink.File("/d/repo/a.kt", 42)), opened)
    }
}
