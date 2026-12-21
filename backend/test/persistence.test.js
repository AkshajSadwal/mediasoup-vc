import assert from "node:assert/strict";
import { test, after } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPasswordUser } from "../src/auth/authStore.js";
import { lockStoreWriter, readStore, writeStore } from "../src/persistence.js";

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
    createPasswordUser({ username: "KeepFirst", password }), createPasswordUser({ username: "KeepSecond", password }),
    createPasswordUser({ username: "keepsecond", password }),
  ]);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 2);
  assert.match(results.find(({ status }) => status === "rejected").reason.message, /taken/);
  const rows = readStore(process.env.RAUMA_USERS_FILE, "id");
  assert.equal(rows.length, 2);
});
