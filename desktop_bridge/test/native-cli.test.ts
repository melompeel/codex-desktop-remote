import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startNative } from "../src/runtime/native-cli.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

describe.skipIf(process.platform !== "win32")("Store CLI selection", () => {
  const args = ["app-server", "--listen", "stdio://"];
  let root: string, cli: string, cache: string;
  const denied = Object.assign(new Error("denied"), { code: "EPERM" });
  function child(error?: Error) {
    const process = new EventEmitter();
    queueMicrotask(() => error ? process.emit("error", error) : process.emit("spawn"));
    return process as ReturnType<typeof spawn>;
  }
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "remote-cli-"));
    vi.stubEnv("LOCALAPPDATA", root);
    cli = join(root, "WindowsApps", "OpenAI.Codex_test", "app", "resources", "codex.exe");
    cache = join(root, "OpenAI", "Codex", "bin", "0123456789abcdef", "codex.exe");
    for (const file of [cli, cache]) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "original");
    }
    vi.mocked(spawn).mockReset().mockImplementation(() => child());
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  it("uses the original CLI when available", async () => {
    await startNative(cli, args);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(cli, args, expect.anything());
  });
  it.each(["sync", "async"])("retries %s access errors once with the same arguments", async (mode) => {
    vi.mocked(spawn).mockImplementationOnce(() => {
      if (mode === "sync") throw denied;
      return child(Object.assign(new Error(), { code: "EACCES" }));
    });
    await startNative(cli, args);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenLastCalledWith(cache, args, { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  });
  it.each(["different", "missing", "redirect", "other", "ENOENT"])("rejects %s", async (mode) => {
    if (mode === "different") await writeFile(cache, "modified");
    if (mode === "missing") await rm(cache);
    if (mode === "redirect") {
      await rm(dirname(cache), { recursive: true });
      await symlink(dirname(cli), dirname(cache), "junction");
    }
    const error = mode === "ENOENT" ? Object.assign(new Error(), { code: mode }) : denied;
    vi.mocked(spawn).mockImplementationOnce(() => { throw error; });
    await expect(startNative(mode === "other" ? cache : cli, args)).rejects.toBe(error);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
  it("stops after the second denial", async () => {
    vi.mocked(spawn).mockImplementation(() => child(denied));
    await expect(startNative(cli, args)).rejects.toBe(denied);
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});
