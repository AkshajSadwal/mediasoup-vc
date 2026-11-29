import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, scryptSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import authRoutes from "../src/http/authRoutes.js";
import {
  createAuthToken, exchangeAuthToken, onAuthRevoked, revokeAuthToken, upsertGoogleUser,
  verifyAuthClaims, verifyPasswordUser,
} from "../src/auth/authStore.js";
import { enforceSocketAuth } from "../src/socket/index.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rauma-auth-"));
const usersFile = path.join(root, "users.json");
const secret = "disposable-auth-test-secret-32-plus";
const bridge = "disposable-bridge-test-secret-32-plus";
const password = "synthetic-password";
const salt = "1".repeat(32);
const users = [
  { id: "user-a", username: "Sample", email: "sample@example.test", provider: "credentials",
    passwordHash: scryptSync(password, salt, 64).toString("hex"), passwordSalt: salt },
  { id: "user-b", username: "Other", provider: "google", providerAccountId: "google-other", email: "other@example.test" },
];
process.env.RAUMA_USERS_FILE = usersFile;
process.env.AUTH_SECRET = secret;
process.env.AUTH_BRIDGE_SECRET = bridge;
fs.writeFileSync(usersFile, JSON.stringify(users));

let server;
let origin;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/auth", authRoutes);
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  origin = "http://127.0.0.1:" + server.address().port + "/auth";
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

function jwt(head, claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = encode(head) + "." + encode(claims);
  return unsigned + "." + createHmac("sha256", secret).update(unsigned).digest("base64url");
}

test("legacy credentials are bounded and exchange without changing session identity", () => {
  const iat = Math.floor(Date.now() / 1000);
  const body = { sub: "user-a", iat, exp: iat + 300 };
  const header = { typ: "JWT", alg: "HS256" };
  const legacy = jwt(header, body);
  const state = verifyAuthClaims(legacy);
  const scoped = exchangeAuthToken(legacy);
  assert.ok(state.legacy);
  assert.equal(verifyAuthClaims(scoped.sessionToken, "session").sid, state.sid);
  assert.equal(verifyAuthClaims(scoped.accessToken).sid, state.sid);
  assert.equal(verifyAuthClaims(scoped.sessionToken), null);
  assert.equal(exchangeAuthToken(scoped.accessToken), null);
  assert.equal(verifyAuthClaims(jwt({ ...header, alg: "none" }, body)), null);
  assert.equal(verifyAuthClaims(jwt(header, { ...body, exp: "Infinity" })), null);
  assert.equal(verifyAuthClaims(jwt(header, { ...body, exp: iat, iat: iat - 1 })), null);
  assert.equal(verifyAuthClaims(jwt(header, { ...body, aud: "external" })), null);
  assert.equal(verifyAuthClaims(jwt(header, { ...body, exp: iat + 7 * 86400 + 1 })), null);
  assert.equal(verifyAuthClaims(legacy.slice(0, -1) + (legacy.endsWith("B") ? "C" : "B")), null);
  revokeAuthToken(scoped.sessionToken);
  assert.equal(verifyAuthClaims(legacy), null);
  assert.equal(verifyAuthClaims(scoped.accessToken), null);
});

test("logout revokes that session and keeps a different session for the same account", () => {
  const first = createAuthToken(users[0], "session");
  const second = createAuthToken(users[0], "session");
  const one = exchangeAuthToken(first);
  const two = exchangeAuthToken(second);
  const sid = verifyAuthClaims(one.accessToken).sid;
  const events = [];
  const off = onAuthRevoked((event) => events.push(event));
  try { revokeAuthToken(first); } finally { off(); }
  assert.deepEqual(events, [{ userId: "user-a", sid }]);
  assert.equal(verifyAuthClaims(one.accessToken), null);
  assert.ok(verifyAuthClaims(two.accessToken));
});

test("existing salted hashes work, normalized usernames match and Google email cannot move ownership", async () => {
  assert.equal((await verifyPasswordUser({ username: " SAMPLE ", password })).id, "user-a");
  assert.equal(await verifyPasswordUser({ username: "Sample", password: "wrong-password" }), null);
  assert.equal(await verifyPasswordUser({ username: "Unknown", password }), null);
  assert.throws(() => upsertGoogleUser({ providerAccountId: "new", email: "sample@example.test", emailVerified: true }), /existing method/);
  assert.throws(() => upsertGoogleUser({ providerAccountId: "google-other", email: "other@example.test" }), /verification/);
  assert.equal(upsertGoogleUser({ providerAccountId: "google-other", email: "sample@example.test", emailVerified: true }).email, "other@example.test");
  assert.equal((await verifyPasswordUser({ username: "Sample", password })).id, "user-a");
});

test("one normalized username cannot fill the password hashing pool", async () => {
  const first = verifyPasswordUser({ username: "SAMPLE", password });
  const second = verifyPasswordUser({ username: "sample", password });
  await assert.rejects(verifyPasswordUser({ username: " Sample ", password }), /temporarily|busy/);
  const unrelated = verifyPasswordUser({ username: "someone-else", password });
  assert.equal((await first).id, "user-a");
  assert.equal((await second).id, "user-a");
  assert.equal(await unrelated, null);
});

test("socket renews the same session without remounting and rejects expired signaling", () => {
  let now = 35_000;
  const handlers = new Map();
  const events = [];
  const current = { user: { id: "a" }, sid: "session-a", exp: 40 };
  const socket = {
    authClaims: current,
    use(fn) { this.check = fn; },
    once: (name, fn) => handlers.set(name, fn),
    on: (name, fn) => handlers.set(name, fn),
    emit: (name) => events.push(name),
    disconnect() { handlers.get("disconnect")(); },
  };
  enforceSocketAuth(socket, (token) => token === "foreign" ? { ...current, sid: "session-b", exp: 60 } :
    { ...current, exp: 60 }, () => now);
  let result;
  handlers.get("auth-renew")({ token: "foreign" }, (data) => { result = data; });
  assert.equal(result.error, "AUTH_REQUIRED");
  handlers.get("auth-renew")({ token: "same" }, (data) => { result = data; });
  assert.ok(result.ok);
  now = 45_000;
  socket.check([], (error) => assert.equal(error, undefined));
  now = 60_000;
  socket.check([], (error) => assert.equal(error.message, "AUTH_REQUIRED"));
  assert.deepEqual(events, ["auth-expired"]);
});

async function post(endpoint, body, token, internal = false) {
  return fetch(origin + endpoint, { method: "POST", headers: { "Content-Type": "application/json",
    ...(token ? { Authorization: "Bearer " + token } : {}),
    ...(internal ? { "x-auth-bridge-secret": bridge } : {}),
  }, body: JSON.stringify(body) });
}

test("backend HTTP exchange is private and accepts only session credentials", async () => {
  const direct = await post("/login", { username: "sample", password });
  assert.equal(direct.status, 200);
  const { authToken: access } = await direct.json();
  assert.ok(verifyAuthClaims(access));
  assert.equal((await post("/_exchange", {}, access, true)).status, 401);
  const front = await post("/login", { username: "sample", password }, null, true);
  const { authToken: session } = await front.json();
  assert.equal((await post("/_exchange", {}, session)).status, 401);
  const exchange = await post("/_exchange", {}, session, true);
  assert.equal(exchange.status, 200);
  const data = await exchange.json();
  assert.ok(verifyAuthClaims(data.accessToken));
  assert.equal(data.sessionToken, undefined);
  assert.equal((await post("/_revoke", {}, session, true)).status, 204);
  assert.equal(verifyAuthClaims(data.accessToken), null);
});

test("signup reports stable errors if account storage cannot be read", async () => {
  const prior = fs.readFileSync(usersFile);
  fs.writeFileSync(usersFile, "{}");
  try {
    const result = await post("/signup", { username: "newperson", password });
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), { error: "Authentication is temporarily unavailable." });
  } finally { fs.writeFileSync(usersFile, prior); }
});
