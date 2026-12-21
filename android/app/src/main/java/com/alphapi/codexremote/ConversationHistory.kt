package com.alphapi.codexremote

internal data class HistoryViewport(
    val firstVisibleItemIndex: Int,
    val firstVisibleItemScrollOffset: Int,
    val totalItemsCount: Int,
    val canScrollBackward: Boolean,
    val canScrollForward: Boolean,
)

internal const val AUTOMATIC_HISTORY_PAGE_LIMIT = 2

internal suspend fun loadHistoryPages(
    threadId: String,
    firstCursor: String,
    loadAll: Boolean,
    fetch: suspend (String) -> TaskDetailDto,
    applyPage: (String, TaskDetailDto, Int) -> Boolean,
) {
    val visited = mutableSetOf<String>()
    var cursor = firstCursor
    do {
        visited += cursor
        val older = fetch(cursor)
        check(older.threadId == threadId)
        val next = older.historyCursor
        check(!older.hasMoreHistory || (!next.isNullOrBlank() && next !in visited))
        if (!applyPage(cursor, older, visited.size) || !older.hasMoreHistory || next == null) return
        cursor = next
    } while (loadAll)
}

internal fun canAutomaticallyLoadHistory(
    pagesLoaded: Int,
    lastRequestedCursor: String?,
    currentCursor: String?,
): Boolean = currentCursor != null &&
    pagesLoaded < AUTOMATIC_HISTORY_PAGE_LIMIT &&
    lastRequestedCursor != currentCursor

internal fun shouldRequestOlderHistory(
    previous: HistoryViewport,
    current: HistoryViewport,
): Boolean {
    if (isHistoryViewportUnderfilled(current)) return true
    val movedTowardStart = current.firstVisibleItemIndex < previous.firstVisibleItemIndex ||
        (
            current.firstVisibleItemIndex == previous.firstVisibleItemIndex &&
                current.firstVisibleItemScrollOffset < previous.firstVisibleItemScrollOffset
            )
    return movedTowardStart && current.firstVisibleItemIndex <= 1
}

internal fun isHistoryViewportUnderfilled(viewport: HistoryViewport): Boolean =
    viewport.totalItemsCount > 0 &&
        !viewport.canScrollBackward &&
        !viewport.canScrollForward

internal fun mergeOlderHistory(
    current: TaskDetailDto,
    older: TaskDetailDto,
): TaskDetailDto {
    if (current.threadId != older.threadId) return current
    // The Bridge may repeat the user prompt across pages of one long turn.
    // Only index the incoming page, keeping the live copy of any shared row.
    val prefix = older.items
    val positions = pagePositions(prefix)
    val items = buildList(prefix.size + current.items.size) {
        addAll(prefix)
        for (item in current.items) {
            val index = positions[item.turnId]?.get(item.id)
            if (index == null) add(item) else set(index, item)
        }
    }
    return current.copy(
        items = items,
        hasMoreHistory = older.hasMoreHistory,
        historyCursor = older.historyCursor,
    )
}

internal fun mergeLatestHistory(
    current: TaskDetailDto?,
    latest: TaskDetailDto,
): TaskDetailDto {
    if (current?.threadId != latest.threadId || current.items.isEmpty()) return latest
    val offset = current.items.size - latest.items.size
    // A follow after reconnect can expand a partial live snapshot in either direction.
    val unchangedTail = offset >= 0 && latest.items.indices.all { current.items[offset + it] == latest.items[it] }
    if (unchangedTail && offset == 0) return latest.copy(items = current.items)
    if (!unchangedTail && offset <= 0) {
        val positions = pagePositions(latest.items)
        if (current.items.all { positions[it.turnId]?.containsKey(it.id) == true }) return latest
    }
    return latest.copy(
        items = if (unchangedTail) current.items else mergeTimelineItems(current.items, latest.items),
        hasMoreHistory = current.hasMoreHistory,
        historyCursor = current.historyCursor,
    )
}

private fun mergeTimelineItems(
    older: List<TimelineItemDto>,
    newer: List<TimelineItemDto>,
): List<TimelineItemDto> {
    // Insert previously missing messages before their next shared anchor, even
    // when an old cached prefix precedes the refreshed window.
    val positions = pagePositions(newer)
    return buildList(older.size + newer.size) {
        var next = 0
        for (row in older) {
            val index = positions[row.turnId]?.get(row.id)
            if (index == null) add(row)
            else while (next <= index) add(newer[next++])
        }
        while (next < newer.size) add(newer[next++])
    }
}

private fun pagePositions(page: List<TimelineItemDto>) =
    page.indices.groupBy { page[it].turnId }
        .mapValues { (_, indices) -> indices.associateBy { page[it].id } }
