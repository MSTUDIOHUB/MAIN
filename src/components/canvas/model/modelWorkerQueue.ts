import type { ModelRequest, ModelResponse, ModelResult } from "../../../lib/scultaEngine";

interface Job {
  request: ModelRequest;
  signal: AbortSignal;
  resolve: (value: ModelResult) => void;
  reject: (reason: Error) => void;
  abort: () => void;
}

/** One WASM heap per open board. A superseded frame drops out of the queue.
 * Running synchronous WASM is interruptible by disposing its worker. */
export class ModelWorkerQueue {
  private worker?: Worker;
  private current?: Job;
  private pending: Job[] = [];
  private timer?: number;
  private interrupt?: number;

  run(request: ModelRequest, signal: AbortSignal) {
    return new Promise<ModelResult>((resolve, reject) => {
      const abort = () => {
        this.pending = this.pending.filter(item => item !== job);
        if (this.current === job) {
          // Let short operations finish to keep the warm engine during a drag.
          this.interrupt = window.setTimeout(() => this.fail(job, "AbortError"), 250);
        }
        reject(new DOMException("Cancelled", "AbortError"));
      };
      const job = { request, signal, resolve, reject, abort };
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      if (request.format === "thumbnail") this.pending.push(job);
      else this.pending.unshift(job);
      this.next();
    });
  }

  private next() {
    if (this.current) return;
    const job = this.pending.shift();
    if (!job) return;
    this.current = job;
    try {
      const worker = this.worker ??= new Worker(new URL("./scultaWorker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<ModelResponse>) => {
        if (this.current !== job) return;
        if ("error" in data) job.reject(new Error(data.error));
        else job.resolve(data.result);
        this.release();
        this.next();
      };
      worker.onerror = event => this.fail(job, event.message || "SCULTA_WORKER");
      worker.onmessageerror = () => this.fail(job, "SCULTA_WORKER");
      this.timer = window.setTimeout(() => this.fail(job, "SCULTA_TIMEOUT"), 15_000);
      worker.postMessage(job.request);
    } catch (e) {
      this.fail(job, String(e));
    }
  }

  private release() {
    clearTimeout(this.timer);
    clearTimeout(this.interrupt);
    const job = this.current;
    if (job) job.signal.removeEventListener("abort", job.abort);
    this.current = undefined;
  }

  private fail(job: Job, message: string) {
    if (job !== this.current) return;
    job.reject(new Error(message));
    this.worker?.terminate();
    this.worker = undefined;
    this.release();
    this.next();
  }

  dispose() {
    const jobs = this.current ? [this.current, ...this.pending] : this.pending;
    this.pending = [];
    this.release();
    this.worker?.terminate();
    this.worker = undefined;
    for (const job of jobs) {
      job.signal.removeEventListener("abort", job.abort);
      job.reject(new DOMException("Cancelled", "AbortError"));
    }
  }
}
