import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import contribute from "../index.server.ts";
import { createNotifier } from "../server/notify.ts";
import { observePermissions } from "../server/permissions.ts";
// Exercise the pinned SDK's real transport-disconnect lifecycle, not an invented observer.error event.
import { OwnedSubscriptions } from "../node_modules/@getpaseo/client/dist/connection/owned.js";
import { sendPhonePush } from "../server/push.ts";
import { preferences } from "../shared/preferences.ts";
import { testPush } from "../shared/test-push.ts";

test("managed Git acquisition installs the locked runtime and type dependencies", () => {
  const manifest = JSON.parse(readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.build, [
    ["npm", "ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
  ]);
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  for (const name of ["@getpaseo/client", "@getpaseo/plugin", "@getpaseo/protocol"]) {
    assert.equal(lock.packages[`node_modules/${name}`].version, "0.23.2");
  }
});

let home;
let previousHome;
let fetchMock;
let state;
let notifier;
let timeline;
let paseo;
let accounts;
let sessions;
let pendingRequests;
const agent = { id: "fixture-agent", title: "Fixture", workspaceId: "fixture-workspace" };
const permission = {
  agent,
  observationCurrent: () => true,
  request: { id: "fixture-request-a", title: "Approve fixture A", description: "Fixture only" },
};
const otherPermission = {
  agent,
  observationCurrent: () => true,
  request: { ...permission.request, id: "fixture-request-b", title: "Approve fixture B" },
};
const message = { title: "Fixture", body: "Controlled test only" };
const accepted = () => Response.json({ data: [{ status: "ok", id: "fixture-ticket" }] });
const ready = (patch = {}) => ({
  status: "ready",
  revision: "fixture-revision",
  values: { ...preferences.schema.parse({}), ...patch },
});
const phone = (token, changes = {}) => ({
  token, expiresAt: "2099-01-01T00:00:00Z",
  preferences: { enabled: true, hidePreviews: false, plugins: { enabled: true, muted: [] } },
  auth: { version: 1, accountId: "owner", sessionId: "fixture-session", authMethod: "device_key",
    parentSessionId: null, credentialId: "fixture-credential", permissionCeiling: null, scope: null, sessionExpiresAt: null },
  ...changes,
});
const send = value => sendPhonePush(value, paseo, async () => true);
const turn = (outcome = { kind: "completed" }, changedAgent = agent) => ({
  agent: changedAgent,
  turnId: "fixture-turn",
  outcome,
  paseo,
});

beforeEach(() => {
  previousHome = process.env.PASEO_HOME;
  home = mkdtempSync(join(tmpdir(), "phone-notify-test-"));
  process.env.PASEO_HOME = home;
  writeFileSync(join(home, "server-id"), "fixture-server");
  writeFileSync(join(home, "push-tokens.json"), JSON.stringify({
    subscriptions: [phone("fixture-token-not-a-real-device")],
  }));
  // Every request is intercepted before any tested notification path can run.
  fetchMock = mock.method(globalThis, "fetch", async () => accepted());
  mock.method(console, "log", () => {});
  mock.method(console, "error", () => {});
  state = ready();
  accounts = [{ id: "owner", service: false, credentials: [{ id: "fixture-credential", revokedAt: null }] }];
  sessions = [{ sessionId: "fixture-session", accountId: "owner", authMethod: "device_key",
    credentialId: "fixture-credential", permissions: ["workspace.read"] }];
  pendingRequests = [permission.request, otherPermission.request];
  paseo = {
    access: { accounts: { list: async () => ({ accounts }) }, sessions: { list: async () => sessions } },
    agents: { ref() { return {
      refresh: async () => ({ agent: { ...agent, labels: {}, pendingPermissions: pendingRequests } }),
      timeline: { pages: async function* (options) { yield await timeline(options); } },
    }; } },
  };
  notifier = createNotifier({
    async read() {
      if (state instanceof Error) throw state;
      return state;
    },
  }, paseo, "fixture-server");
  timeline = mock.fn(async () => ({
    entries: [{ turnId: "fixture-turn", item: { type: "assistant_message", text: "Fixture reply" } }],
  }));
});

afterEach(() => {
  notifier.dispose();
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
      phone("fixture-one"),
      phone("fixture-expired", { expiresAt: "2000-01-01T00:00:00Z" }),
      phone("fixture-two"),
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
    assert.equal(push.priority, "high");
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

test("pending permission observation is independent of the blocking permission hook and keeps requests distinct", async () => {
  const hooks = new Map();
  let observer;
  let testHandler;
  const release = mock.fn(async () => {});
  paseo.agents.list = async () => ({ subscription: { subscriptionId: "fixture-observation",
    release, subscribe(value) { observer = value; return () => {}; } } });
  const cleanup = contribute({
    paseo, host: { id: "fixture-server" },
    registerSettings: () => ({ read: async () => state }),
    addHook(name, handler) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle(_contract, handler) { testHandler = handler; },
  });
  try {
    await new Promise(setImmediate);
    assert.equal(hooks.has("agent.permission.before"), false);
    assert.equal(hooks.has("agent.permission.after"), false);
    assert.equal((await testHandler({}, { account: { id: "collaborator", service: false } })).status, "skipped");
    const snapshot = requests => {
      pendingRequests = requests;
      observer.snapshot({ entries: [{ agent: { ...agent, labels: {}, pendingPermissions: requests } }],
        pageInfo: { hasMore: false, nextCursor: null } });
    };
    snapshot(pendingRequests);
    await new Promise(setImmediate);
    assert.deepEqual(fetchMock.mock.calls.map(({ arguments: [, request] }) =>
      JSON.parse(request.body)[0].body), ["Approve fixture A Fixture only", "Approve fixture B Fixture only"]);

    snapshot(pendingRequests);
    await new Promise(setImmediate);
    assert.equal(fetchMock.mock.callCount(), 2);

    snapshot([permission.request]);
    await new Promise(setImmediate);
    assert.equal(fetchMock.mock.callCount(), 2);
    snapshot([permission.request, otherPermission.request]);
    await new Promise(setImmediate);
    assert.equal(fetchMock.mock.callCount(), 3);
    const held = Promise.withResolvers();
    fetchMock.mock.mockImplementation(() => held.promise);
    try {
      pendingRequests = [{ ...permission.request, id: "slow-permission" }];
      const result = observer.update({ type: "agent_update", payload: {
        kind: "upsert", agent: { ...agent, labels: {}, pendingPermissions: pendingRequests },
      } });
      assert.equal(result, undefined);
      await new Promise(setImmediate);
      assert.equal(fetchMock.mock.callCount(), 4);
      snapshot(pendingRequests);
      await new Promise(setImmediate);
      assert.equal(fetchMock.mock.callCount(), 4);
    } finally {
      held.resolve(accepted());
      await new Promise(setImmediate);
    }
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

test("permission observation requires a complete current snapshot and cancels unsent work on loss", async () => {
  let observer;
  const laterPage = Promise.withResolvers();
  const release = mock.fn(async () => {});
  const list = mock.fn(async options => {
    if (options.subscribe) return { subscription: { subscriptionId: "fixture-observation",
      release, subscribe(value) { observer = value; return () => {}; } } };
    assert.equal(options.page.cursor, "next-page");
    assert.ok(options.signal instanceof AbortSignal);
    return laterPage.promise;
  });
  paseo.agents.list = list;
  const read = Promise.withResolvers();
  const queued = createNotifier({ read: () => read.promise }, paseo, "fixture-server");
  const cleanup = observePermissions(paseo, queued);
  const entry = { ...agent, labels: {}, pendingPermissions: [permission.request] };
  const update = () => observer.update({ type: "agent_update", payload: { kind: "upsert", agent: entry } });
  const page = entries => ({ entries, pageInfo: { hasMore: false, nextCursor: null } });
  try {
    await new Promise(setImmediate);
    observer.snapshot({ entries: [], pageInfo: { hasMore: true, nextCursor: "next-page" } });
    update();
    assert.equal(fetchMock.mock.callCount(), 0);
    laterPage.resolve(page([{ agent: entry }]));
    await new Promise(setImmediate);
    observer.error(Error("private-observer-error"));
    read.resolve(ready());
    await new Promise(setImmediate);
    update();
    await new Promise(setImmediate);
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.doesNotMatch(JSON.stringify(console.error.mock.calls), /private-observer-error/);
    observer.snapshot(page([{ agent: entry }]));
    await new Promise(setImmediate);
    assert.equal(fetchMock.mock.callCount(), 1);
  } finally {
    cleanup();
    queued.dispose();
  }
  assert.equal(release.mock.callCount(), 1);
  assert.equal(list.mock.calls[0].arguments[0].signal.aborted, true);
});

test("a permission resolved while reading settings does not send a stale notification", async () => {
  const read = Promise.withResolvers();
  const pending = createNotifier({ read: () => read.promise }, paseo, "fixture-server");
  const notification = pending.onPermission(permission);
  pending.observeAgent({ ...agent, labels: {}, pendingPermissions: [] }, () => true);
  read.resolve(ready());
  await notification;
  pending.dispose();
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("the pinned SDK disconnect invalidates pending sends without calling observer.error", async () => {
  const subscriptions = new OwnedSubscriptions({ release: async () => {}, failed: error => { throw error; } });
  let registered = 0;
  const entries = [{ agent: { ...agent, labels: {}, pendingPermissions: [permission.request] } }];
  paseo.agents.list = async () => {
    const subscription = subscriptions.observe(async accept => {
      const snapshot = { subscriptionId: "real-sdk-" + ++registered, entries,
        pageInfo: { hasMore: false, nextCursor: null } };
      accept(snapshot);
      return snapshot;
    });
    return { ...await subscription.ready, subscription };
  };
  const read = Promise.withResolvers();
  const pending = createNotifier({ read: () => read.promise }, paseo, "fixture-server");
  subscriptions.restore();
  const cleanup = observePermissions(paseo, pending);
  try {
    await new Promise(setImmediate);
    subscriptions.disconnected();
    read.resolve(ready());
    await new Promise(setImmediate);
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(console.error.mock.calls.some(call => call.arguments[0].includes("permission observation is unavailable")), false);
    subscriptions.restore();
    await new Promise(setImmediate);
    assert.equal(registered, 2);
    assert.equal(fetchMock.mock.callCount(), 1);
  } finally {
    cleanup();
    pending.dispose();
    await subscriptions.close();
  }
});

test("a permission absent from the final public pending snapshot is not sent", async () => {
  const pending = notifier.onPermission(permission);
  pendingRequests = [];
  await pending;
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("settings disabled during timeline reading cancel the not-yet-submitted turn push", async () => {
  const page = Promise.withResolvers();
  timeline.mock.mockImplementation(() => page.promise);
  const pending = notifier.onTurn(turn());
  await new Promise(setImmediate);
  assert.equal(timeline.mock.callCount(), 1);
  state = ready({ enabled: false });
  page.resolve({ entries: [{ turnId: "fixture-turn", item: { type: "assistant_message", text: "private reply" } }] });
  await pending;
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("phone preferences are read after queued work and hide previews before Expo submission", async () => {
  const page = Promise.withResolvers();
  timeline.mock.mockImplementation(() => page.promise);
  const pending = notifier.onTurn(turn());
  await new Promise(setImmediate);
  writeFileSync(join(home, "push-tokens.json"), JSON.stringify({ subscriptions: [
    phone("fixture-token-not-a-real-device", {
      preferences: { enabled: true, hidePreviews: true, plugins: { enabled: true, muted: [] } },
    }),
  ] }));
  page.resolve({ entries: [{ turnId: "fixture-turn", item: { type: "assistant_message", text: "private reply" } }] });
  await pending;
  const [push] = JSON.parse(fetchMock.mock.calls[0].arguments[1].body);
  assert.doesNotMatch(push.title + push.body, /private reply|Fixture/);
  assert.equal(push.data.agentId, agent.id);
  assert.equal(push.priority, "high");
  for (const change of [{ enabled: false, hidePreviews: false, plugins: { enabled: true, muted: [] } },
    { enabled: true, hidePreviews: false, plugins: { enabled: true, muted: ["phone-notify"] } }]) {
    writeFileSync(join(home, "push-tokens.json"), JSON.stringify({
      subscriptions: [phone("fixture-token-not-a-real-device", { preferences: change })],
    }));
    assert.equal((await notifier.test()).status, "skipped");
  }
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("unrelated Owner connections do not block an authenticated recipient phone", async () => {
  sessions.push({ sessionId: "desktop-session", accountId: "owner", authMethod: "unprotected",
    credentialId: null, permissions: ["workspace.read"] });
  assert.equal((await notifier.test()).status, "accepted");
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("native Owner authentication does not require a new device enrollment", async () => {
  for (const authMethod of ["unprotected", "password", "header_bearer", "hub", "plugin"]) {
    const recipient = phone("fixture-token-not-a-real-device");
    recipient.auth.authMethod = authMethod;
    recipient.auth.credentialId = null;
    sessions[0].authMethod = authMethod;
    sessions[0].credentialId = null;
    writeFileSync(join(home, "push-tokens.json"), JSON.stringify({ subscriptions: [recipient] }));
    assert.equal((await notifier.test()).status, "accepted");
  }
  assert.equal(fetchMock.mock.callCount(), 5);
});

test("a recipient with missing authentication source is rejected even while offline", async () => {
  sessions = [];
  for (const authMethod of ["", undefined]) {
    const recipient = phone("fixture-token-not-a-real-device");
    recipient.auth.authMethod = authMethod;
    writeFileSync(join(home, "push-tokens.json"), JSON.stringify({ subscriptions: [recipient] }));
    assert.equal((await notifier.test()).status, "failed");
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("unsupported accounts, recipient session conflicts and unknown subscription data do not fall back to a send", async () => {
  accounts.push({ id: "collaborator", service: false });
  assert.equal((await notifier.test()).status, "failed");
  accounts.pop();
  sessions[0].authMethod = "plugin";
  assert.equal((await notifier.test()).status, "failed");
  sessions[0].authMethod = "device_key";
  writeFileSync(join(home, "push-tokens.json"), "not JSON");
  const malformed = await notifier.test();
  assert.equal(malformed.status, "failed");
  assert.match(malformed.detail, /invalid JSON/);
  writeFileSync(join(home, "push-tokens.json"), JSON.stringify({ subscriptions: [
    { token: "fixture", expiresAt: "2099-01-01T00:00:00Z" },
  ] }));
  assert.equal((await notifier.test()).status, "failed");
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("unreadable subscription storage is a failure, not no-device", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async () => {
  const file = join(home, "push-tokens.json");
  chmodSync(file, 0);
  try {
    const result = await notifier.test();
    assert.equal(result.status, "failed");
    assert.match(result.detail, /could not be read/);
    assert.equal(fetchMock.mock.callCount(), 0);
  } finally { chmodSync(file, 0o600); }
});

test("current credential revocation and unknown public account state prevent sending", async () => {
  accounts[0].credentials[0].revokedAt = "2026-12-31T00:00:00Z";
  assert.notEqual((await notifier.test()).status, "accepted");
  accounts[0].credentials[0].revokedAt = null;
  paseo.access.accounts.list = async () => { throw Error("private-provider-error"); };
  const unknown = await notifier.test();
  assert.equal(unknown.status, "failed");
  assert.doesNotMatch(unknown.detail, /private-provider-error/);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("known connected-session permission or credential conflicts block sends, but offline alone does not", async () => {
  sessions[0].permissions = [];
  assert.equal((await notifier.test()).status, "no-device");
  assert.equal(fetchMock.mock.callCount(), 0);
  sessions[0].permissions = ["workspace.read"];
  sessions[0].credentialId = "different-credential";
  assert.equal((await notifier.test()).status, "failed");
  sessions = [];
  assert.equal((await notifier.test()).status, "accepted");
  writeFileSync(join(home, "push-tokens.json"), JSON.stringify({ subscriptions: [
    phone("fixture-token-not-a-real-device", { auth: { ...phone("fixture").auth, credentialId: null } }),
  ] }));
  assert.equal((await notifier.test()).status, "failed");
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("timeline walks the complete current turn across bounded pages and excludes later and earlier turns", async () => {
  const visited = [];
  const original = paseo.agents.ref;
  paseo.agents.ref = () => ({ ...original(), timeline: {
    async *pages(options) {
      assert.equal(options.limit, 200);
      assert.equal(options.wholeTurns, true);
      assert.ok(options.signal instanceof AbortSignal);
      for (const [id, entries] of [
        [1, [{ turnId: "fixture-turn", item: { type: "tool_call" } },
          { turnId: "future-turn", item: { type: "assistant_message", text: "future content" } }]],
        [2, [{ turnId: "fixture-turn", item: { type: "assistant_message", text: "final summary" } }]],
        [3, [{ turnId: "older-turn", item: { type: "assistant_message", text: "older content" } },
          { turnId: "fixture-turn", item: { type: "assistant_message", text: "progress note" } }]],
        [4, []],
      ]) { visited.push(id); yield { entries }; }
    },
  } });
  await notifier.onTurn(turn());
  assert.deepEqual(visited, [1, 2, 3]);
  assert.equal(JSON.parse(fetchMock.mock.calls[0].arguments[1].body)[0].body, "final summary");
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
    notifier.observeAgent({ ...agent, labels: {}, pendingPermissions: [otherPermission.request] }, () => true);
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
  assert.equal((await send(message)).status, "no-device");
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
    const result = await send(message);
    assert.equal(testPush.output.parse(result).status, "failed");
    assert.match(result.detail, /[Aa]cceptance/);
  });
}

test("native Expo rejection preserves the useful error without claiming acceptance", async () => {
  fetchMock.mock.mockImplementation(async () => Response.json({
    data: [{ status: "error", message: "Fixture rejection" }],
  }));
  const result = await send(message);
  assert.equal(result.status, "failed");
  assert.equal(result.detail, "Fixture rejection");
});

test("mixed tickets leave accepted IDs available for receipt lookup without resending", async () => {
  writeFileSync(join(home, "push-tokens.json"), JSON.stringify({
    subscriptions: ["fixture-token-one", "fixture-token-two"].map(
      (token) => phone(token),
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
  const pending = send(message);
  await new Promise(setImmediate);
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
  const pending = send(message);
  await new Promise(setImmediate);
  t.mock.timers.tick(10_000);
  const result = await pending;
  assert.equal(result.status, "failed");
  assert.match(result.detail, /timed out/);
});
