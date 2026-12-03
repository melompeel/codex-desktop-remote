import { describe, expect, it } from "vitest";
import { desktopProjectsFromSettings } from "../src/catalog/desktop-projects.js";

describe("Desktop project settings", () => {
  it("uses the Desktop order and explicit membership, even when thread/list omits the project ID", () => {
    const snapshot = desktopProjectsFromSettings({
      "project-order": ["second", "first"],
      "local-projects": {
        first: { name: "Renamed", rootPaths: ["C:/project"] },
        second: { name: "Empty project", rootPaths: [] },
      },
      "thread-project-assignments": {
        assigned: { projectKind: "local", projectId: "first" },
        remote: { projectKind: "remote", projectId: "first" },
        standalone: { projectKind: "local", projectId: "first" },
      },
      "projectless-thread-ids": ["standalone"],
      "app-server-project-id-by-legacy-project-id-by-host": {
        "local:C:\\Users\\test\\.codex": { first: "app-server-first" },
      },
    }, "c:/users/test/.codex")!;
    expect(snapshot.projects).toEqual([
      { id: "second", name: "Empty project" },
      { id: "app-server-first", name: "Renamed", cwd: "C:/project" },
    ]);
    expect(snapshot.projectFor("assigned", null)).toBe("app-server-first");
    expect(snapshot.projectFor("recent", "app-server-first")).toBe("app-server-first");
    expect(snapshot.projectFor("standalone", "app-server-first")).toBeUndefined();
    expect(snapshot.projectFor("remote", "app-server-first")).toBeUndefined();
    expect(snapshot.projectFor("deleted", "missing")).toBeUndefined();
  });
});
