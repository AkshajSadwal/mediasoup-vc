import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { forgetMeetingAccount } from "../meetings/meetingStore.js";
import { publish } from "../live/controller.js";
import { forgetLiveAccount } from "../live/state.js";
import { profilePictures } from "../persistence.js";
import {
  AuthError, beginAccountDeletion, completeAccountDeletion, pendingAccountDeletions,
  userOwnsAvatarElsewhere, verifyPasswordUser,
} from "./authStore.js";

const challenges = new Map();
const proofAge = 5 * 60_000;
const localAvatar = /^\/profile-pictures\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(?:png|jpg))$/i;

export function issueDeletionProof(claims) {
  if (claims.user.provider !== "google") throw new AuthError("Confirm with your password.");
  const now = Date.now();
  for (const [id, value] of challenges) if (value.until <= now) challenges.delete(id);
  if (challenges.size >= 256 && !challenges.has(claims.user.id)) throw new AuthError("Verification is busy. Try again soon.", 429);
  const challenge = randomBytes(32).toString("base64url");
  challenges.set(claims.user.id, { challenge, iat: Math.floor(now / 1000), until: now + proofAge, sid: claims.sid });
  return challenge;
}

function finish({ id, avatarUrl }) {
  for (const meeting of forgetLiveAccount(id)) publish(meeting);
  forgetMeetingAccount(id);
  const name = typeof avatarUrl === "string" ? avatarUrl.match(localAvatar)?.[1] : null;
  if (name && !userOwnsAvatarElsewhere(id, avatarUrl)) {
    try { fs.unlinkSync(path.join(profilePictures(), name)); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  completeAccountDeletion(id);
}

export async function deleteAccount(claims, body) {
  const { id, provider, username } = claims.user;
  if (body?.confirm !== true) throw new AuthError("Confirm permanent account deletion.");
  if (provider === "google" && body.password === undefined) {
    const proof = challenges.get(id);
    if (!proof || proof.until <= Date.now() || claims.method !== "google" || proof.sid === claims.sid ||
        claims.authTime <= proof.iat || proof.challenge !== body.challenge) {
      throw new AuthError("Verify the same Google account again before deleting it.", 403);
    }
    challenges.delete(id);
  } else {
    const owner = await verifyPasswordUser({ username, password: body.password });
    if (owner?.id !== id) throw new AuthError("The password did not match this account.", 403);
  }
  const pending = beginAccountDeletion(id);
  if (!pending) return true;
  try {
    finish(pending);
    return true;
  } catch {
    console.error("Account deletion cleanup will retry.");
    return false;
  }
}

export function retryAccountDeletions() {
  for (const pending of pendingAccountDeletions()) {
    try { finish(pending); }
    catch { console.error("Account deletion cleanup is pending."); }
  }
}
