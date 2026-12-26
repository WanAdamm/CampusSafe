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
  layers: { incidents: true },
  trendZone: "zone_a",
  pendingIncidents: new Set(),
  map: null,
  mapData: null,
  mapLoading: true,
  mapZoom: 1,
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

function buildMap() {
  const map = $("campus-map");
  if (!map) return;
  map.setAttribute("viewBox", "0 0 900 465");
  map.replaceChildren();
  state.map = { markers: svgEl("g", { class: "map-markers" }), buildings: new Map(), names: new Map() };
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
  map.append(svgEl("defs", {}, clip),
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
    svgEl("path", { class: "campus-outline", d: outline, "fill-rule": "evenodd" }),
    labels,
    svgEl("text", { class: "map-compass", x: 857, y: 35, "text-anchor": "middle", text: "N ↑" }),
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
  $("map-desc").textContent = `${state.mapData ? "USM Main Campus, Penang; OpenStreetMap campus boundary." : state.mapLoading ? "Loading campus map." : "Campus map unavailable."} `
    + `${incidents.length} active drill incidents: ${incidents.length - unplaced.length} with in-campus GPS positions, ${unplaced.length} without map positions. `
    + [...groups.values()].map(({ point, incidents: atPoint }) => `${atPoint.map(incidentTitle).join(", ")} at ${point[1].toFixed(5)}, ${point[0].toFixed(5)}.`).join(" ")
    + " "
    + (state.layers.incidents ? "" : "Incident layer hidden. ")
    + "DRILL — not monitored for emergencies.";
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
  $("map-zoom-in").addEventListener("click", () => setMapZoom(state.mapZoom + 0.5));
  $("map-zoom-out").addEventListener("click", () => setMapZoom(state.mapZoom - 0.5));
  $("map-building-select").addEventListener("change", (event) => {
    if (event.target.value !== "") selectMapBuilding(Number(event.target.value), true);
  });
  $("campus-map").addEventListener("click", (event) => {
    const building = event.target.closest(".campus-building");
    if (building) selectMapBuilding(Number(building.getAttribute("data-building-index")));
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

/* ---------- Boot ---------- */

async function boot() {
  bindEvents();
  if (!state.map) buildMap();
  loadCampusMap();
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
