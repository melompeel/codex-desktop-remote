import { readFile } from "node:fs/promises";
import { join } from "node:path";

type Json = Record<string, unknown>;

export type DesktopProject = { id: string; name: string; cwd?: string };

export type DesktopProjects = {
  projects: DesktopProject[];
  projectFor(threadId: string, appServerProjectId: unknown): string | undefined;
};

const KEYS = [
  "local-projects", "project-order", "thread-project-assignments", "projectless-thread-ids",
  "app-server-project-id-by-legacy-project-id-by-host",
];

export async function readDesktopProjects(directory: string): Promise<DesktopProjects | null> {
  const state = await readProjectSettings(directory);
  return state ? desktopProjectsFromSettings(state, directory) : null;
}

async function readProjectSettings(directory: string): Promise<Json | null> {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(join(directory, ".codex-global-state.sqlite"), { readOnly: true });
    try {
      const placeholders = KEYS.map(() => "?").join(", ");
      const rows = database.prepare(
        `SELECT key, value FROM settings WHERE scope = 'global' AND key IN (${placeholders})`,
      ).all(...KEYS);
      if (rows.some((row) => row.key === "local-projects")) {
        return Object.fromEntries(rows.map(({ key, value }) => [String(key), JSON.parse(String(value))]));
      }
    } finally { database.close(); }
  } catch {
    // Older versions use the JSON state file.
  }
  try {
    return record(JSON.parse(await readFile(join(directory, ".codex-global-state.json"), "utf8"))) ?? null;
  } catch {
    return null;
  }
}

export function desktopProjectsFromSettings(state: Json, directory: string): DesktopProjects | null {
  const localProjects = record(state["local-projects"]);
  if (!localProjects) return null;

  const aliasesByHost = record(state["app-server-project-id-by-legacy-project-id-by-host"]);
  const hostKey = Object.keys(aliasesByHost ?? {}).find((key) => normalizePath(key) === normalizePath("local:" + directory));
  const aliases = hostKey ? record(aliasesByHost?.[hostKey]) : undefined;
  const canonicalId = (id: string) => string(aliases?.[id]) ?? id;
  const order = new Set([...strings(state["project-order"]), ...Object.keys(localProjects)]);
  const projects = new Map<string, DesktopProject>();
  for (const id of order) {
    const project = record(localProjects[id]);
    const name = string(project?.name);
    if (!name) continue;
    const cwd = strings(project?.rootPaths)[0];
    const canonical = canonicalId(id);
    projects.set(canonical, { id: canonical, name, ...(cwd ? { cwd } : {}) });
  }
  return projectSnapshot([...projects.values()], {
    projectless: new Set(strings(state["projectless-thread-ids"])),
    assignments: record(state["thread-project-assignments"]),
    canonicalId,
  });
}

export function projectSnapshot(
  projects: DesktopProject[],
  settings?: {
    projectless: Set<string>;
    assignments: Json | undefined;
    canonicalId(id: string): string;
  },
): DesktopProjects {
  const ids = new Set(projects.map(({ id }) => id));
  return {
    projects,
    projectFor(threadId, appServerProjectId) {
      if (settings?.projectless.has(threadId)) return undefined;
      const assignment = record(settings?.assignments?.[threadId]);
      if (assignment && assignment.projectKind !== "local") return undefined;
      const id = string(assignment?.projectId) ?? string(appServerProjectId);
      if (!id) return undefined;
      const canonical = settings?.canonicalId(id) ?? id;
      return ids.has(canonical) ? canonical : undefined;
    },
  };
}

function record(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => string(item) !== undefined) : [];
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
}
