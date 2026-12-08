export function createReconcileSweeper(
  sweep: () => Promise<void>,
  onError: (error: unknown) => void = (error) => console.warn("[kh-worker] 周期对账失败", error),
  intervalMs = 30000,
) {
  let active: Promise<void> | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const run = () => {
    if (active) return active;
    if (stopped) return Promise.resolve();
    active = (async () => {
      try {
        await sweep();
      } catch (error) {
        onError(error);
      }
    })().finally(() => { active = null; });
    return active;
  };

  return {
    run,
    idle: () => active ?? Promise.resolve(),
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => void run(), intervalMs);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
