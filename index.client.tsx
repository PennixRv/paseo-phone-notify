import type { PluginClientContext } from "@getpaseo/plugin/client";
import { NotifySettings } from "./client/settings";

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "main",
    title: "Phone notify",
    icon: "Bell",
    Component: NotifySettings,
  });
  client.addCommandCenterItem({
    id: "open-settings",
    title: "Phone notify",
    icon: "Bell",
    context: "global",
    onSelect({ openSettings }) {
      openSettings("main");
    },
  });
  return () => {};
}
