// ============================================================
// UpperLayer — embedding worker thread (C14)
// ============================================================
//
// onnxruntime-node 1.14 runs inference synchronously on the calling
// thread: one batch of 8 summaries blocks for ~0.4 s. Running it here keeps
// the gateway's event loop free for HTTP and Qdrant traffic.
// Protocol: see worker-client.ts.

import { parentPort, workerData } from "node:worker_threads";

const { modelId } = workerData as { modelId: string };

// onnxruntime keeps its default of one compute thread per visible core even
// though docker-compose.yml gives the gateway one CPU: capping it at 1 was
// measured (C14, 3 runs each) and was slightly slower, not faster.

async function main(): Promise<void> {
  if (!parentPort) throw new Error("embedding-worker must run as a worker thread");
  const port = parentPort;

  let extractor: any;
  try {
    const { pipeline } = await import("@xenova/transformers");
    extractor = await pipeline("feature-extraction", modelId, { quantized: true });
  } catch (err) {
    port.postMessage({ type: "fatal", message: (err as Error).message });
    return;
  }
  port.postMessage({ type: "ready" });

  // Requests are handled one at a time: the model is not reentrant, and
  // there is only one CPU's worth of quota anyway.
  let chain: Promise<void> = Promise.resolve();
  port.on("message", (msg: { id: number; payload: { texts: string[] } }) => {
    chain = chain.then(async () => {
      try {
        const output = await extractor(msg.payload.texts, { pooling: "mean", normalize: true });
        const data = output.data as Float32Array;
        // Copy into a buffer we own, then transfer it without another copy.
        const copy = new Float32Array(data);
        port.postMessage({ id: msg.id, result: { data: copy } }, [copy.buffer]);
      } catch (err) {
        port.postMessage({ id: msg.id, error: (err as Error).message });
      }
    });
  });
}

main().catch((err) => {
  parentPort?.postMessage({ type: "fatal", message: (err as Error).message });
});
