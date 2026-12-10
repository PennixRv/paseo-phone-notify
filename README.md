# Phone notify

Paseo plugin that pushes finished turns, failures, and permission requests to phones already registered with the daemon.

The listing page is `OVERVIEW.md`. This plugin reads `push-tokens.json` on the daemon at runtime. Do not commit that file, daemon config, or push tokens.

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

Push results distinguish `accepted` (Expo returned an acceptance ticket for every subscription),
`skipped` (disabled), `no-device`, and `failed`. A request times out after 10 seconds.
HTTP success alone, unreadable receipts, or incomplete tickets never count as acceptance.
`failed` can include partial acceptance or an unconfirmed outcome; it does not prove that no phone
received a notification. Device arrival is not established by the test button or automated tests.
