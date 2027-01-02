const MYT = "Asia/Kuala_Lumpur";
const EVENT_KEY = "campussafe.sos.event";
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
const ZONE_NAMES = {
  zone_a: "Zone A",
  zone_b: "Zone B",
  zone_c: "Zone C",
};

const clockFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: MYT, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

const $ = (id) => document.getElementById(id);

const dom = {};
const state = {
  eventId: null,
  confirmedEventId: null,
  gps: null,
  geoBusy: false,
  busy: false,
  retryMode: false,
  result: null,
  deferredPrompt: null,
  geoWatchToken: 0,
  initialized: false,
};

function makeUuid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function storageGet(kind, key) {
  try {
    return kind === "local" ? localStorage.getItem(key) : sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(kind, key, value) {
  try {
    const store = kind === "local" ? localStorage : sessionStorage;
    if (value === null || value === undefined) store.removeItem(key);
    else store.setItem(key, value);
  } catch {
    /* Storage can be disabled; the form still works for this page view. */
  }
}

function persistEventId() {
  if (state.eventId && UUID_PATTERN.test(state.eventId)) storageSet("session", EVENT_KEY, state.eventId);
}

function newEventId() {
  state.eventId = makeUuid();
  persistEventId();
}

function restoreEventId() {
  const stored = storageGet("session", EVENT_KEY);
  if (stored && UUID_PATTERN.test(stored)) {
    state.eventId = stored;
  } else {
    newEventId();
  }
}

function fmtClock(date) {
  try {
    return clockFmt.format(date instanceof Date ? date : new Date(date));
  } catch {
    return "—";
  }
}

async function fetchWithTimeout(url, options = {}, ms = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = String(value);
    else if (key === "dataset") Object.assign(node.dataset, value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function setFormError(message) {
  dom.formError.textContent = message;
  dom.formError.hidden = !message;
}

/* ---------- GPS & location ---------- */

function updateLocationSummary() {
  const zone = dom.zone.value;
  const gps = state.gps;
  const accuracy = gps && typeof gps.accuracy_m === "number" ? ` (±${Math.round(gps.accuracy_m)} m)` : "";
  let text;
  if (gps && zone) text = `Location to share: GPS${accuracy} plus ${ZONE_NAMES[zone]} tag.`;
  else if (gps) text = `Location to share: GPS${accuracy} only.`;
  else if (zone) text = `Location to share: ${ZONE_NAMES[zone]} only.`;
  else text = "Location to share: not shared — operator sees “location unknown”.";
  dom.locationSummary.textContent = text;
  dom.locationSummary.classList.toggle("is-gps", Boolean(gps));
}

function refreshControls() {
  const busy = state.busy;
  const geo = state.geoBusy;
  dom.zone.disabled = busy;
  dom.gpsBtn.disabled = busy || geo;
  dom.gpsClear.disabled = busy;
  dom.sendBtn.disabled = busy || geo;
  dom.gpsBtn.setAttribute("aria-busy", geo ? "true" : "false");
  dom.form.setAttribute("aria-busy", busy || geo ? "true" : "false");
  dom.sendBtn.classList.toggle("is-busy", busy);

  if (busy) {
    dom.sendLabel.textContent = "Sending SOS…";
    dom.sendSub.textContent = "Waiting for the gateway to confirm receipt";
  } else if (geo) {
    dom.sendLabel.textContent = state.retryMode ? "Retry SOS" : "Send SOS";
    dom.sendSub.textContent = "Waiting for the GPS fix before sending";
  } else if (state.retryMode) {
    dom.sendLabel.textContent = "Retry SOS";
    dom.sendSub.textContent = "Reuses the same alert reference — no duplicate";
  } else {
    dom.sendLabel.textContent = "Send SOS";
    dom.sendSub.textContent = "Sends one alert to the operator dashboard";
  }

  dom.gpsClear.hidden = !state.gps;
  if (geo) dom.gpsBtnLabel.textContent = "Getting GPS fix…";
  else if (state.gps) dom.gpsBtnLabel.textContent = "Update GPS location";
  else dom.gpsBtnLabel.textContent = "Use my GPS location";

  updateLocationSummary();
}

function setGpsStatus(text, tone = "") {
  dom.gpsStatus.textContent = text;
  dom.gpsStatus.className = `gps-status${tone ? ` is-${tone}` : ""}`;
}

function gpsErrorText(error) {
  if (!error) return "GPS could not get a fix.";
  if (error.code === 1) return "Location permission was denied.";
  if (error.code === 2) return "GPS position is unavailable here.";
  if (error.code === 3) return "GPS timed out.";
  return "GPS could not get a fix.";
}

function requestGps() {
  if (state.busy || state.geoBusy) return;
  if (!("geolocation" in navigator)) {
    setGpsStatus("This browser cannot share GPS location. Choose a zone or leave location unknown.", "error");
    return;
  }
  const token = state.geoWatchToken + 1;
  state.geoWatchToken = token;
  state.geoBusy = true;
  setGpsStatus("Waiting for location permission and a GPS fix…");
  refreshControls();

  navigator.geolocation.getCurrentPosition(
    (position) => {
      if (token !== state.geoWatchToken) return;
      state.geoBusy = false;
      const coords = position && position.coords;
      const latitude = coords ? Number(coords.latitude) : NaN;
      const longitude = coords ? Number(coords.longitude) : NaN;
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
        || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
        setGpsStatus("GPS returned an unusable position. Try again or choose a zone.", "error");
        refreshControls();
        return;
      }
      let accuracy;
      const rawAccuracy = coords ? Number(coords.accuracy) : NaN;
      if (Number.isFinite(rawAccuracy) && rawAccuracy >= 0 && rawAccuracy <= 100000) {
        accuracy = rawAccuracy;
      }
      state.gps = { latitude, longitude };
      if (accuracy !== undefined) state.gps.accuracy_m = accuracy;
      setGpsStatus(
        accuracy !== undefined
          ? `GPS ready · ±${Math.round(accuracy)} m · only sent with this SOS.`
          : "GPS ready · only sent with this SOS.",
        "ready",
      );
      refreshControls();
    },
    (error) => {
      if (token !== state.geoWatchToken) return;
      state.geoBusy = false;
      const base = gpsErrorText(error);
      if (state.gps) {
        setGpsStatus(`${base} Keeping the previous GPS fix.`, "error");
      } else {
        setGpsStatus(`${base} You can still choose a zone or send with location unknown.`, "error");
      }
      refreshControls();
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 },
  );
}

function clearGps() {
  if (state.busy) return;
  state.geoWatchToken += 1;
  state.geoBusy = false;
  state.gps = null;
  setGpsStatus("GPS removed. Choose a zone or send with location unknown.");
  refreshControls();
}

/* ---------- Result rendering ---------- */

function hideResult() {
  dom.result.hidden = true;
  dom.result.replaceChildren();
  dom.result.className = "result-card";
  dom.result.removeAttribute("role");
  dom.result.removeAttribute("aria-live");
  state.result = null;
}

function checkIcon() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "m5 12.5 4.5 4.5L19 7.5");
  svg.append(path);
  return svg;
}

function alertIcon() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M12 7v6");
  const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  dot.setAttribute("cx", "12");
  dot.setAttribute("cy", "16.6");
  dot.setAttribute("r", "0.9");
  dot.setAttribute("fill", "currentColor");
  dot.setAttribute("stroke", "none");
  svg.append(path, dot);
  return svg;
}

function scrollToResult() {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  dom.result.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
}

function showSuccess({ id }) {
  const reference = id || state.confirmedEventId;
  const receivedAt = fmtClock(new Date());
  const card = el("div", { class: "result-inner" },
    el("div", { class: "result-head" },
      el("span", { class: "result-icon", "aria-hidden": "true" }, checkIcon()),
      el("h2", { class: "result-title", text: "SOS received by Pi 5" }),
    ),
    el("p", {
      class: "result-body",
      text: `The gateway saved this SOS at ${receivedAt} MYT and it is now on the operator dashboard for acknowledgement and dispatch. This confirms receipt by the Pi 5.`,
    }),
    el("p", { class: "result-ref" }, "Alert reference · ", el("span", { class: "mono", text: reference })),
    el("div", { class: "result-actions" },
      el("button", {
        class: "btn btn-primary",
        type: "button",
        id: "send-another-btn",
        text: "Send another SOS",
        onclick: resetForNextSOS,
      }),
    ),
  );
  dom.result.replaceChildren(card);
  dom.result.className = "result-card is-success";
  dom.result.setAttribute("role", "status");
  dom.result.setAttribute("aria-live", "polite");
  dom.result.hidden = false;
  dom.form.hidden = true;
  dom.form.classList.add("is-hidden-after-success");
  dom.result.focus({ preventScroll: true });
  scrollToResult();
}

function showError(outcome) {
  state.result = outcome;
  if (outcome.code === "offline") {
    const card = el("div", { class: "result-inner" },
      el("div", { class: "result-head" },
        el("span", { class: "result-icon", "aria-hidden": "true" }, alertIcon()),
        el("h2", { class: "result-title", text: outcome.title }),
      ),
      el("p", { class: "result-body", text: outcome.body }),
      outcome.reference
        ? el("p", { class: "result-ref" }, "Alert reference kept for retry · ", el("span", { class: "mono", text: outcome.reference }))
        : null,
      outcome.retryable
        ? el("div", { class: "result-actions" },
          el("button", {
            class: "btn btn-secondary",
            type: "button",
            text: "Try again",
            onclick: () => { dom.form.requestSubmit(); },
          }),
        )
        : null,
    );
    dom.result.replaceChildren(card);
    dom.result.className = "result-card is-error";
    dom.result.setAttribute("role", "alert");
    dom.result.setAttribute("aria-live", "assertive");
    dom.result.hidden = false;
    dom.result.focus({ preventScroll: true });
    scrollToResult();
    return;
  }

  const card = el("div", { class: "result-inner" },
    el("div", { class: "result-head" },
      el("span", { class: "result-icon", "aria-hidden": "true" }, alertIcon()),
      el("h2", { class: "result-title", text: outcome.title }),
    ),
    el("p", { class: "result-body", text: outcome.body }),
    outcome.reference
      ? el("p", { class: "result-ref" }, "Alert reference kept for retry · ", el("span", { class: "mono", text: outcome.reference }))
      : null,
    outcome.retryable
      ? el("div", { class: "result-actions" },
        el("button", {
          class: "btn btn-secondary",
          type: "button",
          text: "Try again",
          onclick: () => { dom.form.requestSubmit(); },
        }),
      )
      : null,
  );
  dom.result.replaceChildren(card);
  dom.result.className = "result-card is-error";
  dom.result.setAttribute("role", "alert");
  dom.result.setAttribute("aria-live", "assertive");
  dom.result.hidden = false;
  dom.result.focus({ preventScroll: true });
  scrollToResult();
}

function resetForNextSOS() {
  hideResult();
  setFormError("");
  state.retryMode = false;
  state.confirmedEventId = null;
  state.busy = false;
  state.geoBusy = false;
  state.geoWatchToken += 1;
  state.gps = null;
  dom.zone.value = "";
  setGpsStatus("GPS not shared.");
  dom.form.hidden = false;
  dom.form.classList.remove("is-hidden-after-success");
  newEventId();
  refreshControls();
  dom.sendBtn.focus();
  dom.form.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

/* ---------- Submit ---------- */

function buildPayload() {
  const payload = { event_id: state.eventId };
  if (state.gps) {
    payload.latitude = state.gps.latitude;
    payload.longitude = state.gps.longitude;
    if (typeof state.gps.accuracy_m === "number") payload.accuracy_m = state.gps.accuracy_m;
  }
  if (dom.zone.value) payload.zone_id = dom.zone.value;
  return payload;
}

function offlineOutcome() {
  state.retryMode = true;
  return {
    code: "offline",
    title: "You are offline — SOS not sent",
    body: "Reconnect to the campus network or tailnet, then press Try again. Nothing is queued in the background; the same alert reference is kept so a retry cannot create a duplicate.",
    retryable: true,
    reference: state.eventId,
  };
}

function statusOutcome(status) {
  if (status === 429) {
    state.retryMode = false;
    return {
      code: "rate_limit",
      title: "Too many SOS attempts",
      body: "The Pi 5 rate limit was reached for this network. Wait about a minute, then try again. No alert was created for this attempt.",
      retryable: false,
    };
  }
  if (status === 422) {
    state.retryMode = false;
    return {
      code: "validation",
      title: "Check the SOS details",
      body: "The Pi 5 rejected some details. Check the selected zone and shared location, then try again.",
      retryable: false,
    };
  }
  if (status === 404) {
    state.retryMode = false;
    return {
      code: "not_found",
      title: "SOS endpoint not found",
      body: "This page reached a server that did not recognise the SOS endpoint. Check that you are using the current Pi 5 address, reload the page, and try again.",
      retryable: false,
    };
  }
  if (status >= 500) {
    state.retryMode = true;
    return {
      code: "server_error",
      title: "Pi 5 did not confirm the SOS",
      body: `The gateway returned an error (HTTP ${status}) before confirming receipt. If the alert was saved, retrying with the same alert reference will not create a duplicate.`,
      retryable: true,
      reference: state.eventId,
    };
  }
  state.retryMode = false;
  return {
    code: "rejected",
    title: "SOS not accepted",
    body: `The Pi 5 rejected the request (HTTP ${status}). Check the form details and try again.`,
    retryable: false,
  };
}

async function handleSubmit(event) {
  event.preventDefault();
  if (state.busy || state.geoBusy) return;
  if (!state.eventId) newEventId();

  if (navigator.onLine === false) {
    hideResult();
    showError(offlineOutcome());
    return;
  }

  hideResult();
  setFormError("");
  state.busy = true;
  refreshControls();

  let outcome = null;
  try {
    const response = await fetchWithTimeout("/api/sos", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(buildPayload()),
    }, 12000);
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (response.ok && data && typeof data.id === "string" && data.id) {
      outcome = { type: "success", id: data.id };
    } else if (response.ok) {
      outcome = {
        code: "unclear",
        title: "Pi 5 response was unclear — SOS not confirmed",
        body: "The gateway replied without a confirmation reference. Try again; the same alert reference is reused so a saved alert will not be duplicated.",
        retryable: true,
        reference: state.eventId,
      };
    } else {
      outcome = statusOutcome(response.status);
    }
  } catch (error) {
    const timedOut = error && error.name === "AbortError";
    outcome = {
      code: timedOut ? "timeout" : "unreachable",
      title: timedOut ? "Pi 5 did not answer — SOS not confirmed" : "Pi 5 not reached — SOS not sent",
      body: timedOut
        ? "The request timed out before the Pi 5 confirmed receipt. Check the connection and try again; the same alert reference is reused so a duplicate will not be created if the alert was already saved."
        : "The request failed before the Pi 5 confirmed receipt. Check that you are connected to the campus network or tailnet, then try again. Retrying reuses the same alert reference so a duplicate will not be created.",
      retryable: true,
      reference: state.eventId,
    };
    state.retryMode = true;
  }

  state.busy = false;
  refreshControls();

  if (outcome.type === "success") {
    state.confirmedEventId = state.eventId;
    state.retryMode = false;
    // A confirmed SOS will not be retried, so the next one gets a fresh reference.
    state.eventId = null;
    storageSet("session", EVENT_KEY, null);
    showSuccess(outcome);
  } else {
    if (!outcome.retryable) state.retryMode = false;
    refreshControls();
    showError(outcome);
  }
}

/* ---------- Install, PWA ---------- */

function updateOnlineState() {
  const offline = navigator.onLine === false;
  dom.offlineNote.hidden = !offline;
  if (!offline && state.result && state.result.code === "offline") {
    const updated = {
      code: "offline",
      title: "Back online — SOS not sent yet",
      body: "Connection restored. Press Try again or the red send button to retry with the same alert reference. Nothing is sent automatically.",
      retryable: true,
      reference: state.result.reference,
    };
    showError(updated);
  }
}

function setupInstallPrompt() {
  const standalone = (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches)
    || window.navigator.standalone === true;
  if (standalone) {
    dom.installBtn.hidden = true;
    return;
  }
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    state.deferredPrompt = event;
    dom.installBtn.hidden = false;
  });
  window.addEventListener("appinstalled", () => {
    state.deferredPrompt = null;
    dom.installBtn.hidden = true;
  });
  dom.installBtn.addEventListener("click", async () => {
    if (!state.deferredPrompt) return;
    const prompt = state.deferredPrompt;
    state.deferredPrompt = null;
    dom.installBtn.disabled = true;
    try {
      prompt.prompt();
      await prompt.userChoice;
    } catch {
      /* If the prompt cannot open, hide the button until the browser offers it again. */
    } finally {
      dom.installBtn.hidden = true;
      dom.installBtn.disabled = false;
    }
  });
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  window.addEventListener("load", async () => {
    try {
      if (navigator.serviceWorker.getRegistrations) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        await Promise.all(
          registrations
            .filter((registration) => new URL(registration.scope).pathname === "/")
            .map((registration) => registration.unregister()),
        );
      }
      await navigator.serviceWorker.register("/sw.js", {
        scope: "/sos",
        updateViaCache: "none",
      });
    } catch {
      /* The page works online even if the offline shell cannot be registered. */
    }
  });
}

/* ---------- Wiring ---------- */

function bindEvents() {
  dom.form.addEventListener("submit", handleSubmit);
  dom.gpsBtn.addEventListener("click", requestGps);
  dom.gpsClear.addEventListener("click", clearGps);
  dom.zone.addEventListener("change", updateLocationSummary);
  window.addEventListener("online", updateOnlineState);
  window.addEventListener("offline", updateOnlineState);
}

function init() {
  dom.form = $("sos-form");
  dom.zone = $("zone-id");
  dom.gpsBtn = $("gps-btn");
  dom.gpsBtnLabel = $("gps-btn-label");
  dom.gpsClear = $("gps-clear");
  dom.gpsStatus = $("gps-status");
  dom.locationSummary = $("location-summary");
  dom.sendBtn = $("send-btn");
  dom.sendLabel = $("send-label");
  dom.sendSub = $("send-sub");
  dom.formError = $("form-error");
  dom.result = $("result");
  dom.offlineNote = $("offline-note");
  dom.installBtn = $("install-btn");

  restoreEventId();
  setGpsStatus("GPS not shared.");
  refreshControls();
  updateOnlineState();
  bindEvents();
  setupInstallPrompt();
  registerServiceWorker();
  state.initialized = true;
}

init();
