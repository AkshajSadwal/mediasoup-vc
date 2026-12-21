import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { readStore, usersFile, writeStore } from "../persistence.js";

const readUsers = () => readStore(usersFile(), "id");
const writeUsers = (users, options) => writeStore(usersFile(), "id", users, options);

const normalizeUsername = (username) => String(username || "").trim().toLowerCase();
const normalizeEmail = (email) => String(email || "").trim().toLowerCase();

export const sanitizeUser = (user) => {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username || null,
    email: user.email || null,
    name: user.name || user.username || user.email || "Guest",
    displayName: user.displayName || user.name || user.username || user.email || "Guest",
    image: user.avatarUrl || user.image || null,
    avatarUrl: user.avatarUrl || user.image || null,
    provider: user.provider,
  };
};

export class AuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function active(record) {
  return record && !record.deletionPending;
}

const maxPasswordJobs = 4;
let passwordJobs = 0;
const activeAccounts = new Map();

async function derivePassword(password, salt, account) {
  const active = activeAccounts.get(account) || 0;
  if (passwordJobs >= maxPasswordJobs || active >= 2) throw new AuthError("Authentication is busy. Try again shortly.", 429);
  passwordJobs++;
  activeAccounts.set(account, active + 1);
  try {
    return await new Promise((resolve, reject) => crypto.scrypt(password, salt, 64,
      (error, bytes) => error ? reject(error) : resolve(bytes)));
  } finally {
    passwordJobs--;
    const remaining = activeAccounts.get(account) - 1;
    if (remaining) activeAccounts.set(account, remaining);
    else activeAccounts.delete(account);
  }
}

export const createPasswordUser = async ({ username, password }) => {
  const cleanUsername = typeof username === "string" ? username.trim() : "";
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(cleanUsername)) {
    throw new AuthError("Username must be 3-32 characters and use letters, numbers, _, ., or -.");
  }
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    throw new AuthError("Password must be between 8 and 128 characters.");
  }

  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = (await derivePassword(password, salt, normalizeUsername(cleanUsername))).toString("hex");
  const users = readUsers();
  if (users.some((user) => normalizeUsername(user.username) === normalizeUsername(cleanUsername))) {
    throw new AuthError("Username is already taken.", 409);
  }
  const user = {
    id: crypto.randomUUID(), username: cleanUsername,
    email: null, name: cleanUsername, displayName: cleanUsername,
    image: null, avatarUrl: null, provider: "credentials",
    passwordSalt: salt, passwordHash, createdAt: new Date().toISOString(),
  };
  users.push(user);
  writeUsers(users);
  return sanitizeUser(user);
};

const dummySalt = crypto.randomBytes(16).toString("hex");
const dummyHash = crypto.randomBytes(64);

export const verifyPasswordUser = async ({ username, password }) => {
  if (typeof password !== "string" || password.length < 8 || password.length > 128 ||
      typeof username !== "string" || username.length > 128) return null;
  const cleanUsername = normalizeUsername(username);
  const user = readUsers().find((item) => normalizeUsername(item.username) === cleanUsername);
  const ownsHash = active(user) && typeof user.passwordSalt === "string" && /^[a-f0-9]{128}$/i.test(user.passwordHash);
  const derived = await derivePassword(password, ownsHash ? user.passwordSalt : dummySalt, cleanUsername);
  const expected = ownsHash ? Buffer.from(user.passwordHash, "hex") : dummyHash;
  if (!crypto.timingSafeEqual(expected, derived) || !ownsHash) return null;
  // A profile or deletion change may have committed while scrypt ran.
  const current = readUsers().find((entry) => entry.id === user.id);
  return active(current) && current.passwordHash === user.passwordHash ? sanitizeUser(current) : null;
};

export const upsertGoogleUser = ({ providerAccountId, email, emailVerified, name, image }) => {
  if (emailVerified !== true || !email) throw new AuthError("Google account verification is required.", 403);
  const users = readUsers();
  const normalizedEmail = normalizeEmail(email);
  const existing = users.find((user) => user.provider === "google" && user.providerAccountId === providerAccountId);
  if (existing && !active(existing)) throw new AuthError("This account is unavailable.", 403);
  const emailInUse = users.some((user) => user.id !== existing?.id && normalizedEmail === normalizeEmail(user.email));
  if (existing) {
    // The previously established Google subject remains authoritative even if a reported email now collides.
    if (!emailInUse) existing.email = normalizedEmail;
    existing.name = name || existing.name || existing.email || "Google User";
    existing.displayName = existing.displayName || existing.name;
    existing.image = image || existing.image || null;
    existing.avatarUrl = existing.avatarUrl || null;
    writeUsers(users);
    return sanitizeUser(existing);
  }
  if (emailInUse) throw new AuthError("Sign in using the account's existing method.", 409);

  const baseUsername = String((email || name || "google-user").split("@")[0])
    .replace(/[^a-zA-Z0-9_.-]/g, "")
    .slice(0, 24) || "google-user";

  let username = baseUsername;
  let counter = 1;
  while (users.some((user) => normalizeUsername(user.username) === normalizeUsername(username))) {
    username = `${baseUsername}${counter}`;
    counter += 1;
  }

  const user = {
    id: crypto.randomUUID(),
    username,
    email: normalizedEmail || null,
    name: name || normalizedEmail || "Google User",
    displayName: name || normalizedEmail || "Google User",
    image: image || null,
    avatarUrl: null,
    provider: "google",
    providerAccountId,
    passwordSalt: null,
    passwordHash: null,
    createdAt: new Date().toISOString(),
  };

  users.push(user);
  writeUsers(users);
  return sanitizeUser(user);
};


export const updateUserProfile = (userId, { displayName, avatarUrl } = {}) => {
  const users = readUsers();
  const user = users.find((item) => item.id === userId);
  if (!active(user)) return null;

  if (displayName !== undefined) {
    const cleanName = String(displayName || "").trim();
    if (!cleanName || cleanName.length > 40 || /[\x00-\x1f\x7f]/.test(cleanName)) {
      throw new Error("Display name must be 1-40 characters.");
    }
    user.displayName = cleanName;
  }
  if (avatarUrl !== undefined) {
    user.avatarUrl = avatarUrl || null;
  }
  writeUsers(users);
  return sanitizeUser(user);
};

export const getUserById = (userId) => {
  const users = readUsers();
  return sanitizeUser(users.find((user) => user.id === userId && active(user)));
};

const getAuthSecret = () => {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("AUTH_SECRET must be set to at least 32 characters.");
  }
  return secret;
};

// Validate server-side auth configuration without creating or modifying any user.
export const assertAuthConfiguration = () => {
  getAuthSecret();
};

const encodePart = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const decodePart = (value) => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
const seconds = () => Math.floor(Date.now() / 1000);
const sessionAge = 7 * 24 * 60 * 60;
const accessAge = 5 * 60;
const audience = { access: "rauma-api-and-socket", session: "rauma-session-bridge" };
const invalidations = new EventEmitter();
export const onAuthRevoked = (handler) => {
  invalidations.on("revoked", handler);
  return () => invalidations.off("revoked", handler);
};

function signAuth(claims, kind, exp) {
  const unsigned = encodePart({ alg: "HS256", typ: "JWT" }) + "." +
    encodePart({ ...claims, exp, iss: "rauma", aud: audience[kind], ver: 2 });
  return unsigned + "." + crypto.createHmac("sha256", getAuthSecret()).update(unsigned).digest("base64url");
}

export function createAuthToken(user, kind = "access", method = "password") {
  const iat = seconds();
  return signAuth({ sub: user.id, sid: crypto.randomUUID(), iat, authTime: iat, method, sessionUntil: iat + sessionAge },
    kind, iat + (kind === "session" ? sessionAge : accessAge));
}

export function verifyAuthClaims(token, kind = "access") {
  if (typeof token !== "string" || token.length > 2048 || !/^[\w-]+\.[\w-]+\.[\w-]{43}$/.test(token)) return null;
  let verified = false;
  try {
    const [header, payload, signature] = token.split(".");
    const expected = crypto.createHmac("sha256", getAuthSecret()).update(header + "." + payload).digest("base64url");
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    const metadata = decodePart(header);
    if (metadata?.alg !== "HS256" || metadata.typ !== "JWT") return null;
    const decoded = decodePart(payload);
    const now = seconds();
    if (typeof decoded?.sub !== "string" || !Number.isSafeInteger(decoded.iat) || !Number.isSafeInteger(decoded.exp) ||
        decoded.iat <= 0 || decoded.iat > now || decoded.exp <= now || decoded.exp > decoded.iat + sessionAge) return null;
    const legacy = decoded.ver === undefined && decoded.aud === undefined && decoded.iss === undefined;
    if (!legacy && (decoded.ver !== 2 || decoded.iss !== "rauma" || decoded.aud !== audience[kind] ||
        typeof decoded.sid !== "string" || !/^[a-f0-9-]{36}$|^[a-f0-9]{64}$/.test(decoded.sid) ||
        !Number.isSafeInteger(decoded.authTime) || decoded.authTime <= 0 || decoded.authTime > decoded.iat ||
        !Number.isSafeInteger(decoded.sessionUntil) || decoded.sessionUntil < decoded.exp ||
        decoded.sessionUntil > decoded.authTime + sessionAge || !["password", "google", "legacy"].includes(decoded.method) ||
        (kind === "access" && decoded.exp > decoded.iat + accessAge))) return null;
    const sid = legacy ? crypto.createHash("sha256").update(token).digest("hex") : decoded.sid;
    verified = true;
    const user = readUsers().find((item) => item.id === decoded.sub);
    if (!active(user) || user.revokedSessions?.some((session) => session.id === sid && session.until > now) ||
        (user.revokeThrough && (legacy ? decoded.iat : decoded.authTime) <= user.revokeThrough)) return null;
    return { user: sanitizeUser(user), sid, exp: decoded.exp, authTime: legacy ? decoded.iat : decoded.authTime,
      method: legacy ? "legacy" : decoded.method, sessionUntil: legacy ? decoded.exp : decoded.sessionUntil, legacy };
  } catch (error) {
    // A store outage must not appear to the bridge as invalid credentials or a successful logout.
    if (verified && kind === "session") throw error;
    return null;
  }
}

export const verifyAuthToken = (token) => verifyAuthClaims(token)?.user ?? null;

export function exchangeAuthToken(token) {
  const state = verifyAuthClaims(token, "session");
  if (!state) return null;
  const iat = seconds();
  const { user, sid, authTime, method, sessionUntil } = state;
  const claims = { sub: user.id, sid, iat, authTime, method, sessionUntil };
  const expiresAt = Math.min(iat + accessAge, sessionUntil);
  return { user, expiresAt, accessToken: signAuth(claims, "access", expiresAt),
    ...(state.legacy ? { sessionToken: signAuth(claims, "session", sessionUntil) } : {}) };
}

export function beginAccountDeletion(id) {
  const users = readUsers();
  const index = users.findIndex((entry) => entry.id === id);
  if (index < 0) return null;
  const user = users[index];
  if (user.deletionPending) return user;
  const tombstone = { id, username: user.username, email: user.email, provider: user.provider,
    providerAccountId: user.providerAccountId, avatarUrl: user.avatarUrl, deletionPending: true };
  users[index] = tombstone;
  try { writeUsers(users, { refreshBackup: true }); }
  finally { invalidations.emit("revoked", { userId: id, sid: null }); }
  return tombstone;
}

export const pendingAccountDeletions = () => readUsers().filter((user) => user.deletionPending);

export const userOwnsAvatarElsewhere = (id, avatar) =>
  readUsers().some((user) => user.id !== id && active(user) && user.avatarUrl === avatar);

export function completeAccountDeletion(id) {
  const users = readUsers();
  const index = users.findIndex((entry) => entry.id === id && entry.deletionPending);
  if (index < 0) return;
  // If the final primary rename succeeds and the backup refresh does not, the
  // prior backup contains only this opaque marker, never credentials or profile data.
  users[index] = { id, deletionPending: true };
  writeUsers(users, { refreshBackup: true });
  users.splice(index, 1);
  writeUsers(users, { refreshBackup: true });
}

export function revokeAuthToken(token) {
  const state = verifyAuthClaims(token, "session");
  if (!state) return;
  const now = seconds();
  const users = readUsers();
  const user = users.find(({ id }) => id === state.user.id);
  if (!active(user)) return;
  const revoked = (user.revokedSessions || []).filter(({ until }) => until > now);
  if (revoked.length >= 128) {
    user.revokeThrough = now;
    user.revokedSessions = [];
  } else {
    user.revokedSessions = [...revoked, { id: state.sid, until: state.sessionUntil }];
  }
  try { writeUsers(users); }
  finally { invalidations.emit("revoked", { userId: user.id, sid: user.revokeThrough === now ? null : state.sid }); }
}
