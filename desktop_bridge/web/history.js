const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The Desktop may publish the conversation before its activation RPC returns.
// Send one wake request and independently watch for a writable snapshot.
export async function activateHistory(api, path, isCurrent, wait = sleep, onPending = () => {}) {
  let settled = false, failure, followed = false;
  const opening = api(path + "/activate", "POST", { idempotencyKey: crypto.randomUUID() })
    .catch(error => { failure = error; })
    .finally(() => { settled = true; });
  // After this short foreground wait, regular pulse updates can still pick up
  // a late owner. Don't lock refresh behind a 90-second POST timeout.
  for (const [attempt, ms] of [350, 700, 1400, 2000, 2000].entries()) {
    const delay = wait(ms);
    await (settled ? delay : Promise.race([opening, delay]));
    if (!isCurrent()) return;
    const { task } = await api(path + "?historyLimit=50&liveOnly=1");
    if (!isCurrent()) return;
    if (task?.revision > 0) return task;
    if (attempt === 0) onPending();
    if (failure) throw failure;
    if (settled && !followed) {
      // Legacy IPC can acknowledge the owner before it sends its first snapshot.
      followed = true;
      void api(path + "/follow", "POST").catch(() => {});
    }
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
