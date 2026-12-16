// The initial HTTP snapshot works even if the socket never connects.
// During replay, the server's replay_complete is the only refresh boundary.
export function createWorkspaceRefresh(load: () => Promise<void>) {
  let replaying = true;
  let disposed = false;
  let running = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    if (disposed) return;
    pending = true;
    if (!running && !timer) timer = setTimeout(run, 100);
  }

  async function run() {
    timer = undefined;
    pending = false;
    running = true;
    try {
      await load();
    } finally {
      running = false;
      if (pending) schedule();
    }
  }

  void run();
  return {
    connection() { replaying = true; },
    replayed() {
      replaying = false;
      schedule();
    },
    event() { if (!replaying) schedule(); },
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}
