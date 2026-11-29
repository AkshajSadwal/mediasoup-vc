import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const defaultDir = fileURLToPath(new URL("../../data/", import.meta.url));
export const usersFile = () => path.resolve(process.env.RAUMA_USERS_FILE || path.join(defaultDir, "users.json"));
export const meetingsFile = () => path.resolve(process.env.RAUMA_MEETINGS_FILE || path.join(defaultDir, "meetings.json"));
export const profilePictures = () => path.join(path.dirname(usersFile()), "profile-pictures");
const lockName = ".rauma-writer.lock";

export function lockStoreWriter(files) {
  const held = [];
  const release = () => {
    for (const { lock, owner } of held.splice(0).reverse()) {
      try {
        if (fs.readFileSync(lock, "utf8") === owner) fs.unlinkSync(lock);
      } catch { /* leave uncertain locks for offline inspection */ }
    }
  };
  try {
    const directories = new Set(files.map((file) => {
      const dir = path.dirname(path.resolve(file));
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return fs.realpathSync(dir);
    }));
    for (const dir of directories) {
      const lock = path.join(dir, lockName);
      const owner = JSON.stringify({ pid: process.pid, instance: randomUUID(), startedAt: new Date().toISOString() });
      let fd;
      try {
        fd = fs.openSync(lock, "wx", 0o600);
        fs.writeFileSync(fd, owner);
        fs.fsyncSync(fd);
        held.push({ lock, owner });
      } catch (error) {
        if (error.code === "EEXIST") throw new Error("A Rauma data writer lock is already held. Verify all writers are stopped before recovery.");
        throw new Error("The Rauma data writer lock could not be acquired.");
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function decode(bytes, key) {
  let rows;
  try { rows = JSON.parse(bytes); } catch { throw new Error("Invalid Rauma JSON store. Restore a verified backup offline."); }
  const identities = new Set();
  if (!Array.isArray(rows) || rows.some((row) => {
    const id = row?.[key];
    if (typeof id !== "string" || !id || identities.has(id)) return true;
    identities.add(id);
    return false;
  })) throw new Error("Invalid Rauma JSON records. Restore a verified backup offline.");
  return rows;
}

function read(file, key) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (fs.existsSync(file + ".bak")) throw new Error("Rauma JSON store is missing. Restore a verified backup offline.");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, "[]\n", { flag: "wx", mode: 0o600 });
    text = "[]\n";
  }
  const rows = decode(text, key);
  if (process.platform !== "win32" && (fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  return { text, rows };
}

export function readStore(file, key) {
  return read(file, key).rows;
}

function replaceAtomically(file, text) {
  const temp = file + "." + randomUUID() + ".tmp";
  let fd;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
    if (process.platform !== "win32") {
      const dir = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
  }
}

// Callers complete their read/modify/write synchronously under the process writer lock.
export function writeStore(file, key, rows, { refreshBackup = false } = {}) {
  const { text: current } = read(file, key);
  const next = JSON.stringify(rows, null, 2) + "\n";
  decode(next, key);
  replaceAtomically(file + ".bak", current);
  replaceAtomically(file, next);
  if (refreshBackup) replaceAtomically(file + ".bak", next);
}
