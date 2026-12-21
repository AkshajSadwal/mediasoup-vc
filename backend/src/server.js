import "dotenv/config";
import express from "express";
import http from "http";
import { isIP } from "node:net";
import cors from "cors";
import { Server } from "socket.io";

import { initializeWorker, getWorker } from "./mediasoup/workers/workerManager.js";
import { closeAllConsumers } from "./mediasoup/consumers/consumerManager.js";
import { closeAllProducers } from "./mediasoup/producers/producerManager.js";
import { closeAllTransports } from "./mediasoup/transports/transportManager.js";
import { closeAllRooms } from "./mediasoup/rooms/roomManager.js";
import initializeSocket from "./socket/index.js";
import authRoutes from "./http/authRoutes.js";
import { reconcileStoredBreakouts } from "./meetings/meetingStore.js";
import meetingRoutes from "./http/meetingRoutes.js";
import { requireAuth } from "./http/authMiddleware.js";
import { assertAuthConfiguration } from "./auth/authStore.js";
import { retryAccountDeletions } from "./auth/accountDeletion.js";
import { lockStoreWriter, meetingsFile, profilePictures, readStore, usersFile } from "./persistence.js";

const app = express();
// Only explicit, verified ingress addresses may forward a client's identity.
const proxyAddresses = (process.env.TRUSTED_PROXY_IPS || "").split(",").map((ip) => ip.trim()).filter(Boolean);
if (proxyAddresses.some((ip) => !isIP(ip))) throw new Error("TRUSTED_PROXY_IPS must contain literal proxy IP addresses.");
if (proxyAddresses.length) app.set("trust proxy", proxyAddresses);
const configuredOrigin = process.env.FRONTEND_URL;
if (process.env.NODE_ENV === "production" && !configuredOrigin) throw new Error("Set FRONTEND_URL to the allowed browser origin.");
const allowedOrigin = new URL(configuredOrigin || "http://localhost:3000");
if (!["http:", "https:"].includes(allowedOrigin.protocol) || allowedOrigin.pathname !== "/" ||
    allowedOrigin.search || allowedOrigin.hash || allowedOrigin.username || allowedOrigin.password) {
  throw new Error("FRONTEND_URL must be a single HTTP or HTTPS origin.");
}
const announced = process.env.MEDIASOUP_ANNOUNCED_IP;
if (announced && !isIP(announced)) throw new Error("MEDIASOUP_ANNOUNCED_IP must be a browser-reachable IP address.");
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});
// Answer browser preflight requests before checking credentials on the PATCH.
app.use(cors({ origin: allowedOrigin.origin, credentials: true }));
app.use("/profile-pictures", express.static(profilePictures(), {
  fallthrough: false, maxAge: 0,
  setHeaders: (res) => res.setHeader("Cache-Control", "no-store"),
}));
// Authenticate before parsing the larger avatar upload payload.
app.use("/api/auth/profile", requireAuth, express.json({ limit: "8mb" }));
app.use(express.json({ limit: "64kb" }));

app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.use("/api/auth", authRoutes);
app.use("/api/meetings", meetingRoutes);

const server = http.createServer(app);

const io = new Server(server, {
  maxHttpBufferSize: 64 * 1024,
  allowRequest: (req, done) => done(null, !req.headers.origin || req.headers.origin === allowedOrigin.origin),
  cors: {
    origin: allowedOrigin.origin,
    credentials: true,
  },
});

const PORT = process.env.PORT || 4000;

const releaseWriter = lockStoreWriter([usersFile(), meetingsFile()]);
process.once("exit", releaseWriter);
assertAuthConfiguration();
if (process.env.NODE_ENV === "production" && (process.env.AUTH_BRIDGE_SECRET || "").length < 32) {
  throw new Error("Set AUTH_BRIDGE_SECRET to a shared server-only secret of at least 32 characters.");
}
readStore(usersFile(), "id");
retryAccountDeletions();
reconcileStoredBreakouts();
const deletionRetry = setInterval(() => {
  try { retryAccountDeletions(); } catch { console.error("Account deletion retry could not read the store."); }
}, 60_000);
deletionRetry.unref();
let shuttingDown = false;
const shutdown = async (signal, exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(deletionRetry);
  console.log(`Shutting down server (${signal})...`);
  io.close();

  try {
    closeAllConsumers();
    closeAllProducers();
    closeAllTransports();
    closeAllRooms();
  } catch (error) {
    console.error("RESOURCE CLEANUP FAILED", error);
  }

  try {
    const worker = getWorker();
    if (worker && !worker.closed) await worker.close();
  } catch (error) {
    console.error("WORKER CLOSE FAILED", error);
  }

  server.close(() => process.exit(exitCode));
  setTimeout(() => process.exit(exitCode), 1500).unref();
};

await initializeWorker(() => {
  io.of("/mediasoup").emit("media-unavailable");
  void shutdown("media worker failure", 1);
});
initializeSocket(io);

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Select a free backend port.`);
    void shutdown("listen failure", 1);
  } else {
    console.error("SERVER ERROR", error);
  }
});

const HOST = process.env.HOST || "0.0.0.0";
server.listen(PORT, HOST, () => {
  console.log(`Server running on http://${HOST}:${PORT}`);
});
