// Activation acknowledges an owner, but its history can still be in flight.
// Retry reads only. Never assume that a successful POST made the snapshot live.
export async function activateHistory(api, path, isCurrent, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  await api(path + "/activate", "POST", { idempotencyKey: crypto.randomUUID() });
  if (!isCurrent()) return;
  await api(path + "/follow", "POST").catch(() => {});
  for (const delay of [0, 250, 500, 1000, 2000]) {
    if (delay) await wait(delay);
    if (!isCurrent()) return;
    const { task } = await api(path + "?historyLimit=50");
    if (task.revision > 0) return task;
  }
  throw new Error("task-not-live");
}

// A live revision can contain just the current turn after a Bridge restart.
// Follow on open/reconnect, not on every foreground poll.
export async function readLatest(api, path, sync) {
  const read = async () => (await api(path + "?historyLimit=50")).task;
  const snapshot = await read();
  if (!sync || !snapshot.revision) return { task: snapshot };
  try {
    await api(path + "/follow", "POST");
    const task = await read();
    if (task.items.length || !snapshot.items.length) return { task };
  } catch {
    // A disconnected owner must not hide the last readable snapshot.
  }
  return { task: snapshot, incomplete: true };
}
