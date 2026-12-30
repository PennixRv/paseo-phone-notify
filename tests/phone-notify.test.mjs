import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import contribute from "../index.server.ts";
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
const permission = {
  agent,
  request: { id: "fixture-request-a", title: "Approve fixture A", description: "Fixture only" },
};
const otherPermission = {
  agent,
  request: { ...permission.request, id: "fixture-request-b", title: "Approve fixture B" },
};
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
  assert.deepEqual(preferences.schema.parse({}), {
    enabled: true, onCompleted: true, onFailed: true, onPermission: true,
    onCanceled: false, includeSubagents: false,
  });
  await notifier.onTurn(turn());
  assert.equal(fetchMock.mock.callCount(), 1);
  const [url, request] = fetchMock.mock.calls[0].arguments;
  assert.equal(url, "https://exp.host/--/api/v2/push/send");
  assert.ok(request.signal instanceof AbortSignal);
  const [push] = JSON.parse(request.body);
  assert.equal(push.to, "fixture-token-not-a-real-device");
  assert.equal(push.title, `${hostname()} · Fixture finished`);
  assert.equal(push.body, "Fixture reply");
  assert.equal(push.data.agentId, agent.id);
  assert.equal(push.data.serverId, "fixture-server");
  assert.match(console.log.mock.calls[0].arguments[0], /status=accepted/);
});

test("all unexpired subscriptions receive the default preview and routing fields", async () => {
  writeFileSync(join(home, "push-tokens.json"), JSON.stringify({
    subscriptions: [
      { token: "fixture-one", expiresAt: "2099-01-01T00:00:00Z" },
      { token: "fixture-expired", expiresAt: "2000-01-01T00:00:00Z" },
      { token: "fixture-two", expiresAt: "2099-01-01T00:00:00Z" },
    ],
  }));
  fetchMock.mock.mockImplementation(async () => Response.json({
    data: [{ status: "ok", id: "ticket-one" }, { status: "ok", id: "ticket-two" }],
  }));
  await notifier.onTurn(turn());
  const pushes = JSON.parse(fetchMock.mock.calls[0].arguments[1].body);
  assert.deepEqual(pushes.map((push) => push.to), ["fixture-one", "fixture-two"]);
  for (const push of pushes) {
    assert.equal(push.body, "Fixture reply");
    assert.deepEqual(push.data, {
      serverId: "fixture-server", workspaceId: "fixture-workspace",
      agentId: "fixture-agent", reason: "finished",
    });
    assert.equal(push.sound, "default");
  }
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

test("native permission hooks keep interleaved requests independent until each resolves", async () => {
  const hooks = new Map();
  const cleanup = contribute({
    registerSettings: () => ({ read: async () => state }),
    addHook(name, handler) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle() {},
  });
  try {
    const before = hooks.get("agent.permission.before");
    const after = hooks.get("agent.permission.after");
    await Promise.all([before(permission), before(permission), before(otherPermission)]);
    assert.deepEqual(fetchMock.mock.calls.map(({ arguments: [, request] }) =>
      JSON.parse(request.body)[0].body), ["Approve fixture A Fixture only", "Approve fixture B Fixture only"]);

    await after({ agent: { ...agent, id: "another-agent" }, requestId: permission.request.id });
    await after({ agent, requestId: "unknown-request" });
    await before(permission);
    assert.equal(fetchMock.mock.callCount(), 2);

    await after({ agent, requestId: otherPermission.request.id });
    await before(permission);
    assert.equal(fetchMock.mock.callCount(), 2);
    await before(otherPermission);
    assert.equal(fetchMock.mock.callCount(), 3);
    await after({ agent, requestId: permission.request.id });
    await before(permission);
    assert.equal(fetchMock.mock.callCount(), 4);
  } finally {
    cleanup();
  }
});

test("a rejected submission does not resend the same request or suppress the next request", async () => {
  fetchMock.mock.mockImplementation(async () => Response.json({
    data: [{ status: "error", details: { error: "DeviceNotRegistered" } }],
  }));
  await notifier.onPermission(permission);
  fetchMock.mock.mockImplementation(async () => accepted());
  await notifier.onPermission(permission);
  assert.equal(fetchMock.mock.callCount(), 1);
  await notifier.onPermission(otherPermission);
  assert.equal(fetchMock.mock.callCount(), 2);
});

test("a permission resolved while reading settings does not send a stale notification", async () => {
  const read = Promise.withResolvers();
  const pending = createNotifier({ read: () => read.promise });
  const notification = pending.onPermission(permission);
  pending.onPermissionResolved(agent.id, permission.request.id);
  read.resolve(ready());
  await notification;
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("late failure of a resolved request cannot clear another in-flight request", { timeout: 2_000 }, async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const responses = [first.promise, second.promise];
  fetchMock.mock.mockImplementation(() => responses.shift() ?? accepted());
  const firstPending = notifier.onPermission(permission);
  const secondPending = notifier.onPermission(otherPermission);
  await new Promise(setImmediate);
  try {
    assert.equal(fetchMock.mock.callCount(), 2);
    notifier.onPermissionResolved(agent.id, permission.request.id);
    first.reject(new Error("Fixture late failure"));
    await firstPending;
    await notifier.onPermission(otherPermission);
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
  assert.deepEqual(Object.keys(result).sort(), ["detail", "devices", "status"]);
  assert.equal(timeline.mock.callCount(), 0);
  const [push] = JSON.parse(fetchMock.mock.calls[0].arguments[1].body);
  assert.match(push.body, /^Test notification\./);
  assert.equal(push.data, undefined);
  assert.match(result.detail, /Device delivery is not confirmed/);
  assert.match(console.log.mock.calls[0].arguments[0], /test .*expoTickets=\["fixture-ticket"\]/);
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
  ["acceptance without ticket ID", () => Response.json({ data: [{ status: "ok" }] })],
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

test("mixed tickets leave accepted IDs available for receipt lookup without resending", async () => {
  writeFileSync(join(home, "push-tokens.json"), JSON.stringify({
    subscriptions: ["fixture-token-one", "fixture-token-two"].map(
      (token) => ({ token, expiresAt: "2099-01-01T00:00:00Z" }),
    ),
  }));
  fetchMock.mock.mockImplementation(async () => Response.json({ data: [
    { status: "ok", id: "fixture-ticket" },
    { status: "error", message: "Rejected fixture-token-two" },
  ] }));
  await notifier.onPermission(permission);
  await notifier.onPermission(permission);
  assert.equal(fetchMock.mock.callCount(), 1);
  const [line, detail] = console.error.mock.calls[0].arguments;
  assert.match(line, /request="fixture-request-a".*status=failed expoTickets=\["fixture-ticket"\]/);
  assert.match(detail, /accepted 1 of 2 subscriptions.*Device delivery is not confirmed/);
  assert.doesNotMatch(line + detail, /fixture-token-/);
});

test("fetch aborts after 10 seconds without retrying an uncertain permission send", { timeout: 2_000 }, async (t) => {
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
  assert.equal(fetchMock.mock.callCount(), 2);
  await notifier.onPermission(otherPermission);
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
