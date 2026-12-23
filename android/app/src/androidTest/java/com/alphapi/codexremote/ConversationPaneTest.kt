package com.alphapi.codexremote

import java.io.File
import androidx.test.platform.app.InstrumentationRegistry
import android.view.WindowManager
import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performTextInput
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ConversationPaneTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun showsDesktopActivationProgressForASelectedHistoricalTask() {
        compose.setContent {
            MaterialTheme {
                TaskConversationPane(
                    task = TaskDto("history", "History", "idle", 1, 0, false),
                    detail = TaskDetailDto("history", "History", "idle", 1),
                    canWrite = false,
                    activating = true,
                    draft = "",
                    deliveryMode = DeliveryMode.START,
                    queued = emptyList(),
                    queueReady = false,
                    attachments = emptyList(),
                    models = emptyList(),
                    capabilities = RemoteCapabilitiesDto(taskActivation = true),
                    sending = false,
                    stopping = false,
                    onDraftChange = {},
                    onDeliveryChange = {},
                    onSend = {},
                    onStop = {},
                    onCancelQueued = {},
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                )
            }
        }

        compose.onNodeWithText("正在连接桌面任务", substring = true).assertIsDisplayed()
        compose.onAllNodesWithText("当前只能查看历史记录", substring = true).assertCountEquals(0)
    }

    @Test
    fun systemBackReturnsFromConversationToTaskList() {
        var detailOpen by mutableStateOf(true)
        compose.setContent {
            MaterialTheme {
                RemoteBackNavigation(
                    detailOpen = detailOpen,
                    tab = 0,
                    onCloseDetail = { detailOpen = false },
                    onSelectTasks = {},
                )
                Text(if (detailOpen) "会话详情" else "任务列表")
            }
        }

        compose.onNodeWithText("会话详情").assertIsDisplayed()
        compose.activityRule.scenario.onActivity { activity ->
            activity.onBackPressedDispatcher.onBackPressed()
        }
        compose.onNodeWithText("任务列表").assertIsDisplayed()
    }

    @Test
    fun loadsOlderConversationHistoryWhenTheUserScrollsToTheTop() {
        var requested = false
        var first by mutableStateOf(1)
        var loading by mutableStateOf(false)
        var more by mutableStateOf(true)
        compose.setContent {
            MaterialTheme {
                TaskConversationPane(
                    task = TaskDto("history", "History", "idle", 1, 0, true),
                    detail = TaskDetailDto(
                        threadId = "history",
                        title = "History",
                        status = "idle",
                        revision = 1,
                        items = (first..80).map { index ->
                            TimelineItemDto(
                                id = "item-$index",
                                turnId = "turn-$index",
                                kind = "assistant",
                                text = "回复 $index",
                            )
                        },
                        hasMoreHistory = more,
                        historyCursor = if (more) "older-cursor-$first" else null,
                    ),
                    canWrite = true,
                    draft = "",
                    deliveryMode = DeliveryMode.START,
                    queued = emptyList(),
                    queueReady = false,
                    attachments = emptyList(),
                    models = emptyList(),
                    capabilities = RemoteCapabilitiesDto(),
                    sending = false,
                    stopping = false,
                    onDraftChange = {},
                    onDeliveryChange = {},
                    onSend = {},
                    onStop = {},
                    onCancelQueued = {},
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                    loadingOlderHistory = loading,
                    onLoadOlderHistory = {
                        requested = true
                        loading = true
                    },
                )
            }
        }

        compose.waitForIdle()
        compose.onNodeWithContentDescription("回复 80").assertIsDisplayed()
        compose.onAllNodesWithTag("loadOlderHistory").assertCountEquals(0)
        compose.onNodeWithTag("conversationTimeline").performScrollToIndex(0)
        compose.waitUntil(timeoutMillis = 3_000) { requested }
        val anchor = compose.onNodeWithContentDescription("回复 1")
        val before = anchor.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top
        compose.runOnIdle {
            first = -49
            loading = false
        }
        val after = anchor.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top
        assertEquals("prepending 50 messages must preserve the visible row", before, after, 2f)
        compose.onAllNodesWithContentDescription("回复 80").assertCountEquals(0)

        // Finish the second automatic page, then use the actual single-page button.
        val timeline = compose.onNodeWithTag("conversationTimeline")
        timeline.performScrollToIndex(0)
        compose.waitUntil(3_000) { loading }
        compose.runOnIdle {
            first = -99
            loading = false
        }
        timeline.performScrollToIndex(0)
        val reading = compose.onNodeWithContentDescription("回复 -99")
        fun top() = reading.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top
        val atClick = top()
        compose.onNodeWithTag("loadOlderHistory").assertIsDisplayed().performClick()
        compose.onNodeWithText("正在加载更早记录").assertIsDisplayed()
        val pending = top()
        compose.runOnIdle { first = -149 }
        val inserted = top()
        compose.runOnIdle { loading = false }
        val complete = top()
        assertEquals("manual page during loading", atClick, pending, 1f)
        assertEquals("manual page after insertion", atClick, inserted, 1f)
        assertEquals("manual page after completion", atClick, complete, 1f)

        // A slow response must respect any scrolling after the click.
        timeline.performScrollToIndex(0)
        compose.onNodeWithTag("loadOlderHistory").performClick()
        compose.onNodeWithText("正在加载更早记录").assertIsDisplayed()
        timeline.performScrollToIndex(11)
        val moved = compose.onNodeWithContentDescription("回复 -139")
        val movedTop = moved.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top
        compose.runOnIdle {
            first = -199
            loading = false
        }
        assertEquals("scroll during loading", movedTop, moved.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top, 1f)

        // The last page replaces the header with just one message. The anchor
        // has the same list index, but the row above it has a different height.
        timeline.performScrollToIndex(0)
        val lastAnchor = compose.onNodeWithContentDescription("回复 -199")
        val lastTop = lastAnchor.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top
        compose.onNodeWithTag("loadOlderHistory").performClick()
        compose.onNodeWithText("正在加载更早记录").assertIsDisplayed()
        compose.runOnIdle {
            first = -200
            more = false
            loading = false
        }
        assertEquals("last page", lastTop, lastAnchor.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top, 1f)
        timeline.performScrollToIndex(0)
        compose.onNodeWithContentDescription("回复 -200").assertIsDisplayed()
    }

    @Test
    fun loadsOlderHistoryWhenAnActivePageCollapsesToLessThanOneScreen() {
        var requested = false
        val items = buildList {
            add(TimelineItemDto("user", "turn-active", "user", "继续处理"))
            repeat(48) { index ->
                add(TimelineItemDto("step-$index", "turn-active", "status", "处理步骤 $index"))
            }
            add(TimelineItemDto("final", "turn-active", "assistant", "当前进度"))
        }
        compose.setContent {
            MaterialTheme {
                TaskConversationPane(
                    task = TaskDto("active-history", "Active", "active", 8, 0, true),
                    detail = TaskDetailDto(
                        threadId = "active-history",
                        title = "Active",
                        status = "active",
                        revision = 8,
                        items = items,
                        hasMoreHistory = true,
                        historyCursor = "older-active-cursor",
                    ),
                    canWrite = true,
                    draft = "",
                    deliveryMode = DeliveryMode.STEER,
                    queued = emptyList(),
                    queueReady = false,
                    attachments = emptyList(),
                    models = emptyList(),
                    capabilities = RemoteCapabilitiesDto(),
                    sending = false,
                    stopping = false,
                    onDraftChange = {},
                    onDeliveryChange = {},
                    onSend = {},
                    onStop = {},
                    onCancelQueued = {},
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                    onLoadOlderHistory = { requested = true },
                )
            }
        }

        compose.waitUntil(timeoutMillis = 3_000) { requested }
    }

    @Test
    fun offersLoadingAllHistoryAfterTwoAutomaticPages() {
        var automaticRequests = 0
        var loadAllRequested = false
        val detail = mutableStateOf(
            TaskDetailDto(
                threadId = "history-all",
                title = "History",
                status = "idle",
                revision = 1,
                items = listOf(TimelineItemDto("reply-0", "turn-0", "assistant", "最近回复")),
                hasMoreHistory = true,
                historyCursor = "cursor-0",
            ),
        )
        compose.setContent {
            MaterialTheme {
                TaskConversationPane(
                    task = TaskDto("history-all", "History", "idle", 1, 0, true),
                    detail = detail.value,
                    canWrite = true,
                    draft = "",
                    deliveryMode = DeliveryMode.START,
                    queued = emptyList(),
                    queueReady = false,
                    attachments = emptyList(),
                    models = emptyList(),
                    capabilities = RemoteCapabilitiesDto(),
                    sending = false,
                    stopping = false,
                    onDraftChange = {},
                    onDeliveryChange = {},
                    onSend = {},
                    onStop = {},
                    onCancelQueued = {},
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                    onLoadOlderHistory = {
                        automaticRequests += 1
                        detail.value = detail.value.copy(
                            revision = detail.value.revision + 1,
                            items = listOf(
                                TimelineItemDto(
                                    "reply-$automaticRequests",
                                    "turn-$automaticRequests",
                                    "assistant",
                                    "更早回复 $automaticRequests",
                                ),
                            ) + detail.value.items,
                            historyCursor = "cursor-$automaticRequests",
                        )
                    },
                    onLoadAllHistory = { loadAllRequested = true },
                )
            }
        }

        compose.waitUntil(timeoutMillis = 5_000) { automaticRequests == 2 }
        val visible = compose.onNodeWithContentDescription("更早回复 2")
        val before = visible.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top
        compose.onNodeWithTag("loadOlderHistory").assertIsDisplayed().performClick()
        compose.runOnIdle {
            assertEquals(3, automaticRequests)
            assertTrue(!loadAllRequested)
        }
        assertEquals("short page", before, visible.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top, 1f)
        compose.onNodeWithTag("conversationTimeline").performScrollToIndex(0)
        compose.onNodeWithTag("loadAllHistory").assertIsDisplayed().performClick()
        compose.runOnIdle { assertTrue(loadAllRequested) }
    }

    @Test
    fun keepsComposerVisibleAndToolDetailsCollapsedUntilRequested() {
        var sent = ""
        compose.setContent {
            MaterialTheme {
                var draft by remember { mutableStateOf("") }
                TaskConversationPane(
                    task = TaskDto(
                        threadId = "thread-1",
                        title = "移动端对话测试",
                        status = "idle",
                        revision = 4,
                        pendingApprovals = 0,
                        ownerAvailable = true,
                    ),
                    detail = TaskDetailDto(
                        threadId = "thread-1",
                        title = "移动端对话测试",
                        status = "idle",
                        revision = 4,
                        items = listOf(
                            TimelineItemDto("user-1", "turn-1", "user", "请运行测试"),
                            TimelineItemDto("assistant-1", "turn-1", "assistant", "**正在检查**", sourceItemId = "assistant-1", turnDurationMs = 65_000),
                            TimelineItemDto(
                                "command-1",
                                "turn-1",
                                "command",
                                "$ npm test\n\u001B[2J33 tests passed",
                                "completed",
                                sourceItemId = "command-1",
                                turnDurationMs = 65_000,
                            ),
                            TimelineItemDto(
                                "file-1",
                                "turn-1",
                                "file",
                                "src/MainActivity.kt\nsrc/BridgeApi.kt",
                                "completed",
                                sourceItemId = "file-1",
                                turnDurationMs = 65_000,
                            ),
                            TimelineItemDto("assistant-final", "turn-1", "assistant", "**检查完成**", sourceItemId = "assistant-final", turnDurationMs = 65_000),
                        ),
                    ),
                    canWrite = true,
                    draft = draft,
                    deliveryMode = DeliveryMode.START,
                    queued = emptyList(),
                    queueReady = false,
                    attachments = emptyList(),
                    models = emptyList(),
                    capabilities = RemoteCapabilitiesDto(),
                    sending = false,
                    stopping = false,
                    onDraftChange = { draft = it },
                    onDeliveryChange = {},
                    onSend = { sent = draft; draft = "" },
                    onStop = {},
                    onCancelQueued = {},
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                )
            }
        }

        compose.onNodeWithText("给 Codex 发消息").assertIsDisplayed()
        compose.onNodeWithText("用时 1分钟5秒").assertIsDisplayed()
        compose.onAllNodesWithText("正在检查", substring = true).assertCountEquals(0)
        compose.onAllNodesWithText("运行 npm 命令").assertCountEquals(0)
        compose.onAllNodesWithText("$ npm test", substring = true).assertCountEquals(0)
        compose.onAllNodesWithText("正在编辑文件").assertCountEquals(0)
        compose.onAllNodesWithText("src/MainActivity.kt", substring = true).assertCountEquals(0)

        compose.onNodeWithContentDescription("展开处理过程").performClick()
        compose.onNodeWithText("运行 npm 命令").assertIsDisplayed()
        compose.onNodeWithText("正在编辑文件").assertIsDisplayed()
        compose.onAllNodesWithContentDescription("展开")[0].performClick()
        compose.onNodeWithText("$ npm test", substring = true).assertIsDisplayed()
        compose.onAllNodesWithContentDescription("展开")[0].performClick()
        compose.onNodeWithText("src/MainActivity.kt", substring = true).assertIsDisplayed()

        compose.onNodeWithText("给 Codex 发消息").performTextInput("继续检查")
        compose.onNodeWithContentDescription("发送").performClick()
        compose.runOnIdle { assertEquals("继续检查", sent) }
    }

    @Test
    fun rendersAnsweredUserInputAsAReadableConversationBlock() {
        val rawReply = """<send_user_message_question_reply>
[{"question":"后台登记的主体是哪一种？","answer":"目前是个体主体"}]
</send_user_message_question_reply>"""
        compose.setContent {
            MaterialTheme {
                TaskConversationPane(
                    task = TaskDto("question-thread", "问答任务", "idle", 1, 0, true),
                    detail = TaskDetailDto(
                        threadId = "question-thread",
                        title = "问答任务",
                        status = "idle",
                        revision = 1,
                        items = listOf(
                            TimelineItemDto("user", "turn-1", "user", "请确认主体"),
                            TimelineItemDto("question", "turn-1", "assistant", rawReply),
                            TimelineItemDto("final", "turn-1", "assistant", "明白了"),
                        ),
                    ),
                    canWrite = false,
                    draft = "",
                    deliveryMode = DeliveryMode.START,
                    queued = emptyList(),
                    queueReady = false,
                    attachments = emptyList(),
                    models = emptyList(),
                    capabilities = RemoteCapabilitiesDto(),
                    sending = false,
                    stopping = false,
                    onDraftChange = {},
                    onDeliveryChange = {},
                    onSend = {},
                    onStop = {},
                    onCancelQueued = {},
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                )
            }
        }

        compose.onNodeWithText("已回答的问题").assertIsDisplayed()
        compose.onNodeWithText("后台登记的主体是哪一种？").assertIsDisplayed()
        compose.onNodeWithText("已选择：目前是个体主体").assertIsDisplayed()
        compose.onAllNodesWithText("send_user_message_question_reply", substring = true).assertCountEquals(0)
    }

    @Test
    fun rendersMarkdownInUserMessages() {
        compose.setContent {
            MaterialTheme {
                TaskConversationPane(
                    task = TaskDto("markdown-user", "Markdown", "idle", 1, 0, true),
                    detail = TaskDetailDto(
                        threadId = "markdown-user",
                        title = "Markdown",
                        status = "idle",
                        revision = 1,
                        items = listOf(
                            TimelineItemDto(
                                "user-markdown",
                                "turn-1",
                                "user",
                                "# 课程大纲\n\n**核心设计**",
                            ),
                        ),
                    ),
                    canWrite = false,
                    draft = "",
                    deliveryMode = DeliveryMode.START,
                    queued = emptyList(),
                    queueReady = false,
                    attachments = emptyList(),
                    models = emptyList(),
                    capabilities = RemoteCapabilitiesDto(),
                    sending = false,
                    stopping = false,
                    onDraftChange = {},
                    onDeliveryChange = {},
                    onSend = {},
                    onStop = {},
                    onCancelQueued = {},
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                )
            }
        }

        compose.onNodeWithContentDescription("课程大纲", substring = true).assertIsDisplayed()
        compose.onNodeWithContentDescription("核心设计", substring = true).assertIsDisplayed()
        compose.onAllNodesWithContentDescription("**核心设计**", substring = true).assertCountEquals(0)
    }

    @Test
    fun exposesSteerQueueStopAndQueuedCancellationWhileTaskIsActive() {
        var delivery by mutableStateOf(DeliveryMode.STEER)
        var queueSupported by mutableStateOf(true)
        var steered = ""
        var stopped = false
        var cancelled = ""
        compose.setContent {
            MaterialTheme {
                TaskConversationPane(
                    task = TaskDto("thread-1", "Active", "active", 2, 0, true, activeTurnId = "turn-1"),
                    detail = TaskDetailDto("thread-1", "Active", "active", 2),
                    canWrite = true,
                    draft = "补充要求",
                    deliveryMode = delivery,
                    queued = listOf(QueuedFollowUpDto("queued-1", "等当前轮次完成后跑测试")),
                    queueReady = true,
                    attachments = emptyList(),
                    models = emptyList(),
                    capabilities = RemoteCapabilitiesDto(deliveries = listOf("auto", "start", "steer", "queue"),
                        queue = queueSupported, queueSteer = queueSupported),
                    sending = false,
                    stopping = false,
                    onDraftChange = {},
                    onDeliveryChange = { delivery = it },
                    onSend = {},
                    onStop = { stopped = true },
                    onCancelQueued = { cancelled = it },
                    onSteerQueued = { steered = it },
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                )
            }
        }

        compose.onNodeWithTag("steerQueued:queued-1").assertIsDisplayed().performClick()
        compose.runOnIdle {
            assertEquals("queued-1", steered)
            assertEquals("", cancelled)
            assertEquals(DeliveryMode.STEER, delivery)
        }
        compose.onNodeWithText("补充要求").assertIsDisplayed()
        compose.onNodeWithText("排队").performClick()
        compose.onNodeWithText("排队").assertIsSelected()
        compose.onNodeWithText("本轮正常完成后，按顺序逐条发送").assertIsDisplayed()
        compose.runOnIdle { queueSupported = false }
        compose.onAllNodesWithTag("steerQueued:queued-1").assertCountEquals(0)
        compose.onNodeWithText("排队").assertIsNotEnabled()
        compose.onNodeWithContentDescription("发送").assertIsNotEnabled()
        compose.onNodeWithText("当前电脑端不支持排队，请更新电脑端").assertIsDisplayed()
        compose.onNodeWithContentDescription("停止当前任务").performClick()
        compose.onNodeWithContentDescription("取消排队消息").performClick()

        compose.runOnIdle {
            assertEquals(DeliveryMode.QUEUE, delivery)
            assertEquals(true, stopped)
            assertEquals("queued-1", cancelled)
        }
    }

    @Test
    fun placesSetupBeforeInputAndDeliveryChoiceAfterInput() {
        compose.setContent {
            MaterialTheme {
                TaskConversationPane(
                    task = TaskDto("thread-layout", "Layout", "active", 2, 0, true),
                    detail = TaskDetailDto("thread-layout", "Layout", "active", 2),
                    canWrite = true,
                    draft = "补充要求",
                    deliveryMode = DeliveryMode.STEER,
                    queued = emptyList(),
                    queueReady = true,
                    attachments = emptyList(),
                    models = listOf(ModelOptionDto("gpt-test", "GPT Test")),
                    capabilities = RemoteCapabilitiesDto(
                        deliveries = listOf("auto", "start", "steer", "queue"),
                        queue = true,
                        modelSettings = true,
                        attachments = AttachmentCapabilitiesDto(enabled = true),
                    ),
                    sending = false,
                    stopping = false,
                    onDraftChange = {},
                    onDeliveryChange = {},
                    onSend = {},
                    onStop = {},
                    onCancelQueued = {},
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                )
            }
        }

        val setup = compose.onNodeWithTag("composerSetupControls").fetchSemanticsNode().boundsInRoot
        val input = compose.onNodeWithTag("composerInput").fetchSemanticsNode().boundsInRoot
        val delivery = compose.onNodeWithTag("composerDeliveryControls").fetchSemanticsNode().boundsInRoot
        assertTrue("Setup controls should be above input", setup.bottom <= input.top)
        assertTrue("Delivery controls should be below input", delivery.top >= input.bottom)
        compose.onNodeWithContentDescription("发送").assertIsDisplayed()
    }

    @Test
    fun rendersDesktopImagesAndOffersWorkspaceAttachments() {
        var loadRequested = false
        var selectedPath = ""
        val mediaId = "media-1"
        val mediaFile = testPng()
        compose.setContent {
            MaterialTheme {
                TaskConversationPane(
                    task = TaskDto("thread-media", "Media", "idle", 1, 0, true),
                    detail = TaskDetailDto(
                        "thread-media",
                        "Media",
                        "idle",
                        1,
                        items = listOf(
                            TimelineItemDto(
                                id = "image-1",
                                turnId = "turn-1",
                                kind = "image",
                                text = "preview.png",
                                media = TimelineMediaDto(mediaId, "preview.png", "image/png"),
                            ),
                        ),
                    ),
                    canWrite = true,
                    draft = "",
                    deliveryMode = DeliveryMode.START,
                    queued = emptyList(),
                    queueReady = false,
                    attachments = emptyList(),
                    taskMediaById = mapOf(mediaId to mediaFile),
                    workspaceFiles = listOf(
                        WorkspaceFileDto("docs/guide.md", "guide.md", "text/markdown", 128),
                    ),
                    models = emptyList(),
                    capabilities = RemoteCapabilitiesDto(
                        attachments = AttachmentCapabilitiesDto(enabled = true),
                    ),
                    sending = false,
                    stopping = false,
                    onDraftChange = {},
                    onDeliveryChange = {},
                    onSend = {},
                    onStop = {},
                    onCancelQueued = {},
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                    onLoadWorkspaceFiles = { loadRequested = true },
                    onWorkspaceFileSelected = { selectedPath = it.relativePath },
                )
            }
        }

        compose.waitUntil(timeoutMillis = 5_000) {
            compose.onAllNodesWithTag("timelineImage:$mediaId").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithTag("timelineImage:$mediaId").assertIsDisplayed()
        compose.onNodeWithContentDescription("选择电脑文件").performClick()
        compose.onNodeWithText("电脑文件").assertIsDisplayed()
        compose.onNodeWithText("docs").performClick()
        compose.onNodeWithText("guide.md").performClick()
        compose.runOnIdle {
            assertTrue(loadRequested)
            assertEquals("docs/guide.md", selectedPath)
        }
    }

    @Test
    fun rendersMarkdownTablesAndUserImages() {
        val mediaId = "user-media-1"
        val mediaFile = testPng()
        compose.setContent {
            MaterialTheme {
                TaskConversationPane(
                    task = TaskDto("thread-rich", "Rich", "idle", 1, 0, true),
                    detail = TaskDetailDto(
                        "thread-rich",
                        "Rich",
                        "idle",
                        1,
                        items = listOf(
                            TimelineItemDto(
                                id = "assistant-table",
                                turnId = "turn-1",
                                kind = "assistant",
                                text = "| 方案 | 内存 |\n| --- | --- |\n| 原表 | 不变 |",
                            ),
                            TimelineItemDto(
                                id = "user-image",
                                turnId = "turn-2",
                                kind = "userImage",
                                text = "phone.png",
                                media = TimelineMediaDto(mediaId, "phone.png", "image/png"),
                            ),
                        ),
                    ),
                    canWrite = true,
                    draft = "",
                    deliveryMode = DeliveryMode.START,
                    queued = emptyList(),
                    queueReady = false,
                    attachments = emptyList(),
                    taskMediaById = mapOf(mediaId to mediaFile),
                    models = emptyList(),
                    capabilities = RemoteCapabilitiesDto(),
                    sending = false,
                    stopping = false,
                    onDraftChange = {},
                    onDeliveryChange = {},
                    onSend = {},
                    onStop = {},
                    onCancelQueued = {},
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                )
            }
        }

        compose.waitUntil(timeoutMillis = 5_000) {
            compose.onAllNodesWithTag("timelineImage:$mediaId").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithTag("markdownTable").assertIsDisplayed()
        compose.onNodeWithText("你发送的图片").assertIsDisplayed()
        compose.onNodeWithTag("timelineImage:$mediaId").assertIsDisplayed()
    }

    @Test
    fun keepsComposerAdjacentToImeWithoutDoubleInset() {
        compose.activityRule.scenario.onActivity { activity ->
            activity.window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING)
        }
        compose.setContent {
            MaterialTheme {
                var draft by remember { mutableStateOf("") }
                TaskConversationPane(
                    task = TaskDto("thread-ime", "IME", "idle", 1, 0, true),
                    detail = TaskDetailDto("thread-ime", "IME", "idle", 1),
                    canWrite = true,
                    draft = draft,
                    deliveryMode = DeliveryMode.START,
                    queued = emptyList(),
                    queueReady = false,
                    attachments = emptyList(),
                    models = emptyList(),
                    capabilities = RemoteCapabilitiesDto(),
                    sending = false,
                    stopping = false,
                    onDraftChange = { draft = it },
                    onDeliveryChange = {},
                    onSend = {},
                    onStop = {},
                    onCancelQueued = {},
                    onOpenSettings = {},
                    onAttachmentsSelected = {},
                    onRemoveAttachment = {},
                )
            }
        }

        compose.onNodeWithText("给 Codex 发消息").performClick()

        var imeBottom = 0
        compose.waitUntil(timeoutMillis = 5_000) {
            compose.activityRule.scenario.onActivity { activity ->
                imeBottom = ViewCompat.getRootWindowInsets(activity.window.decorView)
                    ?.getInsets(WindowInsetsCompat.Type.ime())
                    ?.bottom
                    ?: 0
            }
            imeBottom > 0
        }

        val rootBottom = compose.onRoot(useUnmergedTree = true)
            .fetchSemanticsNode().boundsInRoot.bottom
        val composerBottom = compose.onNodeWithTag(
            "messageComposerContent",
            useUnmergedTree = true,
        ).fetchSemanticsNode().boundsInRoot.bottom
        val gap = rootBottom - imeBottom - composerBottom

        assertTrue("Composer-to-IME gap was ${gap}px", gap in 0f..120f)
    }
}

private fun testPng(): File {
    val file = File.createTempFile(
        "preview-",
        ".png",
        InstrumentationRegistry.getInstrumentation().targetContext.cacheDir,
    )
    file.outputStream().use { output ->
        val bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888)
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)
        bitmap.recycle()
    }
    return file
}
