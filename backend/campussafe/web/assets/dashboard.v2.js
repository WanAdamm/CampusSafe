const MYT = "Asia/Kuala_Lumpur";
const SESSION_KEY = "campussafe.session.v1";
const CHIME_KEY = "campussafe.chime.v1";

const ZONE_ORDER = ["zone_a", "zone_b", "zone_c"];
const ZONES = {
  zone_a: { label: "Zone A", nodeText: "Anchor 1 · Pi 5", nodeId: "anchor_1", short: "A" },
  zone_b: { label: "Zone B", nodeText: "Anchor 2 · Pi 4", nodeId: "anchor_2", short: "B" },
  zone_c: { label: "Zone C", nodeText: "Call post 01", nodeId: "post_01", short: "C" },
};
const NODES = [
  { id: "anchor_1", name: "Anchor 1", zone: "zone_a" },
  { id: "anchor_2", name: "Anchor 2", zone: "zone_b" },
  { id: "post_01", name: "Call post 01", zone: "zone_c" },
];
const PIN_DEVICE_ORDER = ["anchor_1", "anchor_2", "post_01"];
const PIN_DEVICES = {
  anchor_1: { label: "Zone A anchor", short: "A" },
  anchor_2: { label: "Zone B anchor", short: "B" },
  post_01: { label: "Zone C call post", short: "C" },
};

const SHUTTLE_ROUTE_ORDER = ["A", "B", "C", "D", "E", "T310"];
const SHUTTLE_ROUTES = {
  A: { name: "Laluan A", summary: "Aman Damai loop", color: "#C73A22" },
  B: { name: "Laluan B", summary: "Padang Kawad loop via SOLLAT", color: "#2B62E3" },
  C: { name: "Laluan C", summary: "Padang Kawad loop via Permatang Pelajar", color: "#23803A" },
  D: { name: "Laluan D", summary: "M07, Jejantas, M01", color: "#7A4CC2" },
  E: { name: "Laluan E", summary: "M07 to main campus loop", color: "#C92D66" },
  T310: { name: "Rapid Penang T310", summary: "Campus and Queensbay Mall", color: "#475569" },
};
const SHUTTLE_LIVE_SECONDS = 60;
const SHUTTLE_HIDE_SECONDS = 300;
const SHUTTLE_FUTURE_SKEW_SECONDS = 30;

const STATE_COPY = {
  received: { pill: "pill-warning", label: "Received", hint: "Waiting for operator acknowledgement." },
  acknowledged: { pill: "pill-neutral", label: "Acknowledged", hint: "Waiting for patrol dispatch." },
  dispatched: { pill: "pill-info", label: "Dispatched", hint: "Simulated patrol dispatched — resolve when the drill ends." },
};

const INCIDENT_ACTIONS = {
  received: { action: "acknowledge", label: "Acknowledge", busy: "Acknowledging…", done: "Drill incident acknowledged." },
  acknowledged: { action: "dispatch", label: "Dispatch patrol", busy: "Dispatching…", done: "Patrol dispatch recorded for the drill." },
  dispatched: { action: "resolve", label: "Resolve drill", busy: "Resolving…", done: "Drill incident resolved." },
};

const clockFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: MYT, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const shortClockFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: MYT, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const dateTimeFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: MYT, day: "2-digit", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const fullDateFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: MYT, weekday: "short", day: "2-digit", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

class SignInError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "SignInError";
    this.kind = kind;
  }
}

const state = {
  config: null,
  session: null,
  active: false,
  snapshot: null,
  seenIncidentIds: null,
  lastSyncMs: 0,
  lastHttpOkMs: 0,
  live: false,
  socket: null,
  wsGen: 0,
  reconnectAttempts: 0,
  reconnectTimer: null,
  fetching: false,
  loggingIn: false,
  chime: false,
  audioCtx: null,
  layers: { incidents: true, bleActivity: true, shuttles: true },
  trendZone: "zone_a",
  pendingIncidents: new Set(),
  map: null,
  mapData: null,
  mapLoading: true,
  shuttleRoutes: null,
  mapZoom: 1,
  pinMode: false,
  pinDevice: "anchor_1",
  pinPreview: null,
  pinSaving: false,
  pinMessage: "",
  lastEmail: "",
  refreshPromise: null,
  toastTimer: null,
  trendRaf: 0,
  bindingsReady: false,
  timersStarted: false,
};

const $ = (id) => document.getElementById(id);

function parseIso(value) {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function fmtClock(value, short = false) {
  const date = value instanceof Date ? value : parseIso(value);
  if (!date) return "—";
  return (short ? shortClockFmt : clockFmt).format(date);
}

function fmtDateTime(value) {
  const date = value instanceof Date ? value : parseIso(value);
  return date ? dateTimeFmt.format(date) : "—";
}

function fmtFullDate(value) {
  const date = value instanceof Date ? value : parseIso(value);
  return date ? fullDateFmt.format(date) : "—";
}

function trimNumber(value, digits = 1) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return String(parseFloat(value.toFixed(digits)));
}

function fmtCount(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return String(value);
}

function fmtIndex(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toFixed(1);
}

function hasBaseline(zone) {
  return Boolean(zone && zone.baseline && zone.baseline.ble > 0);
}

function zoneStatus(zone) {
  const status = zone && zone.status ? zone.status : "unknown";
  if (status === "ready") {
    return { key: "ready", label: "BLE ready", pill: "pill-positive", hint: "BLE is reporting against three comparable prior days." };
  }
  if (status === "partial") {
    return { key: "partial", label: "BLE reporting", pill: "pill-warning", hint: "This snapshot was calculated before BLE-only scoring was enabled." };
  }
  if (status === "insufficient_data") {
    if (zone.latest && (!zone.latest.ble_healthy || zone.latest.ble_count === null)) {
      return { key: "insufficient_data", label: "BLE gap", pill: "pill-warning", hint: "No healthy BLE observation for the latest window." };
    }
    if (!hasBaseline(zone)) {
      return { key: "insufficient_data", label: "Learning baseline", pill: "pill-warning", hint: "Needs at least 30 healthy BLE windows in this MYT hour on three prior days within seven days." };
    }
    return { key: "insufficient_data", label: "BLE gap", pill: "pill-warning", hint: "The latest window is missing a healthy BLE reading." };
  }
  return { key: "unknown", label: "No data", pill: "pill-neutral", hint: "No fresh 60-second window from this zone in the last 3 minutes." };
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = String(value);
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

const SVG_NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "text") node.textContent = String(value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function showToast(message, kind = "ok") {
  const toast = $("toast");
  if (!toast) return;
  toast.textContent = message;
  toast.dataset.kind = kind;
  toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { toast.hidden = true; }, kind === "error" ? 6000 : 4000);
}

function hideToast() {
  const toast = $("toast");
  if (toast) toast.hidden = true;
  clearTimeout(state.toastTimer);
}

/* ---------- Session ---------- */

function normalizeSession(data, fallbackEmail, previousRefresh = "") {
  const expires = Number(data && data.expires_at);
  const expiresIn = Number(data && data.expires_in);
  return {
    access_token: String((data && data.access_token) || ""),
    refresh_token: String((data && data.refresh_token) || previousRefresh || ""),
    expires_at: Number.isFinite(expires) && expires > 0
      ? expires
      : Math.floor(Date.now() / 1000) + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600),
    email: String((data && data.user && data.user.email) || fallbackEmail || ""),
  };
}

function readSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.access_token !== "string" || !parsed.access_token) return null;
    return {
      access_token: parsed.access_token,
      refresh_token: typeof parsed.refresh_token === "string" ? parsed.refresh_token : "",
      expires_at: Number.isFinite(Number(parsed.expires_at)) ? Number(parsed.expires_at) : 0,
      email: typeof parsed.email === "string" ? parsed.email : "",
    };
  } catch {
    return null;
  }
}

function writeSession(session) {
  try {
    if (session) sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* Session storage can be unavailable in hardened browsers; keep it in memory. */
  }
}

function clearSession() {
  state.lastEmail = (state.session && state.session.email) || state.lastEmail || "";
  state.session = null;
  writeSession(null);
}

async function fetchWithTimeout(url, options = {}, ms = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function signIn(email, password) {
  if (!state.config || !state.config.supabase_url || !state.config.supabase_publishable_key) {
    throw new SignInError("config", "Supabase sign-in is not configured on this Pi.");
  }
  let response;
  try {
    response = await fetchWithTimeout(
      `${state.config.supabase_url}/auth/v1/token?grant_type=password`,
      {
        method: "POST",
        headers: { apikey: state.config.supabase_publishable_key, "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      },
      12000,
    );
  } catch {
    throw new SignInError("network", "Cannot reach Supabase sign-in. Check the Pi's internet connection and try again.");
  }
  if (!response.ok) {
    if (response.status === 400 || response.status === 401) {
      throw new SignInError("invalid", "Email or password is not correct.");
    }
    if (response.status === 429) {
      throw new SignInError("rate", "Too many sign-in attempts. Wait a moment and try again.");
    }
    throw new SignInError("server", `Supabase sign-in is not available right now (HTTP ${response.status}).`);
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new SignInError("server", "Unexpected response from Supabase sign-in.");
  }
  if (!data || typeof data.access_token !== "string" || !data.access_token) {
    throw new SignInError("server", "Supabase did not return an operator token.");
  }
  state.session = normalizeSession(data, email);
  writeSession(state.session);
  return state.session;
}

function refreshSession() {
  if (!state.session || !state.session.refresh_token) return Promise.resolve("invalid");
  if (!state.config || !state.config.supabase_url || !state.config.supabase_publishable_key) {
    return Promise.resolve("offline");
  }
  if (state.refreshPromise) return state.refreshPromise;
  const current = state.session;
  state.refreshPromise = (async () => {
    let response;
    try {
      response = await fetchWithTimeout(
        `${state.config.supabase_url}/auth/v1/token?grant_type=refresh_token`,
        {
          method: "POST",
          headers: { apikey: state.config.supabase_publishable_key, "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: current.refresh_token }),
        },
        10000,
      );
    } catch {
      return "offline";
    }
    if (response.status === 400 || response.status === 401) return "invalid";
    if (!response.ok) return "offline";
    let data;
    try {
      data = await response.json();
    } catch {
      return "invalid";
    }
    if (!data || typeof data.access_token !== "string" || !data.access_token) return "invalid";
    if (state.session !== current) return "invalid";
    state.session = normalizeSession(data, current.email, current.refresh_token);
    writeSession(state.session);
    return "ok";
  })().finally(() => { state.refreshPromise = null; });
  return state.refreshPromise;
}

async function ensureFreshToken() {
  const session = state.session;
  if (!session) return "invalid";
  if (session.expires_at && session.expires_at * 1000 - Date.now() > 60000) return "ok";
  return refreshSession();
}

async function authedFetch(path, options = {}, timeoutMs = 8000) {
  if (!state.session) throw new ApiError(401, "Not signed in");
  const pre = await ensureFreshToken();
  if (pre === "invalid") throw new ApiError(401, "Session expired");

  const attempt = async () => {
    const token = state.session && state.session.access_token;
    if (!token) throw new ApiError(401, "Not signed in");
    let response;
    try {
      response = await fetchWithTimeout(path, {
        ...options,
        headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` },
      }, timeoutMs);
    } catch {
      throw new ApiError(0, "Cannot reach the Pi gateway");
    }
    return response;
  };

  let response = await attempt();
  if (response.status === 401) {
    const refreshed = await refreshSession();
    if (refreshed === "invalid") throw new ApiError(401, "Session expired");
    if (refreshed === "offline") throw new ApiError(0, "Cannot reach Supabase to renew the session");
    response = await attempt();
  }
  if (!response.ok) {
    let message = "";
    try {
      const body = await response.json();
      if (body && body.detail) message = typeof body.detail === "string" ? body.detail : "Request rejected";
    } catch {
      /* No JSON body. */
    }
    throw new ApiError(response.status, message || `Request failed (HTTP ${response.status})`);
  }
  try {
    return await response.json();
  } catch {
    throw new ApiError(response.status, "Invalid response from the Pi gateway");
  }
}

/* ---------- Views & auth screens ---------- */

function showView(name) {
  const views = { boot: $("boot-view"), login: $("login-view"), app: $("app-shell") };
  for (const [key, view] of Object.entries(views)) view.hidden = key !== name;
  // Keep the active view first in DOM order so the visible page heading is the
  // first h1 assistive tech (and layout inspectors) meet.
  const active = views[name];
  if (active && active.parentElement && active.parentElement.firstElementChild !== active) {
    active.parentElement.prepend(active);
  }
}

function bootMessage(message, showRetry) {
  $("boot-text").textContent = message;
  let button = $("boot-retry");
  if (showRetry) {
    if (!button) {
      button = el("button", { id: "boot-retry", class: "btn btn-secondary", type: "button", text: "Try again" });
      button.addEventListener("click", () => { bootMessage("Checking operator session", false); boot(); });
      $("boot-view").append(button);
    }
    button.hidden = false;
  } else if (button) {
    button.hidden = true;
  }
}

function showLogin(message = "", options = {}) {
  state.active = false;
  closeSocket();
  hideToast();
  state.pendingIncidents.clear();
  showView("login");
  setLoginBusy(false);

  const setup = $("login-setup");
  const notConfigured = !state.config || !state.config.operator_login_configured;
  setup.hidden = !notConfigured;
  $("login-submit").disabled = notConfigured;
  $("login-submit").textContent = notConfigured ? "Sign-in not configured" : "Sign in";
  $("login-submit").dataset.defaultLabel = notConfigured ? "Sign-in not configured" : "Sign in";

  const email = $("login-email");
  const password = $("login-password");
  password.value = "";
  if (!email.value && state.lastEmail) email.value = state.lastEmail;
  email.removeAttribute("aria-invalid");
  password.removeAttribute("aria-invalid");

  const error = $("login-error");
  error.hidden = !message;
  error.textContent = message || "";
  if (message) {
    error.setAttribute("tabindex", "-1");
    error.focus();
  } else if (!notConfigured) {
    email.focus();
  }
}

function setLoginBusy(busy) {
  state.loggingIn = busy;
  const submit = $("login-submit");
  const email = $("login-email");
  const password = $("login-password");
  const notConfigured = !state.config || !state.config.operator_login_configured;
  const label = notConfigured ? "Sign-in not configured" : "Sign in";
  submit.disabled = busy || notConfigured;
  submit.textContent = busy ? "Signing in…" : label;
  email.disabled = busy;
  password.disabled = busy;
  $("login-form").setAttribute("aria-busy", busy ? "true" : "false");
}

function showLoginError(message, focusField) {
  const error = $("login-error");
  error.textContent = message;
  error.hidden = false;
  if (focusField) focusField.focus();
}

async function handleLoginSubmit(event) {
  event.preventDefault();
  if (state.loggingIn) return;
  const emailInput = $("login-email");
  const passwordInput = $("login-password");
  const email = emailInput.value.trim();
  const password = passwordInput.value;
  emailInput.removeAttribute("aria-invalid");
  passwordInput.removeAttribute("aria-invalid");

  if (!email) {
    emailInput.setAttribute("aria-invalid", "true");
    showLoginError("Enter your operator email.", emailInput);
    return;
  }
  if (!emailInput.validity.valid) {
    emailInput.setAttribute("aria-invalid", "true");
    showLoginError("Enter a valid operator email address.", emailInput);
    return;
  }
  if (!password) {
    passwordInput.setAttribute("aria-invalid", "true");
    showLoginError("Enter your password.", passwordInput);
    return;
  }
  if (navigator.onLine === false) {
    showLoginError("You are offline. Operator sign-in needs a connection to Supabase.");
    return;
  }

  $("login-error").hidden = true;
  setLoginBusy(true);
  try {
    await signIn(email, password);
  } catch (error) {
    setLoginBusy(false);
    if (error instanceof SignInError) {
      if (error.kind === "invalid") {
        passwordInput.setAttribute("aria-invalid", "true");
        passwordInput.focus();
        passwordInput.select();
      }
      showLoginError(error.message, error.kind === "invalid" ? passwordInput : null);
    } else {
      showLoginError("Sign-in failed unexpectedly. Try again.");
    }
    return;
  }
  passwordInput.value = "";
  try {
    const snapshot = await authedFetch("/api/dashboard");
    enterApp(snapshot);
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) {
      clearSession();
      showLogin("This account is not an authorised drill operator.");
      return;
    }
    if (error instanceof ApiError && error.status === 401) {
      clearSession();
      showLogin("Supabase rejected the operator session. Sign in again.");
      return;
    }
    enterApp(null);
    showToast("Signed in, but the Pi gateway snapshot is not reachable yet. Retrying in the background.", "error");
  }
}

function forceSignOut(message) {
  const email = (state.session && state.session.email) || state.lastEmail || "";
  clearSession();
  state.lastEmail = email;
  stopApp();
  showLogin(message);
}

function stopApp() {
  state.active = false;
  closeSocket();
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  state.live = false;
  state.snapshot = null;
  state.seenIncidentIds = null;
  state.lastSyncMs = 0;
  state.lastHttpOkMs = 0;
  state.fetching = false;
  state.pendingIncidents.clear();
  const refresh = $("refresh-btn");
  if (refresh) {
    refresh.disabled = false;
    refresh.classList.remove("is-spinning");
  }
}

function logout() {
  const session = state.session;
  const config = state.config;
  if (session && config && config.supabase_url && config.supabase_publishable_key) {
    // Best-effort token revocation; never block local sign-out on it.
    try {
      fetchWithTimeout(`${config.supabase_url}/auth/v1/logout`, {
        method: "POST",
        headers: { apikey: config.supabase_publishable_key, Authorization: `Bearer ${session.access_token}` },
        keepalive: true,
      }, 4000).catch(() => {});
    } catch {
      /* ignore */
    }
  }
  clearSession();
  stopApp();
  showLogin();
}

function applyLoginConfigState() {
  const notConfigured = !state.config || !state.config.operator_login_configured;
  $("login-setup").hidden = !notConfigured;
  const submit = $("login-submit");
  submit.disabled = notConfigured;
  submit.textContent = notConfigured ? "Sign-in not configured" : "Sign in";
}

/* ---------- App lifecycle ---------- */

function setOperatorIdentity() {
  const email = (state.session && state.session.email) || "";
  $("operator-email").textContent = email;
  const initial = (email.trim()[0] || "?").toUpperCase();
  const railUser = $("rail-user");
  railUser.textContent = initial;
  railUser.title = email;
  $("rail-user").setAttribute("aria-label", email ? `Signed in as ${email}` : "Operator");
}

function enterApp(initialSnapshot) {
  hideToast();
  state.active = true;
  showView("app");
  setOperatorIdentity();
  if (initialSnapshot) {
    applySnapshot(initialSnapshot, { initial: true });
  } else {
    state.snapshot = null;
    state.seenIncidentIds = null;
    renderAll();
  }
  startBackgroundTasks();
  updateFreshness();
  connectSocket();
  if (!initialSnapshot) refreshSnapshot({ silent: true });
  if (window.matchMedia("(max-width: 600px)").matches && state.snapshot) {
    // Keep the primary content in view on small screens after sign-in.
    window.scrollTo({ top: 0 });
  }
}

function startBackgroundTasks() {
  if (state.timersStarted) return;
  state.timersStarted = true;
  setInterval(updateFreshness, 1000);
  setInterval(() => {
    if (!state.active || !state.session) return;
    if (document.visibilityState !== "visible") return;
    if (navigator.onLine === false) return;
    refreshSnapshot({ silent: true });
  }, 20000);
}

async function refreshSnapshot({ manual = false, silent = false } = {}) {
  if (!state.session || state.fetching) return false;
  state.fetching = true;
  const refresh = $("refresh-btn");
  if (manual && refresh) {
    refresh.disabled = true;
    refresh.classList.add("is-spinning");
  }
  try {
    const data = await authedFetch("/api/dashboard");
    state.lastHttpOkMs = Date.now();
    applySnapshot(data);
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      forceSignOut("Your operator session has ended. Sign in again.");
      return false;
    }
    if (error instanceof ApiError && error.status === 403) {
      forceSignOut("This account is not an authorised drill operator.");
      return false;
    }
    if (manual) {
      if (error instanceof ApiError && error.status === 503) {
        showToast("Operator sign-in is temporarily unavailable. Showing the last snapshot.", "error");
      } else if (error instanceof ApiError && error.status > 0) {
        showToast(`Pi gateway error (HTTP ${error.status}). Showing the last snapshot.`, "error");
      } else {
        showToast("Cannot reach the Pi gateway. Showing the last snapshot.", "error");
      }
    } else if (!silent && error instanceof ApiError && error.status > 0) {
      showToast(`Pi gateway error (HTTP ${error.status}).`, "error");
    }
    return false;
  } finally {
    state.fetching = false;
    if (refresh) {
      refresh.disabled = false;
      refresh.classList.remove("is-spinning");
    }
  }
}

async function manualRefresh() {
  if (!state.active) return;
  const ok = await refreshSnapshot({ manual: true });
  if (ok) showToast("Snapshot refreshed from the Pi gateway.");
  if (!state.socket && state.session) connectSocket();
}

function applySnapshot(data, { initial = false } = {}) {
  if (!data || typeof data !== "object" || !data.zones || !Array.isArray(data.incidents)) return;
  const ids = new Set(data.incidents.map((incident) => incident && incident.id).filter(Boolean));
  if (!initial && state.seenIncidentIds) {
    let hasNew = false;
    for (const id of ids) {
      if (!state.seenIncidentIds.has(id)) { hasNew = true; break; }
    }
    if (hasNew && state.chime) playChime();
  }
  state.seenIncidentIds = ids;
  state.snapshot = data;
  state.lastSyncMs = Date.now();
  renderAll();
  updateFreshness();
}

/* ---------- WebSocket ---------- */

function closeSocket() {
  state.wsGen += 1;
  const socket = state.socket;
  state.socket = null;
  if (socket) {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try { socket.close(); } catch { /* already closed */ }
  }
  state.live = false;
}

function scheduleReconnect(delay) {
  if (!state.active || !state.session) return;
  clearTimeout(state.reconnectTimer);
  const backoff = delay !== undefined
    ? delay
    : Math.min(1000 * (2 ** state.reconnectAttempts), 10000);
  state.reconnectAttempts = Math.min(state.reconnectAttempts + 1, 6);
  state.reconnectTimer = setTimeout(() => {
    if (!state.active || !state.session) return;
    connectSocket();
  }, backoff + Math.random() * 250);
}

function connectSocket() {
  if (!state.active || !state.session) return;
  if (navigator.onLine === false) {
    state.live = false;
    updateFreshness();
    return;
  }
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  closeSocket();
  const generation = state.wsGen;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  let socket;
  try {
    socket = new WebSocket(`${scheme}://${location.host}/ws/dashboard`);
  } catch {
    state.live = false;
    scheduleReconnect();
    return;
  }
  state.socket = socket;
  state.live = false;

  socket.onopen = async () => {
    if (generation !== state.wsGen || !state.session) return;
    const fresh = await ensureFreshToken();
    if (generation !== state.wsGen || socket.readyState !== WebSocket.OPEN) return;
    if (fresh === "invalid") {
      forceSignOut("Your operator session has ended. Sign in again.");
      return;
    }
    try {
      socket.send(JSON.stringify({ type: "auth", access_token: state.session.access_token }));
    } catch {
      /* onclose will schedule a retry */
    }
  };

  socket.onmessage = (event) => {
    if (generation !== state.wsGen) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message && message.type === "dashboard" && message.data) {
      state.reconnectAttempts = 0;
      state.live = true;
      state.lastSyncMs = Date.now();
      applySnapshot(message.data);
      updateFreshness();
    }
  };

  socket.onclose = (event) => {
    if (generation !== state.wsGen) return;
    state.socket = null;
    state.live = false;
    updateFreshness();
    if (!state.active || !state.session) return;
    if (event && event.code === 1008) {
      // Server closes after 5 minutes or when a token is rejected: renew, then reconnect.
      refreshSession().then((result) => {
        if (generation !== state.wsGen || !state.active || !state.session) return;
        if (result === "invalid") forceSignOut("Your operator session has ended. Sign in again.");
        else scheduleReconnect(800);
      });
    } else {
      scheduleReconnect();
    }
  };

  socket.onerror = () => {
    /* onclose follows and drives the reconnect. */
  };
}

/* ---------- Freshness indicator ---------- */

function updateFreshness() {
  if (!state.active) return;
  const indicator = $("connection-state");
  const text = $("freshness-text");
  if (!indicator || !text) return;
  const snapshot = state.snapshot;
  const generated = snapshot ? parseIso(snapshot.generated_at) : null;
  const stamp = generated ? fmtClock(generated) : null;

  let mode = "reconnecting";
  let label = "Connecting…";

  if (navigator.onLine === false) {
    mode = "offline";
    label = stamp ? `Offline · last update ${stamp}` : "Offline";
  } else if (!snapshot) {
    mode = "reconnecting";
    label = "Connecting…";
  } else {
    const age = Date.now() - (state.lastSyncMs || 0);
    if (state.live && age < 45000) {
      mode = "live";
      label = `Live · updated ${stamp}`;
    } else if (age < 75000) {
      mode = state.live ? "stale" : "reconnecting";
      label = state.live ? `Stale · last update ${stamp}` : `Polling · updated ${stamp}`;
    } else {
      mode = "reconnecting";
      label = `Reconnecting · last update ${stamp}`;
    }
  }
  indicator.dataset.state = mode;
  text.textContent = label;
}

/* ---------- Chime ---------- */

function readChimePreference() {
  try {
    return localStorage.getItem(CHIME_KEY) === "1";
  } catch {
    return false;
  }
}

function syncChimeButton() {
  const button = $("sound-toggle");
  if (!button) return;
  button.classList.toggle("is-on", state.chime);
  button.setAttribute("aria-pressed", state.chime ? "true" : "false");
  const label = state.chime ? "Alert chime on" : "Alert chime off";
  button.setAttribute("aria-label", label);
  button.dataset.tooltip = label;
}

function playChime() {
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) return;
  try {
    if (!state.audioCtx) state.audioCtx = new AudioCtor();
    const ctx = state.audioCtx;
    if (ctx.state === "suspended") ctx.resume();
    const start = ctx.currentTime + 0.03;
    [
      [880, 0],
      [1174.66, 0.18],
    ].forEach(([frequency, offset]) => {
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start + offset);
      gain.gain.exponentialRampToValueAtTime(0.16, start + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.26);
      oscillator.connect(gain);
      gain.connect(ctx.destination);
      oscillator.start(start + offset);
      oscillator.stop(start + offset + 0.3);
    });
  } catch {
    /* Audio is a convenience; never let it break the dashboard. */
  }
}

function toggleChime() {
  state.chime = !state.chime;
  try { localStorage.setItem(CHIME_KEY, state.chime ? "1" : "0"); } catch { /* ignore */ }
  syncChimeButton();
  if (state.chime) {
    playChime();
    showToast("New-incident chime is on. It only plays while this tab is open.");
  }
}

/* ---------- Map ---------- */

function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i];
    const [bx, by] = ring[j];
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

function onCampus(lat, lon) {
  return Boolean(state.mapData && state.mapData.polygons.some(
    (rings) => inRing([lon, lat], rings[0]) && !rings.slice(1).some((ring) => inRing([lon, lat], ring)),
  ));
}

function mapPosition([lon, lat]) {
  const [west, south, east, north] = state.mapData.bounds;
  return [20 + (lon - west) * 860 / (east - west), 25 + (north - lat) * 415 / (north - south)];
}

function mapPath(points) {
  return points.map((point, i) => {
    const [x, y] = mapPosition(point);
    return `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(" ");
}

function locationPlacement(incident) {
  const gps = incident.location_source === "gps"
    && typeof incident.latitude === "number" && Number.isFinite(incident.latitude)
    && typeof incident.longitude === "number" && Number.isFinite(incident.longitude);
  if (!gps) return { mapped: false, reason: ZONES[incident.zone_id]
    ? `${ZONES[incident.zone_id].label} only · no surveyed point`
    : "Location unknown · no GPS point" };
  if (!state.mapData) return { mapped: false, reason: state.mapLoading ? "Campus map loading" : "Campus map unavailable · see GPS in incident queue" };
  if (!onCampus(incident.latitude, incident.longitude)) {
    return { mapped: false, reason: "GPS outside mapped campus boundary" };
  }
  return { mapped: true, point: [incident.longitude, incident.latitude] };
}

function snapshotPins() {
  return state.snapshot && Array.isArray(state.snapshot.pins) ? state.snapshot.pins : [];
}

function activeCallPostIncident() {
  const incidents = state.snapshot && Array.isArray(state.snapshot.incidents)
    ? state.snapshot.incidents
    : [];
  return incidents.some((incident) => incident
    && incident.state !== "resolved"
    && (incident.source === "call_post" || incident.location_source === "fixed_post"));
}

function pinDeviceLabel(nodeId) {
  return PIN_DEVICES[nodeId]?.label || nodeId;
}

function selectedSavedPin() {
  return snapshotPins().find((pin) => pin && pin.node_id === state.pinDevice) || null;
}

function mapCoordinates(svgX, svgY) {
  if (!state.mapData || !Array.isArray(state.mapData.bounds)) return null;
  const [west, south, east, north] = state.mapData.bounds;
  const longitude = west + (svgX - 20) * (east - west) / 860;
  const latitude = north - (svgY - 25) * (north - south) / 415;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return { latitude, longitude };
}

function setPinPreviewAt(svgX, svgY) {
  const coords = mapCoordinates(svgX, svgY);
  if (!coords) {
    state.pinPreview = null;
    state.pinMessage = "Campus map is unavailable; cannot preview a device pin.";
    renderMap();
    return false;
  }
  if (!onCampus(coords.latitude, coords.longitude)) {
    state.pinPreview = null;
    state.pinMessage = "Outside the campus boundary — choose a point inside the mapped campus.";
    renderMap();
    return false;
  }
  state.pinPreview = { nodeId: state.pinDevice, ...coords };
  state.pinMessage = "";
  renderMap();
  return true;
}

function movePinPreviewBy(dx, dy) {
  const start = state.pinPreview
    ? mapPosition([state.pinPreview.longitude, state.pinPreview.latitude])
    : (() => {
        const saved = selectedSavedPin();
        return saved && Number.isFinite(saved.latitude) && Number.isFinite(saved.longitude)
          ? mapPosition([saved.longitude, saved.latitude])
          : [450, 232.5];
      })();
  setPinPreviewAt(start[0] + dx, start[1] + dy);
}

function setPinMode(active) {
  state.pinMode = active;
  state.pinPreview = null;
  state.pinMessage = "";
  $("map-wrap")?.classList.toggle("is-pinning", active);
  renderMap();
}

function updatePinPanel() {
  const toggle = $("pin-mode-toggle");
  if (!toggle) return;
  const panel = $("pin-panel");
  const select = $("pin-device-select");
  const summary = $("pin-summary");
  const status = $("pin-preview-status");
  const save = $("pin-save");
  const remove = $("pin-remove");
  const cancel = $("pin-cancel");
  const label = pinDeviceLabel(state.pinDevice);
  const saved = selectedSavedPin();
  toggle.textContent = state.pinMode ? "Done placing" : "Place device";
  toggle.setAttribute("aria-expanded", state.pinMode ? "true" : "false");
  toggle.classList.toggle("is-active", state.pinMode);
  if (panel) panel.hidden = !state.pinMode;
  if (select && PIN_DEVICES[state.pinDevice]) select.value = state.pinDevice;
  if (summary) {
    summary.textContent = `${snapshotPins().length} of ${PIN_DEVICE_ORDER.length} pins saved on Pi 5 · operator-placed, not GPS-verified`;
  }
  if (status) {
    const preview = state.pinPreview;
    if (state.pinMessage) {
      status.textContent = state.pinMessage;
    } else if (preview) {
      status.textContent = `Preview ${pinDeviceLabel(preview.nodeId)} at ${preview.latitude.toFixed(6)}, ${preview.longitude.toFixed(6)}. Click Save to store this operator-placed location on the Pi 5; it is not GPS-verified.`;
    } else if (saved) {
      status.textContent = `${label} is saved at ${saved.latitude.toFixed(6)}, ${saved.longitude.toFixed(6)} — operator-placed device location, not GPS-verified.`;
    } else {
      status.textContent = `${label} has no saved pin. Click inside the campus boundary to preview a location.`;
    }
  }
  if (save) {
    save.disabled = !state.pinPreview || state.pinSaving;
    save.textContent = state.pinSaving
      ? "Saving…"
      : saved && state.pinPreview ? "Move pin to preview" : "Save pin";
  }
  if (remove) remove.disabled = !saved || state.pinSaving;
  if (cancel) cancel.disabled = !state.pinPreview || state.pinSaving;
}

async function savePinPreview() {
  if (!state.pinPreview || state.pinSaving) return false;
  const preview = state.pinPreview;
  state.pinSaving = true;
  state.pinMessage = "";
  updatePinPanel();
  try {
    const saved = await authedFetch(`/api/pins/${encodeURIComponent(preview.nodeId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ latitude: preview.latitude, longitude: preview.longitude }),
    });
    if (state.snapshot) {
      const current = snapshotPins();
      const pins = current.map((pin) => pin && pin.node_id === saved.node_id ? saved : pin);
      if (!current.some((pin) => pin && pin.node_id === saved.node_id)) pins.push(saved);
      state.snapshot = { ...state.snapshot, pins };
    }
    state.pinPreview = null;
    showToast(`${pinDeviceLabel(saved.node_id)} pin saved on the Pi 5 as an operator-placed location.`);
    return true;
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 401) {
      forceSignOut("Your operator session has ended. Sign in again.");
      return false;
    }
    if (failure instanceof ApiError && failure.status === 403) {
      forceSignOut("This account is not an authorised drill operator.");
      return false;
    }
    state.pinMessage = failure instanceof ApiError && failure.message
      ? failure.message
      : "Cannot reach the Pi gateway to save the pin.";
    showToast(state.pinMessage, "error");
    return false;
  } finally {
    state.pinSaving = false;
    renderMap();
  }
}

async function removeSavedPin() {
  const saved = selectedSavedPin();
  if (!saved || state.pinSaving) return false;
  const label = pinDeviceLabel(saved.node_id);
  if (typeof window.confirm === "function"
    && !window.confirm(`Remove the saved ${label} pin from the Pi 5?`)) return false;
  state.pinSaving = true;
  state.pinMessage = "";
  updatePinPanel();
  try {
    await authedFetch(`/api/pins/${encodeURIComponent(saved.node_id)}`, { method: "DELETE" });
    if (state.snapshot) {
      state.snapshot = {
        ...state.snapshot,
        pins: snapshotPins().filter((pin) => pin && pin.node_id !== saved.node_id),
      };
    }
    state.pinPreview = null;
    showToast(`${label} pin removed from the Pi 5.`);
    return true;
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 401) {
      forceSignOut("Your operator session has ended. Sign in again.");
      return false;
    }
    if (failure instanceof ApiError && failure.status === 403) {
      forceSignOut("This account is not an authorised drill operator.");
      return false;
    }
    state.pinMessage = failure instanceof ApiError && failure.message
      ? failure.message
      : "Cannot reach the Pi gateway to remove the pin.";
    showToast(state.pinMessage, "error");
    return false;
  } finally {
    state.pinSaving = false;
    renderMap();
  }
}

function renderMapPins() {
  const group = state.map?.pins;
  if (!group) return;
  group.replaceChildren();
  if (!state.mapData) return;
  const callPostAlert = activeCallPostIncident();
  for (const pin of snapshotPins()) {
    if (!pin || !Number.isFinite(pin.latitude) || !Number.isFinite(pin.longitude)) continue;
    if (!onCampus(pin.latitude, pin.longitude)) continue;
    const info = PIN_DEVICES[pin.node_id] || { label: pin.node_id, short: "?" };
    const [x, y] = mapPosition([pin.longitude, pin.latitude]);
    const incidentActive = callPostAlert && pin.node_id === "post_01";
    const classes = [
      "device-pin",
      state.pinMode && pin.node_id === state.pinDevice ? "is-selected" : "",
      incidentActive ? "is-incident" : "",
    ].filter(Boolean).join(" ");
    group.append(svgEl("g", {
      class: classes,
      transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})`,
      "data-node-id": pin.node_id,
      "data-incident-active": incidentActive ? "true" : null,
    },
      svgEl("path", {
        class: "device-pin-shape",
        d: "M0 0 C-4 -7 -9 -12 -9 -18 A9 9 0 1 1 9 -18 C9 -12 4 -7 0 0 Z",
      }),
      svgEl("text", { class: "device-pin-letter", y: -14.4, "text-anchor": "middle", text: info.short }),
      svgEl("title", {
        text: incidentActive
          ? `Operator-placed device location: ${info.label}. Active call-post drill incident; pin shown red. Not a surveyed boundary or GPS-verified position. ${pin.latitude.toFixed(6)}, ${pin.longitude.toFixed(6)}.`
          : `Operator-placed device location: ${info.label}. Not a surveyed boundary or GPS-verified position. ${pin.latitude.toFixed(6)}, ${pin.longitude.toFixed(6)}.`,
      }),
    ));
  }
  const preview = state.pinPreview;
  if (preview) {
    const info = PIN_DEVICES[preview.nodeId] || { label: preview.nodeId, short: "?" };
    const [x, y] = mapPosition([preview.longitude, preview.latitude]);
    group.append(svgEl("g", {
      class: "device-pin is-preview",
      transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})`,
      "data-node-id": preview.nodeId,
    },
      svgEl("path", {
        class: "device-pin-shape",
        d: "M0 0 C-4 -7 -9 -12 -9 -18 A9 9 0 1 1 9 -18 C9 -12 4 -7 0 0 Z",
      }),
      svgEl("text", { class: "device-pin-letter", y: -14.4, "text-anchor": "middle", text: info.short }),
      svgEl("title", {
        text: `Preview operator-placed device location: ${info.label}. ${preview.latitude.toFixed(6)}, ${preview.longitude.toFixed(6)}. Not GPS-verified.`,
      }),
    ));
  }
}

const BLE_WINDOW_FUTURE_MS = 30 * 1000;
const BLE_WINDOW_MAX_AGE_MS = 3 * 60 * 1000;

function latestBleReading(zoneId) {
  const snapshot = state.snapshot;
  const zone = snapshot && snapshot.zones ? snapshot.zones[zoneId] : null;
  const latest = zone && zone.latest ? zone.latest : null;
  if (!latest || latest.ble_healthy !== true) return null;
  const count = latest.ble_count;
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return null;
  const generated = parseIso(snapshot.generated_at);
  const windowStart = parseIso(latest.window_start);
  if (!generated || !windowStart) return null;
  const age = generated.getTime() - windowStart.getTime();
  if (age < -BLE_WINDOW_FUTURE_MS || age >= BLE_WINDOW_MAX_AGE_MS) return null;
  return { count, window_start: latest.window_start };
}

function bleHeatStyle(count, maxCount) {
  if (count === 0) {
    return { level: "zero", color: "#607f95", ratio: 0 };
  }
  const ratio = maxCount > 0 ? Math.min(1, count / maxCount) : 0;
  const low = [94, 194, 230];
  const mid = [245, 215, 110];
  const high = [244, 168, 79];
  const from = ratio <= 0.5 ? low : mid;
  const to = ratio <= 0.5 ? mid : high;
  const amount = ratio <= 0.5 ? ratio * 2 : (ratio - 0.5) * 2;
  const color = `#${from.map((channel, index) => Math.round(
    channel + (to[index] - channel) * amount,
  ).toString(16).padStart(2, "0")).join("")}`;
  return {
    level: ratio >= 0.67 ? "high" : ratio >= 0.34 ? "medium" : "low",
    color,
    ratio,
  };
}

function bleActivityModel() {
  const readings = ZONE_ORDER.map((zoneId) => {
    const reading = latestBleReading(zoneId);
    return {
      zoneId,
      zone: ZONES[zoneId],
      reading,
      count: reading ? reading.count : null,
    };
  });
  const maxCount = readings.reduce(
    (max, entry) => entry.reading ? Math.max(max, entry.count) : max,
    0,
  );
  return readings.map((entry) => ({
    ...entry,
    heat: entry.reading ? bleHeatStyle(entry.count, maxCount) : null,
  }));
}

function renderBleLegend(model) {
  const container = $("ble-activity-legend");
  if (!container) return;
  container.hidden = !state.layers.bleActivity;
  container.replaceChildren();
  if (!state.layers.bleActivity) return;
  const hasReadings = model.some((entry) => entry.reading);
  const list = el("ul", { class: "ble-legend-list" }, ...model.map((entry) => {
    const available = Boolean(entry.reading);
    return el("li", {
      class: `ble-legend-item${available ? "" : " is-unavailable"}`,
      "data-zone-id": entry.zoneId,
    },
      el("span", {
        class: `ble-legend-swatch${available ? ` is-${entry.heat.level}` : " is-unavailable"}`,
        "aria-hidden": "true",
        style: available ? `background-color: ${entry.heat.color};` : null,
      }),
      el("span", { class: "ble-legend-zone", text: entry.zone.label }),
      el("span", {
        class: "ble-legend-value num",
        text: available
          ? `${entry.count} radio${entry.count === 1 ? "" : "s"}`
          : "No current reading",
      }),
    );
  }));
  container.append(
    el("div", { class: "ble-legend-head" },
      el("h3", { class: "ble-legend-title", text: "Latest BLE activity" }),
      el("p", {
        class: "ble-legend-sub",
        text: hasReadings
          ? "Current healthy 60-second BLE window at each device pin; colour scales to the highest current count."
          : "Waiting for current healthy 60-second BLE windows from the Pi gateway.",
      }),
    ),
    list,
    el("p", {
      class: "ble-legend-note",
      text: "Observed radios, not people or geographic coverage.",
    }),
  );
}

function renderBleActivity(model = bleActivityModel()) {
  renderBleLegend(model);
  const group = state.map && state.map.activity;
  if (!group) return;
  group.replaceChildren();
  if (!state.layers.bleActivity || !state.mapData) return;
  const pinsByNode = new Map(
    snapshotPins()
      .filter((pin) => pin && pin.node_id)
      .map((pin) => [pin.node_id, pin]),
  );
  for (const entry of model) {
    if (!entry.reading) continue;
    const pin = pinsByNode.get(entry.zone.nodeId);
    if (!pin || !Number.isFinite(pin.latitude) || !Number.isFinite(pin.longitude)) continue;
    if (!onCampus(pin.latitude, pin.longitude)) continue;
    const zero = entry.count === 0;
    const [x, y] = mapPosition([pin.longitude, pin.latitude]);
    const countLabel = `${entry.count} observed BLE radio${entry.count === 1 ? "" : "s"}`;
    group.append(svgEl("g", {
      class: `ble-halo is-${entry.heat.level}`,
      transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})`,
      "data-zone-id": entry.zoneId,
      "data-node-id": pin.node_id,
      "data-ble-count": entry.count,
      "data-heat-level": entry.heat.level,
    },
      svgEl("circle", {
        class: "ble-halo-glow",
        r: 44,
        fill: entry.heat.color,
        "fill-opacity": zero ? "0.10" : "0.26",
        filter: "url(#ble-halo-blur)",
      }),
      svgEl("circle", {
        class: "ble-halo-ring",
        r: 20,
        fill: "none",
        stroke: entry.heat.color,
        "stroke-width": 1.5,
        "stroke-opacity": zero ? "0.55" : "0.8",
        "stroke-dasharray": zero ? "2 3" : null,
      }),
      svgEl("title", {
        text: `${entry.zone.label}: ${countLabel} in the latest healthy 60-second window (${fmtClock(entry.reading.window_start)} MYT) at the operator-placed ${pinDeviceLabel(pin.node_id)} pin. Observed radios, not people or geographic coverage.`,
      }),
    ));
  }
}

function shuttleFeedState() {
  const data = state.snapshot && state.snapshot.shuttles;
  return data && typeof data === "object" ? data : null;
}

function shuttleModel(nowMs = Date.now()) {
  const feed = shuttleFeedState();
  const status = feed && typeof feed.status === "string" ? feed.status : "unconfigured";
  const source = feed && typeof feed.source === "string" && feed.source.trim()
    ? feed.source.trim()
    : "Approved shuttle feed";
  const fetchedAt = feed && typeof feed.fetched_at === "string" ? feed.fetched_at : null;
  const liveAfter = feed && typeof feed.live_after_seconds === "number" && Number.isFinite(feed.live_after_seconds)
    ? feed.live_after_seconds
    : SHUTTLE_LIVE_SECONDS;
  const hideAfter = feed && typeof feed.hide_after_seconds === "number" && Number.isFinite(feed.hide_after_seconds)
    ? feed.hide_after_seconds
    : SHUTTLE_HIDE_SECONDS;
  const buses = [];
  let hidden = 0;
  let invalid = 0;
  let offMap = 0;
  const rawBuses = feed && Array.isArray(feed.buses) ? feed.buses : [];
  for (const raw of rawBuses) {
    if (!raw || typeof raw !== "object") { invalid += 1; continue; }
    const routeId = typeof raw.route_id === "string" ? raw.route_id : "";
    const route = SHUTTLE_ROUTES[routeId];
    const latitude = raw.latitude;
    const longitude = raw.longitude;
    if (!route || !Number.isFinite(latitude) || !Number.isFinite(longitude)
      || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      invalid += 1;
      continue;
    }
    const fix = parseIso(raw.fix_at);
    if (!fix) { invalid += 1; continue; }
    const ageSeconds = (nowMs - fix.getTime()) / 1000;
    if (!Number.isFinite(ageSeconds) || ageSeconds < -SHUTTLE_FUTURE_SKEW_SECONDS) {
      invalid += 1;
      continue;
    }
    const age = Math.max(0, ageSeconds);
    if (age > hideAfter) { hidden += 1; continue; }
    if (state.mapData) {
      const [x, y] = mapPosition([longitude, latitude]);
      if (x < 14 || x > 886 || y < 14 || y > 451) { offMap += 1; continue; }
    }
    buses.push({
      id: typeof raw.id === "string" && raw.id ? raw.id : `${routeId}-${buses.length}`,
      routeId,
      route,
      latitude,
      longitude,
      heading: typeof raw.heading === "number" && Number.isFinite(raw.heading) ? raw.heading : null,
      fixAt: raw.fix_at,
      ageSeconds: Math.max(0, Math.round(age)),
      phase: age < liveAfter ? "live" : "ageing",
    });
  }
  buses.sort((a, b) => SHUTTLE_ROUTE_ORDER.indexOf(a.routeId) - SHUTTLE_ROUTE_ORDER.indexOf(b.routeId)
    || String(a.id).localeCompare(String(b.id)));
  return { status, source, fetchedAt, liveAfter, hideAfter, buses, hidden, invalid, offMap };
}

function layoutShuttleBuses(buses) {
  const placed = [];
  const result = [];
  for (const bus of buses) {
    const [baseX, baseY] = mapPosition([bus.longitude, bus.latitude]);
    let chosen = null;
    const candidates = [[0, 0]];
    for (let ring = 1; ring <= 4; ring += 1) {
      const radius = 26 * ring;
      const steps = 8 * ring;
      for (let step = 0; step < steps; step += 1) {
        const angle = (Math.PI * 2 * step) / steps;
        candidates.push([Math.cos(angle) * radius, Math.sin(angle) * radius]);
      }
    }
    for (const [dx, dy] of candidates) {
      const x = baseX + dx;
      const y = baseY + dy;
      if (x < 14 || x > 886 || y < 14 || y > 451) continue;
      if (placed.every((point) => Math.hypot(point.x - x, point.y - y) >= 26)) {
        chosen = { x, y };
        break;
      }
    }
    if (!chosen) chosen = { x: baseX, y: baseY };
    placed.push(chosen);
    result.push({ bus, x: chosen.x, y: chosen.y });
  }
  return result;
}

function renderShuttleLegend(model) {
  const container = $("shuttle-legend");
  if (!container) return;
  container.hidden = !state.layers.shuttles;
  container.replaceChildren();
  if (!state.layers.shuttles) return;
  const counts = {};
  for (const bus of model.buses) counts[bus.routeId] = (counts[bus.routeId] || 0) + 1;

  let statusLine;
  let statusClass = "shuttle-legend-sub";
  if (model.status === "unconfigured") {
    statusLine = "No approved shuttle feed is configured on the Pi gateway. Route letters A-E and T310 appear here when an approved live feed is enabled; no bus positions are shown or estimated.";
  } else if (model.status === "ok" && !model.fetchedAt) {
    statusLine = `Feed: ${model.source} - connected, waiting for bus positions. Live under ${model.liveAfter}s, ageing ${model.liveAfter}-${model.hideAfter}s, hidden after ${model.hideAfter}s.`;
  } else if (model.status === "ok") {
    statusLine = `Feed: ${model.source} - updated ${fmtClock(model.fetchedAt)} MYT. Live under ${model.liveAfter}s, ageing ${model.liveAfter}-${model.hideAfter}s, hidden after ${model.hideAfter}s.`;
  } else if (model.fetchedAt) {
    statusLine = `Feed unavailable (${model.source}) - showing last positions from ${fmtClock(model.fetchedAt)} MYT; they hide after ${model.hideAfter}s.`;
    statusClass += " shuttle-legend-warn";
  } else {
    statusLine = `Shuttle feed unavailable (${model.source}) - no bus positions shown.`;
    statusClass += " shuttle-legend-warn";
  }

  const tallies = [];
  if (model.buses.length) tallies.push(`${model.buses.length} bus${model.buses.length === 1 ? "" : "es"} shown`);
  if (model.hidden) tallies.push(`${model.hidden} hidden older than ${model.hideAfter}s`);
  if (model.offMap) tallies.push(`${model.offMap} outside mapped view`);
  if (model.invalid) tallies.push(`${model.invalid} ignored invalid`);
  if (tallies.length) statusLine += ` ${tallies.join("; ")}.`;

  const routeItems = SHUTTLE_ROUTE_ORDER.map((routeId) => {
    const route = SHUTTLE_ROUTES[routeId];
    const count = counts[routeId] || 0;
    return el("span", { class: `shuttle-legend-route${count ? "" : " is-empty"}`, "data-route-id": routeId },
      el("span", {
        class: "shuttle-legend-badge",
        "aria-hidden": "true",
        style: `background-color: ${route.color};`,
        text: routeId,
      }),
      el("span", {
        text: `${route.name}${count ? ` - ${count} bus${count === 1 ? "" : "es"}` : " - no live bus"}`,
      }),
    );
  });
  container.append(
    el("div", { class: "shuttle-legend-head" },
      el("h3", { class: "shuttle-legend-title", text: "Campus shuttles by route letter" }),
      el("p", { class: statusClass, text: statusLine }),
    ),
    el("div", { class: "shuttle-legend-routes" }, ...routeItems),
    el("p", {
      class: "shuttle-legend-note",
      text: "Positions come from the configured feed (NimBus locator for USM routes A-E), are not verified by CampusSafe, and are separate from SOS and incident data. Route lines: USM Bus Tracker (bus.usmcs.net), not an official USM or Rapid Penang service.",
    }),
  );
}

function renderShuttles(model = shuttleModel()) {
  renderShuttleLegend(model);
  const routeGroup = state.map && state.map.shuttleRoutes;
  const busGroup = state.map && state.map.shuttles;
  if (routeGroup) routeGroup.replaceChildren();
  if (busGroup) busGroup.replaceChildren();
  if (!routeGroup || !busGroup) return;
  if (!state.layers.shuttles || !state.mapData) return;

  const activeRoutes = new Set(model.buses.map((bus) => bus.routeId));
  if (state.shuttleRoutes && typeof state.shuttleRoutes.get === "function") {
    for (const routeId of SHUTTLE_ROUTE_ORDER) {
      if (!activeRoutes.has(routeId)) continue;
      const path = state.shuttleRoutes.get(routeId);
      const route = SHUTTLE_ROUTES[routeId];
      if (!Array.isArray(path) || path.length < 2 || !route) continue;
      routeGroup.append(svgEl("path", {
        class: "shuttle-route",
        d: mapPath(path),
        stroke: route.color,
        "data-route-id": routeId,
      }, svgEl("title", {
        text: `${route.name} - ${route.summary}. Route line is an approximate path, not a live bus position.`,
      })));
    }
  }
  if (!model.buses.length) return;

  const totals = {};
  for (const bus of model.buses) totals[bus.routeId] = (totals[bus.routeId] || 0) + 1;
  const seen = {};
  for (const { bus, x, y } of layoutShuttleBuses(model.buses)) {
    const route = bus.route;
    const number = (seen[bus.routeId] = (seen[bus.routeId] || 0) + 1);
    const ageText = bus.phase === "live"
      ? `live, position ${bus.ageSeconds}s old`
      : `ageing, position ${bus.ageSeconds}s old`;
    const headingText = bus.heading !== null ? `, heading ${Math.round(bus.heading)} degrees` : "";
    const title = `${route.name} (${bus.routeId}) shuttle ${number} of ${totals[bus.routeId]}, ${ageText}${headingText}. Feed: ${model.source}. Not verified by CampusSafe; not part of SOS.`;
    busGroup.append(svgEl("g", {
      class: `shuttle-bus${bus.phase === "ageing" ? " is-ageing" : ""}`,
      transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})`,
      "data-route-id": bus.routeId,
      "data-route-letter": bus.routeId,
      "data-bus-status": bus.phase,
    },
      svgEl("circle", { class: "shuttle-bus-halo", r: 17, fill: route.color }),
      svgEl("circle", { class: "shuttle-bus-disc", r: 12, fill: route.color }),
      svgEl("text", {
        class: `shuttle-bus-letter${bus.routeId.length > 1 ? " is-long" : ""}`,
        y: bus.routeId.length > 1 ? 3 : 4.5,
        "text-anchor": "middle",
        text: bus.routeId,
      }),
      svgEl("title", { text: title }),
    ));
  }
}

async function loadShuttleRoutes() {
  try {
    const response = await fetch("/assets/usm-shuttle-routes.json");
    if (!response.ok) throw new Error("shuttle routes unavailable");
    const asset = await response.json();
    const geometry = new Map();
    for (const route of Array.isArray(asset && asset.routes) ? asset.routes : []) {
      if (!route || !SHUTTLE_ROUTES[route.route_id] || !Array.isArray(route.path)) continue;
      const path = route.path.filter((point) => Array.isArray(point)
        && point.length >= 2 && Number.isFinite(point[0]) && Number.isFinite(point[1]));
      if (path.length >= 2) geometry.set(route.route_id, path);
    }
    state.shuttleRoutes = geometry;
  } catch {
    state.shuttleRoutes = null;
  }
  renderMap();
}

function buildMap() {
  const map = $("campus-map");
  if (!map) return;
  map.setAttribute("viewBox", "0 0 900 465");
  map.replaceChildren();
  state.map = {
    markers: svgEl("g", { class: "map-markers" }),
    activity: svgEl("g", { class: "map-ble-activity", "aria-hidden": "true" }),
    shuttleRoutes: svgEl("g", { class: "map-shuttle-routes", "aria-hidden": "true" }),
    shuttles: svgEl("g", { class: "map-shuttles" }),
    pins: svgEl("g", { class: "map-pins" }),
    buildings: new Map(),
    names: new Map(),
  };
  const picker = $("map-building-select");
  picker.replaceChildren(el("option", { value: "", text: state.mapLoading ? "Loading names…" : "Find a named building" }));
  picker.disabled = !state.mapData?.buildingNames?.length;
  map.append(svgEl("rect", { class: "map-frame", x: 0, y: 0, width: 900, height: 465 }));
  if (!state.mapData) {
    map.append(svgEl("text", { class: "map-unavailable", x: 450, y: 230, "text-anchor": "middle", text: state.mapLoading ? "Loading campus map…" : "Campus map unavailable" }));
    return;
  }
  state.map.names = new Map((state.mapData.buildingNames || []).map(([index, name, osmId]) => [index, { name, osmId }]));
  for (const [index, { name }] of [...state.map.names].sort((a, b) => a[1].name.localeCompare(b[1].name))) {
    picker.append(el("option", { value: index, text: name }));
  }
  const outline = state.mapData.polygons.map((rings) => rings.map((ring) => `${mapPath(ring)} Z`).join(" ")).join(" ");
  const clip = svgEl("clipPath", { id: "campus-boundary-clip" },
    svgEl("path", { d: outline, "clip-rule": "evenodd" }));
  const haloBlur = svgEl("filter", {
    id: "ble-halo-blur", x: "-60%", y: "-60%", width: "220%", height: "220%",
  }, svgEl("feGaussianBlur", { stdDeviation: "7" }));
  map.append(svgEl("defs", {}, clip, haloBlur),
    svgEl("path", { class: "campus-ground", d: outline, "fill-rule": "evenodd" }));
  const details = svgEl("g", { "clip-path": "url(#campus-boundary-clip)" });
  for (const points of state.mapData.water) details.append(svgEl("path", { class: "campus-water", d: `${mapPath(points)} Z` }));
  for (const points of state.mapData.pitches) details.append(svgEl("path", { class: "campus-pitch", d: `${mapPath(points)} Z` }));
  state.mapData.buildings.forEach((points, index) => {
    const name = state.map.names.get(index);
    const building = svgEl("path", {
      class: `campus-building${name ? " is-named" : ""}`,
      d: `${mapPath(points)} Z`, "data-building-index": index,
    }, svgEl("title", { text: name ? name.name : "Building without an OpenStreetMap name" }));
    state.map.buildings.set(index, building);
    details.append(building);
  });
  for (const [kind, points] of state.mapData.roads) {
    details.append(svgEl("path", { class: `campus-road road-${kind}`, d: mapPath(points) }));
  }
  const labels = svgEl("g", { class: "campus-labels" });
  const occupied = [];
  for (const [index, shortName, primary] of [...(state.mapData.labels || [])].sort((a, b) => b[2] - a[2])) {
    const points = state.mapData.buildings[index];
    if (!points) continue;
    const [x, y] = mapPosition([
      points.reduce((sum, point) => sum + point[0], 0) / points.length,
      points.reduce((sum, point) => sum + point[1], 0) / points.length,
    ]);
    const width = shortName.length * 7 + 8;
    for (const [dx, dy] of [[10, -12], [10, 20], [-10, -12], [-10, 20]]) {
      const left = dx > 0 ? x + dx : x + dx - width;
      const top = y + dy - 13;
      if (left < 12 || left + width > 888 || top < 12 || top + 18 > 453
        || occupied.some(([ox, oy, ow]) => left < ox + ow && left + width > ox && top < oy + 18 && top + 18 > oy)) continue;
      occupied.push([left, top, width]);
      labels.append(svgEl("text", {
        class: `campus-label${primary ? " is-primary" : ""}`,
        x: dx > 0 ? left : left + width, y: top + 13,
        "text-anchor": dx > 0 ? "start" : "end", text: shortName,
      }, svgEl("title", { text: state.map.names.get(index)?.name || shortName })));
      break;
    }
  }
  map.append(details,
    state.map.activity,
    state.map.shuttleRoutes,
    svgEl("path", { class: "campus-outline", d: outline, "fill-rule": "evenodd" }),
    labels,
    svgEl("text", { class: "map-compass", x: 857, y: 35, "text-anchor": "middle", text: "N ↑" }),
    state.map.shuttles,
    state.map.pins,
    state.map.markers);
}

function setMapZoom(next, position = null) {
  const wrap = $("map-wrap");
  const map = $("campus-map");
  const centerX = position ? position[0] / 900 : (wrap.scrollLeft + wrap.clientWidth / 2) / map.clientWidth;
  const centerY = position ? position[1] / 465 : (wrap.scrollTop + wrap.clientHeight / 2) / map.clientHeight;
  state.mapZoom = Math.max(1, Math.min(3, next));
  map.style.width = `${state.mapZoom * 100}%`;
  wrap.classList.toggle("is-zoomed", state.mapZoom > 1);
  $("map-zoom-out").disabled = state.mapZoom === 1;
  $("map-zoom-in").disabled = state.mapZoom === 3;
  requestAnimationFrame(() => {
    wrap.scrollLeft = centerX * map.clientWidth - wrap.clientWidth / 2;
    wrap.scrollTop = centerY * map.clientHeight - wrap.clientHeight / 2;
  });
}

function selectMapBuilding(index, recenter = false) {
  const building = state.map?.buildings.get(index);
  if (!building) return;
  state.map.selected?.classList.remove("is-selected");
  building.classList.add("is-selected");
  state.map.selected = building;
  const entry = state.map.names.get(index);
  $("map-building-detail").textContent = entry
    ? `${entry.name} · OpenStreetMap building ${entry.osmId}`
    : "This building has no name in OpenStreetMap.";
  $("map-building-select").value = entry ? String(index) : "";
  if (recenter) {
    const points = state.mapData.buildings[index];
    setMapZoom(Math.max(2, state.mapZoom), mapPosition([
      points.reduce((sum, point) => sum + point[0], 0) / points.length,
      points.reduce((sum, point) => sum + point[1], 0) / points.length,
    ]));
  }
}

function renderMap() {
  if (!state.map) return;
  const incidents = (state.snapshot && state.snapshot.incidents || []).filter((item) => item && item.id);
  const groups = new Map();
  const unplaced = [];
  for (const incident of incidents) {
    const placement = locationPlacement(incident);
    if (!placement.mapped) {
      unplaced.push({ incident, reason: placement.reason });
      continue;
    }
    const key = placement.point.join(",");
    if (!groups.has(key)) groups.set(key, { point: placement.point, incidents: [] });
    groups.get(key).incidents.push(incident);
  }
  const bleEntries = bleActivityModel();
  const shuttleEntries = shuttleModel();
  renderMapPins();
  renderBleActivity(bleEntries);
  renderShuttles(shuttleEntries);
  state.map.markers.replaceChildren();
  for (const { point, incidents: atPoint } of groups.values()) {
    const [x, y] = mapPosition(point);
    const label = atPoint.map((incident) => `${incidentTitle(incident)} · ${fmtClock(incident.created_at)} MYT`).join("; ");
    state.map.markers.append(svgEl("g", { class: "incident-marker", transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})` },
      svgEl("circle", { class: "incident-ring", r: 15 }),
      svgEl("circle", { class: "incident-core", r: 9 }),
      svgEl("text", { class: "incident-count", y: 4, "text-anchor": "middle", text: String(atPoint.length) }),
      svgEl("title", { text: `DRILL — not monitored for emergencies. ${label}. GPS ${point[1].toFixed(5)}, ${point[0].toFixed(5)}` }),
    ));
  }
  const list = $("map-unplaced");
  list.replaceChildren();
  if (unplaced.length && state.layers.incidents) {
    list.append(el("h3", { class: "map-unplaced-title", text: `Not geographically placed · ${unplaced.length}` }));
    const rows = el("ul", { class: "map-unplaced-list" });
    for (const { incident, reason } of unplaced) {
      rows.append(el("li", {}, el("strong", { text: incidentTitle(incident) }),
        el("span", { text: `${reason} · ${fmtClock(incident.created_at)} MYT` })));
    }
    list.append(rows);
  }
  $("campus-map").classList.toggle("hide-incidents", !state.layers.incidents);
  list.hidden = !state.layers.incidents || !unplaced.length;
  const pins = snapshotPins().filter((pin) => pin
    && Number.isFinite(pin.latitude) && Number.isFinite(pin.longitude)
    && state.mapData && onCampus(pin.latitude, pin.longitude));
  const pinsText = pins.length
    ? `${pins.length} operator-placed device pin${pins.length === 1 ? "" : "s"} saved on the Pi 5 (not surveyed boundaries or GPS-verified): `
      + pins.map((pin) => `${pinDeviceLabel(pin.node_id)} at ${pin.latitude.toFixed(6)}, ${pin.longitude.toFixed(6)}`).join("; ")
      + ". "
    : "No operator-placed device pins saved on the Pi 5. ";
  const callPostPinAlert = activeCallPostIncident()
    && pins.some((pin) => pin.node_id === "post_01");
  const bleText = bleEntries.map((entry) => entry.reading
    ? `${entry.zone.label} ${entry.count} observed BLE radio${entry.count === 1 ? "" : "s"} in the latest healthy window`
    : `${entry.zone.label} no current healthy BLE reading`).join("; ");
  const shuttleCounts = {};
  for (const bus of shuttleEntries.buses) shuttleCounts[bus.routeId] = (shuttleCounts[bus.routeId] || 0) + 1;
  const shuttleSummary = Object.entries(shuttleCounts).map(([routeId, count]) => `${routeId} ${count}`).join(", ");
  let shuttleDesc;
  if (!state.layers.shuttles) {
    shuttleDesc = "Shuttle layer hidden. ";
  } else if (shuttleEntries.status === "unconfigured") {
    shuttleDesc = "Shuttle layer: no approved feed configured; no bus positions shown. ";
  } else if (shuttleEntries.status === "ok") {
    shuttleDesc = `Shuttle layer: ${shuttleEntries.buses.length} bus${shuttleEntries.buses.length === 1 ? "" : "es"} shown by route letter${shuttleSummary ? ` (${shuttleSummary})` : ""} from ${shuttleEntries.source}; ${shuttleEntries.hidden} hidden older than ${shuttleEntries.hideAfter} seconds${shuttleEntries.offMap ? `, ${shuttleEntries.offMap} outside mapped view` : ""}. Not part of SOS. `;
  } else if (shuttleEntries.fetchedAt) {
    shuttleDesc = `Shuttle feed unavailable; showing last positions from ${fmtClock(shuttleEntries.fetchedAt)} MYT. Not part of SOS. `;
  } else {
    shuttleDesc = "Shuttle feed unavailable; no bus positions shown. Not part of SOS. ";
  }
  $("map-desc").textContent = `${state.mapData ? "USM Main Campus, Penang; OpenStreetMap campus boundary." : state.mapLoading ? "Loading campus map." : "Campus map unavailable."} `
    + `${incidents.length} active drill incidents: ${incidents.length - unplaced.length} with in-campus GPS positions, ${unplaced.length} without map positions. `
    + [...groups.values()].map(({ point, incidents: atPoint }) => `${atPoint.map(incidentTitle).join(", ")} at ${point[1].toFixed(5)}, ${point[0].toFixed(5)}.`).join(" ")
    + " "
    + (state.layers.bleActivity
      ? `BLE activity at device pins (latest healthy 60-second count; observed radios, not people or geographic coverage): ${bleText}. `
      : "BLE activity layer hidden. ")
    + pinsText
    + (callPostPinAlert ? "Call post incident active: Zone C call post pin shown red. " : "")
    + (state.layers.incidents ? "" : "Incident layer hidden. ")
    + shuttleDesc
    + "DRILL — not monitored for emergencies.";
  updatePinPanel();
}

async function loadCampusMap() {
  try {
    const response = await fetch("/assets/usm-main-campus.json");
    if (!response.ok) throw new Error("map asset unavailable");
    state.mapData = await response.json();
  } catch {
    state.mapData = null;
  }
  state.mapLoading = false;
  buildMap();
  renderMap();
}

function bindLayerToggle(buttonId, key) {
  const button = $(buttonId);
  if (!button) return;
  button.addEventListener("click", () => {
    state.layers[key] = !state.layers[key];
    button.classList.toggle("is-on", state.layers[key]);
    button.setAttribute("aria-pressed", state.layers[key] ? "true" : "false");
    renderMap();
  });
}

/* ---------- Nodes ---------- */

function renderNodes() {
  const list = $("node-list");
  if (!list) return;
  list.replaceChildren();
  const snapshot = state.snapshot;
  if (!snapshot) {
    list.append(el("li", { class: "node-placeholder", text: "Waiting for gateway snapshot…" }));
    return;
  }
  const byId = new Map();
  for (const node of snapshot.nodes || []) {
    if (node && node.node_id) byId.set(node.node_id, node);
  }
  for (const expected of NODES) {
    const node = byId.get(expected.id) || null;
    const zone = ZONES[expected.zone];
    const fresh = Boolean(node && node.fresh);
    const online = Boolean(node && node.online);
    const seen = node && node.last_seen ? fmtClock(node.last_seen) : null;
    const stateLabel = fresh ? "Online" : online ? "Stale" : "Offline";
    const meta = `${zone.label} · ${stateLabel}${seen ? ` · ${seen}` : " · no heartbeat"}`;
    const item = el("li", { class: `node-item ${fresh ? "is-fresh" : "is-stale"}` },
      el("span", { class: "node-dot", "aria-hidden": "true" }),
      el("span", { class: "node-name", text: expected.name }),
      el("span", { class: "node-meta num", text: meta }),
    );
    item.title = node && node.last_seen
      ? `${expected.name} (${zone.label}) ${stateLabel.toLowerCase()} · last heartbeat ${fmtDateTime(node.last_seen)} MYT`
      : `${expected.name} (${zone.label}) ${stateLabel.toLowerCase()} · no heartbeat received`;
    list.append(item);
  }
}

/* ---------- Zones table ---------- */

function renderZones() {
  const list = $("zone-list");
  if (!list) return;
  list.replaceChildren();
  const snapshot = state.snapshot;
  if (!snapshot) {
    list.append(el("li", { class: "empty-box" },
      el("p", { class: "empty-box-title", text: "Waiting for zone readings" }),
      el("p", { class: "empty-box-text", text: "Zone activity will appear after the first snapshot from the Pi gateway." }),
    ));
    return;
  }
  for (const zoneId of ZONE_ORDER) {
    const zone = ZONES[zoneId];
    const data = (snapshot.zones && snapshot.zones[zoneId]) || null;
    const info = zoneStatus(data);
    const latest = data && data.latest ? data.latest : null;
    const index = data && typeof data.activity_index === "number" ? data.activity_index : null;
    const baseline = data && data.baseline ? data.baseline : null;
    const calibrated = hasBaseline(data);
    const baselineText = calibrated ? `Observed BLE baseline ${trimNumber(baseline.ble)}` : "Learning baseline · three prior days";

    const ident = el("div", { class: "zone-ident" },
      el("span", { class: "zone-name", text: zone.label }),
      el("span", { class: "zone-baseline" }, el("span", { text: baselineText })),
      el("span", { class: "sr-only", text: zone.nodeText }),
    );

    const metric = (label, value, extraClass) => el("div", { class: "zm" },
      el("span", { class: "zm-label", text: label }),
      el("span", {
        class: `zm-value num${extraClass ? ` ${extraClass}` : ""}${value === "—" ? " is-missing" : ""}`,
        text: value,
      }),
    );

    const metrics = el("div", { class: "zone-metrics" },
      metric("BLE", latest ? fmtCount(latest.ble_count) : "—"),
      metric("Index", fmtIndex(index), index === null ? "" : "zm-index is-active"),
    );

    const statusPill = el("span", {
      class: `pill ${info.pill}`,
      text: info.label,
      title: info.hint,
    });
    const statusWrap = el("div", { class: "zone-status" }, statusPill);
    if (data && data.experimental_isolation) {
      statusWrap.append(el("span", { class: "sr-only", text: " Experimental isolation watch is flagged for this zone." }));
    }

    list.append(el("li", { class: "zone-row" }, ident, metrics, statusWrap));
  }
}

function findZoneData(zoneId) {
  if (!state.snapshot || !state.snapshot.zones) return null;
  return state.snapshot.zones[zoneId] || null;
}

/* ---------- 10-minute BLE average chart ---------- */

const AVERAGE_WINDOW_MS = 10 * 60 * 1000;

function zoneBleAverage(data, generatedAt) {
  const history = Array.isArray(data && data.history) ? data.history : [];
  const rows = [];
  for (const item of history) {
    const date = item ? parseIso(item.window_start) : null;
    if (!date) continue;
    const bleCount = item.ble_count;
    rows.push({
      t: date.getTime(),
      bleCount,
      healthy: item.ble_healthy === true && typeof bleCount === "number" && Number.isFinite(bleCount) && bleCount >= 0,
    });
  }
  if (!rows.length) return null;
  rows.sort((a, b) => a.t - b.t);
  const snapshotAt = parseIso(generatedAt);
  const end = snapshotAt ? snapshotAt.getTime() : rows[rows.length - 1].t;
  const start = end - AVERAGE_WINDOW_MS;
  const healthy = rows.filter((row) => row.healthy && row.t > start && row.t <= end);
  if (!healthy.length) return null;
  const total = healthy.reduce((sum, row) => sum + row.bleCount, 0);
  return { average: total / healthy.length, windows: healthy.length };
}

function renderZoneAverageChart() {
  const container = $("zone-avg-chart");
  if (!container) return;
  container.replaceChildren();
  const snapshot = state.snapshot;
  if (!snapshot) {
    container.append(el("p", { class: "zone-avg-empty", text: "Waiting for zone readings." }));
    return;
  }
  const stats = ZONE_ORDER.map((zoneId) => {
    const data = (snapshot.zones && snapshot.zones[zoneId]) || null;
    return { zone: ZONES[zoneId], stat: zoneBleAverage(data, snapshot.generated_at) };
  });
  const present = stats.filter((entry) => entry.stat !== null);
  if (!present.length) {
    container.append(el("p", { class: "zone-avg-empty", text: "No healthy BLE windows in the last 10 minutes." }));
    return;
  }

  const width = Math.max(240, Math.round(container.clientWidth || 360));
  const height = 150;
  const margin = { left: 34, right: 8, top: 22, bottom: 38 };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;
  const maxAverage = Math.max(...present.map((entry) => entry.stat.average));
  const step = maxAverage <= 10 ? 2 : maxAverage <= 25 ? 5 : maxAverage <= 60 ? 10 : maxAverage <= 150 ? 25 : 50;
  const yMax = Math.max(step, Math.ceil(maxAverage / step) * step);
  const y = (value) => margin.top + innerH - (Math.max(0, Math.min(value, yMax)) / yMax) * innerH;
  const slot = innerW / stats.length;
  const barWidth = Math.min(44, Math.max(16, slot * 0.42));
  const summary = stats.map((entry) => entry.stat
    ? `${entry.zone.label} ${trimNumber(entry.stat.average, 1)} across ${entry.stat.windows} healthy window${entry.stat.windows === 1 ? "" : "s"}`
    : `${entry.zone.label} no healthy windows`).join("; ");
  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    width: "100%",
    role: "img",
    "aria-label": `10-minute average BLE count by zone: ${summary}.`,
  });

  for (let tick = 0; tick <= yMax; tick += step) {
    const ty = y(tick);
    svg.append(
      svgEl("line", { class: "avg-grid", x1: margin.left, x2: width - margin.right, y1: ty, y2: ty }),
      svgEl("text", { class: "avg-tick", x: margin.left - 7, y: ty + 3.5, "text-anchor": "end", text: String(tick) }),
    );
  }
  svg.append(svgEl("line", { class: "avg-base", x1: margin.left, x2: width - margin.right, y1: y(0), y2: y(0) }));

  stats.forEach((entry, index) => {
    const cx = margin.left + slot * (index + 0.5);
    if (entry.stat) {
      const top = y(entry.stat.average);
      const barHeight = Math.max(2, y(0) - top);
      const rect = svgEl("rect", {
        class: "avg-bar",
        x: (cx - barWidth / 2).toFixed(1),
        y: top.toFixed(1),
        width: barWidth.toFixed(1),
        height: barHeight.toFixed(1),
        rx: 2,
      });
      rect.append(svgEl("title", {
        text: `${entry.zone.label} · ${trimNumber(entry.stat.average, 1)} average BLE count · ${entry.stat.windows} healthy 60-second window${entry.stat.windows === 1 ? "" : "s"}`,
      }));
      svg.append(rect);
      svg.append(
        svgEl("text", {
          class: "avg-value", x: cx, y: Math.max(margin.top - 6, top - 6),
          "text-anchor": "middle", text: trimNumber(entry.stat.average, 1),
        }),
        svgEl("text", {
          class: "avg-windows", x: cx, y: height - 7, "text-anchor": "middle",
          text: `${entry.stat.windows} window${entry.stat.windows === 1 ? "" : "s"}`,
        }),
      );
    } else {
      svg.append(svgEl("text", {
        class: "avg-value is-missing", x: cx, y: y(0) - 7, "text-anchor": "middle", text: "—",
      }));
    }
    svg.append(svgEl("text", {
      class: "avg-zone", x: cx, y: height - 20, "text-anchor": "middle", text: entry.zone.label,
    }));
  });

  container.append(svg);
}

/* ---------- Trend chart ---------- */

function renderTrend() {
  const container = $("trend-chart");
  const sub = $("trend-sub");
  if (!container) return;
  document.querySelectorAll(".zone-tab").forEach((tab) => {
    const on = tab.dataset.zone === state.trendZone;
    tab.classList.toggle("is-on", on);
    tab.setAttribute("aria-pressed", on ? "true" : "false");
  });
  const zone = ZONES[state.trendZone];
  const snapshot = state.snapshot;
  const data = snapshot ? findZoneData(state.trendZone) : null;
  const index = data && typeof data.activity_index === "number" ? data.activity_index : null;
  if (sub) {
    sub.textContent = snapshot
      ? `${zone.label} · ${index !== null ? `current index ${index.toFixed(1)}` : "no current index"} · last 30 windows · MYT`
      : `${zone.label} · activity index by minute · MYT`;
  }
  container.replaceChildren();
  if (!snapshot) {
    container.append(el("div", { class: "empty-box chart-empty" },
      el("p", { class: "empty-box-title", text: "Waiting for activity windows" }),
      el("p", { class: "empty-box-text", text: "The chart will draw once the Pi gateway sends a snapshot." }),
    ));
    return;
  }
  const history = Array.isArray(data && data.history) ? data.history : [];
  if (!history.length) {
    container.append(el("div", { class: "empty-box chart-empty" },
      el("p", { class: "empty-box-title", text: `No 60-second windows yet for ${zone.label}` }),
      el("p", { class: "empty-box-text", text: "Activity windows appear here once the zone's anchor starts publishing aggregate counts." }),
    ));
    return;
  }

  const rows = [];
  for (const item of history) {
    const date = item ? parseIso(item.window_start) : null;
    if (!date) continue;
    const value = typeof item.activity_index === "number" && Number.isFinite(item.activity_index) ? item.activity_index : null;
    rows.push({ t: date.getTime(), value });
  }
  rows.sort((a, b) => a.t - b.t);
  const scored = rows.filter((row) => row.value !== null);
  if (!scored.length) {
    container.append(el("div", { class: "empty-box chart-empty" },
      el("p", { class: "empty-box-title", text: `No activity index yet for ${zone.label}` }),
      el("p", {
        class: "empty-box-text",
        text: hasBaseline(data)
          ? "Windows arrived, but the BLE activity index needs a healthy reading."
          : "Learning baseline from the same MYT hour on three prior days.",
      }),
    ));
    return;
  }

  const width = Math.max(260, Math.round(container.clientWidth || 520));
  const height = 172;
  const margin = { left: 38, right: 14, top: 18, bottom: 26 };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;
  const maxValue = Math.max(...scored.map((row) => row.value));
  const yMax = Math.max(150, Math.ceil(maxValue / 50) * 50);
  const yStep = yMax <= 200 ? 50 : yMax <= 500 ? 100 : 200;
  const tMin = rows[0].t;
  const tMax = rows[rows.length - 1].t;
  const span = Math.max(tMax - tMin, 1);
  const x = (t) => margin.left + (rows.length === 1 ? innerW / 2 : ((t - tMin) / span) * innerW);
  const y = (value) => margin.top + innerH - (Math.max(0, Math.min(value, yMax)) / yMax) * innerH;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    width: "100%",
    role: "img",
    "aria-label": `Activity index chart for ${zone.label}: latest ${index !== null ? index.toFixed(1) : fmtIndex(scored[scored.length - 1].value)}, ${scored.length} scored window${scored.length === 1 ? "" : "s"} shown, range ${fmtClock(tMin, true)} to ${fmtClock(tMax, true)} MYT.`,
  });

  for (let tick = 0; tick <= yMax; tick += yStep) {
    const ty = y(tick);
    svg.append(
      svgEl("line", { class: "trend-grid", x1: margin.left, x2: width - margin.right, y1: ty, y2: ty }),
      svgEl("text", { class: "trend-tick", x: margin.left - 8, y: ty + 3.5, "text-anchor": "end", text: String(tick) }),
    );
  }
  if (yMax > 100) {
    svg.append(
      svgEl("line", { class: "trend-ref", x1: margin.left, x2: width - margin.right, y1: y(100), y2: y(100) }),
      svgEl("text", { class: "trend-ref-label", x: width - margin.right, y: y(100) - 5, "text-anchor": "end", text: "100 = baseline" }),
    );
  }
  svg.append(svgEl("line", {
    class: "trend-base", x1: margin.left, x2: width - margin.right, y1: y(0), y2: y(0),
  }));

  // X ticks: first and last, plus the midpoint when the range is wide enough.
  const ticks = [tMin, tMax];
  if (tMax - tMin > 8 * 60000) ticks.splice(1, 0, tMin + (tMax - tMin) / 2);
  ticks.forEach((tick, i) => {
    const anchor = i === 0 ? "start" : i === ticks.length - 1 ? "end" : "middle";
    svg.append(svgEl("text", {
      class: "trend-tick", x: x(tick), y: height - 7, "text-anchor": anchor, text: fmtClock(tick, true),
    }));
  });

  // Split into contiguous runs: null values and gaps over 90 s break the line.
  const runs = [];
  let currentRun = [];
  let previousT = null;
  for (const row of rows) {
    if (row.value === null) {
      if (currentRun.length) { runs.push(currentRun); currentRun = []; }
      previousT = null;
      continue;
    }
    if (previousT !== null && row.t - previousT > 90000) {
      if (currentRun.length) runs.push(currentRun);
      currentRun = [];
    }
    currentRun.push(row);
    previousT = row.t;
  }
  if (currentRun.length) runs.push(currentRun);

  runs.forEach((run) => {
    const points = run.map((row) => [x(row.t), y(row.value)]);
    const linePath = points.map(([px, py], i) => `${i === 0 ? "M" : "L"}${px.toFixed(1)} ${py.toFixed(1)}`).join(" ");
    if (points.length > 1) {
      const areaPath = `${linePath} L${points[points.length - 1][0].toFixed(1)} ${y(0).toFixed(1)} L${points[0][0].toFixed(1)} ${y(0).toFixed(1)} Z`;
      svg.append(svgEl("path", { class: "trend-area", d: areaPath }));
      svg.append(svgEl("path", { class: "trend-line", d: linePath }));
    }
    run.forEach((row) => {
      const dot = svgEl("circle", {
        class: `trend-dot${row === scored[scored.length - 1] ? " is-latest" : ""}`,
        cx: x(row.t).toFixed(1), cy: y(row.value).toFixed(1), r: row === scored[scored.length - 1] ? 4 : 2.4,
      });
      dot.append(svgEl("title", { text: `${fmtClock(row.t, true)} MYT · index ${row.value.toFixed(1)}` }));
      svg.append(dot);
    });
  });

  container.append(svg);
}

function scheduleTrendRender() {
  if (state.trendRaf) return;
  state.trendRaf = requestAnimationFrame(() => {
    state.trendRaf = 0;
    renderTrend();
  });
}

/* ---------- Incidents ---------- */

function describeIncidentLocation(incident) {
  const zone = ZONES[incident.zone_id];
  const source = incident.location_source;
  if (source === "gps") {
    const hasCoords = typeof incident.latitude === "number" && typeof incident.longitude === "number"
      && Number.isFinite(incident.latitude) && Number.isFinite(incident.longitude);
    const coords = hasCoords
      ? `${incident.latitude.toFixed(5)}, ${incident.longitude.toFixed(5)}`
      : "coordinates missing";
    const accuracy = typeof incident.accuracy_m === "number" && Number.isFinite(incident.accuracy_m)
      ? ` · ±${Math.round(incident.accuracy_m)} m`
      : "";
    const tag = zone ? ` · zone tag ${zone.label}` : "";
    const placement = locationPlacement(incident);
    return `GPS ${coords}${accuracy}${tag} · ${placement.mapped ? "plotted on campus map" : placement.reason}`;
  }
  if (source === "manual_zone" && zone) return `${zone.label} chosen by tester`;
  if (source === "fixed_post") return zone ? `${zone.label} · fixed call post` : "Fixed call post";
  if (source === "unknown") return "Location unknown — no GPS or zone was shared";
  if (zone) return zone.label;
  return "Location unknown";
}

function incidentTitle(incident) {
  if (incident.source === "call_post") return "Call post 01";
  if (incident.source === "phone") {
    return incident.test_id ? `Phone drill · ${incident.test_id}` : "Phone drill";
  }
  return "Drill incident";
}

async function transitionIncident(incidentId, action) {
  const config = Object.values(INCIDENT_ACTIONS).find((item) => item.action === action);
  if (!config || state.pendingIncidents.has(incidentId)) return;
  state.pendingIncidents.add(incidentId);
  renderIncidents();
  try {
    await authedFetch(`/api/incidents/${encodeURIComponent(incidentId)}/${action}`, { method: "POST" });
    state.pendingIncidents.delete(incidentId);
    showToast(config.done);
    renderIncidents();
    refreshSnapshot({ silent: true });
  } catch (failure) {
    state.pendingIncidents.delete(incidentId);
    renderIncidents();
    if (failure instanceof ApiError && failure.status === 401) {
      forceSignOut("Your operator session has ended. Sign in again.");
      return;
    }
    if (failure instanceof ApiError && failure.status === 403) {
      forceSignOut("This account is not an authorised drill operator.");
      return;
    }
    if (failure instanceof ApiError && failure.status === 409) {
      showToast("That incident already changed state. Queue refreshed.", "error");
      refreshSnapshot({ silent: true });
      return;
    }
    if (failure instanceof ApiError && failure.status === 404) {
      showToast("That incident is no longer in the local queue.", "error");
      refreshSnapshot({ silent: true });
      return;
    }
    if (failure instanceof ApiError && failure.status > 0) {
      showToast(`Could not update the incident (HTTP ${failure.status}).`, "error");
    } else {
      showToast("Cannot reach the Pi gateway. The action was not sent.", "error");
    }
  }
}

function renderIncidents() {
  const list = $("incident-list");
  const countBadge = $("incident-count");
  if (!list) return;
  list.replaceChildren();
  const snapshot = state.snapshot;
  if (!snapshot) {
    if (countBadge) countBadge.hidden = true;
    list.append(el("div", { class: "empty-box" },
      el("p", { class: "empty-box-title", text: "Waiting for incident queue" }),
      el("p", { class: "empty-box-text", text: "The queue will fill from the first snapshot." }),
    ));
    return;
  }
  const incidents = Array.isArray(snapshot.incidents) ? snapshot.incidents : [];
  if (countBadge) {
    countBadge.hidden = incidents.length === 0;
    countBadge.textContent = String(incidents.length);
    countBadge.setAttribute("aria-label", `${incidents.length} active drill incident${incidents.length === 1 ? "" : "s"}`);
  }
  if (!incidents.length) {
    list.append(el("div", { class: "empty-box" },
      el("p", { class: "empty-box-title", text: "No active drill incidents" }),
      el("p", { class: "empty-box-text", text: "When a tester sends a practice SOS from the phone page or call post, it arrives here for acknowledgement, patrol dispatch, and closure." }),
      el("a", { class: "text-link", href: "/sos", target: "_blank", rel: "noopener", text: "Open drill phone page" }),
    ));
    return;
  }

  for (const incident of incidents) {
    if (!incident || !incident.id) continue;
    const stateInfo = STATE_COPY[incident.state] || { pill: "pill-neutral", label: String(incident.state || "Unknown"), hint: "" };
    const actionInfo = INCIDENT_ACTIONS[incident.state] || null;
    const pending = state.pendingIncidents.has(incident.id);

    const tags = el("div", { class: "incident-tags" },
      el("span", { class: `pill ${stateInfo.pill}`, text: stateInfo.label }),
      el("span", { class: "pill pill-neutral", text: "Drill" }),
    );
    const timeEl = el("time", {
      class: "incident-time num",
      datetime: incident.created_at || "",
      title: incident.created_at ? `${fmtFullDate(incident.created_at)} MYT` : "Time not recorded",
      text: fmtClock(incident.created_at),
    });
    const title = el("h3", { class: "incident-title", text: incidentTitle(incident) });
    const location = el("p", { class: "incident-location", text: describeIncidentLocation(incident) });

    let context = stateInfo.hint;
    if (incident.source === "call_post") {
      const pir = incident.pir_motion === true ? "PIR motion detected" : incident.pir_motion === false ? "PIR motion not detected" : "PIR motion not reported";
      context = `${context} ${pir}.`;
    }
    const contextLine = el("p", { class: "incident-context", text: context.trim() });

    const updated = incident.updated_at ? fmtDateTime(incident.updated_at) : "—";
    const meta = el("p", { class: "incident-meta", text: `Updated ${updated} MYT · Operator actions are logged for this drill.` });

    const card = el("article", { class: "incident-card", "aria-label": `${incidentTitle(incident)}, ${stateInfo.label}` },
      el("div", { class: "incident-top" }, tags, timeEl),
      title, location, contextLine, meta,
    );

    if (actionInfo) {
      const button = el("button", {
        class: `btn incident-action ${incident.state === "received" ? "btn-primary" : "btn-secondary"}${pending ? " is-pending" : ""}`,
        type: "button",
        dataset: { incidentId: incident.id, action: actionInfo.action },
        disabled: pending,
        "aria-label": pending ? `${actionInfo.busy} for ${incidentTitle(incident)}` : `${actionInfo.label} for ${incidentTitle(incident)}`,
        text: pending ? actionInfo.busy : actionInfo.label,
      });
      card.append(button);
    }
    list.append(card);
  }
}

/* ---------- Isolation & cloud sync ---------- */

function renderIsolation() {
  const container = $("isolation-list");
  if (!container) return;
  container.replaceChildren();
  const snapshot = state.snapshot;
  if (!snapshot) {
    container.append(el("div", { class: "isolation-pending" },
      el("p", { class: "empty-box-title", text: "Waiting for zone readings" }),
      el("p", { class: "empty-box-text", text: "Isolation flags are evaluated from fresh activity windows." }),
    ));
    return;
  }
  const flagged = ZONE_ORDER.filter((zoneId) => snapshot.zones && snapshot.zones[zoneId] && snapshot.zones[zoneId].experimental_isolation);
  if (!flagged.length) {
    container.append(el("div", { class: "isolation-pending" },
      el("p", { class: "empty-box-title", text: "No zone flagged" }),
      el("p", { class: "empty-box-text", text: "No zone has stayed below an index of 50 for 15 consecutive minutes." }),
    ));
    return;
  }
  for (const zoneId of flagged) {
    const data = snapshot.zones[zoneId];
    const zone = ZONES[zoneId];
    const left = el("div", {},
      el("span", { class: "isolation-zone", text: `${zone.label} · ${zone.nodeText}` }),
      el("p", { class: "isolation-detail", text: "Below 50 for 15 consecutive minutes. Experimental signal, not a safety score." }),
    );
    container.append(el("div", { class: "isolation-item" }, left,
      el("span", { class: "isolation-index num", text: fmtIndex(data.activity_index) }),
    ));
  }
}

function renderSync() {
  const node = $("sync-status");
  if (!node) return;
  node.replaceChildren();
  const snapshot = state.snapshot;
  let text = "Cloud sync status pending";
  let kind = "";
  const configured = Boolean(state.config && state.config.cloud_sync_configured);
  if (!snapshot) {
    text = "Cloud sync status pending";
  } else if (!configured) {
    text = "Cloud sync not configured — drill records stay on this Pi";
  } else {
    const pending = typeof snapshot.cloud_sync_pending === "number"
      ? snapshot.cloud_sync_pending
      : snapshot.cloud_sync_delayed ? 1 : 0;
    if (snapshot.cloud_sync_delayed || pending > 0) {
      kind = "is-warning";
      text = pending > 0
        ? `Cloud sync delayed · ${pending} record${pending === 1 ? "" : "s"} waiting`
        : "Cloud sync delayed";
    } else {
      kind = "is-ok";
      text = "Cloud sync up to date";
    }
  }
  node.className = `sync-status${kind ? ` ${kind}` : ""}`;
  node.append(el("span", { class: "sync-dot", "aria-hidden": "true" }), el("span", { text }));
}

/* ---------- Render orchestration ---------- */

function renderAll() {
  renderNodes();
  renderZones();
  renderZoneAverageChart();
  renderMap();
  renderTrend();
  renderIncidents();
  renderIsolation();
  renderSync();
}

/* ---------- Event wiring ---------- */

function placeIncidentsOnPhone(phone) {
  const panel = document.querySelector(".incident-panel");
  if (phone) $("main-content").prepend(panel);
  else document.querySelector(".side-col").prepend(panel);
}

function bindEvents() {
  if (state.bindingsReady) return;
  state.bindingsReady = true;
  const phoneLayout = window.matchMedia("(max-width: 719px)");
  placeIncidentsOnPhone(phoneLayout.matches);
  phoneLayout.addEventListener("change", (event) => placeIncidentsOnPhone(event.matches));

  $("login-form").addEventListener("submit", handleLoginSubmit);
  $("login-email").addEventListener("input", () => {
    $("login-email").removeAttribute("aria-invalid");
  });
  $("login-password").addEventListener("input", () => {
    $("login-password").removeAttribute("aria-invalid");
  });

  $("logout-btn").addEventListener("click", logout);
  $("refresh-btn").addEventListener("click", manualRefresh);
  $("sound-toggle").addEventListener("click", toggleChime);
  bindLayerToggle("layer-incidents", "incidents");
  bindLayerToggle("layer-ble-activity", "bleActivity");
  bindLayerToggle("layer-shuttles", "shuttles");
  $("map-zoom-in").addEventListener("click", () => setMapZoom(state.mapZoom + 0.5));
  $("map-zoom-out").addEventListener("click", () => setMapZoom(state.mapZoom - 0.5));
  $("map-building-select").addEventListener("change", (event) => {
    if (event.target.value !== "") selectMapBuilding(Number(event.target.value), true);
  });
  $("pin-mode-toggle").addEventListener("click", () => setPinMode(!state.pinMode));
  $("pin-device-select").addEventListener("change", (event) => {
    if (!PIN_DEVICES[event.target.value]) return;
    state.pinDevice = event.target.value;
    state.pinPreview = null;
    state.pinMessage = "";
    renderMap();
  });
  $("pin-save").addEventListener("click", savePinPreview);
  $("pin-remove").addEventListener("click", removeSavedPin);
  $("pin-cancel").addEventListener("click", () => {
    state.pinPreview = null;
    state.pinMessage = "";
    renderMap();
  });
  $("campus-map").addEventListener("click", (event) => {
    if (state.pinMode) {
      const map = event.currentTarget;
      const rect = map.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      setPinPreviewAt(
        (event.clientX - rect.left) * 900 / rect.width,
        (event.clientY - rect.top) * 465 / rect.height,
      );
      return;
    }
    const building = event.target.closest(".campus-building");
    if (building) selectMapBuilding(Number(building.getAttribute("data-building-index")));
  });
  $("map-wrap").addEventListener("keydown", (event) => {
    if (!state.pinMode) return;
    const step = event.shiftKey ? 1 : 4;
    const delta = {
      ArrowLeft: [-step, 0], ArrowRight: [step, 0],
      ArrowUp: [0, -step], ArrowDown: [0, step],
    }[event.key];
    if (!delta) return;
    event.preventDefault();
    movePinPreviewBy(delta[0], delta[1]);
  });

  document.querySelectorAll(".zone-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      if (!ZONES[tab.dataset.zone]) return;
      state.trendZone = tab.dataset.zone;
      renderTrend();
    });
  });

  $("incident-list").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-incident-id][data-action]");
    if (!button || button.disabled) return;
    transitionIncident(button.dataset.incidentId, button.dataset.action);
  });

  window.addEventListener("online", () => {
    if (!state.active || !state.session) return;
    state.reconnectAttempts = 0;
    connectSocket();
    refreshSnapshot({ silent: true });
  });
  window.addEventListener("offline", () => {
    if (!state.active) return;
    closeSocket();
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    updateFreshness();
  });
  document.addEventListener("visibilitychange", () => {
    if (!state.active || !state.session) return;
    if (document.visibilityState === "visible") {
      refreshSnapshot({ silent: true });
      if (!state.socket && navigator.onLine !== false) connectSocket();
    }
  });

  if ("ResizeObserver" in window) {
    const observer = new ResizeObserver(() => scheduleTrendRender());
    observer.observe($("trend-chart"));
  } else {
    window.addEventListener("resize", scheduleTrendRender);
  }
}

/* ---------- Cache migration ---------- */

async function cleanupLegacyDashboardCache() {
  if ("serviceWorker" in navigator && navigator.serviceWorker.getRegistrations) {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(
        registrations
          .filter((registration) => new URL(registration.scope).pathname === "/")
          .map((registration) => registration.unregister()),
      );
    } catch {
      /* Dashboard still works if legacy cleanup is unavailable. */
    }
  }
  if ("caches" in window) {
    try { await caches.delete("campussafe-shell-v1"); } catch { /* ignore */ }
  }
}

/* ---------- Boot ---------- */

async function boot() {
  bindEvents();
  cleanupLegacyDashboardCache();
  if (!state.map) buildMap();
  loadCampusMap();
  loadShuttleRoutes();
  syncChimeButton();
  renderMap();

  showView("boot");
  bootMessage("Checking operator session", false);
  try {
    const response = await fetchWithTimeout("/api/config", { cache: "no-store" }, 8000);
    if (!response.ok) throw new Error("config");
    state.config = await response.json();
  } catch {
    applyLoginConfigState();
    bootMessage("Cannot reach the Pi gateway. Check the tailnet connection, then try again.", true);
    return;
  }

  const stored = readSession();
  if (stored) {
    state.session = stored;
    state.lastEmail = stored.email || "";
    bootMessage("Checking operator session", false);
    try {
      const snapshot = await authedFetch("/api/dashboard");
      enterApp(snapshot);
      return;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        clearSession();
        showLogin("Your operator session has ended. Sign in again.");
        return;
      }
      if (error instanceof ApiError && error.status === 403) {
        clearSession();
        showLogin("This account is not an authorised drill operator.");
        return;
      }
      enterApp(null);
      showToast("The Pi gateway snapshot is not reachable yet. Retrying in the background.", "error");
      return;
    }
  }
  showLogin();
}

state.chime = readChimePreference();
boot();
