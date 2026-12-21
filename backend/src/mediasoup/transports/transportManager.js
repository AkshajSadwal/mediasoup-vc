import { addTransportToPeer, removeTransportFromPeer, getPeer } from "../peers/peerManager.js";

const transports = new Map();

export function addTransport({ transport, roomName, socketId, consumer }) {
  const record = { transport, roomName, socketId, consumer };
  transports.set(transport.id, record);
  addTransportToPeer(socketId, transport.id);
  transport.observer.once("close", () => {
    transports.delete(transport.id);
    removeTransportFromPeer(socketId, transport.id);
  });
  return record;
}

export function getTransportById(id) {
  const record = transports.get(id);
  if (record && !record.transport.closed) return record;
}

export const getTransports = () => [...transports.values()];

export function removeTransports(socketId) {
  for (const id of getPeer(socketId)?.transports || []) transports.get(id)?.transport.close();
}

export function closeAllTransports() {
  for (const { transport } of transports.values()) {
    try { transport.close(); }
    catch (error) { console.error("TRANSPORT CLOSE FAILED", transport.id, error); }
  }
}
