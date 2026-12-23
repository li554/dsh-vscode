import { parentPort, workerData } from "node:worker_threads";
import { attachShadowAccessFuse, attachShadowRawPinBus, registerSelfWorkerOwner, saveShadowTransaction, unregisterSelfWorkerOwner } from "./shadow.js";

const managed = workerData?.spineWorker === 1;
if (managed) {
  attachShadowAccessFuse(workerData.accessFuse);
  if (workerData.rawPinBus) attachShadowRawPinBus(workerData.rawPinBus);
} else if (workerData?.rawPinBus) {
  attachShadowRawPinBus(workerData.rawPinBus);
}

// SPINE_SAVE_TRANSFER=1 moves the body across as a transferred ArrayBuffer and
// the arriving view is a plain Uint8Array over memory detached on the sender.
// Wrap it as a zero-copy Buffer view so saveShadowTransaction/writeShadowFile
// keep consuming bytes unchanged. String bodies (structured-clone path and the
// standalone workerData path) and real Buffers pass through untouched.
function normalizeShadowBody(payload) {
  const body = payload?.body;
  if (typeof body === "string" || body == null || Buffer.isBuffer(body)) return payload;
  if (ArrayBuffer.isView(body)) {
    return { ...payload, body: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
  }
  if (body instanceof ArrayBuffer) {
    return { ...payload, body: Buffer.from(body, 0, body.byteLength) };
  }
  return payload;
}

let reclaimGate = null;

async function handle(id, payload) {
  if (!managed) registerSelfWorkerOwner();
  try {
    const result = saveShadowTransaction(normalizeShadowBody(payload));
    if (managed && result?.reason === "retry-main-thread-reclaim") {
      // Hold FIFO queue position until the parent completes its synchronous
      // main-thread reclaim transaction, preventing the next queued worker save
      // from grabbing the root lock first and causing ESHADOWBUSY.
      const wait = new Promise((resolve) => { reclaimGate = resolve; });
      parentPort.postMessage({ id, ok: true, result });
      await wait;
      return;
    }
    if (!managed) unregisterSelfWorkerOwner();
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    if (!managed) unregisterSelfWorkerOwner();
    const step = error?.step || error?.cause?.step;
    parentPort.postMessage({ id, ok: false, error: {
      name: error?.name || "Error",
      message: error?.message || String(error),
      code: error?.code,
      step: typeof step === "string" && step.length <= 64 ? step : undefined,
    } });
  }
}

let queue = Promise.resolve();
if (workerData && !managed) {
  parentPort.once("close", () => unregisterSelfWorkerOwner());
  handle(0, workerData);
}
parentPort.on("message", (msg) => {
  if (msg?.type === "reclaim-done") {
    const release = reclaimGate;
    reclaimGate = null;
    if (release) release();
    return;
  }
  const { id, payload } = msg;
  queue = queue.then(() => handle(id, payload));
});
