# GitForMinecraft rooms — free backend

Room codes, the hosting lock and the cloud copy of each world. Runs on the **free**
Cloudflare Workers plan (Workers + SQLite Durable Objects, no card needed).

## Deploy (once)

```bash
cd cloud
npm install
npx wrangler login     # opens your browser → click "Allow"
npx wrangler deploy    # first time it asks you to pick a workers.dev subdomain
```

It prints a URL like `https://gitforminecraft-rooms.<you>.workers.dev`.
Put it in `src/core/config.js` → `DEFAULT_CLOUD_URL`, so every copy of the app uses it.

Test locally without deploying: `npm run dev`, then run the app with
`GFM_CLOUD_URL=http://127.0.0.1:8787`.

## What it stores

| Per room | Where |
|---|---|
| code, name, latest-version pointer, hosting lock | `meta` table |
| world pieces (git objects, ≤1 MB per row) | `objects` table |
| last 3 versions (for crash recovery) | `versions` table |

## Free-plan limits it is built around

- ~10 ms CPU per request → the server never hashes or unzips anything; the app verifies every piece.
- 100k requests/day → apps get live updates over a hibernating WebSocket instead of polling;
  hosts send a tiny heartbeat instead of re-uploading.
- 100k rows written/day, 5 GB total, 1 GB per room → rooms are capped at ~900 MB and
  rooms unused for 90 days are deleted automatically.
