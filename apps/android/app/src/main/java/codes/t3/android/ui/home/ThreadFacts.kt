package codes.t3.android.ui.home

import codes.t3.android.data.ThreadListRow
import codes.t3.android.protocol.InboxLine

/** One line on a thread's card. */
internal data class ThreadFact(val kind: Kind, val text: String) {
    enum class Kind { Ask, Waiting, Overdue, FollowUp, Ready }
}

private fun askFact(text: String) = ThreadFact(ThreadFact.Kind.Ask, "For you: $text")
private fun followUpFact(text: String) = ThreadFact(ThreadFact.Kind.FollowUp, "Follow-up: $text")

/** The agent's own line that [fact] shows, for the user to take off the card. A prompt's question isn't one. */
internal fun ThreadListRow.dismissibleLine(fact: ThreadFact): InboxLine? {
    val status = sidebar.inboxStatus ?: return null
    return status.asks.find { askFact(it) == fact && it !in sidebar.questions.orEmpty() }?.let { InboxLine(InboxLine.Kind.Ask, it) }
        ?: status.followUps.find { followUpFact(it) == fact }?.let { InboxLine(InboxLine.Kind.FollowUp, it) }
}

private const val MAX_NAMED_TASKS = 3

private fun count(n: Int, noun: String) = if (n == 1) "1 $noun" else "$n ${noun}s"

/** What the thread wants from the user and waits for. Mirrors client-runtime's threadInboxFacts. */
internal fun ThreadListRow.facts(now: Long, remoteWorking: Boolean, wantsUser: Boolean): List<ThreadFact> {
    val status = sidebar.inboxStatus
    val active = running || remoteWorking
    val facts = buildList {
        (sidebar.questions.orEmpty() + status?.asks.orEmpty()).forEach { add(askFact(it)) }
        if (!active) {
            fun waiting(what: String) = add(ThreadFact(ThreadFact.Kind.Waiting, what))
            sidebar.heldWork?.let { held ->
                val work = listOfNotNull(
                    held.agents.takeIf { it > 0 }?.let { count(it, "agent") },
                    held.pullRequests.takeIf { it > 0 }?.let { count(it, "pull request") },
                )
                if (work.isNotEmpty()) waiting("Waiting for ${work.joinToString(" and ")}")
                if (held.tasks.size > MAX_NAMED_TASKS || held.tasks.any { it.isBlank() }) {
                    waiting("Waiting for ${count(held.tasks.size, "background task")}")
                } else {
                    held.tasks.forEach { waiting("Waiting for: $it") }
                }
            }
            status?.waitingFor?.forEach {
                if (it.until > now) waiting("Waiting for: ${it.what}")
                else add(ThreadFact(ThreadFact.Kind.Overdue, "Overdue: ${it.what}"))
            }
        }
        status?.followUps?.forEach { add(followUpFact(it)) }
    }
    val finished = !active && runtime == "completed" && !wantsUser
    return if (status != null && finished && facts.isEmpty()) {
        listOf(ThreadFact(ThreadFact.Kind.Ready, "Ready to settle"))
    } else facts.distinct() // An agent can record the question its prompt asks.
}
