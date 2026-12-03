package com.alphapi.codexremote

import org.junit.Assert.assertEquals
import org.junit.Test

class TaskOpeningStateTest {
    @Test
    fun activatesOnlyAUserSelectedHistoricalTaskWhenTheBridgeSupportsIt() {
        val historical = task(ownerAvailable = false)
        val live = task(ownerAvailable = true)
        val capabilities = RemoteCapabilitiesDto(taskActivation = true)

        assertEquals(TaskOpenAction.ACTIVATE, taskOpenAction(historical, capabilities, false, ipcConnected = true))
        assertEquals(TaskOpenAction.FOLLOW, taskOpenAction(live, capabilities, false, ipcConnected = true))
        assertEquals(
            TaskOpenAction.FOLLOW,
            taskOpenAction(historical, RemoteCapabilitiesDto(taskActivation = false), false, ipcConnected = true),
        )
    }

    @Test
    fun doesNotStartAnotherActivationWhileTheFirstRequestIsRunning() {
        assertEquals(
            TaskOpenAction.WAIT,
            taskOpenAction(
                task(ownerAvailable = false),
                RemoteCapabilitiesDto(taskActivation = true),
                activationInProgress = true,
                ipcConnected = true,
            ),
        )
    }

    @Test
    fun opensHistoryWhenTheDesktopPipeIsUnavailable() {
        for (ownerAvailable in listOf(false, true)) {
            assertEquals(
                TaskOpenAction.HISTORY,
                taskOpenAction(
                    task(ownerAvailable),
                    RemoteCapabilitiesDto(taskActivation = true),
                    activationInProgress = false,
                    ipcConnected = false,
                ),
            )
        }
    }

    private fun task(ownerAvailable: Boolean) = TaskDto(
        threadId = "thread-1",
        title = "History",
        status = "idle",
        revision = 1,
        pendingApprovals = 0,
        ownerAvailable = ownerAvailable,
    )
}
