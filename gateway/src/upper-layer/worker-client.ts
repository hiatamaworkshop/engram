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

import { Worker } from "node:worker_threads";

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; worker: Worker };

export class WorkerClient<Req, Res> {
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;

  constructor(
    private readonly script: URL,
    private readonly workerData: unknown,
    private readonly name: string,
  ) {}

  /** Start the worker and wait for its "ready" message. Safe to call repeatedly. */
  start(): Promise<void> {
    if (this.ready) return this.ready;

    const worker = new Worker(this.script, { workerData: this.workerData });
    this.worker = worker;

    this.ready = new Promise<void>((resolve, reject) => {
      let isReady = false;

      worker.on("message", (msg: { type?: string; message?: string; id?: number; result?: unknown; error?: string }) => {
        if (msg.type === "ready") {
          isReady = true;
          resolve();
          return;
        }
        if (msg.type === "fatal") {
          reject(new Error(`${this.name} worker failed to start: ${msg.message}`));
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
        }
        if (!isReady) reject(err);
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
