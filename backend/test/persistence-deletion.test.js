import assert from "node:assert/strict";
import { test, after } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createPasswordUser, createAuthToken, exchangeAuthToken, getUserById, upsertGoogleUser, verifyAuthClaims } from "../src/auth/authStore.js";
import { deleteAccount, issueDeletionProof, retryAccountDeletions } from "../src/auth/accountDeletion.js";
import { lockStoreWriter, profilePictures, readStore, writeStore } from "../src/persistence.js";

const root = fs.mkdtempSync(path.join(tmpdir(), "rauma-store-"));
process.env.RAUMA_USERS_FILE = path.join(root, "users.json");
process.env.RAUMA_MEETINGS_FILE = path.join(root, "meetings.json");
process.env.AUTH_SECRET = "disposable-persistence-test-secret";
after(() => fs.rmSync(root, { recursive: true, force: true }));

test("a second process cannot acquire the same data directory writer lock", () => {
  const file = process.env.RAUMA_USERS_FILE;
  const release = lockStoreWriter([file, process.env.RAUMA_MEETINGS_FILE]);
  const run = () => spawnSync(process.execPath, ["--input-type=module", "-e",
    "import {lockStoreWriter} from './src/persistence.js'; lockStoreWriter([process.argv[1]])();", file],
  { cwd: new URL("../", import.meta.url), encoding: "utf8" });
  try {
    const second = run();
    assert.equal(second.status, 1);
    assert.match(second.stderr, /lock is already held/);
  } finally { release(); }
  assert.equal(run().status, 0);
});

test("failed primary replace leaves a valid primary and backup and corrupt input fails closed", () => {
  const primary = path.join(root, "atomic.json");
  const prior = [{ id: "before" }];
  writeStore(primary, "id", prior);
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === primary) throw new Error("synthetic disk fault");
    return rename(from, to);
  };
  try { assert.throws(() => writeStore(primary, "id", [{ id: "next" }]), /disk fault/); }
  finally { fs.renameSync = rename; }
  assert.deepEqual(readStore(primary, "id"), prior);
  assert.deepEqual(readStore(primary + ".bak", "id"), prior);
  assert.equal(fs.readdirSync(root).some((name) => name.endsWith(".tmp")), false);
  fs.writeFileSync(primary, '{"truncated"');
  assert.throws(() => readStore(primary, "id"), /verified backup/);
  assert.throws(() => writeStore(primary, "id", []), /verified backup/);
  assert.equal(fs.readFileSync(primary, "utf8"), '{"truncated"');
  const restored = path.join(root, "imported-backup.json");
  fs.copyFileSync(primary + ".bak", restored, fs.constants.COPYFILE_EXCL);
  assert.deepEqual(readStore(restored, "id"), prior);
});

test("concurrent password signups retain independent records and reject a racing duplicate", async () => {
  const password = "synthetic-password";
  const results = await Promise.allSettled([
    createPasswordUser({ username: "DeleteFirst", password }), createPasswordUser({ username: "KeepSecond", password }),
    createPasswordUser({ username: "keepsecond", password }),
  ]);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 2);
  assert.match(results.find(({ status }) => status === "rejected").reason.message, /taken/);
  const rows = readStore(process.env.RAUMA_USERS_FILE, "id");
  assert.equal(rows.length, 2);
});

test("deletion fails closed after fresh proof, retries, retires only the owned avatar and preserves shared records", async () => {
  const usersFile = process.env.RAUMA_USERS_FILE;
  const meetingsFile = process.env.RAUMA_MEETINGS_FILE;
  const users = readStore(usersFile, "id");
  const remove = users.find(({ username }) => username === "DeleteFirst");
  const preserve = users.find(({ id }) => id !== remove.id);
  const activeToken = createAuthToken(remove);
  const credentials = verifyAuthClaims(activeToken);
  const keepToken = createAuthToken(preserve);
  const avatar = randomUUID() + ".png";
  const otherAvatar = randomUUID() + ".png";
  remove.avatarUrl = "/profile-pictures/" + avatar;
  preserve.avatarUrl = "/profile-pictures/" + otherAvatar;
  writeStore(usersFile, "id", users);
  fs.mkdirSync(profilePictures(), { recursive: true });
  // A directory in the owned filename slot causes an unlink failure without risking other data.
  const blocked = path.join(profilePictures(), avatar);
  fs.mkdirSync(blocked);
  const safe = path.join(profilePictures(), otherAvatar);
  fs.writeFileSync(safe, "other account avatar");
  writeStore(meetingsFile, "roomId", [{ roomId: "shared", hostUserId: remove.id, hostName: "Former account name",
    attendeeUserIds: [preserve.id], title: "Shared record", moderatorUserIds: [preserve.id], approvedUserIds: [preserve.id, remove.id],
    joinRequests: [{ userId: remove.id }, { userId: preserve.id }],
    configuration: { overrides: { [remove.id]: { chat: false }, [preserve.id]: { chat: false } } },
  }]);
  await assert.rejects(deleteAccount(credentials, { confirm: true, password: "wrong-password" }), /did not match/);
  assert.ok(verifyAuthClaims(activeToken));
  assert.equal(await deleteAccount(credentials, { confirm: true, password: "synthetic-password" }), false);
  assert.equal(verifyAuthClaims(activeToken), null);
  assert.ok(readStore(usersFile, "id").find(({ id }) => id === remove.id).deletionPending);
  assert.ok(verifyAuthClaims(keepToken));
  fs.rmdirSync(blocked);
  fs.writeFileSync(blocked, "owned avatar");
  retryAccountDeletions();
  retryAccountDeletions();
  assert.equal(getUserById(remove.id), null);
  assert.ok(getUserById(preserve.id));
  assert.equal(fs.existsSync(blocked), false);
  assert.equal(fs.readFileSync(safe, "utf8"), "other account avatar");
  assert.deepEqual(readStore(usersFile + ".bak", "id").map(({ id }) => id), [preserve.id]);
  const [meeting] = readStore(meetingsFile, "roomId");
  assert.equal(meeting.hostName, "Deleted account");
  assert.equal(meeting.title, "Shared record");
  assert.deepEqual(meeting.approvedUserIds, [preserve.id]);
  assert.deepEqual(Object.keys(meeting.configuration.overrides), [preserve.id]);
  assert.deepEqual(readStore(meetingsFile + ".bak", "roomId"), [meeting]);
});

test("Google deletion requires a new verified session for the exact account", async () => {
  const create = (subject) => upsertGoogleUser({ providerAccountId: subject, emailVerified: true, email: subject + "@example.test" });
  const user = create("subject-one");
  const other = create("subject-two");
  const claims = (owner) => verifyAuthClaims(exchangeAuthToken(createAuthToken(owner, "session", "google")).accessToken);
  const old = claims(user);
  const challenge = issueDeletionProof(old);
  await assert.rejects(deleteAccount(old, { confirm: true, challenge }), /again/);
  await assert.rejects(deleteAccount(claims(other), { confirm: true, challenge }), /again/);
  const now = Date.now;
  try {
    Date.now = () => now() + 2000;
    assert.equal(await deleteAccount(claims(user), { confirm: true, challenge }), true);
  } finally { Date.now = now; }
  assert.ok(getUserById(other.id));
  assert.equal(getUserById(user.id), null);
});
