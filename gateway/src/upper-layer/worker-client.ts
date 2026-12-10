// ============================================================
// UpperLayer — request/response client over a worker thread (C14)
// ============================================================
//
// Protocol (both directions are plain objects):
//   worker -> main  { type: "ready" }                     once, after setup
//   worker -> main  { type: "fatal", message }            setup failed
//   main -> worker  { id, payload }
//   worker -> main  { id, result } | { id, error }
//
// If the worker dies, the requests sent to it are rejected and the next
// request starts a fresh worker. Each request remembers its worker, so a
// late exit of an old worker leaves the new worker's requests alone.
//
// If a worker fails before "ready" (e.g. the model cannot be loaded), start()
// fails fast with that error for startRetryMs instead of starting a new worker
// (and reloading the model) on every request (C18). A worker that dies after
// "ready" is restarted on the next request as before.

import { Worker } from "node:worker_threads";

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; worker: Worker };

export interface WorkerClientOptions {
  /** How long start() fails fast after a failed start. Default 30 s. */
  startRetryMs?: number;
}

export class WorkerClient<Req, Res> {
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private startFailure: { error: Error; retryAt: number } | null = null;
  private readonly startRetryMs: number;

  constructor(
    private readonly script: URL,
    private readonly workerData: unknown,
    private readonly name: string,
    options: WorkerClientOptions = {},
  ) {
    this.startRetryMs = options.startRetryMs ?? 30_000;
  }

  /** Milliseconds until start() will try a new worker after a failed start; 0 if not waiting. */
  get startRetryInMs(): number {
    if (!this.startFailure) return 0;
    return Math.max(0, this.startFailure.retryAt - Date.now());
  }

  /** Start the worker and wait for its "ready" message. Safe to call repeatedly. */
  start(): Promise<void> {
    if (this.ready) return this.ready;
    if (this.startFailure && this.startRetryInMs > 0) return Promise.reject(this.startFailure.error);

    const worker = new Worker(this.script, { workerData: this.workerData });
    this.worker = worker;

    this.ready = new Promise<void>((resolve, reject) => {
      let isReady = false;
      let startFailed = false;
      const failStart = (err: Error) => {
        if (isReady || startFailed) return;
        startFailed = true;
        this.startFailure = { error: err, retryAt: Date.now() + this.startRetryMs };
        reject(err);
      };

      worker.on("message", (msg: { type?: string; message?: string; id?: number; result?: unknown; error?: string }) => {
        if (msg.type === "ready") {
          isReady = true;
          this.startFailure = null;
          resolve();
          return;
        }
        if (msg.type === "fatal") {
          failStart(new Error(`${this.name} worker failed to start: ${msg.message}`));
          // Its exit clears this worker, so the next request starts afresh.
          void worker.terminate();
          return;
        }
        if (typeof msg.id !== "number") return;
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error !== undefined) p.reject(new Error(msg.error));
        else p.resolve(msg.result);
      });

      const fail = (err: Error) => {
        if (this.worker === worker) {
          this.worker = null;
          this.ready = null;
          failStart(err);
        } else if (!isReady) {
          // Stopped by stop() before ready: not a failed start, no backoff.
          reject(err);
        }
        for (const [id, p] of this.pending) {
          if (p.worker !== worker) continue;
          this.pending.delete(id);
          p.reject(err);
        }
      };

      worker.on("error", (err) => fail(err));
      worker.on("exit", (code) => fail(new Error(`${this.name} worker exited (code ${code})`)));
    });

    // An unawaited rejection here would crash the process; callers see it via start().
    this.ready.catch(() => {});
    return this.ready;
  }

  async request(payload: Req, transfer: ArrayBuffer[] = []): Promise<Res> {
    await this.start();
    const worker = this.worker;
    if (!worker) throw new Error(`${this.name} worker is not running`);
    const id = this.nextId++;
    return new Promise<Res>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, worker });
      worker.postMessage({ id, payload }, transfer);
    });
  }

  get isRunning(): boolean {
    return this.worker !== null;
  }

  async stop(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    this.ready = null;
    if (w) await w.terminate();
  }
}
