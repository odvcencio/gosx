// A long page.evaluate can leave the relay idle for the full trial. Keep the
// existing CDP connection active without running code on the measured page.
export async function keepBrowserConnected(
  browser: {
    newBrowserCDPSession(): Promise<{
      send(method: string): Promise<unknown>;
      detach(): Promise<void>;
    }>;
  },
  onStall: (reason: Error) => void,
): Promise<() => void> {
  const session = await browser.newBrowserCDPSession();
  let stopped = false;
  let pending = false;
  let missed = 0;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    void session.detach().catch(() => {}); // The transport may already be gone.
  };

  const fail = (reason: Error) => {
    if (stopped) return;
    stop();
    onStall(reason);
  };

  const timer = setInterval(() => {
    if (stopped) return;
    if (pending) {
      if (++missed >= 3) fail(new Error('Browser control session stalled'));
      return;
    }

    pending = true;
    missed = 0;
    session.send('Browser.getVersion').then(
      () => {
        if (!stopped) {
          pending = false;
          missed = 0;
        }
      },
      (error: unknown) => {
        fail(error instanceof Error ? error : new Error(String(error)));
      },
    );
  }, 12_000);
  timer.unref();

  return stop;
}
