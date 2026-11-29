import assert from "node:assert/strict";
import { test } from "node:test";
import { initializeWorker } from "../src/mediasoup/workers/workerManager.js";
import { closeAllRooms, createRoom, getRoom } from "../src/mediasoup/rooms/roomManager.js";

test("a native worker exit closes its router and rejects new room admission", { timeout: 5000 }, async () => {
  let workerLost;
  const failure = new Promise((resolve) => { workerLost = resolve; });
  const worker = await initializeWorker(workerLost);
  try {
    const router = await createRoom("isolated-worker-test", "synthetic-peer");
    assert.equal(router.closed, false);
    process.kill(worker.pid);
    await failure;
    assert.equal(router.closed, true);
    await assert.rejects(createRoom("isolated-worker-test", "next-peer"), /temporarily unavailable/);
    await assert.rejects(createRoom("new-isolated-worker-test", "next-peer"), /temporarily unavailable/);
    closeAllRooms();
    assert.equal(getRoom("isolated-worker-test"), undefined);
  } finally {
    worker.close();
    closeAllRooms();
  }
});
