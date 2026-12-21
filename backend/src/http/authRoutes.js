import express from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { deleteAccount, issueDeletionProof } from "../auth/accountDeletion.js";
import { profilePictures } from "../persistence.js";
import { readBearerToken, requireAuth } from "./authMiddleware.js";
import { accountRateLimit } from "./rateLimit.js";
import { safeImageDimensions } from "./imageDimensions.js";
import {
  AuthError,
  getUserById,
  updateUserProfile,
  assertAuthConfiguration,
  createPasswordUser,
  verifyPasswordUser,
  upsertGoogleUser,
  createAuthToken,
  exchangeAuthToken,
  revokeAuthToken,
} from "../auth/authStore.js";

const router = express.Router();
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

router.get("/me", requireAuth, (req, res) => {
  const user = getUserById(req.user.id);
  if (!user) return res.status(404).json({ error: "Account not found." });
  res.set("Cache-Control", "no-store").json({ user });
});

router.patch("/profile", requireAuth, accountRateLimit({ max: 30 }), (req, res) => {
  let newAvatarPath = null;
  try {
    const profileDir = profilePictures();
    const { displayName, avatarDataUrl, removeAvatar } = req.body || {};
    if (displayName !== undefined && (typeof displayName !== "string" ||
        !displayName.trim() || displayName.trim().length > 40 || /[\x00-\x1f\x7f]/.test(displayName))) {
      return res.status(400).json({ error: "Display name must be 1-40 characters." });
    }
    let avatarUrl;
    const oldAvatar = getUserById(req.user.id)?.avatarUrl;
    if (avatarDataUrl !== undefined) {
      if (avatarDataUrl === null || removeAvatar === true) {
        avatarUrl = null;
      } else {
        const match = String(avatarDataUrl).match(/^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/);
        if (!match) return res.status(400).json({ error: "Upload a PNG or JPG image." });
        const mime = match[1];
        const bytes = Buffer.from(match[2], "base64");
        if (!bytes.length || bytes.length > MAX_AVATAR_BYTES) {
          return res.status(400).json({ error: "Profile image must be 5 MB or smaller." });
        }
        if (!safeImageDimensions(bytes, mime)) {
          return res.status(400).json({ error: "Invalid image data or unsupported image dimensions (maximum 16 megapixels)." });
        }

        fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
        const filename = `${crypto.randomUUID()}.${mime === "image/png" ? "png" : "jpg"}`;
        const target = path.join(profileDir, filename);
        const fd = fs.openSync(target, "wx", 0o600);
        newAvatarPath = target;
        try { fs.writeFileSync(fd, bytes); }
        finally { fs.closeSync(fd); }
        avatarUrl = `/profile-pictures/${filename}`;
      }
    }

    const user = updateUserProfile(req.user.id, {
      ...(displayName !== undefined ? { displayName } : {}),
      ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    });
    if (!user) throw new AuthError("Account not found.", 404);
    // Old images must not remain publicly accessible indefinitely after replacement.
    if (avatarUrl !== undefined && oldAvatar && oldAvatar !== avatarUrl &&
        /^\/profile-pictures\/[0-9a-f-]{36}\.(?:png|jpg)$/.test(oldAvatar)) {
      try { fs.rmSync(path.join(profileDir, path.basename(oldAvatar)), { force: true }); }
      catch (error) { console.error("OLD AVATAR CLEANUP FAILED:", error); }
    }
    newAvatarPath = null;
    res.set("Cache-Control", "no-store").json({ user });
  } catch (error) {
    if (newAvatarPath) {
      try { fs.rmSync(newAvatarPath, { force: true }); }
      catch (cleanupError) { console.error("FAILED AVATAR WRITE CLEANUP:", cleanupError); }
    }
    authFailure(res, error, "profile update");
  }
});

function hasBridge(req) {
  const expected = process.env.AUTH_BRIDGE_SECRET;
  const provided = req.headers["x-auth-bridge-secret"];
  return typeof expected === "string" && expected.length >= 32 && typeof provided === "string" &&
    Buffer.byteLength(provided) === Buffer.byteLength(expected) &&
    crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

const attempts = new Map();
const span = 15 * 60_000;
function withinAuthLimit(key, max, now) {
  if (!attempts.has(key) && attempts.size >= 5000) {
    for (const [id, entry] of attempts) if (entry.until <= now) attempts.delete(id);
    if (attempts.size >= 5000) return false;
  }
  let entry = attempts.get(key);
  if (!entry || entry.until <= now) {
    entry = { until: now + span, count: 0 };
    attempts.set(key, entry);
  }
  return ++entry.count <= max;
}

function authRateLimit(req, res, next) {
  const now = Date.now();
  const remote = req.ip || req.socket.remoteAddress || "unknown";
  const bridge = hasBridge(req);
  const surface = req.route.path + ":" + (bridge ? "bridge" : "public");
  const raw = req.route.path === "/google" ? req.body?.providerAccountId : req.body?.username;
  const subject = typeof raw === "string" ? raw.trim().toLowerCase().slice(0, 128) : "";
  const account = crypto.createHash("sha256").update(subject).digest("hex");
  // Use only the verified peer/edge address. Keep the account bucket per trusted path
  // so activity on a direct path cannot lock out the same name through the bridge.
  const ipAllowed = withinAuthLimit(surface + ":ip:" + remote, bridge ? 300 : 80, now);
  const accountAllowed = !subject || withinAuthLimit(surface + ":account:" + account + ":" + remote, 24, now);
  if (ipAllowed && accountAllowed) return next();
  res.set("Retry-After", "900").status(429).json({ error: "Too many authentication attempts. Try again later." });
}

function bridgeOnly(req, res, next) {
  if (!hasBridge(req)) return res.status(401).json({ error: "Authentication required." });
  next();
}

function authFailure(res, error, operation) {
  if (error instanceof AuthError) return res.status(error.status).json({ error: error.message });
  console.error("Authentication operation failed:", operation);
  res.status(503).json({ error: "Authentication is temporarily unavailable." });
}

router.post("/signup", authRateLimit, async (req, res) => {
  try {
    assertAuthConfiguration();
    const user = await createPasswordUser(req.body || {});
    res.status(201).json({ user });
  } catch (error) {
    authFailure(res, error, "signup");
  }
});

router.post("/login", authRateLimit, async (req, res) => {
  try {
    assertAuthConfiguration();
    const user = await verifyPasswordUser(req.body || {});
    if (!user) return res.status(401).json({ error: "Invalid username or password." });
    res.set("Cache-Control", "no-store").json({ user, authToken: createAuthToken(user, hasBridge(req) ? "session" : "access") });
  } catch (error) {
    authFailure(res, error, "password sign-in");
  }
});

router.post("/google", bridgeOnly, authRateLimit, (req, res) => {
  try {
    assertAuthConfiguration();
    const { providerAccountId, email, emailVerified, name, image } = req.body || {};
    if (typeof providerAccountId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(providerAccountId) ||
        typeof email !== "string" || !email || email.length > 320 ||
        (name != null && (typeof name !== "string" || name.length > 120)) ||
        (image != null && (typeof image !== "string" || image.length > 2048 || !/^https:\/\//.test(image)))) {
      return res.status(400).json({ error: "Invalid Google profile data." });
    }
    const user = upsertGoogleUser({ providerAccountId, email, emailVerified, name, image });
    res.set("Cache-Control", "no-store").json({ user, authToken: createAuthToken(user, "session", "google") });
  } catch (error) {
    authFailure(res, error, "Google sign-in");
  }
});

router.post("/_exchange", bridgeOnly, (req, res) => {
  try {
    const session = exchangeAuthToken(readBearerToken(req));
    if (!session) return res.status(401).json({ error: "Authentication required." });
    res.set("Cache-Control", "no-store").json(session);
  } catch (error) {
    authFailure(res, error, "session exchange");
  }
});

router.post("/_revoke", bridgeOnly, (req, res) => {
  try {
    revokeAuthToken(readBearerToken(req));
    res.status(204).end();
  } catch (error) {
    authFailure(res, error, "session revocation");
  }
});

router.post("/deletion-proof", requireAuth, accountRateLimit({ max: 6 }), (req, res) => {
  try {
    res.set("Cache-Control", "no-store").json({ challenge: issueDeletionProof(req.auth) });
  } catch (error) {
    authFailure(res, error, "deletion proof");
  }
});

router.post("/account-deletion", requireAuth, accountRateLimit({ max: 6 }), async (req, res) => {
  try {
    const complete = await deleteAccount(req.auth, req.body);
    res.set("Cache-Control", "no-store").status(complete ? 200 : 202).json({ complete });
  } catch (error) {
    authFailure(res, error, "account deletion");
  }
});

export default router;
