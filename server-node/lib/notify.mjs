// notify.mjs — wakes waiting event pulls after a commit (R-EVT-7). A waiting pull holds no transaction and no store
// connection while it waits, so long-polls never block writes.

export class Notifier {
  constructor() {
    this.waiters = new Set();
    this.closed = false;
  }

  // Resolves at the next commit that emitted events, at the timeout, or when the signal aborts; never rejects.
  wait(ms, signal) {
    return new Promise((resolve) => {
      const done = (why) => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        signal?.removeEventListener('abort', onAbort);
        resolve(why);
      };
      const waiter = () => done('commit');
      waiter.abort = () => done('abort');
      const onAbort = () => done('abort');
      const timer = setTimeout(() => done('timeout'), Math.max(0, ms));
      if (this.closed) return done('abort');
      this.waiters.add(waiter);
      if (signal) {
        if (signal.aborted) return done('abort');
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  // The server is closing: end every wait now, and every later one at once.
  close() {
    this.closed = true;
    for (const w of [...this.waiters]) w.abort();
  }

  // Called after a commit. The wake runs on the next turn of the event loop, after the writer's response is sent.
  committed() {
    if (!this.waiters.size) return;
    const list = [...this.waiters];
    this.waiters.clear();
    setImmediate(() => { for (const w of list) w(); });
  }
}
