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
