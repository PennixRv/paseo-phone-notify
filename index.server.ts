import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createNotifier } from "./server/notify";
import { observePermissions } from "./server/permissions";
import { BUILT_IN_OWNER_ACCOUNT_ID } from "@getpaseo/protocol/access";
import { preferences } from "./shared/preferences";
import { testPush } from "./shared/test-push";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const notifier = createNotifier(settings, server.paseo, server.host.id);

  const removeTurn = server.addHook("agent.turn.after", async (event, context) => {
    await notifier.onTurn({ ...event, paseo: context.paseo });
  });
  const removePermission = observePermissions(server.paseo, notifier);

  server.handle(testPush, (_input, context) => context.account.id === BUILT_IN_OWNER_ACCOUNT_ID && !context.account.service
    ? notifier.test() : { devices: 0, status: "skipped" as const, detail: "Only the personal Owner can send a test notification." });

  return () => {
    removeTurn();
    removePermission();
    notifier.dispose();
  };
}
