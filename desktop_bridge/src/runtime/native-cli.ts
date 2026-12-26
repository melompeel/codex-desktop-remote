import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

async function sha256(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return hash.digest("hex");
}

async function regularFile(file: string) {
  if ((await realpath(file)).toLowerCase() !== resolve(file).toLowerCase()) return;
  const info = await stat(file, { bigint: true });
  if (info.isFile() && info.size > 0n) return info;
}

// The dispatcher derives the original CLI from the verified Desktop parent.
// Never select a different runtime version or follow a redirected cache directory.
async function matchingRuntime(packaged: string, local: string) {
  const bin = join(local, "OpenAI", "Codex", "bin");
  const original = await regularFile(packaged);
  if (!original) return;
  const entries = await readdir(bin, { withFileTypes: true });
  let digest: Promise<string> | undefined;
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{16}$/i.test(entry.name)) continue;
    const candidate = join(bin, entry.name, "codex.exe");
    const before = await regularFile(candidate).catch(() => undefined);
    if (before?.size !== original.size) continue;
    digest ??= sha256(packaged);
    const [expected, actual] = await Promise.all([digest, sha256(candidate).catch(() => null)]);
    if (expected !== actual) continue;
    const after = await regularFile(candidate).catch(() => undefined);
    if (after?.ino === before.ino && after.ctimeNs === before.ctimeNs && after.size === before.size)
      return candidate;
  }
  return undefined;
}

export async function startNative(file: string, argv: string[]) {
  const launch = async (path: string) => {
    const child = spawn(path, argv, { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
    await once(child, "spawn");
    return child;
  };
  try {
    return await launch(file);
  } catch (error) {
    const local = process.env.LOCALAPPDATA;
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || !local || !isAbsolute(local) || !isAbsolute(file) ||
        (code !== "EPERM" && code !== "EACCES") ||
        !/\\WindowsApps\\OpenAI\.Codex_[^\\]+\\app\\resources\\codex\.exe$/i.test(file)) throw error;
    const fallback = await matchingRuntime(file, local).catch(() => undefined);
    if (!fallback) throw error;
    return launch(fallback);
  }
}
