package com.alphapi.codexremote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import kotlinx.coroutines.test.runTest
import org.junit.Test

class ConversationHistoryTest {
    @Test
    fun aRefreshedWindowFillsGapsBeforeTheSharedReply() {
        val loaded = detail(listOf(item("old", "first"), item("last", "draft")), "oldest", true)
        val latest = detail(listOf(item("middle", "step"), item("last", "final")), "newer", true)
        val merged = mergeLatestHistory(loaded, latest)
        assertEquals(listOf("old", "middle", "last"), merged.items.map { it.id })
        assertEquals("oldest", merged.historyCursor)
    }

    @Test
    fun singlePageStopsBeforeTheNextCursorAndLoadAllStopsOnStaleSelection() = runTest {
        val requests = mutableListOf<String>()
        val fetch: suspend (String) -> TaskDetailDto = { cursor ->
            requests.add(cursor)
            detail(listOf(item(cursor, "old")), "$cursor+", true)
        }
        loadHistoryPages("thread", "a", false, fetch) { _, _, _ -> true }
        assertEquals(listOf("a"), requests)
        loadHistoryPages("thread", "b", true, fetch) { _, _, page -> page < 2 }
        assertEquals(listOf("a", "b", "b+"), requests)
    }

    @Test
    fun aStalledCursorDoesNotCommitOrLoop() = runTest {
        var applied = false
        val failure = runCatching {
            loadHistoryPages("thread", "a", true, { detail(emptyList(), "a", true) }) { _, _, _ ->
                applied = true
                false
            }
        }
        assertFalse(applied)
        assertEquals(true, failure.isFailure)
    }

    @Test
    fun prependingReusesUnaffectedTurnsAndRebuildsSplitTurns() {
        val presenter = ConversationPresenter()
        val initial = listOf(item("anchor", "first"), item("reply", "end").copy(turnId = "second"))
        val before = presenter.present(initial)
        val after = presenter.present(listOf(item("old", "early")) + initial)
        assertEquals(3, after.size)
        org.junit.Assert.assertSame(before.last(), after.last())
    }

    @Test
    fun followRestoresPagingAndOrderAfterAnIncompleteLiveSnapshot() {
        val partial = detail(listOf(item("last", "draft")), null, false)
        val full = detail(listOf(item("old", "first"), item("last", "final")), "cursor", true)
        assertEquals(full, mergeLatestHistory(partial, full))
        assertEquals(full, mergeLatestHistory(partial.copy(items = emptyList()), full))
    }

    @Test
    fun olderPageCannotAdvanceTheLiveRevisionOrReplaceLiveText() {
        val live = detail(listOf(item("anchor", "new")), "cursor", true)
        val older = detail(listOf(item("old", "first"), item("anchor", "stale")), null, false)
            .copy(revision = 8)
        val merged = mergeOlderHistory(live, older)
        assertEquals(live.revision, merged.revision)
        assertEquals("new", merged.items.last().text)
    }

    @Test
    fun unchangedLiveTailReusesTheLoadedTranscript() {
        val tail = detail(listOf(item("last", "final")), "tail", true)
        val loaded = tail.copy(items = listOf(item("old", "first")) + tail.items, historyCursor = "older")
        val merged = mergeLatestHistory(loaded, tail)
        org.junit.Assert.assertSame(loaded.items, merged.items)
        assertEquals("older", merged.historyCursor)
    }

    @Test
    fun automaticallyLoadsOnlyTwoDistinctHistoryCursors() {
        assertEquals(true, canAutomaticallyLoadHistory(0, null, "cursor-1"))
        assertEquals(false, canAutomaticallyLoadHistory(1, "cursor-1", "cursor-1"))
        assertEquals(true, canAutomaticallyLoadHistory(1, "cursor-1", "cursor-2"))
        assertEquals(false, canAutomaticallyLoadHistory(2, "cursor-2", "cursor-3"))
    }

    @Test
    fun requestsAnotherPageWhenCollapsedBlocksFitWithoutScrolling() {
        val viewport = viewport(
            firstIndex = 0,
            offset = 0,
            totalItems = 3,
            canScrollBackward = false,
            canScrollForward = false,
        )

        assertEquals(true, shouldRequestOlderHistory(viewport, viewport))
    }

    @Test
    fun requestsAnotherPageWhenScrollingUpInsideTheFirstTallBlock() {
        val previous = viewport(firstIndex = 0, offset = 480, canScrollBackward = true)
        val current = viewport(firstIndex = 0, offset = 0, canScrollForward = true)

        assertEquals(true, shouldRequestOlderHistory(previous, current))
    }

    @Test
    fun doesNotRequestHistoryWhileRemainingAtTheScrollableLatestPage() {
        val viewport = viewport(
            firstIndex = 8,
            offset = 0,
            canScrollBackward = true,
            canScrollForward = false,
        )

        assertEquals(false, shouldRequestOlderHistory(viewport, viewport))
    }

    @Test
    fun prependsOlderPageWithoutDuplicatingTheAnchorMessage() {
        val current = detail(
            items = listOf(item("anchor", "latest request"), item("final", "latest result")),
            cursor = "older-cursor",
            hasMore = true,
        )
        val older = detail(
            items = listOf(item("old", "older request"), item("anchor", "latest request")),
            cursor = null,
            hasMore = false,
        )

        val merged = mergeOlderHistory(current, older)

        assertEquals(listOf("old", "anchor", "final"), merged.items.map { it.id })
        assertFalse(merged.hasMoreHistory)
        assertEquals(null, merged.historyCursor)
    }

    @Test
    fun liveRefreshKeepsPreviouslyLoadedHistoryAndUpdatesExistingItems() {
        val current = detail(
            items = listOf(item("old", "older"), item("active", "working")),
            cursor = "older-cursor",
            hasMore = true,
        )
        val latest = detail(
            items = listOf(item("active", "finished"), item("new", "result")),
            cursor = "latest-cursor",
            hasMore = true,
        )

        val merged = mergeLatestHistory(current, latest)

        assertEquals(listOf("old", "active", "new"), merged.items.map { it.id })
        assertEquals("finished", merged.items[1].text)
        assertEquals("older-cursor", merged.historyCursor)
    }

    private fun detail(
        items: List<TimelineItemDto>,
        cursor: String?,
        hasMore: Boolean,
    ) = TaskDetailDto(
        threadId = "thread",
        title = "Thread",
        status = "idle",
        revision = 1,
        items = items,
        hasMoreHistory = hasMore,
        historyCursor = cursor,
    )

    private fun item(id: String, text: String) = TimelineItemDto(
        id = id,
        turnId = "turn",
        kind = if (id == "anchor" || id == "old") "user" else "assistant",
        text = text,
    )

    private fun viewport(
        firstIndex: Int,
        offset: Int,
        totalItems: Int = 12,
        canScrollBackward: Boolean = false,
        canScrollForward: Boolean = false,
    ) = HistoryViewport(
        firstVisibleItemIndex = firstIndex,
        firstVisibleItemScrollOffset = offset,
        totalItemsCount = totalItems,
        canScrollBackward = canScrollBackward,
        canScrollForward = canScrollForward,
    )
}
