# Phone notify

Paseo plugin that pushes finished turns, failures, and permission requests to phones already registered with the daemon.

The listing page is `OVERVIEW.md`. This plugin reads `push-tokens.json` on the daemon at runtime. Do not commit that file, daemon config, or push tokens.

## Choose the release source

The [public Paseo listing](https://paseo.sh/plugins/opennavo/phone-notify) is the upstream
`opennavo/phone-notify` artifact. Its reviewed commit
`316cf990ace20bd5f87b67835e67b0a163a8eba7` contains version `0.1.0`. Installing from that
listing does not install the Pennix-managed fork, even though both use the runtime ID `phone-notify`.

For a managed deployment, use Git origin `https://github.com/PennixRv/paseo-phone-notify.git`
and the full commit approved for that host. For example, the
[v0.1.3 release](https://github.com/PennixRv/paseo-phone-notify/releases/tag/v0.1.3) pins to:

```bash
paseo plugin install git:PennixRv/paseo-phone-notify --ref fa6affa9dce3d9e3cd5078bafdf3ca8980442393
```

Use this command on a fresh target only. For an existing managed deployment, use its owner’s
approved upgrade or rollback path. Check the source and resolved commit in `paseo plugin ls phone-notify`;
the runtime ID and `running` status alone do not identify the release.

## Develop and check

Development checks (Node.js 24.7 or later; uses the built-in test runner and TypeScript support):

```bash
npm install
npm run typecheck
npm test
```

Tests run the actual notify/push modules with synthetic settings, temporary subscription files,
and intercepted HTTP requests. They never read the production daemon home or send to a real device.

Only complete, valid `ready` settings permit notifications. Normal first-run defaults come from
Paseo's settings initialization; invalid, incomplete, non-ready, or unreadable settings do not
enable notifications. Reload or restore settings in Plugins > Phone notify to recover.
Disabling Phone notify also blocks the test notification on the server.

## Diagnose a missed or duplicate push

1. **Expo acceptance.** On an approved test host, verify the loaded commit, then send one
   fixed-content notification from **Settings → Plugins → Phone notify** and note the time.
   `accepted` means Expo returned a valid ticket for every subscription. HTTP success alone or an
   unreadable ticket is not acceptance. `failed` can include partial acceptance or an unknown outcome.
   Check `paseo plugin logs phone-notify` for the corresponding `test` entry and its `expoTickets`
   array. Automatic sends also log the agent and the available turn or permission request ID.
2. **Handoff to APNs or FCM.** About 15 minutes after sending, within Expo’s 24-hour retention
   window, query the accepted ticket IDs with the [Expo receipt endpoint](https://docs.expo.dev/push-notifications/sending-notifications/#push-receipts).
   Substitute the IDs from the same log entry, never push tokens:

   ```bash
   curl --silent --show-error --fail-with-body \
     --json '{"ids":["TICKET_ID_FROM_EXPO_TICKETS"]}' \
     https://exp.host/--/api/v2/push/getReceipts
   ```

   Receipt `ok` confirms provider handoff only. An absent receipt leaves handoff unknown;
   `error` gives the provider failure. For `DeviceNotRegistered`, stop testing that subscription
   until the phone reconnects and re-registers through Paseo. Paseo owns the subscriptions file;
   the plugin does not edit it. Keep ticket IDs in host diagnostics and out of shared reports.
3. **Device receipt.** On the intended phone, check the system notification list, note whether
   the app was foregrounded or backgrounded, and record the arrival time and display behavior.
   For a controlled turn or permission event, also open the notification and verify the target
   agent. Neither a ticket nor a receipt can verify these observations.

Paseo’s [native attention policy](https://github.com/getpaseo/paseo/blob/c09a3d81e772a747dd11bca43d860f3518f07c2d/packages/server/src/server/agent-attention-policy.ts)
can suppress push when an eligible client is active; Phone notify sends independently of that
presence check. To investigate duplicates, compare distinct controlled events with the agent
focused and with no eligible active client. Match the native event, plugin log, and phone
observations for the same event before changing either sender. Do not resend because a ticket,
receipt, or banner is missing.
