package com.alphapi.codexremote

import java.util.Locale

internal data class ProjectGroup(
    val key: String,
    val name: String,
    val cwd: String?,
    val tasks: List<TaskDto>,
) {
    companion object {
        const val ALL_KEY = "__all__"
        const val UNASSIGNED_KEY = "__unassigned__"
    }
}

internal data class FileTreeNode(
    val name: String,
    val path: String,
    val file: WorkspaceFileDto? = null,
    val children: List<FileTreeNode> = emptyList(),
)

internal fun buildWorkspaceFileTree(files: List<WorkspaceFileDto>): List<FileTreeNode> {
    class MutableNode(val name: String, val path: String) {
        val children = linkedMapOf<String, MutableNode>()
        var file: WorkspaceFileDto? = null
    }
    val root = MutableNode("", "")
    files.sortedBy { it.relativePath.lowercase(Locale.ROOT) }.forEach { file ->
        val parts = file.relativePath.replace('\\', '/').split('/').filter(String::isNotBlank)
        var current = root
        parts.forEachIndexed { index, part ->
            val path = parts.take(index + 1).joinToString("/")
            current = current.children.getOrPut(part) { MutableNode(part, path) }
        }
        if (!file.isDirectory) current.file = file
    }
    fun freeze(node: MutableNode): FileTreeNode = FileTreeNode(
        name = node.name,
        path = node.path,
        file = node.file,
        children = node.children.values
            .sortedWith(compareBy<MutableNode>({ it.file != null }, { it.name.lowercase(Locale.ROOT) }))
            .map(::freeze),
    )
    return root.children.values
        .sortedWith(compareBy<MutableNode>({ it.file != null }, { it.name.lowercase(Locale.ROOT) }))
        .map(::freeze)
}

internal fun groupTasksByProject(tasks: List<TaskDto>, projects: List<DesktopProjectDto>): List<ProjectGroup> {
    val projectIds = projects.mapTo(mutableSetOf()) { it.id }
    val assigned = tasks.groupBy { it.projectId?.takeIf(projectIds::contains) }
    val groups = projects.map { project ->
        ProjectGroup(
            key = project.id,
            name = project.name,
            cwd = project.cwd,
            tasks = sortProjectTasks(assigned[project.id].orEmpty()),
        )
    }

    val unassigned = assigned[null].orEmpty()
    return if (unassigned.isEmpty()) groups else groups + ProjectGroup(
        key = ProjectGroup.UNASSIGNED_KEY,
        name = "独立会话",
        cwd = null,
        tasks = sortProjectTasks(unassigned),
    )
}

internal fun rememberRecentThreads(tasks: List<TaskDto>, previous: Set<String>): Set<String> =
    (tasks.filter { it.ownerAvailable }.map { it.threadId } + previous)
        .distinct().take(100).toSet()

internal fun retainRecentTasksDuringSync(
    tasks: List<TaskDto>,
    previous: List<TaskDto>,
    recentThreadIds: Set<String>,
    ipcConnected: Boolean,
): List<TaskDto> {
    if (ipcConnected && tasks.any { it.ownerAvailable }) return tasks
    val fetchedIds = tasks.mapTo(mutableSetOf()) { it.threadId }
    val cached = previous.filter {
        it.threadId !in fetchedIds && (it.ownerAvailable || it.threadId in recentThreadIds)
    }.map { it.copy(ownerAvailable = false) }
    return tasks + cached
}

private fun sortProjectTasks(tasks: List<TaskDto>): List<TaskDto> = tasks.sortedWith(
    compareByDescending<TaskDto> { it.ownerAvailable }
        .thenByDescending { it.status == "active" || it.status == "inProgress" }
        .thenByDescending { it.updatedAt ?: 0L }
        .thenBy(String.CASE_INSENSITIVE_ORDER) { it.title },
)

internal fun compatibleReasoningEffort(model: ModelOptionDto, requested: String?): String? {
    val supported = model.supportedReasoningEfforts.map { it.reasoningEffort }
    if (supported.isEmpty()) return null
    return requested?.takeIf(supported::contains)
        ?: model.defaultReasoningEffort?.takeIf(supported::contains)
        ?: supported.first()
}

internal fun defaultDeliveryFor(status: String): DeliveryMode = when (status) {
    "active", "inProgress" -> DeliveryMode.STEER
    else -> DeliveryMode.START
}

internal fun effectiveDeliveryFor(status: String, choice: DeliveryMode?): DeliveryMode {
    val default = defaultDeliveryFor(status)
    return if (default == DeliveryMode.STEER && choice == DeliveryMode.QUEUE) choice else default
}
