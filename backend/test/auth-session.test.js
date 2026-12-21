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
process.env.RAUMA_MEETINGS_FILE = path.join(root, "meetings.json");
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
  let checks = 0;
  enforceSocketAuth(socket, (token) => {
    checks++;
    return { ...current, sid: token === "foreign" ? "session-b" : current.sid,
      legacy: token === "legacy", exp: token === "stale" ? 50 : 60 };
  }, () => now);
  let result;
  handlers.get("auth-renew")({ token: "foreign" }, (data) => { result = data; });
  assert.equal(result.error, "AUTH_REQUIRED");
  handlers.get("auth-renew")({ token: "same" }, (data) => { result = data; });
  assert.ok(result.ok);
  for (const token of ["stale", "legacy"]) {
    handlers.get("auth-renew")({ token }, (data) => { result = data; });
    assert.equal(result.error, "AUTH_REQUIRED");
  }
  for (let i = 0; i < 10; i++) handlers.get("auth-renew")({ token: "same" }, (data) => { result = data; });
  assert.match(result.error, /Too many requests/);
  assert.equal(checks, 6);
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

test("account deletion requires confirmation and fresh proof, then revokes all sessions for that account", async () => {
  const credentials = { username: "temporary-user", password };
  const signup = await post("/signup", credentials);
  assert.equal(signup.status, 201);
  const { user } = await signup.json();
  const session = createAuthToken(user, "session");
  const otherSession = createAuthToken(user, "session");
  const { accessToken } = exchangeAuthToken(session);
  const unrelated = createAuthToken(users[0]);
  const remove = (body, token = accessToken) => post("/account-deletion", body, token);
  assert.equal((await remove({ confirm: true, password }, session)).status, 401);
  assert.equal((await remove({ password })).status, 400);
  assert.equal((await remove({ confirm: true, password: "incorrect" })).status, 403);
  assert.ok(verifyAuthClaims(accessToken));
  const result = await remove({ confirm: true, password });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { complete: true });
  assert.equal(verifyAuthClaims(accessToken), null);
  for (const token of [session, otherSession]) {
    assert.equal((await post("/_exchange", {}, token, true)).status, 401);
  }
  assert.ok(verifyAuthClaims(unrelated));
  for (const file of [usersFile, usersFile + ".bak"]) {
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).some(record => record.id === user.id), false);
  }
});

test("Google bridge requires an internal request and verified identity", async () => {
  const profile = { providerAccountId: "google-other", email: "other@example.test", emailVerified: true };
  assert.equal((await post("/google", profile)).status, 401);
  assert.equal((await post("/google", { ...profile, emailVerified: false }, null, true)).status, 403);
  const response = await post("/google", profile, null, true);
  assert.equal(response.status, 200);
  const { authToken } = await response.json();
  assert.equal(verifyAuthClaims(authToken, "session").user.id, "user-b");
  assert.equal(verifyAuthClaims(authToken), null);
});

test("signup limits use the matched route across capitalization and trailing slashes", async () => {
  for (let i = 0; i < 24; i++) {
    const result = await post(i % 2 ? "/SIGNUP/" : "/signup", { username: "test-limit" });
    assert.equal(result.status, 400);
  }
  assert.equal((await post("/signup", { username: "test-limit" })).status, 429);
});

test("avatar storage failures do not expose filesystem details or overwrite files", async () => {
  const avatarDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9pUAAAAASUVORK5CYII=";
  const blocker = path.join(root, "profile-pictures");
  fs.writeFileSync(blocker, "keep", { flag: "wx" });
  try {
    const result = await fetch(origin + "/profile", { method: "PATCH", headers: {
      "Content-Type": "application/json", Authorization: "Bearer " + createAuthToken(users[0]),
    }, body: JSON.stringify({ avatarDataUrl }) });
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), { error: "Authentication is temporarily unavailable." });
    assert.equal(fs.readFileSync(blocker, "utf8"), "keep");
  } finally { fs.unlinkSync(blocker); }
});

test("signup and session operations report unavailable storage without claiming revocation", async () => {
  const prior = fs.readFileSync(usersFile);
  const token = createAuthToken(users[0], "session");
  fs.writeFileSync(usersFile, "{}");
  try {
    const result = await post("/signup", { username: "newperson", password });
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), { error: "Authentication is temporarily unavailable." });
    for (const endpoint of ["/_exchange", "/_revoke"]) {
      const response = await post(endpoint, {}, token, true);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "Authentication is temporarily unavailable." });
    }
  } finally { fs.writeFileSync(usersFile, prior); }
});
