AGENTS.override.md

# Session start — don't rediscover the project

1. Read `CHECKPOINT.md` once; it holds current state. Read `AGENTS.override.md` when editing or when a rule is unclear; read-only search can use the map below. Don't re-read unchanged files.
2. Search first: `node PROJECTS/Graph/search.js "query"`; fallback `grep` only on a known path, never `DATA/`, `.git/`, `node_modules/`, `*.db*`. Read only needed ranges; don't read siblings "just in case".
3. Follow `DOCS/agents/` topic files only when relevant. Finish with `npm run check` once after edits. Never start `server.js` from an agent session.

# OpenKarandash map

- Node.js CommonJS; `server.js` is a thin dispatcher; feature servers are `PROJECTS/<Feature>/*-server.js` `createRoutes(deps)`; shared routes `SYSTEM/core/agent-routes.js`, `SYSTEM/core/sessions-routes.js`.
- UI: `SYSTEM/index.html`, `SYSTEM/app.js`, `SYSTEM/topbar.eta`; feature UI in `PROJECTS/<Feature>/`.
- `npm run check` = `node SYSTEM/checks.js`; `npm test` = focused `node --test`; `npm run ui` = live check on a server started by the user.
