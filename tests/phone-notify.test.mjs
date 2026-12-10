import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import { createNotifier } from "../server/notify.ts";
import { sendPhonePush } from "../server/push.ts";
import { preferences } from "../shared/preferences.ts";
import { testPush } from "../shared/test-push.ts";

let home;
let previousHome;
let fetchMock;
let state;
let notifier;
let timeline;
const agent = { id: "fixture-agent", title: "Fixture", workspaceId: "fixture-workspace" };
const permission = { agent, request: { title: "Approve fixture", description: "Fixture only" } };
const message = { title: "Fixture", body: "Controlled test only" };
const accepted = () => Response.json({ data: [{ status: "ok", id: "fixture-ticket" }] });
const ready = (patch = {}) => ({
  status: "ready",
  revision: "fixture-revision",
  values: { ...preferences.schema.parse({}), ...patch },
});
const turn = (outcome = { kind: "completed" }, changedAgent = agent) => ({
  agent: changedAgent,
  turnId: "fixture-turn",
  outcome,
  paseo: {
    agents: {
      ref() {
        return { timeline: { refetch: timeline } };
      },
    },
  },
});

beforeEach(() => {
  previousHome = process.env.PASEO_HOME;
  home = mkdtempSync(join(tmpdir(), "phone-notify-test-"));
  process.env.PASEO_HOME = home;
  writeFileSync(join(home, "server-id"), "fixture-server");
  writeFileSync(join(home, "push-tokens.json"), JSON.stringify({
    subscriptions: [{ token: "fixture-token-not-a-real-device", expiresAt: "2099-01-01T00:00:00Z" }],
  }));
  // Every request is intercepted before any tested notification path can run.
  fetchMock = mock.method(globalThis, "fetch", async () => accepted());
  mock.method(console, "log", () => {});
  mock.method(console, "error", () => {});
  state = ready();
  notifier = createNotifier({
    async read() {
      if (state instanceof Error) throw state;
      return state;
    },
  });
  timeline = mock.fn(async () => ({
    entries: [{ turnId: "fixture-turn", item: { type: "assistant_message", text: "Fixture reply" } }],
  }));
});

afterEach(() => {
  mock.restoreAll();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

test("native first-run defaults are consumed only as complete ready values", async () => {
  await notifier.onTurn(turn());
  assert.equal(fetchMock.mock.callCount(), 1);
  const [url, request] = fetchMock.mock.calls[0].arguments;
  assert.equal(url, "https://exp.host/--/api/v2/push/send");
  assert.ok(request.signal instanceof AbortSignal);
  const [push] = JSON.parse(request.body);
  assert.equal(push.to, "fixture-token-not-a-real-device");
  assert.equal(push.body, "Fixture reply");
  assert.equal(push.data.agentId, agent.id);
  assert.equal(push.data.serverId, "fixture-server");
  assert.match(console.log.mock.calls[0].arguments[0], /status=accepted/);
});

test("disabled settings prevent turns, permission requests and the test RPC", async () => {
  state = ready({ enabled: false });
  await notifier.onTurn(turn());
  await notifier.onPermission(permission);
  const result = await notifier.test();
  assert.equal(result.status, "skipped");
  assert.equal(testPush.output.parse(result).status, "skipped");
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(timeline.mock.callCount(), 0);
  state = ready();
  await notifier.onPermission(permission);
  assert.equal(fetchMock.mock.callCount(), 1);
});

for (const [name, invalid] of [
  ["invalid settings", { status: "invalid", revision: "bad", error: "broken" }],
  ["nonready settings", { status: "loading" }],
  ["read throws", new Error("fixture read failure")],
  ["empty ready values", { status: "ready", values: {} }],
  ["missing enabled value", { status: "ready", values: { ...ready().values, enabled: undefined } }],
  ["wrong ready value type", ready({ enabled: "false" })],
  ["malformed event preference", ready({ onPermission: "false" })],
  ["null ready values", { status: "ready", values: null }],
]) {
  test(`${name}: no default enable, no content read, and recovery can retry`, async () => {
    state = invalid;
    await notifier.onTurn(turn());
    await notifier.onPermission(permission);
    assert.equal((await notifier.test()).status, "failed");
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(timeline.mock.callCount(), 0);
    assert.match(console.error.mock.calls[0].arguments.join(" "), /reload or restore defaults/);
    state = ready();
    await notifier.onPermission(permission);
    assert.equal(fetchMock.mock.callCount(), 1);
  });
}

test("event switches and background/subagent filters retain their meaning", async () => {
  await notifier.onTurn(turn({ kind: "canceled" }));
  await notifier.onTurn(turn(undefined, { ...agent, background: true }));
  await notifier.onTurn(turn(undefined, { ...agent, parentAgentId: "parent" }));
  state = ready({ onCompleted: false, onFailed: false, onPermission: false });
  await notifier.onTurn(turn());
  await notifier.onTurn(turn({ kind: "failed", error: { message: "fixture error" } }));
  await notifier.onPermission(permission);
  assert.equal(fetchMock.mock.callCount(), 0);
  state = ready({ onCanceled: true, includeSubagents: true });
  await notifier.onTurn(turn({ kind: "canceled" }));
  await notifier.onTurn(turn(undefined, { ...agent, parentAgentId: "parent" }));
  await notifier.onTurn(turn({ kind: "failed", error: { message: "fixture error" } }));
  assert.equal(fetchMock.mock.callCount(), 3);
});

test("permission requests deduplicate in flight and after acceptance until resolved", async () => {
  await Promise.all([notifier.onPermission(permission), notifier.onPermission(permission)]);
  await notifier.onPermission(permission);
  assert.equal(fetchMock.mock.callCount(), 1);
  notifier.onPermissionResolved(agent.id);
  await notifier.onPermission(permission);
  assert.equal(fetchMock.mock.callCount(), 2);
});

test("permission rejection releases deduplication so the next request can retry", async () => {
  fetchMock.mock.mockImplementation(async () => Response.json({
    data: [{ status: "error", details: { error: "DeviceNotRegistered" } }],
  }));
  await notifier.onPermission(permission);
  fetchMock.mock.mockImplementation(async () => accepted());
  await notifier.onPermission(permission);
  assert.equal(fetchMock.mock.callCount(), 2);
});

test("late failure of a resolved permission cannot clear the next pending request", { timeout: 2_000 }, async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const responses = [first.promise, second.promise];
  fetchMock.mock.mockImplementation(() => responses.shift() ?? accepted());
  const firstPending = notifier.onPermission(permission);
  await new Promise(setImmediate);
  notifier.onPermissionResolved(agent.id);
  const secondPending = notifier.onPermission(permission);
  await new Promise(setImmediate);
  try {
    assert.equal(fetchMock.mock.callCount(), 2);
    first.reject(new Error("Fixture late failure"));
    await firstPending;
    await notifier.onPermission(permission);
    assert.equal(fetchMock.mock.callCount(), 2);
  } finally {
    first.resolve(accepted());
    second.resolve(accepted());
    await Promise.all([firstPending, secondPending]);
  }
});

test("test RPC sends fixed content without reading session content or routing data", async () => {
  const result = await notifier.test();
  assert.equal(testPush.output.parse(result).status, "accepted");
  assert.equal(timeline.mock.callCount(), 0);
  const [push] = JSON.parse(fetchMock.mock.calls[0].arguments[1].body);
  assert.match(push.body, /^Test notification\./);
  assert.equal(push.data, undefined);
  assert.match(result.detail, /Device delivery is not confirmed/);
});

test("no active subscriptions does not issue a request", async () => {
  writeFileSync(join(home, "push-tokens.json"), '{"subscriptions":[]}');
  assert.equal((await sendPhonePush(message)).status, "no-device");
  assert.equal(fetchMock.mock.callCount(), 0);
});

for (const [name, response] of [
  ["HTTP rejection", () => new Response("", { status: 503 })],
  ["invalid JSON", () => new Response("not JSON")],
  ["no tickets", () => Response.json({ data: [] })],
  ["missing data", () => Response.json({})],
  ["unknown ticket status", () => Response.json({ data: [{ status: "pending" }] })],
  ["acceptance without receipt ID", () => Response.json({ data: [{ status: "ok" }] })],
  ["wrong ticket count", () => Response.json({ data: [
    { status: "ok", id: "one" }, { status: "ok", id: "two" },
  ] })],
  ["malformed error detail", () => Response.json({ data: [{ status: "error", message: {} }] })],
  ["network rejection", () => { throw new Error("fixture network failure"); }],
]) {
  test(`${name} is never reported as accepted`, async () => {
    fetchMock.mock.mockImplementation(async () => response());
    const result = await sendPhonePush(message);
    assert.equal(testPush.output.parse(result).status, "failed");
    assert.match(result.detail, /[Aa]cceptance/);
  });
}

test("native Expo rejection preserves the useful error without claiming acceptance", async () => {
  fetchMock.mock.mockImplementation(async () => Response.json({
    data: [{ status: "error", message: "Fixture rejection" }],
  }));
  const result = await sendPhonePush(message);
  assert.equal(result.status, "failed");
  assert.equal(result.detail, "Fixture rejection");
});

test("mixed receipts do not claim all subscriptions were accepted", async () => {
  writeFileSync(join(home, "push-tokens.json"), JSON.stringify({
    subscriptions: ["one", "two"].map((token) => ({ token, expiresAt: "2099-01-01T00:00:00Z" })),
  }));
  fetchMock.mock.mockImplementation(async () => Response.json({ data: [
    { status: "ok", id: "one" }, { status: "error", message: "Second rejected" },
  ] }));
  assert.equal((await sendPhonePush(message)).status, "failed");
});

test("fetch aborts after 10 seconds; timeout releases permission deduplication", { timeout: 2_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fetchMock.mock.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const pending = sendPhonePush(message);
  const signal = fetchMock.mock.calls[0].arguments[1].signal;
  t.mock.timers.tick(9_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  const result = await pending;
  assert.equal(result.status, "failed");
  assert.match(result.detail, /timed out.*unconfirmed/);
  assert.equal(signal.aborted, true);
  const permissionPending = notifier.onPermission(permission);
  await new Promise(setImmediate);
  t.mock.timers.tick(10_000);
  await permissionPending;
  fetchMock.mock.mockImplementation(async () => accepted());
  await notifier.onPermission(permission);
  assert.equal(fetchMock.mock.callCount(), 3);
});

test("timeout also covers reading the push ticket body", { timeout: 2_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fetchMock.mock.mockImplementation(async (_url, { signal }) => ({
    ok: true,
    json: () => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  }));
  const pending = sendPhonePush(message);
  await new Promise(setImmediate);
  t.mock.timers.tick(10_000);
  const result = await pending;
  assert.equal(result.status, "failed");
  assert.match(result.detail, /timed out/);
});
