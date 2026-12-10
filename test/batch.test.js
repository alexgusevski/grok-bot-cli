import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertBatchId, batchHeader, batchReply, isTransient, oneLineError, recordSent, safeSend,
  sentBatchIds, threadHasBatch, trimTranscript, waitForBatch, withBatchHeader,
} from "../src/core/batch.js";
import { cleanErrorMessage } from "../src/gbot.ts";

const user = (id, text) => ({ id, kind: "message", role: "user", content: text });
const bot = (id, text) => ({ id, kind: "send-message", message: { type: "text", content: text } });
const tool = (id, text) => ({ id, kind: "tool-call", text });

function clock() {
  let t = 0;
  const sleeps = [];
  return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps };
}

test("batch header is prepended once and ids are validated", () => {
  assert.equal(batchHeader("B1"), "BATCH B1 · if you have already seen this batch id, ignore this copy.");
  assert.equal(withBatchHeader("do it", "B1"), batchHeader("B1") + "\ndo it");
  assert.equal(withBatchHeader("BATCH B1 do it", "B1"), "BATCH B1 do it");
  assert.equal(assertBatchId(" job-2026.12.10:a "), "job-2026.12.10:a");
  assert.throws(() => assertBatchId("has space"), /Batch id/);
  assert.throws(() => assertBatchId(""), /Batch id/);
});

test("sent ledger records ids in GBOT_STATE_DIR/sent.jsonl", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gbot-batch-"));
  const prev = process.env.GBOT_STATE_DIR;
  process.env.GBOT_STATE_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.GBOT_STATE_DIR; else process.env.GBOT_STATE_DIR = prev; rmSync(dir, { recursive: true, force: true }); });
  assert.equal(sentBatchIds().size, 0);
  recordSent({ batch: "A", target: "bot-1" });
  recordSent({ batch: "B", target: "bot-1" });
  assert.deepEqual([...sentBatchIds()], ["A", "B"]);
  const row = JSON.parse(readFileSync(join(dir, "sent.jsonl"), "utf8").split("\n")[0]);
  assert.equal(row.batch, "A");
  assert.ok(Date.parse(row.ts));
});

test("batchReply returns the first bot reply after the last user message with the id", () => {
  const transcript = { entries: [
    user("1", "BATCH X1 old job"), bot("2", "old answer"),
    user("3", "BATCH X2 new job"), tool("4", "running"), bot("5", "first reply"), bot("6", "second reply"),
  ] };
  assert.equal(batchReply(transcript, "X2").id, "5");
  assert.equal(batchReply(transcript, "X1").id, "2");
  assert.equal(batchReply({ entries: [user("1", "BATCH X3")] }, "X3"), null);
  assert.equal(batchReply({ entries: [bot("1", "hi")] }, "X9"), null);
  assert.equal(threadHasBatch(transcript, "X2"), true);
  assert.equal(threadHasBatch(transcript, "X9"), false);
});

test("waitForBatch backs off 60 s to 5 min, retries transient errors, and returns the reply", async () => {
  const c = clock();
  let calls = 0;
  const readThread = async () => {
    calls += 1;
    if (calls === 2) throw Object.assign(new Error("getAgentTranscriptTail failed: 503 busy"), { status: 503 });
    if (calls === 3) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (calls < 8) return { entries: [user("1", "BATCH W1 go")] };
    return { entries: [user("1", "BATCH W1 go"), bot("2", "done: 70/70")] };
  };
  const out = await waitForBatch({ readThread, id: "W1", timeoutMs: 6 * 3600000, sleep: c.sleep, now: c.now });
  assert.equal(out.status, "reply");
  assert.equal(out.entry.id, "2");
  assert.equal(out.checks, 8);
  assert.deepEqual(c.sleeps, [60000, 90000, 135000, 202500, 300000, 300000, 300000]);
});

test("waitForBatch times out and stops on non-transient errors", async () => {
  const c = clock();
  const out = await waitForBatch({ readThread: async () => ({ entries: [] }), id: "W2", timeoutMs: 100000, sleep: c.sleep, now: c.now });
  assert.equal(out.status, "timeout");
  assert.deepEqual(c.sleeps, [60000, 40000]);
  await assert.rejects(
    waitForBatch({ readThread: async () => { throw new Error("No bot or group named \"x\""); }, id: "W3", timeoutMs: 100000, sleep: c.sleep, now: c.now }),
    /No bot/,
  );
});

test("safeSend checks the thread before resending after a 503 or timeout", async () => {
  const c = clock();
  let sends = 0;
  let reads = 0;
  const confirmed = await safeSend({
    id: "S1", sleep: c.sleep, now: c.now,
    send: async () => { sends += 1; throw Object.assign(new Error("sendPrompt failed: 503"), { status: 503 }); },
    readThread: async () => { reads += 1; return { entries: reads < 2 ? [] : [user("1", "BATCH S1 go")] }; },
  });
  assert.equal(confirmed.confirmedBy, "thread");
  assert.equal(sends, 2, "one resend after the thread showed no copy, none after it did");

  let tries = 0;
  const resent = await safeSend({
    id: "S2", sleep: c.sleep, now: c.now,
    send: async () => { tries += 1; if (tries === 1) throw Object.assign(new Error("delivery unknown"), { delivery: "unknown" }); return { ok: true }; },
    readThread: async () => ({ entries: [] }),
  });
  assert.deepEqual(resent.out, { ok: true });
  assert.equal(resent.attempts, 2);

  await assert.rejects(safeSend({ id: "S3", sleep: c.sleep, now: c.now, send: async () => { throw Object.assign(new Error("bad request"), { status: 400 }); }, readThread: async () => ({ entries: [] }) }), /bad request/);
});

test("safeSend gives up after 40 minutes", async () => {
  const c = clock();
  let sends = 0;
  await assert.rejects(safeSend({
    id: "S4", sleep: c.sleep, now: c.now,
    send: async () => { sends += 1; throw Object.assign(new Error("sendPrompt failed: 503"), { status: 503 }); },
    readThread: async () => ({ entries: [] }),
  }), /503/);
  assert.ok(c.now() <= 40 * 60000 + 1);
  assert.ok(sends >= 5 && sends <= 12, String(sends));
});

test("transient classification and one-line errors", () => {
  assert.equal(isTransient({ status: 404 }), true);
  assert.equal(isTransient({ status: 503 }), true);
  assert.equal(isTransient({ status: 401 }), false);
  assert.equal(isTransient(new Error("Agent render elapsed time exceeds 60000ms")), true);
  assert.equal(oneLineError(new DOMException("The operation was aborted due to timeout", "TimeoutError")), "timed out waiting for Grok Bot (the box may be waking; retry in a minute)");
  assert.equal(oneLineError(Object.assign(new Error("line one\n  line two"), { status: 503 })), "503 line one line two");
  assert.equal(oneLineError(new Error("x".repeat(400))).length, 300);
  assert.match(cleanErrorMessage(new DOMException("The operation was aborted due to timeout", "TimeoutError")), /^Grok Bot did not answer within \d+ s/);
  assert.equal(cleanErrorMessage(new Error("a\nb")), "a b");
});

test("trimTranscript filters by text, keeps the last reply, and cuts long entries", () => {
  const transcript = { entries: [user("1", "BATCH G1 alpha"), bot("2", "alpha reply"), bot("3", "beta " + "y".repeat(50))] };
  assert.deepEqual(trimTranscript(transcript, { grep: "alpha" }).entries.map((e) => e.id), ["1", "2"]);
  assert.deepEqual(trimTranscript(transcript, { lastReply: true }).entries.map((e) => e.id), ["3"]);
  const cut = trimTranscript(transcript, { maxChars: 20 }).entries;
  assert.equal(cut[2].text, "beta " + "y".repeat(15) + "… [+35 chars]");
  assert.equal(cut[1].message.content, "alpha reply");
});
