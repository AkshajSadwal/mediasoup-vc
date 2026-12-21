import { addProducerToPeer, getPeer, removeProducerFromPeer } from "../peers/peerManager.js";

const producers = new Map();

export function addProducer({ producer, roomName, socketId, source }) {
  const record = { producer, roomName, socketId, source };
  producers.set(producer.id, record);
  addProducerToPeer(socketId, producer.id);
  producer.observer.once("close", () => removeProducer(producer.id, false));
  return record;
}

export const getProducer = (id) => producers.get(id);
export const getProducers = () => [...producers.values()];

export function getProducersByRoom(roomName, socketId) {
  const result = [];
  for (const record of producers.values()) {
    if (record.roomName === roomName && record.socketId !== socketId) {
      result.push({ producerId: record.producer.id, peerId: record.socketId, source: record.source });
    }
  }
  return result;
}

export function getProducersByPeer(socketId, kind = null) {
  const records = [];
  for (const id of getPeer(socketId)?.producers || []) {
    const record = producers.get(id);
    if (record && (!kind || record.producer.kind === kind)) records.push(record);
  }
  return records;
}

export function removeProducer(id, close = true) {
  const record = producers.get(id);
  if (!record) return;
  producers.delete(id);
  removeProducerFromPeer(record.socketId, id);
  if (close && !record.producer.closed) record.producer.close();
}

export function removeProducers(socketId) {
  for (const id of getPeer(socketId)?.producers || []) removeProducer(id);
}

export function closeAllProducers() {
  for (const id of producers.keys()) removeProducer(id);
}
