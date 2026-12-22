import { appendJsonl, readJsonl } from "./util/fs.mjs";

const SECRET_KEY_PATTERN = /(token|secret|password|passwd|api[_-]?key|auth|credential)/i;

export function sanitizeDetail(value) {
  if (value === null || value === undefined) {
    return value ?? null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDetail(item));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (SECRET_KEY_PATTERN.test(key) && typeof val === "string" && val.length > 0) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeDetail(val);
      }
    }
    return out;
  }
  return value;
}

export function createRunLogger(logPath) {
  async function log(agent, event, issue = null, detail = {}) {
    const entry = {
      timestamp: new Date().toISOString(),
      agent,
      event,
      issue: issue ?? null,
      detail: sanitizeDetail(detail),
    };
    await appendJsonl(logPath, entry);
    return entry;
  }

  return { log, logPath };
}

export async function readRunLog(logPath) {
  return readJsonl(logPath);
}
