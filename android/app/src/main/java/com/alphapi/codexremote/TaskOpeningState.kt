package com.alphapi.codexremote

internal enum class TaskOpenAction {
    HISTORY,
    FOLLOW,
    ACTIVATE,
    WAIT,
}

internal fun taskOpenAction(
    task: TaskDto?,
    capabilities: RemoteCapabilitiesDto,
    activationInProgress: Boolean,
    ipcConnected: Boolean,
): TaskOpenAction = when {
    !ipcConnected -> TaskOpenAction.HISTORY
    activationInProgress -> TaskOpenAction.WAIT
    task?.ownerAvailable == false && capabilities.taskActivation -> TaskOpenAction.ACTIVATE
    else -> TaskOpenAction.FOLLOW
}
