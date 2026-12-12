import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createNotifier } from "./server/notify";
import { preferences } from "./shared/preferences";
import { testPush } from "./shared/test-push";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const notifier = createNotifier(settings);

  const removeTurn = server.addHook("agent.turn.after", async (event, context) => {
    await notifier.onTurn({ ...event, paseo: context.paseo });
  });
  const removePermission = server.addHook("agent.permission.before", async (event) => {
    await notifier.onPermission(event);
  });
  const removeResolved = server.addHook("agent.permission.after", async (event) => {
    notifier.onPermissionResolved(event.agent.id, event.requestId);
  });

  server.handle(testPush, () => notifier.test());

  return () => {
    removeTurn();
    removePermission();
    removeResolved();
  };
}
