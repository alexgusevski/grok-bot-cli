import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/bin/gbot.mjs", import.meta.url));
const target = { id: "bot-1", name: "Worker" };

async function fixture(t, { ensureSandbox = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "gbot-batch-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (/^(GROK_BOT_|CURSOR_|SAND_|GBOT_)/.test(key)) delete env[key];
  env.GROK_BOT_TEST = "1";
  env.GROK_BOT_ALLOW_LOCAL_GATEWAY = "1";
  const calls = [];
  const state = { entries: [], down: false };
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text || "{}");
    calls.push({ method: req.url, body });
    res.setHeader("Content-Type", "application/json");
    if (state.down) { res.statusCode = 503; res.end(JSON.stringify({ error: "box asleep" })); return; }
    if (req.url === "/aiserver.v1.GrokBotService/EnsureSandBox") {
      res.end(JSON.stringify({ gatewayUrl: endpoint, gatewayToken: "PRIVATE_AUTH", gatewayPortToken: "route-token" }));
    } else if (req.url === "/api/listAgents") {
      if (ensureSandbox && req.headers["x-anyrun-port-token"] !== "route-token") {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "The request could not be routed" }));
        return;
      }
      res.end(JSON.stringify({ agents: [target] }));
    } else if (req.url === "/api/sendPrompt") {
      state.entries.push({ id: "u" + state.entries.length, kind: "message", role: "user", content: body.prompt ?? body.text ?? "" });
      res.end(JSON.stringify({ messageId: "m1" }));
    } else res.end(JSON.stringify({ entries: state.entries }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = "http://127.0.0.1:" + server.address().port;
  if (ensureSandbox) {
    env.CURSOR_API_BASE_URL = endpoint;
    env.CURSOR_ACCESS_TOKEN = "account-token";
  } else {
    env.GROK_BOT_GATEWAY_URL = endpoint;
    env.GROK_BOT_GATEWAY_TOKEN = "PRIVATE_AUTH";
  }
  const run = (args) => exec(process.execPath, [CLI, ...args], { env }).catch((error) => error);
  return { home, calls, state, run };
}

test("built bots list routes with the port token when the desktop descriptor is missing", async (t) => {
  const f = await fixture(t, { ensureSandbox: true });
  const result = await f.run(["bots", "list", "--json"]);
  assert.equal(result.code ?? 0, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map(({ id }) => id), [target.id]);
  assert.deepEqual(f.calls.map(({ method }) => method), [
    "/aiserver.v1.GrokBotService/EnsureSandBox",
    "/api/listAgents",
    "/aiserver.v1.GrokBotService/ListGrokBotAgents",
  ]);
});

test("send --batch prepends the header, records the id, and refuses a repeat unless --force", async (t) => {
  const f = await fixture(t);
  const first = await f.run(["send", "Worker", "do the job", "--batch", "JOB-1", "--json"]);
  const receipt = JSON.parse(first.stdout);
  assert.equal(receipt.batch, "JOB-1");
  assert.equal(receipt.confirmedBy, "send");
  const sent = f.calls.find((c) => c.method === "/api/sendPrompt").body;
  assert.match(JSON.stringify(sent), /BATCH JOB-1 · if you have already seen this batch id, ignore this copy\.\\ndo the job/);
  const ledger = readFileSync(join(f.home, ".grok-bot-cli", "sent.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].batch, "JOB-1");
  assert.equal(ledger[0].target, "bot-1");

  const again = await f.run(["send", "Worker", "do the job", "--batch", "JOB-1"]);
  assert.equal(again.code, 1);
  assert.match(again.stdout + again.stderr, /already sent/);
  assert.equal(f.calls.filter((c) => c.method === "/api/sendPrompt").length, 1);

  const forced = await f.run(["send", "Worker", "do the job", "--batch", "JOB-1", "--force", "--json"]);
  assert.equal(JSON.parse(forced.stdout).batch, "JOB-1");
  assert.equal(f.calls.filter((c) => c.method === "/api/sendPrompt").length, 2);
});

test("wait prints only the first reply after the batch message", async (t) => {
  const f = await fixture(t);
  f.state.entries.push(
    { id: "1", kind: "message", role: "user", content: "BATCH OLD-1 earlier" },
    { id: "2", kind: "send-message", message: { type: "text", content: "earlier reply" } },
    { id: "3", kind: "message", role: "user", content: "BATCH W-9 · if you have already seen this batch id, ignore this copy.\njob" },
    { id: "4", kind: "tool-call", text: "working" },
    { id: "5", kind: "send-message", message: { type: "text", content: "done: 70/70, sha abc123" } },
    { id: "6", kind: "send-message", message: { type: "text", content: "anything else?" } },
  );
  const out = await f.run(["wait", "Worker", "--batch", "W-9"]);
  assert.equal(out.code ?? 0, 0);
  assert.equal(out.stdout.trim(), "done: 70/70, sha abc123");
});

test("wait exits 8 with one line on timeout", async (t) => {
  const f = await fixture(t);
  f.state.entries.push({ id: "1", kind: "message", role: "user", content: "BATCH W-10 job" });
  const out = await f.run(["wait", "Worker", "--batch", "W-10", "--timeout", "1s"]);
  assert.equal(out.code, 8);
  const lines = (out.stdout + out.stderr).trim().split("\n").filter((l) => !/GROK_BOT_ALLOW_LOCAL_GATEWAY/.test(l));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^timeout: no reply to batch W-10 after 1s/);
});

test("thread --grep --max-chars --last-reply trims what comes back", async (t) => {
  const f = await fixture(t);
  f.state.entries.push(
    { id: "1", kind: "message", role: "user", content: "BATCH T-1 find" },
    { id: "2", kind: "send-message", message: { type: "text", content: "first " + "z".repeat(100) } },
    { id: "3", kind: "send-message", message: { type: "text", content: "last reply" } },
  );
  const grep = JSON.parse((await f.run(["thread", "Worker", "--grep", "T-1", "--json"])).stdout);
  assert.deepEqual(grep.transcript.entries.map((e) => e.id), ["1"]);
  const last = JSON.parse((await f.run(["thread", "Worker", "--last-reply", "--json"])).stdout);
  assert.deepEqual(last.transcript.entries.map((e) => e.id), ["3"]);
  const cut = await f.run(["thread", "Worker", "--max-chars", "10"]);
  assert.match(cut.stdout, /first zzzz… \[\+96 chars\]/);
});

test("doctor --quiet prints ok, or down: <reason> with exit 1", async (t) => {
  const f = await fixture(t);
  const ok = await f.run(["doctor", "--quiet"]);
  assert.equal(ok.stdout.trim(), "ok");
  f.state.down = true;
  const down = await f.run(["doctor", "--quiet"]);
  assert.equal(down.code, 1);
  assert.match(down.stdout.trim(), /^down: .*503/);
  assert.equal(down.stdout.trim().split("\n").length, 1);
});
