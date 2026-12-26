import { describe, expect, it, vi } from "vitest";
import { activateHistory, readLatest } from "../web/history.js";

describe("web conversation history", () => {
  it("uses a live revision even while the activation response is stalled", async () => {
    const api = vi.fn(async path => {
      if (path.endsWith("/activate")) return new Promise(() => {});
      return { task: { revision: 2 } };
    });
    const task = await activateHistory(api, "/tasks/t", () => true, async () => {});
    expect(task.revision).toBe(2);
    expect(api.mock.calls.filter(([url]) => url.endsWith("/activate"))).toHaveLength(1);
  }, 800);

  it("checks actual ownership after an activation timeout instead of reporting a lost connection", async () => {
    const api = vi.fn().mockRejectedValueOnce(new Error("task-owner-handoff-timeout:desktop-owner-unavailable"))
      .mockResolvedValueOnce({ task: { revision: 3 } });
    expect((await activateHistory(api, "/tasks/t", () => true, async () => {})).revision).toBe(3);
  });

  it("waits for a live revision after activation, without sending duplicate requests", async () => {
    const api = vi.fn().mockResolvedValueOnce({ ownerAvailable: true })
      .mockResolvedValueOnce({ task: null })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ task: { revision: 2 } });
    const result = await activateHistory(api, "/tasks/t", () => true, async () => {});
    expect(result.revision).toBe(2);
    expect(api.mock.calls.map(call => call[0])).toEqual([
      "/tasks/t/activate", "/tasks/t?historyLimit=50&liveOnly=1",
      "/tasks/t/follow", "/tasks/t?historyLimit=50&liveOnly=1",
    ]);
  });

  it("never enables sending for a catalog snapshot and allows an explicit retry", async () => {
    const api = vi.fn(async path => {
      if (path.endsWith("/activate")) return { ownerAvailable: true };
      return { task: { revision: 0 } };
    });
    await expect(activateHistory(api, "/tasks/t", () => true, async () => {}))
      .rejects.toThrow("task-not-live");
    api.mockResolvedValueOnce({ ownerAvailable: true })
      .mockResolvedValueOnce({ task: { revision: 3 } });
    expect((await activateHistory(api, "/tasks/t", () => true)).revision).toBe(3);
  });

  it("stops loading a conversation after navigation", async () => {
    const api = vi.fn().mockResolvedValue({ ownerAvailable: true });
    await expect(activateHistory(api, "/tasks/t", () => false)).resolves.toBeUndefined();
    expect(api).toHaveBeenCalledOnce();
  });

  it("requests one archived preview when slow, discarding a live result after navigation", async () => {
    let active = true;
    const preview = vi.fn();
    const api = vi.fn().mockResolvedValueOnce({ ownerAvailable: true })
      .mockResolvedValueOnce({ task: null })
      .mockResolvedValueOnce({ ok: true })
      .mockImplementationOnce(async () => {
        active = false;
        return { task: { revision: 1 } };
      });
    const task = await activateHistory(api, "/tasks/t", () => active, async () => {}, preview);
    expect(task).toBeUndefined();
    expect(preview).toHaveBeenCalledOnce();
  });

  it.each([{ items: [] }, { items: [{ id: "latest" }] }])("hydrates incomplete live snapshots on open %#", async ({ items }) => {
    const snapshot = { revision: 5, items };
    const full = { revision: 6, items: [{ id: "first" }, { id: "latest" }], historyCursor: "prev" };
    const api = vi.fn().mockResolvedValueOnce({ task: snapshot })
      .mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ task: full });
    expect(await readLatest(api, "/tasks/t", true)).toEqual({ task: full });
    expect(api.mock.calls).toEqual([
      ["/tasks/t?historyLimit=50"], ["/tasks/t/follow", "POST"], ["/tasks/t?historyLimit=50"],
    ]);
  });

  it("keeps polling cheap and leaves catalog threads for activation", async () => {
    for (const [revision, sync] of [[6, false], [0, true]]) {
      const task = { revision, items: [] };
      const api = vi.fn().mockResolvedValue({ task });
      expect(await readLatest(api, "/tasks/t", sync)).toEqual({ task });
      expect(api).toHaveBeenCalledOnce();
    }
  });

  it("retains the visible snapshot when following fails", async () => {
    const task = { revision: 1, items: [{ id: "latest" }] };
    const api = vi.fn().mockResolvedValueOnce({ task }).mockRejectedValueOnce(new Error("offline"));
    expect(await readLatest(api, "/tasks/t", true)).toEqual({ task, incomplete: true });
  });
});
