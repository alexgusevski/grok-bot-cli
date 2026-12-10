import test from "node:test";
import assert from "node:assert/strict";
import { createAgent, deleteAgent, listAgents } from "../src/core/gateway.js";

const bot = { id: "bot-1", name: "Reader", title: "", description: "old", isGroup: false };

function withBackendEnv(t) {
  const env = { CURSOR_ACCESS_TOKEN: "test-access", CURSOR_API_BASE_URL: "http://127.0.0.1:1341" };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

// server: list of backend agents ({ id, agentId, name, harness, kind }); mutated by Create/Delete.
function mockAll(t, server, { boxAgents = [bot] } = {}) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const method = new URL(url).pathname.split("/").pop();
    const body = JSON.parse(options.body);
    calls.push({ method, body, url: String(url) });
    let data = {};
    if (method === "EnsureSandBox") data = { gatewayUrl: "http://127.0.0.1:1340", gatewayToken: "gw" };
    else if (method === "listAgents") data = { agents: boxAgents };
    else if (method === "ListGrokBotAgents") data = { agents: server };
    else if (method === "CreateGrokBotTemporalAgent") {
      const agent = { id: "777", agentId: body.agentId, name: body.name, description: body.description, harness: "temporal", kind: "GROK_BOT_AGENT_KIND_AGENT", viewerIsOwner: true };
      server.push(agent);
      data = { agent };
    } else if (method === "DeleteGrokBotAgent") {
      const i = server.findIndex((a) => a.id === body.id);
      if (i >= 0) server.splice(i, 1);
    } else if (method === "createAgent" || method === "deleteAgent") {
      return new Response(JSON.stringify({ code: "permission_denied", message: "A Sand box session is not permitted on this endpoint." }), { status: 500 });
    }
    return new Response(JSON.stringify(data), { status: 200 });
  });
  return calls;
}

async function live() {
  const { connectGateway } = await import("../src/core/gateway.js");
  return connectGateway({ appSessionOptions: { home: "/nonexistent-home" } });
}

test("create makes the bot on the backend with CreateGrokBotTemporalAgent, not the refused gateway route", async (t) => {
  withBackendEnv(t);
  const server = [];
  const calls = mockAll(t, server);
  const rec = await createAgent(await live(), { name: "zz-job", description: "d" });

  const create = calls.find((c) => c.method === "CreateGrokBotTemporalAgent");
  assert.ok(create.url.startsWith("http://127.0.0.1:1341/aiserver.v1.GrokBotService/"));
  assert.match(create.body.agentId, /^[0-9a-f-]{36}$/);
  assert.equal(create.body.name, "zz-job");
  assert.equal(create.body.description, "d");
  assert.equal(create.body.harness, 2);
  assert.equal(create.body.introductionSuppressed, true);
  assert.equal(rec.id, create.body.agentId);
  assert.equal(rec.name, "zz-job");
  assert.ok(!calls.some((c) => c.method === "createAgent"));
});

test("create fails clearly when the backend does not confirm the client nonce", async (t) => {
  withBackendEnv(t);
  t.mock.method(globalThis, "fetch", async (url) => {
    const method = new URL(url).pathname.split("/").pop();
    const data = method === "EnsureSandBox" ? { gatewayUrl: "http://127.0.0.1:1340", gatewayToken: "gw" }
      : method === "CreateGrokBotTemporalAgent" ? { agent: { agentId: "other" } } : {};
    return new Response(JSON.stringify(data), { status: 200 });
  });
  await assert.rejects(createAgent(await live(), { name: "x" }), /did not confirm/);
});

test("list merges the account's server-only bots (not rooms, not others' bots) into the box list", async (t) => {
  withBackendEnv(t);
  const server = [
    { id: "1", agentId: bot.id, name: "Reader", harness: "temporal", kind: "GROK_BOT_AGENT_KIND_AGENT", viewerIsOwner: true },
    { id: "2", agentId: "new-bot", name: "New", harness: "temporal", kind: "GROK_BOT_AGENT_KIND_AGENT", viewerIsOwner: true },
    { id: "3", agentId: "room-1", name: "Room", harness: "temporal", kind: "GROK_BOT_AGENT_KIND_ROOM", viewerIsOwner: true, memberAgentIds: ["bot-1"] },
    { id: "4", agentId: "shared", name: "Shared", harness: "temporal", kind: "GROK_BOT_AGENT_KIND_AGENT", viewerIsOwner: false },
  ];
  mockAll(t, server);
  const ids = (await listAgents(await live())).map((r) => r.id);
  assert.deepEqual(ids, ["bot-1", "new-bot"]);
});

test("list keeps the box list when the backend roster call fails", async (t) => {
  withBackendEnv(t);
  t.mock.method(globalThis, "fetch", async (url) => {
    const method = new URL(url).pathname.split("/").pop();
    if (method === "ListGrokBotAgents") return new Response("{}", { status: 503 });
    const data = method === "EnsureSandBox" ? { gatewayUrl: "http://127.0.0.1:1340", gatewayToken: "gw" } : { agents: [bot] };
    return new Response(JSON.stringify(data), { status: 200 });
  });
  assert.deepEqual((await listAgents(await live())).map((r) => r.id), ["bot-1"]);
});

test("delete removes an owned cloud bot on the backend by server row id and skips the gateway", async (t) => {
  withBackendEnv(t);
  const server = [{ id: "555", agentId: "new-bot", name: "zz-job", harness: "temporal", kind: "GROK_BOT_AGENT_KIND_AGENT", viewerIsOwner: true }];
  const calls = mockAll(t, server);
  const rec = await deleteAgent(await live(), "zz-job");
  assert.equal(rec.id, "new-bot");
  assert.deepEqual(calls.find((c) => c.method === "DeleteGrokBotAgent").body, { id: "555" });
  assert.ok(!calls.some((c) => c.method === "deleteAgent"));
  assert.equal(server.length, 0);
});

test("delete without backend credentials uses the gateway", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const method = new URL(url).pathname.split("/").pop();
    calls.push(method);
    return new Response(JSON.stringify(method === "listAgents" ? { agents: [bot] } : {}), { status: 200 });
  });
  await deleteAgent({ gatewayUrl: "http://127.0.0.1:1340", gatewayToken: "t" }, "Reader");
  assert.ok(calls.includes("deleteAgent"));
  assert.ok(!calls.includes("DeleteGrokBotAgent"));
});
