Phone notify sends a push notification when an agent finishes a turn, fails, or needs a permission decision. It still sends while a Paseo client is open and focused on that agent.

The plugin uses the phones already registered with the daemon. It reads unexpired push tokens from `push-tokens.json` in the daemon home and posts each notification to `https://exp.host/--/api/v2/push/send`. Expo then delivers it through the phone's push service to the Paseo app. The request contains the notification title, body, the default sound, and routing fields: server id, workspace id, agent id, and a reason of `finished`, `error`, or `permission`.

The title is the agent title. The body is a preview of the assistant reply, the permission title and description, or the error message, shortened to about 220 characters. The test notification from settings sends one fixed sentence and no session content. Push tokens are used only as the delivery address. Nothing is sent to the agent provider.

Background agents are skipped. Subagents are skipped unless Include subagents is on. Canceled turns are off by default. Another permission request for the same agent waits until the pending one is resolved.

When no client is connected, Paseo also sends its own notification, so the phone can show two banners. Terminal completion and terminal input are not covered.

Requires Paseo 0.16.1 or later. The phone app must be connected to the host so a push subscription exists. Open Settings, then Plugins, then Phone notify. Command Center can open the same screen.
