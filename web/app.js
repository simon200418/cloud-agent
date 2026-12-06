// cloud-agent web UI.
//
// No build step, no framework, no npm dependencies. The only external code is
// the socket.io browser client, vendored into web/vendor by `npm run
// copy-client` and imported from this origin: the server runs helmet with
// default-src 'self', which blocks a CDN import outright. See README.md for
// the API and socket contracts this file assumes.

import { io } from "/vendor/socket.io.esm.min.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Hard cap on log <div>s in the DOM. A long run emits far more than this. */
const MAX_LOG_NODES = 3000;
/** Remove in batches: one node per append is a reflow per line. */
const DROP_BATCH = 500;
/** Matches logsQuerySchema's max in src/server/routes/runs.ts. */
const HISTORY_LIMIT = 2000;
/** How close to the bottom still counts as "at the bottom", in px. */
const BOTTOM_SLACK = 40;
/**
 * The socket now emits a `status` event on every transition, so the list is
 * correct without polling. This is only a safety net for a dropped event.
 */
const RUNS_POLL_MS = 15000;
const ELAPSED_TICK_MS = 1000;
const TOKEN_KEY = "cloud-agent.token";
const THEME_KEY = "cloud-agent.theme";

/** The pipeline, in order. A run's live status is a position along this. */
const STAGES = ["queued", "starting", "cloning", "running", "pushing"];

const LIVE_STATUSES = new Set(STAGES);
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out"]);

/** Underscores are a wire format, not a word. */
function statusLabel(status) {
  return String(status).replace(/_/g, " ");
}

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

const el = {
  conn: $("conn"),
  connText: $("conn-text"),
  banner: $("banner"),
  themeToggle: $("theme-toggle"),
  tokenDetails: $("token-details"),
  tokenForm: $("token-form"),
  token: $("token"),
  newRun: $("new-run"),
  newRunSubmit: $("new-run-submit"),
  newRunError: $("new-run-error"),
  installation: $("installation"),
  installationId: $("installationId"),
  installationHint: $("installation-hint"),
  refreshRuns: $("refresh-runs"),
  runList: $("run-list"),
  runsEmpty: $("runs-empty"),
  detail: $("detail"),
  detailEmpty: $("detail-empty"),
  detailRepo: $("detail-repo"),
  detailMeta: $("detail-meta"),
  detailProgress: $("detail-progress"),
  detailTask: $("detail-task"),
  detailError: $("detail-error"),
  detailPr: $("detail-pr"),
  cancelRun: $("cancel-run"),
  log: $("log"),
  logCount: $("log-count"),
  logTrunc: $("log-trunc"),
  follow: $("follow"),
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  token: localStorage.getItem(TOKEN_KEY) ?? "",
  runs: [],
  runId: null,
  run: null,
  installations: [],
  socket: null,
  /** Live events that arrived while the history backfill was still in flight. */
  pending: [],
  backfilling: false,
  /** Keys of backfilled lines, so a reconnect refetch does not double-render. */
  seen: new Set(),
  rendered: 0,
  dropped: 0,
  /** Incremented on every view switch; stale async work checks it and bails. */
  epoch: 0,
};

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function authHeaders() {
  // requireUser (src/server/app.ts) expects a bearer token on every /api route.
  return state.token === "" ? {} : { Authorization: `Bearer ${state.token}` };
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { ...authHeaders(), ...(options.headers ?? {}) },
  });

  let body = null;
  try {
    body = await res.json();
  } catch {
    // A proxy error page, or an empty body. Fall through to the status text.
  }

  if (!res.ok) {
    const message = body?.error?.message ?? `${res.status} ${res.statusText}`;
    const err = new Error(message);
    err.status = res.status;
    err.code = body?.error?.code;
    err.details = body?.error?.details;
    throw err;
  }
  return body;
}

function showBanner(message) {
  // textContent: this string can carry a server-supplied message.
  el.banner.textContent = message;
  el.banner.hidden = false;
}

function clearBanner() {
  el.banner.hidden = true;
}

function handleApiError(err, where) {
  if (err.status === 401) {
    showBanner("That token was not accepted. Open Token in the header and set a valid one.");
    el.tokenDetails.open = true;
    return;
  }
  showBanner(`${where}: ${err.message}`);
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function relativeTime(iso) {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const secs = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.round(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)}h ago`;
  return new Date(then).toLocaleDateString();
}

function clockTime(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  return d.toTimeString().slice(0, 8);
}

/** mm:ss up to an hour, then h:mm:ss. Counts while live, freezes at the end. */
function duration(fromIso, toIso) {
  const from = new Date(fromIso).getTime();
  if (Number.isNaN(from)) return "";
  const to = toIso === null || toIso === undefined ? Date.now() : new Date(toIso).getTime();
  const secs = Math.max(0, Math.round((to - from) / 1000));
  const s = String(secs % 60).padStart(2, "0");
  const m = Math.floor(secs / 60) % 60;
  const h = Math.floor(secs / 3600);
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${s}`;
  return `${m}:${s}`;
}

/** Identity for a LogEvent. LogEvent has no id, so the fields are the key. */
function eventKey(event) {
  return `${event.ts}\u0000${event.level}\u0000${event.source}\u0000${event.message}`;
}

// ---------------------------------------------------------------------------
// Status rendering
// ---------------------------------------------------------------------------

/**
 * The run status is drawn as a position in the pipeline, not as a coloured
 * chip. Five segments: everything before the current stage is solid, the
 * current stage breathes, the rest are hollow. A terminal run has no
 * position, so it gets an outcome mark whose SHAPE differs per status
 * (filled, hollow, dashed, dotted) and keeps the four apart with colour off.
 */
function buildRail(status) {
  const rail = document.createElement("span");
  rail.className = "rail";
  rail.setAttribute("aria-hidden", "true");

  const index = STAGES.indexOf(status);
  const terminal = TERMINAL_STATUSES.has(status);
  if (terminal) rail.dataset.outcome = status;

  for (let i = 0; i < STAGES.length; i += 1) {
    const seg = document.createElement("span");
    seg.className = "rail-seg";
    if (!terminal) {
      seg.dataset.state = i < index ? "done" : i === index ? "active" : "todo";
    }
    rail.append(seg);
  }
  return rail;
}

function buildMark(status) {
  const mark = document.createElement("span");
  mark.className = "mark";
  mark.dataset.status = status;
  mark.setAttribute("aria-hidden", "true");
  return mark;
}

function buildStatusWord(status) {
  const word = document.createElement("span");
  word.className = "status-word";
  word.dataset.status = status;
  word.dataset.live = LIVE_STATUSES.has(status) ? "true" : "false";
  // textContent: status is a server-supplied string like any other.
  word.textContent = statusLabel(status);
  return word;
}

/** The labelled, full-width form used in the detail header. */
function renderProgress(status) {
  el.detailProgress.replaceChildren();
  const terminal = TERMINAL_STATUSES.has(status);
  const index = STAGES.indexOf(status);

  const stages = document.createElement("ol");
  stages.className = "stages";
  stages.setAttribute("aria-hidden", "true");
  if (terminal) stages.dataset.outcome = status;

  for (let i = 0; i < STAGES.length; i += 1) {
    const li = document.createElement("li");
    li.className = "stage";
    if (!terminal) {
      li.dataset.state = i < index ? "done" : i === index ? "active" : "todo";
    }

    const bar = document.createElement("span");
    bar.className = "stage-bar";

    const name = document.createElement("span");
    name.className = "stage-name";
    name.textContent = STAGES[i];

    li.append(bar, name);
    stages.append(li);
  }

  const outcome = document.createElement("p");
  outcome.className = "outcome";
  outcome.setAttribute("role", "status");
  // Kept in the accessibility tree either way; hidden from sight on wide
  // screens, where the labelled stage below the rail already says it.
  outcome.dataset.live = terminal ? "false" : "true";
  if (terminal) outcome.append(buildMark(status));
  outcome.append(buildStatusWord(status));

  el.detailProgress.append(stages, outcome);
}

// ---------------------------------------------------------------------------
// Installations
// ---------------------------------------------------------------------------

/**
 * GET /api/installations lists what this user may launch a run against, so
 * the account is a choice rather than a numeric id to look up by hand. The
 * free-text field stays in the markup and takes over whenever the list is
 * unavailable, so the form never becomes unusable.
 */
async function loadInstallations() {
  if (state.token === "") return;
  try {
    const body = await api("/api/installations");
    state.installations = body.installations ?? [];
  } catch {
    // Not fatal: fall back to the numeric field.
    state.installations = [];
  }
  renderInstallations();
}

function renderInstallations() {
  const list = state.installations;

  if (list.length === 0) {
    el.installation.hidden = true;
    el.installation.disabled = true;
    el.installationId.hidden = false;
    el.installationId.disabled = false;
    el.installationId.required = true;
    el.installationHint.hidden = false;
    el.installationHint.textContent =
      state.token === ""
        ? "Set a token to load the accounts you can run against."
        : "No accounts connected. Install the GitHub App on an account, then refresh.";
    return;
  }

  el.installationHint.hidden = true;
  el.installationId.hidden = true;
  el.installationId.disabled = true;
  el.installationId.required = false;
  el.installation.hidden = false;
  el.installation.disabled = false;

  const previous = el.installation.value;
  el.installation.replaceChildren();
  for (const item of list) {
    const option = document.createElement("option");
    option.value = String(item.githubId);
    // textContent: accountLogin is a GitHub-supplied string.
    option.textContent = item.accountLogin;
    el.installation.append(option);
  }
  if (list.some((item) => String(item.githubId) === previous)) {
    el.installation.value = previous;
  }
}

/** The numeric installationId that POST /api/runs expects. */
function selectedInstallationId() {
  const raw = el.installation.hidden ? el.installationId.value : el.installation.value;
  return Number(raw);
}

// ---------------------------------------------------------------------------
// Runs list
// ---------------------------------------------------------------------------

async function loadRuns() {
  if (state.token === "") return;
  try {
    const body = await api("/api/runs?limit=50");
    state.runs = body.runs ?? [];
    clearBanner();
    renderRuns();
  } catch (err) {
    handleApiError(err, "Loading runs");
  }
}

function renderRuns() {
  el.runList.replaceChildren();
  el.runsEmpty.hidden = state.runs.length > 0;

  for (const run of state.runs) {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "run-item";
    button.dataset.live = LIVE_STATUSES.has(run.status) ? "true" : "false";
    button.setAttribute("aria-current", run.id === state.runId ? "true" : "false");
    button.addEventListener("click", () => {
      location.hash = `#/runs/${run.id}`;
    });

    const row = document.createElement("div");
    row.className = "run-row";

    const repo = document.createElement("span");
    repo.className = "run-repo";
    // textContent: repoFullName comes from the server, not from us.
    repo.textContent = run.request.repoFullName;

    const when = document.createElement("span");
    when.className = "run-when";
    when.textContent = relativeTime(run.createdAt);

    row.append(repo, when);

    const sub = document.createElement("div");
    sub.className = "run-sub";
    sub.append(
      TERMINAL_STATUSES.has(run.status) ? buildMark(run.status) : buildRail(run.status),
      buildStatusWord(run.status),
    );

    if (run.pullRequestUrl) {
      const a = document.createElement("a");
      a.href = run.pullRequestUrl;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
      a.className = "run-task";
      a.textContent = "pull request";
      a.addEventListener("click", (e) => e.stopPropagation());
      sub.append(a);
    } else {
      const task = document.createElement("span");
      task.className = "run-task";
      // textContent: the task is user-supplied text echoed by the server.
      task.textContent = run.request.task;
      sub.append(task);
    }

    button.append(row, sub);
    li.append(button);
    el.runList.append(li);
  }
}

// ---------------------------------------------------------------------------
// Log pane
// ---------------------------------------------------------------------------

function atBottom() {
  const gap = el.log.scrollHeight - el.log.scrollTop - el.log.clientHeight;
  return gap <= BOTTOM_SLACK;
}

function updateLogMeta() {
  el.logCount.textContent = `${state.rendered} line${state.rendered === 1 ? "" : "s"}`;
  if (state.dropped > 0) {
    el.logTrunc.hidden = false;
    el.logTrunc.textContent = `${state.dropped} earlier line${
      state.dropped === 1 ? "" : "s"
    } dropped from view (cap ${MAX_LOG_NODES})`;
  } else {
    el.logTrunc.hidden = true;
  }
}

function trimLog() {
  if (state.rendered <= MAX_LOG_NODES) return;
  let removed = 0;
  while (removed < DROP_BATCH && el.log.firstChild) {
    const first = el.log.firstChild;
    if (first.classList?.contains("log-notice")) {
      // The notice is not a log line; skip past it by removing it and
      // re-adding below once the batch is done.
      el.log.removeChild(first);
      continue;
    }
    el.log.removeChild(first);
    removed += 1;
  }
  state.rendered -= removed;
  state.dropped += removed;

  const notice = document.createElement("div");
  notice.className = "log-notice";
  notice.textContent = `… ${state.dropped} earlier lines dropped from view. Full history is on the server.`;
  el.log.prepend(notice);
}

function buildLine(event) {
  const line = document.createElement("div");
  line.className = "log-line";
  line.dataset.level = event.level;

  const ts = document.createElement("span");
  ts.className = "ts";
  ts.textContent = clockTime(event.ts);

  const src = document.createElement("span");
  src.className = "src";
  // textContent, NEVER innerHTML. Log lines carry arbitrary repository
  // contents and raw model output: file bodies, diffs, stack traces, anything
  // the agent printed. Any of that can contain markup, and a run can be
  // started against a repository whose contents the viewer does not control.
  // Assigning it as HTML would be stored XSS with the agent as the delivery
  // mechanism. textContent makes the bytes inert, always.
  src.textContent = event.source;
  src.title = event.source;

  const msg = document.createElement("span");
  msg.className = "msg";
  msg.textContent = event.message; // same rule as above.

  line.append(ts, src, msg);
  return line;
}

function appendEvents(events) {
  if (events.length === 0) return;

  // Decide BEFORE mutating: once nodes are appended, scrollHeight has already
  // moved and the "was the user at the bottom" question can no longer be
  // answered. Scrolling someone back down while they read older output is the
  // classic bug here, so the default is to leave the viewport alone.
  const stick = el.follow.checked && atBottom();

  const frag = document.createDocumentFragment();
  for (const event of events) frag.append(buildLine(event));
  el.log.append(frag);
  state.rendered += events.length;

  trimLog();
  updateLogMeta();

  if (stick) el.log.scrollTop = el.log.scrollHeight;
}

function resetLog() {
  el.log.replaceChildren();
  state.rendered = 0;
  state.dropped = 0;
  state.seen.clear();
  state.pending = [];
  updateLogMeta();
}

/**
 * A live event may duplicate one we just backfilled over REST, because the
 * socket subscription and the history fetch overlap by design (we subscribe
 * first so nothing is missed). Drop the first match for a key and forget it,
 * so a genuinely repeated identical line later still renders.
 */
function dedupe(events) {
  const out = [];
  for (const event of events) {
    const key = eventKey(event);
    if (state.seen.has(key)) {
      state.seen.delete(key);
      continue;
    }
    out.push(event);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Run detail
// ---------------------------------------------------------------------------

function metaPair(term, value) {
  const wrap = document.createElement("div");
  const dt = document.createElement("dt");
  dt.textContent = term;
  const dd = document.createElement("dd");
  // textContent: every value here is server-supplied.
  dd.textContent = value;
  dd.title = value;
  wrap.append(dt, dd);
  return wrap;
}

function renderElapsed() {
  const run = state.run;
  if (run === null) return;
  const dd = el.detailMeta.querySelector('[data-field="elapsed"]');
  if (dd === null) return;
  dd.textContent = duration(run.createdAt, run.finishedAt ?? null);
}

function renderDetail(run) {
  state.run = run;
  el.detail.hidden = false;
  el.detailEmpty.hidden = true;

  el.detailRepo.textContent = run.request.repoFullName;

  el.detailMeta.replaceChildren();
  el.detailMeta.append(metaPair("base", run.request.baseBranch));
  if (run.branch) el.detailMeta.append(metaPair("head", run.branch));

  const elapsed = metaPair("elapsed", duration(run.createdAt, run.finishedAt ?? null));
  elapsed.querySelector("dd").dataset.field = "elapsed";
  el.detailMeta.append(elapsed);

  el.detailMeta.append(metaPair("started", new Date(run.createdAt).toLocaleString()));
  if (run.sandboxId) el.detailMeta.append(metaPair("sandbox", run.sandboxId));

  renderProgress(run.status);
  el.detailTask.textContent = run.request.task;

  if (run.error) {
    el.detailError.hidden = false;
    el.detailError.textContent = run.error;
  } else {
    el.detailError.hidden = true;
  }

  if (run.pullRequestUrl) {
    el.detailPr.hidden = false;
    el.detailPr.href = run.pullRequestUrl;
  } else {
    el.detailPr.hidden = true;
  }

  const cancellable = !TERMINAL_STATUSES.has(run.status);
  el.cancelRun.hidden = !cancellable;
  el.cancelRun.disabled = !cancellable;
}

function clearDetail() {
  state.run = null;
  el.detail.hidden = true;
  el.detailEmpty.hidden = false;
  resetLog();
}

/** Fetch the run and its history. Called on open and on every reconnect. */
async function backfill(runId) {
  const epoch = state.epoch;
  state.backfilling = true;
  try {
    const [runBody, logBody] = await Promise.all([
      api(`/api/runs/${encodeURIComponent(runId)}`),
      api(`/api/runs/${encodeURIComponent(runId)}/logs?limit=${HISTORY_LIMIT}`),
    ]);
    if (epoch !== state.epoch) return; // the user moved on.

    renderDetail(runBody.run);

    const history = logBody.logs ?? [];
    resetLog();
    for (const event of history) state.seen.add(eventKey(event));
    appendEvents(history);
    // Nothing arrived before the history snapshot was taken is guaranteed;
    // flush whatever the socket delivered meanwhile, minus the overlap.
    appendEvents(dedupe(state.pending));
    state.pending = [];
    clearBanner();
  } catch (err) {
    if (epoch === state.epoch) handleApiError(err, "Loading run");
  } finally {
    if (epoch === state.epoch) state.backfilling = false;
  }
}

// ---------------------------------------------------------------------------
// Socket
// ---------------------------------------------------------------------------

function setConn(stateName, text) {
  el.conn.dataset.state = stateName;
  el.connText.textContent = text;
}

function subscribe(runId) {
  if (!state.socket?.connected) return;
  state.socket.emit("subscribe", { runId });
}

function connectSocket() {
  if (state.socket) {
    state.socket.removeAllListeners();
    state.socket.disconnect();
    state.socket = null;
  }
  if (state.token === "") {
    setConn("disconnected", "no token");
    return;
  }

  setConn("connecting", "connecting…");
  const socket = io({ auth: { token: state.token } });
  state.socket = socket;

  socket.on("connect", () => {
    setConn("connected", "connected");
    if (state.runId !== null) {
      // Subscribe first, then refetch: ordered this way, any event emitted
      // during the fetch lands in state.pending rather than being lost.
      subscribe(state.runId);
      void backfill(state.runId);
    }
  });

  socket.on("disconnect", (reason) => {
    setConn("disconnected", `disconnected (${reason})`);
  });

  socket.io.on("reconnect_attempt", (n) => {
    setConn("connecting", `reconnecting (attempt ${n})…`);
  });

  socket.on("connect_error", (err) => {
    setConn("disconnected", `connect error: ${err.message}`);
  });

  socket.on("log", (event) => {
    if (!event || event.runId !== state.runId) return;
    if (state.backfilling) {
      state.pending.push(event);
      return;
    }
    appendEvents(dedupe([event]));
  });

  socket.on("status", (payload) => {
    if (!payload) return;
    if (payload.run) {
      // A full RunRecord: refresh the detail pane and the list row in place.
      if (payload.run.id === state.runId) renderDetail(payload.run);
      const i = state.runs.findIndex((r) => r.id === payload.run.id);
      if (i >= 0) {
        state.runs[i] = payload.run;
        renderRuns();
      } else {
        void loadRuns();
      }
      return;
    }
    // Minimal form: { runId, status }.
    void loadRuns();
    if (payload.runId === state.runId) void backfill(state.runId);
  });
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

function currentRunId() {
  const match = /^#\/runs\/([^/?#]+)$/.exec(location.hash);
  return match ? decodeURIComponent(match[1]) : null;
}

function route() {
  const runId = currentRunId();
  // Drives the narrow-screen view swap: one column shows either list or run.
  document.body.dataset.view = runId === null ? "list" : "detail";
  if (runId === state.runId) return;

  state.epoch += 1;
  if (state.runId !== null && state.socket?.connected) {
    state.socket.emit("unsubscribe", { runId: state.runId });
  }
  state.runId = runId;
  renderRuns();

  if (runId === null) {
    clearDetail();
    return;
  }

  resetLog();
  subscribe(runId);
  void backfill(runId);
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

function applyTheme(theme) {
  if (theme === "dark" || theme === "light") {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

function currentTheme() {
  const stored = document.documentElement.dataset.theme;
  if (stored === "dark" || stored === "light") return stored;
  return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

el.themeToggle.addEventListener("click", () => {
  const next = currentTheme() === "dark" ? "light" : "dark";
  applyTheme(next);
  localStorage.setItem(THEME_KEY, next);
});

el.tokenForm.addEventListener("submit", (e) => {
  e.preventDefault();
  state.token = el.token.value.trim();
  localStorage.setItem(TOKEN_KEY, state.token);
  el.tokenDetails.open = false;
  clearBanner();
  connectSocket();
  void loadInstallations();
  void loadRuns();
  if (state.runId !== null) void backfill(state.runId);
});

el.newRun.addEventListener("submit", async (e) => {
  e.preventDefault();
  el.newRunError.hidden = true;
  el.newRunSubmit.disabled = true;

  const body = {
    installationId: selectedInstallationId(),
    repoFullName: el.newRun.repoFullName.value.trim(),
    baseBranch: el.newRun.baseBranch.value.trim(),
    task: el.newRun.task.value,
  };

  try {
    const created = await api("/api/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    el.newRun.task.value = "";
    await loadRuns();
    location.hash = `#/runs/${created.run.id}`;
  } catch (err) {
    el.newRunError.hidden = false;
    const detail = Array.isArray(err.details)
      ? err.details.map((i) => `${i.path?.join(".") ?? ""}: ${i.message}`).join("\n")
      : "";
    // textContent: this is a server message echoed back verbatim.
    el.newRunError.textContent = detail === "" ? err.message : `${err.message}\n${detail}`;
  } finally {
    el.newRunSubmit.disabled = false;
  }
});

el.cancelRun.addEventListener("click", async () => {
  if (state.runId === null) return;
  el.cancelRun.disabled = true;
  try {
    const body = await api(`/api/runs/${encodeURIComponent(state.runId)}/cancel`, {
      method: "POST",
    });
    renderDetail(body.run);
    await loadRuns();
  } catch (err) {
    handleApiError(err, "Cancelling run");
    el.cancelRun.disabled = false;
  }
});

el.refreshRuns.addEventListener("click", () => {
  void loadRuns();
  void loadInstallations();
});

window.addEventListener("hashchange", route);

el.follow.addEventListener("change", () => {
  if (el.follow.checked) el.log.scrollTop = el.log.scrollHeight;
});

// Scrolling away from the bottom turns following off; scrolling back turns it
// on again. The checkbox shows which mode the pane is in rather than hiding it.
el.log.addEventListener("scroll", () => {
  el.follow.checked = atBottom();
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

applyTheme(localStorage.getItem(THEME_KEY));
el.token.value = state.token;
// No token stored: open the field rather than leaving the page inert.
if (state.token === "") el.tokenDetails.open = true;
renderInstallations();
updateLogMeta();
connectSocket();
void loadInstallations();
void loadRuns();
route();
setInterval(() => void loadRuns(), RUNS_POLL_MS);
// The ticking elapsed time is what makes a live run feel live; the rest of
// the interface holds still.
setInterval(renderElapsed, ELAPSED_TICK_MS);
