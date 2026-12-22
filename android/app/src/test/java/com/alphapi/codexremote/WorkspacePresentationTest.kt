package com.alphapi.codexremote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class WorkspacePresentationTest {
    @Test
    fun deliveryMatchesTheCurrentTurnEvenAfterAQueueSelection() {
        assertEquals(DeliveryMode.START, effectiveDeliveryFor("idle", DeliveryMode.QUEUE))
        assertEquals(DeliveryMode.START, effectiveDeliveryFor("completed", DeliveryMode.STEER))
        assertEquals(DeliveryMode.STEER, effectiveDeliveryFor("inProgress", DeliveryMode.START))
        assertEquals(DeliveryMode.STEER, effectiveDeliveryFor("active", null))
        assertEquals(DeliveryMode.QUEUE, effectiveDeliveryFor("active", DeliveryMode.QUEUE))
    }

    @Test
    fun keepsRecentTasksVisibleWhileDesktopOwnersAreReloaded() {
        val running = task("live", "C:/Work/Demo", ownerAvailable = true)
        val history = task("history", "C:/Work/Demo")
        val recent = rememberRecentThreads(listOf(running, history), emptySet())
        val duringSync = retainRecentTasksDuringSync(listOf(history), listOf(running, history), recent, false)

        assertEquals(setOf("live"), recent)
        assertEquals(listOf(history, running.copy(ownerAvailable = false)), duringSync)
        assertEquals(
            listOf(running),
            retainRecentTasksDuringSync(listOf(running), duringSync, recent, true),
        )
    }

    @Test
    fun preservesDesktopProjectOrderAndMembershipRegardlessOfWorkingDirectory() {
        val groups = groupTasksByProject(
            listOf(
                task("live", "D:\\Elsewhere", ownerAvailable = true).copy(projectId = "demo"),
                task("history", "c:/work/demo"),
                task("other", "D:\\Apps\\Other").copy(projectId = "removed"),
                task("unassigned", null),
            ),
            listOf(
                DesktopProjectDto("empty", "Empty project"),
                DesktopProjectDto("demo", "Renamed Demo", "C:/Work/Demo"),
            ),
        )

        assertEquals(listOf("Empty project", "Renamed Demo", "独立会话"), groups.map { it.name })
        assertEquals(emptyList<TaskDto>(), groups[0].tasks)
        assertEquals(listOf("live"), groups[1].tasks.map { it.threadId })
        assertEquals(listOf("history", "other", "unassigned"), groups[2].tasks.map { it.threadId })
        assertEquals(ProjectGroup.UNASSIGNED_KEY, groups.last().key)
    }

    @Test
    fun choosesTheModelsDefaultWhenThePreviousEffortIsUnsupported() {
        val model = ModelOptionDto(
            id = "gpt-fast",
            displayName = "GPT Fast",
            supportedReasoningEfforts = listOf(
                ReasoningEffortDto("low", "Fast"),
                ReasoningEffortDto("medium", "Balanced"),
            ),
            defaultReasoningEffort = "medium",
        )

        assertEquals("low", compatibleReasoningEffort(model, "low"))
        assertEquals("medium", compatibleReasoningEffort(model, "ultra"))
        assertNull(compatibleReasoningEffort(model.copy(supportedReasoningEfforts = emptyList()), "high"))
    }

    @Test
    fun buildsNestedWorkspaceFileTreeWithDirectoriesBeforeFiles() {
        val tree = buildWorkspaceFileTree(
            listOf(
                WorkspaceFileDto("src/z.kt", "z.kt", "text/plain", 1),
                WorkspaceFileDto("README.md", "README.md", "text/markdown", 2),
                WorkspaceFileDto("src/main/App.kt", "App.kt", "text/plain", 3),
            ),
        )
        assertEquals(listOf("src", "README.md"), tree.map { it.name })
        assertNull(tree[0].file)
        assertEquals(listOf("main", "z.kt"), tree[0].children.map { it.name })
        assertEquals("src/main/App.kt", tree[0].children[0].children.single().file?.relativePath)
    }

    @Test
    fun parsesAUnifiedDiffIntoFilesHunksAndLineKinds() {
        val parsed = parseUnifiedDiff(
            """diff --git a/app/Main.kt b/app/Main.kt
--- a/app/Main.kt
+++ b/app/Main.kt
@@ -1,2 +1,2 @@
-old value
+new value
 unchanged
diff --git a/README.md b/README.md
new file mode 100644
--- /dev/null
+++ b/README.md
@@ -0,0 +1 @@
+hello
""",
        )

        assertEquals(listOf("app/Main.kt", "README.md"), parsed.files.map { it.path })
        assertEquals(
            listOf(DiffLineKind.REMOVED, DiffLineKind.ADDED, DiffLineKind.CONTEXT),
            parsed.files.first().hunks.single().lines.map { it.kind },
        )
        assertEquals(1, parsed.files[1].hunks.single().lines.single().newLineNumber)
    }

    private fun task(id: String, cwd: String?, ownerAvailable: Boolean = false) = TaskDto(
        threadId = id,
        title = id,
        status = if (ownerAvailable) "active" else "idle",
        revision = 1,
        pendingApprovals = 0,
        ownerAvailable = ownerAvailable,
        cwd = cwd,
    )
}
