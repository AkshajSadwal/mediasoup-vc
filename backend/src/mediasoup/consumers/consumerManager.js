import { addConsumerToPeer, removeConsumerFromPeer, getPeer } from "../peers/peerManager.js";

const consumers = new Map();

export function addConsumer({ consumer, roomName, socketId }) {
  const record = { consumer, roomName, socketId };
  consumers.set(consumer.id, record);
  addConsumerToPeer(socketId, consumer.id);
  return record;
}

export const getConsumer = (id) => consumers.get(id);

export function removeConsumer(id, close = true) {
  const record = consumers.get(id);
  if (!record) return;
  consumers.delete(id);
  removeConsumerFromPeer(record.socketId, id);
  if (close && !record.consumer.closed) record.consumer.close();
}

export function removeConsumers(socketId) {
  for (const id of getPeer(socketId)?.consumers || []) removeConsumer(id);
}

export function closeAllConsumers() {
  for (const id of consumers.keys()) removeConsumer(id);
}
