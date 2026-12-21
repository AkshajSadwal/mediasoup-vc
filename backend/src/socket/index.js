import registerSocketHandlers from "./socketHandlers.js";
import { onAuthRevoked, verifyAuthClaims } from "../auth/authStore.js";
import { rate } from "../live/state.js";

export function enforceSocketAuth(socket, verify = verifyAuthClaims, now = Date.now) {
  let timer;
  function expired() {
    if (now() < socket.authClaims.exp * 1000) return false;
    socket.emit("auth-expired");
    socket.disconnect(true);
    return true;
  }
  function arm() {
    clearTimeout(timer);
    timer = setTimeout(expired, Math.max(0, socket.authClaims.exp * 1000 - now()));
    timer.unref();
  }
  arm();
  socket.use((_packet, next) => {
    if (expired()) return next(new Error("AUTH_REQUIRED"));
    next();
  });
  socket.on("auth-renew", (data, callback) => {
    if (typeof callback !== "function") return;
    try { rate(socket, "auth-renew", 6); }
    catch (error) { return callback({ error: error.message }); }
    const current = socket.authClaims;
    const claims = verify(data?.token);
    if (!claims || claims.user.id !== current.user.id || claims.sid !== current.sid ||
        (!current.legacy && (claims.legacy || claims.exp < current.exp))) {
      return callback({ error: "AUTH_REQUIRED" });
    }
    socket.authClaims = claims;
    socket.user = claims.user;
    arm();
    callback({ ok: true });
  });
  socket.once("disconnect", () => clearTimeout(timer));
}

const initializeSocket = (io) => {
  const peersNamespace = io.of("/mediasoup");

  peersNamespace.use((socket, next) => {
    const claims = verifyAuthClaims(socket.handshake.auth?.token);
    if (!claims) return next(new Error("AUTH_REQUIRED"));
    socket.authClaims = claims;
    socket.user = claims.user;
    next();
  });

  const removeListener = onAuthRevoked(({ userId, sid }) => {
    for (const socket of peersNamespace.sockets.values()) {
      if (socket.user.id !== userId || (sid && socket.authClaims.sid !== sid)) continue;
      socket.emit("auth-expired");
      socket.disconnect(true);
    }
  });
  io.httpServer.once("close", removeListener);
  peersNamespace.on("connection", (socket) => {
    enforceSocketAuth(socket);
    registerSocketHandlers(socket);
  });
};

export default initializeSocket;
