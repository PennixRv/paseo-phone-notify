# Phone notify

Paseo plugin that pushes finished turns, failures, and permission requests to phones already registered with the daemon.

The listing page is `OVERVIEW.md`. This plugin reads `push-tokens.json` on the daemon at runtime. Do not commit that file, daemon config, or push tokens.

Development typecheck:

```bash
npm install
npm run typecheck
```
