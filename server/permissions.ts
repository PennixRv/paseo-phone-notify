import type { PaseoApi, PaseoAgent, PaseoAgentListResult } from "@getpaseo/client";
import type { createNotifier } from "./notify";

export function observePermissions(paseo: PaseoApi, notifier: ReturnType<typeof createNotifier>) {
  const lifetime = new AbortController();
  let subscription: PaseoAgentListResult["subscription"];
  let unsubscribe: (() => void) | undefined;
  let generation = 0;
  let ready = false;
  let currentObservation = () => false;
  let known = new Set<string>();
  type Change = { kind: "upsert"; agent: PaseoAgent } | { kind: "remove"; agentId: string };
  let queued: Change[] | undefined;
  const fail = () => {
    generation++;
    ready = false;
    queued = undefined;
    notifier.clearPermissions();
    if (!lifetime.signal.aborted)
      console.error("phone-notify: permission observation is unavailable; reload the plugin before relying on permission pushes.");
  };
  async function snapshot(first: PaseoAgentListResult) {
    const expected = ++generation;
    const subscriptionId = subscription?.subscriptionId;
    if (!subscriptionId) throw Error("Permission subscription is not current");
    const found = new Map<string, PaseoAgent>();
    const changes: Change[] = [];
    queued = changes;
    const cursors = new Set<string>();
    let page = first;
    while (!lifetime.signal.aborted && generation === expected && subscription?.subscriptionId === subscriptionId) {
      for (const { agent } of page.entries) {
        if (found.has(agent.id)) throw Error("Agent directory changed during pagination");
        found.set(agent.id, agent);
      }
      if (!page.pageInfo.hasMore) {
        if (page.pageInfo.nextCursor !== null) throw Error("Unexpected agent directory cursor");
        for (const change of changes) {
          if (change.kind === "upsert") found.set(change.agent.id, change.agent);
          else found.delete(change.agentId);
        }
        queued = undefined;
        ready = true;
        currentObservation = () => ready && !lifetime.signal.aborted && generation === expected
          && subscription?.subscriptionId === subscriptionId;
        for (const id of known) if (!found.has(id)) notifier.removeAgent(id);
        known = new Set(found.keys());
        for (const agent of found.values()) notifier.observeAgent(agent, currentObservation);
        return;
      }
      const cursor = page.pageInfo.nextCursor;
      if (!cursor || cursors.has(cursor)) throw Error("Agent directory cursor did not advance");
      cursors.add(cursor);
      page = await paseo.agents.list({ includeBackground: true, sort: [{ key: "created_at", direction: "asc" }],
        page: { limit: 100, cursor }, signal: lifetime.signal });
    }
  }
  void paseo.agents.list({ includeBackground: true, sort: [{ key: "created_at", direction: "asc" }],
    page: { limit: 100 }, subscribe: {}, signal: lifetime.signal }).then(result => {
    subscription = result.subscription;
    if (lifetime.signal.aborted) { void subscription.release().catch(() => {}); return; }
    unsubscribe = subscription.subscribe({
      snapshot: first => {
        ready = false;
        notifier.clearPermissions();
        const expected = generation + 1;
        void snapshot(first).catch(() => { if (generation === expected) fail(); });
      },
      update: message => {
        if (lifetime.signal.aborted || message.type !== "agent_update") return;
        const change = message.payload;
        if (change.kind !== "upsert" && change.kind !== "remove") return;
        if (queued) queued.push(change);
        else if (!currentObservation()) return;
        else if (change.kind === "upsert") {
          known.add(change.agent.id);
          notifier.observeAgent(change.agent, currentObservation);
        } else {
          known.delete(change.agentId);
          notifier.removeAgent(change.agentId);
        }
      },
      error: fail,
    });
  }).catch(fail);
  return () => {
    lifetime.abort();
    generation++;
    notifier.clearPermissions();
    unsubscribe?.();
    void subscription?.release().catch(() => {});
  };
}
