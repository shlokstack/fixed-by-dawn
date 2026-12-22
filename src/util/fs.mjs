import { mkdir, readFile, rename, appendFile, writeFile, unlink } from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

export async function ensureDir(dirPath) {
  await mkdir(dirPath, { recursive: true });
}

export async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await ensureDir(dir);
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const tempPath = `${filePath}.${suffix}`;
  const payload = JSON.stringify(data, null, 2) + "\n";
  try {
    await writeFile(tempPath, payload, "utf8");
    await rename(tempPath, filePath);
  } catch (err) {
    try {
      await unlink(tempPath);
    } catch {
      // Temp cleanup best-effort after failed write/rename.
    }
    throw err;
  }
}

export async function readJsonIfExists(filePath) {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export async function appendJsonl(filePath, record) {
  await ensureDir(path.dirname(filePath));
  await appendFile(filePath, JSON.stringify(record) + "\n", "utf8");
}

export async function readJsonl(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    entries.push(JSON.parse(trimmed));
  }
  return entries;
}
