// Batch-id helpers for `gbot send --batch` and `gbot wait --batch`: one complete request per send,
// no blind resends, one blocking wait that prints only the bot's reply. Pure logic with injected I/O.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { entryText, transcriptEntries } from "./transcript.js";

export const WAIT_TIMEOUT_EXIT = 8;
export const SEND_RETRY_MAX_MS = 40 * 60 * 1000;
export const BACKOFF_START_MS = 60 * 1000;
export const BACKOFF_MAX_MS = 5 * 60 * 1000;

export function assertBatchId(id) {
  const value = String(id ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new Error("Batch id must be 1-128 characters: letters, digits, . _ : - (no spaces).");
  }
  return value;
}

export function batchHeader(id) {
  return "BATCH " + id + " · if you have already seen this batch id, ignore this copy.";
}

/** Prepend the BATCH header unless the message already names this batch. */
export function withBatchHeader(message, id) {
  return message.includes("BATCH " + id) ? message : batchHeader(id) + "\n" + message;
}

export function stateDir() {
  return process.env.GBOT_STATE_DIR || join(homedir(), ".grok-bot-cli");
}

function sentPath() {
  return join(stateDir(), "sent.jsonl");
}

export function sentBatchIds() {
  const path = sentPath();
  if (!existsSync(path)) return new Set();
  const ids = new Set();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (typeof row.batch === "string") ids.add(row.batch);
    } catch { /* skip a torn line */ }
  }
  return ids;
}

export function recordSent(row) {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  appendFileSync(sentPath(), JSON.stringify({ ts: new Date().toISOString(), ...row }) + "\n", { mode: 0o600 });
}

function isUserEntry(entry) {
  const role = String(entry?.role || entry?.kind || entry?.type || "").toLowerCase();
  return role === "user" || role === "human" || role.includes("user-message") || role === "prompt";
}

// Bot replies arrive as { kind: "send-message", message: {...} }; some transcripts use role "assistant".
function isReplyEntry(entry) {
  const kind = String(entry?.kind || entry?.type || "").toLowerCase();
  const role = String(entry?.role || "").toLowerCase();
  return kind === "send-message" || role === "assistant" || role === "bot" || role === "agent";
}

/** Entries that carry text, oldest first. */
function textEntries(transcript) {
  return transcriptEntries(transcript).filter((entry) => entryText(entry).trim());
}

/** True when any entry in the transcript contains the batch id. */
export function threadHasBatch(transcript, id) {
  return textEntries(transcript).some((entry) => entryText(entry).includes(id));
}

/**
 * The first reply after the last message that contains the batch id, or null.
 * A "reply" is the first later bot message (send-message or assistant entry) with text.
 */
export function batchReply(transcript, id) {
  const entries = textEntries(transcript);
  let at = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entryText(entries[i]).includes(id) && isUserEntry(entries[i])) { at = i; break; }
  }
  if (at < 0) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entryText(entries[i]).includes(id)) { at = i; break; }
    }
  }
  if (at < 0) return null;
  return entries.slice(at + 1).find(isReplyEntry) || null;
}

/** 404, 408, 425, 429, 5xx, timeouts and network errors are worth retrying; the rest are not. */
export function isTransient(error) {
  const status = Number(error?.status);
  if (error?.delivery === "unknown") return true;
  if ([404, 408, 425, 429].includes(status) || status >= 500) return true;
  const name = String(error?.name || "");
  const text = String(error?.message || "");
  return name === "TimeoutError" || name === "AbortError" || /timed? ?out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|render elapsed/i.test(text);
}

export function nextBackoff(ms) {
  return Math.min(Math.round(ms * 1.5), BACKOFF_MAX_MS);
}

const realSleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason ?? new Error("aborted")); }, { once: true });
});

/**
 * Poll the thread until the reply to `id` arrives. Returns { status: "reply", entry, checks }
 * or { status: "timeout", checks, lastError }.
 */
export async function waitForBatch({ readThread, id, timeoutMs, firstDelayMs = 0, sleep = realSleep, now = Date.now, signal }) {
  const deadline = now() + timeoutMs;
  let delay = BACKOFF_START_MS;
  let checks = 0;
  let lastError = null;
  if (firstDelayMs > 0) await sleep(Math.min(firstDelayMs, Math.max(0, deadline - now())), signal);
  for (;;) {
    checks += 1;
    try {
      const entry = batchReply(await readThread(), id);
      if (entry) return { status: "reply", entry, checks };
      lastError = null;
    } catch (error) {
      if (!isTransient(error)) throw error;
      lastError = error;
    }
    const left = deadline - now();
    if (left <= 0) return { status: "timeout", checks, lastError };
    await sleep(Math.min(delay, left), signal);
    delay = nextBackoff(delay);
  }
}

/**
 * Send once; on a transient failure, check the thread for the batch id before any resend,
 * for at most `maxMs`. Returns { out, attempts, confirmedBy: "send" | "thread" }.
 */
export async function safeSend({ send, readThread, id, maxMs = SEND_RETRY_MAX_MS, sleep = realSleep, now = Date.now, signal }) {
  const deadline = now() + maxMs;
  let delay = BACKOFF_START_MS;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      return { out: await send(), attempts, confirmedBy: "send" };
    } catch (error) {
      if (!isTransient(error)) throw error;
      if (now() >= deadline) throw error;
      // The prompt may have left before the failure: look for it before sending again.
      for (;;) {
        await sleep(Math.min(delay, Math.max(0, deadline - now())), signal);
        delay = nextBackoff(delay);
        try {
          if (threadHasBatch(await readThread(), id)) return { out: null, attempts, confirmedBy: "thread" };
          break;
        } catch (readError) {
          if (!isTransient(readError)) throw readError;
          if (now() >= deadline) throw error;
        }
      }
      if (now() >= deadline) throw error;
    }
  }
}

/** One clean line for any error: no stack, no newlines, bounded. */
export function oneLineError(error) {
  const status = Number(error?.status);
  const name = String(error?.name || "");
  let text = String(error?.message || error || "error").replace(/\s+/g, " ").trim();
  if (name === "TimeoutError" || /operation was aborted due to timeout|signal timed out/i.test(text)) {
    text = "timed out waiting for Grok Bot (the box may be waking; retry in a minute)";
  }
  if (text.length > 300) text = text.slice(0, 297) + "...";
  return (Number.isFinite(status) && status > 0 && !text.includes(String(status)) ? status + " " : "") + text;
}

/** Filter/trim a transcript for `thread --grep/--max-chars/--last-reply`. */
export function trimTranscript(transcript, { grep, maxChars, lastReply } = {}) {
  let entries = transcriptEntries(transcript);
  if (grep) entries = entries.filter((entry) => entryText(entry).includes(grep));
  if (lastReply) {
    const replies = entries.filter((entry) => entryText(entry).trim() && isReplyEntry(entry));
    entries = replies.length ? [replies[replies.length - 1]] : [];
  }
  if (maxChars && maxChars > 0) {
    entries = entries.map((entry) => {
      const text = entryText(entry);
      if (text.length <= maxChars) return entry;
      return { id: entry.id, role: entry.role, kind: entry.kind, text: text.slice(0, maxChars) + "… [+" + (text.length - maxChars) + " chars]" };
    });
  }
  return { ...(transcript && typeof transcript === "object" ? transcript : {}), entries };
}
