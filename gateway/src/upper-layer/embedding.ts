// ============================================================
// UpperLayer — Embedding service
// ============================================================
//
// Model: Xenova/all-MiniLM-L6-v2 (384 dims, ~50MB, ONNX quantized).
// The model lives in a worker thread (embedding-worker.ts): inference is
// synchronous and would otherwise block the event loop ~0.4 s per batch,
// stalling HTTP and Qdrant traffic (C14). First call starts the worker and
// loads the model; later calls reuse it. If the worker dies, the next call
// starts a new one. If the model fails to load, calls fail fast for 30 s
// before a new worker tries again (C18).

import { WorkerClient } from "./worker-client.js";

let modelId = "Xenova/all-MiniLM-L6-v2";
let dimension = 384;
let client: WorkerClient<{ texts: string[] }, { data: Float32Array }> | null = null;
let ready = false;

export function configureEmbedding(model: string, dim: number): void {
  modelId = model;
  dimension = dim;
}

async function getClient(): Promise<WorkerClient<{ texts: string[] }, { data: Float32Array }>> {
  if (!client) {
    client = new WorkerClient(
      new URL("./embedding-worker.js", import.meta.url),
      { modelId },
      "embedding",
    );
  }
  if (!client.isRunning) {
    ready = false;
    // After a failed start, start() rejects at once until the retry time (C18).
    if (client.startRetryInMs > 0) await client.start();
    // start() marks the worker running synchronously, so concurrent callers
    // skip this block and wait on the same start inside request().
    console.log(`[upper-layer] Loading embedding model in worker: ${modelId}...`);
    const startTime = Date.now();
    try {
      await client.start();
    } catch (err) {
      console.error(
        `[upper-layer] Embedding model failed to load; retrying after ${client.startRetryInMs}ms: ${(err as Error).message}`,
      );
      throw err;
    }
    ready = true;
    console.log(`[upper-layer] Embedding model loaded in ${Date.now() - startTime}ms`);
  }
  return client;
}

/** Split a flat [n * dimension] buffer into n vectors. */
export function splitVectors(data: Float32Array, count: number, dim: number): number[][] {
  if (data.length !== count * dim) {
    throw new Error(`embedding size mismatch: got ${data.length}, expected ${count} x ${dim}`);
  }
  const results: number[][] = [];
  for (let i = 0; i < count; i++) {
    results.push(Array.from(data.subarray(i * dim, (i + 1) * dim)));
  }
  return results;
}

/**
 * Embed a single text → 384-dim vector.
 */
export async function embedText(text: string): Promise<number[]> {
  const [vector] = await embedTexts([text]);
  return vector;
}

/**
 * Batch embed multiple texts → array of 384-dim vectors.
 * True batch processing (~5x faster than sequential).
 */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const c = await getClient();
  const { data } = await c.request({ texts });
  return splitVectors(data, texts.length, dimension);
}

export function isReady(): boolean {
  return ready && client !== null && client.isRunning;
}
