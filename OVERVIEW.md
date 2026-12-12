Phone notify sends a push notification when an agent finishes a turn, fails, or needs a permission decision. It still sends while a Paseo client is open and focused on that agent.

The plugin uses the phones already registered with the daemon. It reads unexpired push tokens from `push-tokens.json` in the daemon home and posts each notification to `https://exp.host/--/api/v2/push/send`. Expo accepts the request for forwarding through the phone's push service to the Paseo app; acceptance does not confirm device delivery. The request contains the notification title, body, the default sound, and routing fields: server id, workspace id, agent id, and a reason of `finished`, `error`, or `permission`.

The title is the agent title. The body is a preview of the assistant reply, the permission title and description, or the error message, shortened to about 220 characters. The test notification from settings sends one fixed sentence and no session content. Push tokens are used only as the delivery address. Nothing is sent to the agent provider.

Background agents are skipped. Subagents are skipped unless Include subagents is on. Canceled turns are off by default. Different pending permission requests for the same agent can each notify. Once a request is submitted to Expo, a repeat of that pending request does not resend it, even if acceptance is unconfirmed.

Disabling Phone notify prevents automatic and test notifications. Unavailable or invalid settings
also prevent sending; reload or restore defaults in the settings screen before retrying.
The test button checks whether Expo accepts a fixed-content request. The host logs accepted ticket IDs for troubleshooting, without sending another notification. Expo receipts can confirm handoff to APNs or FCM; check the phone itself to confirm arrival. Requests time out after 10 seconds. An error or timeout does not prove that no subscription was accepted.

Paseo applies its own attention rules to native notifications. When both senders qualify, they may notify for the same event. Terminal completion and terminal input are not covered.

Requires Paseo 0.16.1 or later. The phone app must be connected to the host so a push subscription exists. Open Settings, then Plugins, then Phone notify. Command Center can open the same screen.
