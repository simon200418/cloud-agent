# web/

The UI: start a run, watch it stream, follow the PR link.

Three files, no build step, no framework, no npm dependencies. The only
external code is the socket.io browser client, which is **vendored**, not
loaded from a CDN:

```
web/vendor/socket.io.esm.min.js      <- npm run copy-client
web/vendor/socket.io.esm.min.js.map
```

`copy-client` copies it out of `node_modules/socket.io/client-dist`, and
`prebuild` runs `copy-client`, so the version here always matches the
`socket.io` server dependency. Treat `web/vendor/` as generated: never edit
it, never commit a hand-modified copy. `app.js` imports it as
`/vendor/socket.io.esm.min.js`, same origin.

## Design

The design doc listed a polished UI as a non-goal. That was overridden: the
live log is the product, so it is worth looking at for an hour at a stretch.

Two rules hold it together, and both are load-bearing rather than
decorative.

**Colour is reserved for run state.** Buttons, links, borders and headings
are all greys. Because colour is scarce, a failed run is visible from across
the room. Resist adding a coloured button.

**Monospace means the machine said it** — repo names, branches, run ids,
timestamps, sandbox ids, log output. Sans means a person said it: headings,
labels, buttons, the task the user typed. The split carries information.

### The stage rail

A run is not a badge, it is a pipeline with a fixed shape:

```
queued -> starting -> cloning -> running -> pushing -> terminal
```

so the UI draws the pipeline. Five segments: stages already passed are
solid, the current stage breathes, the rest are hollow. The same device
appears small in the run list and labelled in the detail header, and it is
also the brand mark in the top left.

The four terminal statuses have no position in the pipeline, so they get an
outcome mark instead, distinguished by **shape** rather than hue:

| status      | mark                     |
|---|---|
| `succeeded` | filled square, green     |
| `failed`    | hollow square, red       |
| `timed_out` | dashed outline, red      |
| `cancelled` | dotted outline, grey     |

All nine states stay apart with colour switched off, which is the point.
The status word is always rendered next to the mark, so nothing depends on
reading the glyph.

### Other constraints worth keeping

- **No web fonts.** The server runs helmet with `default-src 'self'` and
  this directory has no network dependencies left. System stacks only.
- **No inline styles or inline scripts**, so the CSP needs no hashes or
  nonces.
- **Exactly one looping animation** in the whole interface: the active stage
  segment. It is disabled under `prefers-reduced-motion`. Liveness
  otherwise comes from the ticking elapsed time, which is information.
- **The page never scrolls.** `height: 100dvh`; the log pane is the only
  scroller, so the output stays full-bleed however long the run gets.
- **Dark by default, light under `prefers-color-scheme`.** The header toggle
  pins a choice in `localStorage["cloud-agent.theme"]`.
- Under 880px the layout is one column and `body[data-view]` swaps the run
  list for the run, with a back link. No horizontal scroll at 390px.

## Serving it

Static files from the same origin as the API, so `fetch("/api/runs")` and
the socket.io handshake need no CORS and no base URL. `createApp` already
does this, after `/health` and the `/api` routers and before the 404
handler, and it falls through to `index.html` for non-API GETs so a deep
link like `/#/runs/abc` survives a reload.

For a quick look without the API, any static server works (`npx serve web`),
but the run list and logs will be empty: everything comes from the API.

### CSP

`app.use(helmet(...))` keeps the defaults — `default-src 'self'`, so every
script must be same-origin — and widens only `connect-src` to allow the
websocket upgrade. That is why the socket.io client is vendored. Do not
re-add a CDN import; it will be blocked and the page will not work.

## API contract

Everything under `/api` is sent with `Authorization: Bearer <token>`, read
from `localStorage["cloud-agent.token"]`. This matches `requireUser` in
`src/server/app.ts`. The token field in the header is a **development
placeholder** and is labelled as such in the UI: with `createDevAuthenticator`
the token is simply the user id. Remove the whole `<details class="token">`
block when real auth lands.

| Method | Path                           | Used for |
|---|---|---|
| POST   | `/api/runs`                    | Start a run. Body `{ installationId: number, repoFullName: "owner/repo", baseBranch: string, task: string }` → `201 { run: RunRecord }` |
| GET    | `/api/runs?limit=50`           | Run list → `{ runs: RunRecord[], nextCursor: string \| null }` |
| GET    | `/api/runs/:id`                | Run detail → `{ run: RunRecord }` |
| GET    | `/api/runs/:id/logs?limit=2000`| History backfill → `{ logs: LogEvent[] }`, oldest first |
| POST   | `/api/runs/:id/cancel`         | Cancel → `{ run: RunRecord }` |
| GET    | `/api/installations`           | The accounts this user may run against → `{ installations: [{ id, githubId, accountLogin }] }` |

`RunRecord` and `LogEvent` are the shapes in `src/types.ts`, JSON-serialised
(`createdAt` and `finishedAt` arrive as ISO strings; `LogEvent.ts` stays an
epoch-millisecond number).

Errors are read as `{ error: { code, message, requestId, details? } }`, the
`ApiErrorBody` shape. `details` is rendered when it is the Zod issue array
returned by a 400. A 401 shows a banner and opens the token field.

### The account field

`GET /api/installations` backs a `<select>` of account logins, which submits
`githubId` as the numeric `installationId` that `POST /api/runs` wants. The
old free-text numeric input is still in the markup and takes over whenever
that list is unavailable or empty, so a failed request never leaves the form
unusable. An empty list says to install the GitHub App rather than showing
an empty dropdown.

### Pagination

Only the first page (`limit=50`) is requested. `nextCursor` is ignored. If
the list needs to go deeper, pass `cursor` on the next `GET /api/runs`.

## Socket contract

Served by `src/server/socket.ts`, default namespace, same origin,
`io({ auth: { token } })`.

- `socket.emit("subscribe", { runId })` — the server verifies ownership
  (`RunStore.findForUser`), joins `run:<id>` and emits `subscribed { runId }`.
- `socket.emit("unsubscribe", { runId })` — sent when the user navigates to
  another run.
- `socket.on("log", event)` — a `LogEvent`. The client ignores any event
  whose `runId` is not the one on screen.
- `socket.on("status", payload)` — on every status transition, on its own
  channel. `{ run: RunRecord }` re-renders the detail pane and the list row
  in place with no extra request; the minimal `{ runId, status }` form
  triggers a refetch.

History is **not** delivered over the socket, and must not be. The client
subscribes first and then fetches `/api/runs/:id/logs`, buffering anything
that arrives in between and deduplicating the overlap by
`ts|level|source|message`. If `subscribe` also replayed history, every
reconnect would double the oldest lines.

## Behaviour worth knowing

Everything in this section is hard-won. Changing any of it needs a reason.

- **Log volume.** The DOM is capped at 3000 line nodes. Past that, lines are
  dropped from the top in batches of 500 and a notice at the top of the pane
  says how many were dropped. The full history stays on the server.
- **Auto-scroll.** The pane follows the tail only when the viewport is
  already within 40px of the bottom, and that question is answered *before*
  anything is appended — once nodes are in, `scrollHeight` has already moved
  and the answer is unrecoverable. Scrolling up stops following; scrolling
  back down starts it again, and the `Follow tail` checkbox reflects that
  state. Nothing yanks the viewport while someone reads older output.
- **Escaping.** Every byte from the server is written with `textContent`.
  Never `innerHTML`: log lines carry raw repository contents and raw model
  output, and a run can target a repository whose contents the viewer does
  not control. That would be stored XSS with the agent as the delivery
  mechanism.
- **Reconnect.** Disconnects are shown in the header. On reconnect the
  client resubscribes and then refetches the run and its history, in that
  order, so no line is silently missed during the gap.
- **Polling.** `status` events make the list correct on their own, so the
  5-second poll is now a 15-second safety net for a dropped event.
- **Routing.** `#/runs/<id>` selects a run, so a run view is a shareable URL.

## Still outstanding

1. **Real authentication.** The bearer-token field is a development
   placeholder; see the comment on it in `index.html`.
2. **`sandbox.externalId`** is rendered in the detail meta when present. It
   is already in `RUN_SELECTION`, so nothing new is needed, but it reads
   `null` until the worker writes the sandbox row.
3. **Stage at failure.** `RunRecord` does not record which stage a failed
   run died in, so the rail cannot show it and deliberately does not guess.
   A `failedAt: RunStatus` on the record would let the rail break at the
   right segment.
