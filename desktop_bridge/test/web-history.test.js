import { describe, expect, it, vi } from "vitest";
import { readLatest } from "../web/history.js";

describe("web conversation history", () => {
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
