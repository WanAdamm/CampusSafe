const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const web = path.join(__dirname, "../campussafe/web");
const mapData = JSON.parse(fs.readFileSync(path.join(web, "assets/usm-main-campus.json"), "utf8"));
const shuttleRouteData = JSON.parse(fs.readFileSync(path.join(web, "assets/usm-shuttle-routes.json"), "utf8"));
const source = fs.readFileSync(path.join(web, "assets/dashboard.v2.js"), "utf8")
  .split("state.chime = readChimePreference();")[0];

class Node {
  constructor(tag) {
    this.tag = tag;
    this.nodeType = 1;
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.classList = {
      toggle: (name, on) => { this.attributes[name] = on; },
      add: (name) => { this.attributes[name] = true; },
      remove: (name) => { delete this.attributes[name]; },
    };
    this.textContent = "";
  }
  setAttribute(key, value) { this.attributes[key] = value; }
  append(...children) {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }
  prepend(child) {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1);
    child.parent = this;
    this.children.unshift(child);
  }
  replaceChildren(...children) { this.children = children; }
}

function setup() {
  const elements = Object.fromEntries([
    "campus-map", "map-unplaced", "map-desc", "zone-table", "zone-list", "zone-avg-chart",
    "main-content", "side-col", "incident-panel", "map-building-select",
    "map-building-detail", "map-wrap", "pin-mode-toggle", "pin-panel",
    "pin-device-select", "pin-summary", "pin-preview-status", "pin-save",
    "pin-remove", "pin-cancel", "layer-ble-activity", "ble-activity-legend",
    "shuttle-legend",
  ].map((id) => [id, new Node(id)]));
  const document = {
    getElementById: (id) => elements[id],
    querySelector: (selector) => ({ ".incident-panel": elements["incident-panel"], ".side-col": elements["side-col"] })[selector],
    createElement: (tag) => new Node(tag),
    createElementNS: (_, tag) => new Node(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: text }),
  };
  const context = vm.createContext({ document, Intl, Map, Set, Date });
  vm.runInContext(source, context);
  context.data = mapData;
  vm.runInContext("state.mapData = data; buildMap()", context);
  return { context, elements };
}

const gps = (id, latitude, longitude) => ({
  id, source: "phone", location_source: "gps", latitude, longitude,
  created_at: "2026-12-25T10:00:00Z",
});

test("mapped boundary is campus geography, not a rectangular bounding box", () => {
  const { context } = setup();
  assert.equal(vm.runInContext("onCampus(5.3574323, 100.3035504)", context), true);
  assert.equal(vm.runInContext("onCampus(5.35205, 100.31099)", context), false);
  assert.equal(vm.runInContext("onCampus(0, 0)", context), false);
});

test("map labels are attached to real named OpenStreetMap buildings", () => {
  const { context, elements } = setup();
  assert.ok(mapData.buildingNames.length > 170);
  assert.ok(mapData.labels.length >= 12);
  const named = new Map(mapData.buildingNames.map(([index, name]) => [index, name]));
  for (const [index, short] of mapData.labels) {
    assert.ok(named.has(index), `${short} must have an OSM building name`);
  }
  assert.equal(elements["map-building-select"].children.length, mapData.buildingNames.length + 1);
  context.index = mapData.labels[0][0];
  vm.runInContext("selectMapBuilding(index)", context);
  assert.match(elements["map-building-detail"].textContent, /OpenStreetMap building \d+/);

  context.data = { ...mapData, buildingNames: undefined, labels: undefined };
  vm.runInContext("state.mapData = data; buildMap()", context);
  assert.equal(elements["map-building-select"].disabled, true);
});

test("live snapshots replace markers, count coincident GPS reports and list every unplaced SOS", () => {
  const { context, elements } = setup();
  context.incidents = [
    gps("1", 5.3574323, 100.3035504),
    gps("2", 5.3574323, 100.3035504),
    gps("3", 0, 0),
    { id: "4", source: "phone", zone_id: "zone_b", location_source: "manual_zone" },
    { id: "5", source: "call_post", zone_id: "zone_c", location_source: "fixed_post" },
    { id: "6", source: "phone", location_source: "unknown" },
  ];
  vm.runInContext("state.snapshot = { incidents }; renderMap()", context);
  const markers = vm.runInContext("state.map.markers.children", context);
  assert.equal(markers.length, 1);
  assert.equal(markers[0].children[2].textContent, "2");
  assert.doesNotMatch(markers[0].children[3].textContent, /DRILL|not monitored/);
  assert.match(markers[0].children[3].textContent, /Phone SOS/);
  assert.match(elements["map-unplaced"].children[0].textContent, /4/);
  assert.equal(elements["map-unplaced"].children[1].children.length, 4);
  assert.match(elements["map-desc"].textContent, /6 active incidents: 2 with in-campus GPS positions, 4 without/);
  assert.doesNotMatch(elements["map-desc"].textContent, /DRILL|not monitored/);

  context.incidents = [gps("7", 5.3574323, 100.3035504)];
  vm.runInContext("state.snapshot = { incidents }; renderMap()", context);
  assert.equal(markers.length, 1); // The previous snapshot is not mutated.
  assert.equal(vm.runInContext("state.map.markers.children.length", context), 1);
  assert.equal(elements["map-unplaced"].hidden, true);
  context.incidents = [];
  vm.runInContext("state.snapshot = { incidents }; renderMap()", context);
  assert.equal(vm.runInContext("state.map.markers.children.length", context), 0);
});

test("out-of-bounds GPS stays unplaced; missing map never guesses a position", () => {
  const { context, elements } = setup();
  context.incidents = [gps("outside", 5.35205, 100.31099)];
  vm.runInContext("state.snapshot = { incidents }; renderMap()", context);
  assert.equal(vm.runInContext("state.map.markers.children.length", context), 0);
  assert.match(elements["map-unplaced"].children[1].children[0].children[1].textContent, /outside mapped campus/);
  vm.runInContext("state.mapData = null; state.mapLoading = false; buildMap(); renderMap()", context);
  assert.equal(vm.runInContext("state.map.markers.children.length", context), 0);
  assert.match(elements["map-desc"].textContent, /Campus map unavailable/);
  vm.runInContext("state.layers.incidents = false; renderMap()", context);
  assert.equal(elements["map-unplaced"].hidden, true);
});

test("zone readings show BLE-only index and never show historical Wi-Fi counts", () => {
  const { context, elements } = setup();
  context.zones = {
    zone_a: {
      baseline: { wifi: 100, ble: 10 },
      status: "ready",
      activity_index: 50,
      latest: { wifi_count: 90, wifi_healthy: true, ble_count: 5, ble_healthy: true },
    },
  };
  vm.runInContext("state.snapshot = { zones }; renderZones()", context);
  const row = elements["zone-list"].children[0];
  const [ident, metrics, status] = row.children;
  assert.equal(ident.children[0].children[0].textContent, "A");
  assert.equal(ident.children[0].children[0].attributes["aria-hidden"], "true");
  assert.equal(ident.children[1].children[0].textContent, "Observed BLE baseline 10");
  assert.deepEqual(metrics.children.map((metric) => metric.children[0].textContent), ["BLE", "Index"]);
  assert.deepEqual(metrics.children.map((metric) => metric.children[1].textContent), ["5", "50.0"]);
  assert.equal(status.children[0].textContent, "BLE ready");
  assert.equal(elements["zone-table"].attributes["is-empty"], false);
});

test("zone readings hide the column header and table frame while waiting", () => {
  const { context, elements } = setup();
  vm.runInContext("state.snapshot = null; renderZones()", context);
  const [empty] = elements["zone-list"].children;
  assert.equal(empty.className, "empty-box");
  assert.equal(elements["zone-table"].attributes["is-empty"], true);
  assert.equal(empty.children[0].textContent, "Waiting for zone readings");
});

test("zone readings chart averages healthy BLE windows from the last 10 minutes", () => {
  const { context, elements } = setup();
  const windowAt = (minute, bleCount, extra = {}) => ({
    window_start: `2026-12-26T01:${String(minute).padStart(2, "0")}:00Z`,
    ble_count: bleCount,
    ble_healthy: true,
    wifi_count: 999,
    wifi_healthy: true,
    ...extra,
  });
  context.snapshot = {
    generated_at: "2026-12-26T01:12:30Z",
    zones: {
      zone_a: {
        history: [
          windowAt(1, 5), // older than 10 minutes
          windowAt(5, 30),
          windowAt(4, 20, { ble_healthy: false }),
          windowAt(3, 10),
        ],
      },
      zone_b: {
        history: [
          windowAt(11, 7),
          windowAt(6, 9, { ble_count: null }),
        ],
      },
      zone_c: { history: [windowAt(0, 40)] },
    },
  };
  vm.runInContext("state.snapshot = snapshot; renderZoneAverageChart()", context);
  const svg = elements["zone-avg-chart"].children[0];
  assert.equal(svg.tag, "svg");
  assert.match(svg.attributes["aria-label"], /Zone A 20 across 2 healthy windows/);
  assert.match(svg.attributes["aria-label"], /Zone B 7 across 1 healthy window/);
  assert.match(svg.attributes["aria-label"], /Zone C no healthy windows/);
  const bars = svg.children.filter((child) => child.tag === "rect");
  assert.equal(bars.length, 2);
  assert.equal(bars[0].children[0].textContent, "Zone A · 20 average BLE count · 2 healthy 60-second windows");
  const texts = [];
  const collect = (node) => {
    if (node.textContent) texts.push(node.textContent);
    for (const child of node.children || []) collect(child);
  };
  collect(svg);
  assert.doesNotMatch(texts.join(" "), /999/);
});

test("BLE activity halos use current healthy latest windows, scale colour and keep zero distinct", () => {
  const { context, elements } = setup();
  context.pins = [
    {
      node_id: "anchor_1", zone_id: "zone_a",
      latitude: 5.3558745083700705, longitude: 100.30038758455308,
    },
    {
      node_id: "anchor_2", zone_id: "zone_b",
      latitude: 5.356242237591961, longitude: 100.30057927038594,
    },
    {
      node_id: "post_01", zone_id: "zone_c",
      latitude: 5.355911641848173, longitude: 100.30033700012709,
    },
  ];
  context.zones = {
    zone_a: {
      status: "ready",
      latest: { window_start: "2026-12-26T02:09:00Z", ble_healthy: true, ble_count: 12 },
    },
    zone_b: {
      status: "ready",
      latest: { window_start: "2026-12-26T02:09:00Z", ble_healthy: true, ble_count: 24 },
    },
    zone_c: {
      status: "ready",
      latest: { window_start: "2026-12-26T02:09:00Z", ble_healthy: true, ble_count: 0 },
    },
  };
  context.generatedAt = "2026-12-26T02:10:00Z";
  context.incidents = [gps("sos-1", 5.3574323, 100.3035504)];
  vm.runInContext(
    "state.snapshot = { generated_at: generatedAt, incidents, zones, pins }; renderMap()",
    context,
  );

  const halos = vm.runInContext("state.map.activity.children", context);
  assert.equal(halos.length, 3);
  assert.deepEqual(halos.map((halo) => halo.attributes["data-zone-id"]), ["zone_a", "zone_b", "zone_c"]);
  assert.deepEqual(halos.map((halo) => halo.attributes["data-ble-count"]), ["12", "24", "0"]);
  assert.deepEqual(halos.map((halo) => halo.attributes["data-heat-level"]), ["medium", "high", "zero"]);
  const glowColors = halos.map((halo) => halo.children[0].attributes.fill);
  assert.equal(new Set(glowColors).size, 3);
  assert.ok(halos.every((halo) => halo.children[0].attributes.filter === "url(#ble-halo-blur)"));
  assert.equal(halos[0].children[1].attributes["stroke-dasharray"], undefined);
  assert.equal(halos[2].children[1].attributes["stroke-dasharray"], "2 3");
  assert.match(halos[1].children[2].textContent, /Zone B: 24 observed BLE radios/);
  assert.match(halos[1].children[2].textContent, /Observed radios, not people or geographic coverage/);
  assert.equal(vm.runInContext("state.map.markers.children.length", context), 1);
  assert.equal(vm.runInContext("state.map.pins.children.length", context), 3);

  const legend = elements["ble-activity-legend"];
  assert.equal(legend.hidden, false);
  const [head, list, note] = legend.children;
  assert.equal(head.children[0].textContent, "Latest BLE activity");
  assert.match(head.children[1].textContent, /colour scales to the highest current count/);
  assert.deepEqual(
    list.children.map((item) => item.children[2].textContent),
    ["12 radios", "24 radios", "0 radios"],
  );
  const swatchStyles = list.children.map((item) => item.children[0].attributes.style);
  assert.equal(new Set(swatchStyles).size, 3);
  assert.ok(swatchStyles.every((style) => /^background-color: #[0-9a-f]{6};$/.test(style)));
  assert.equal(note.textContent, "Observed radios, not people or geographic coverage.");
  assert.match(elements["map-desc"].textContent, /Zone A 12 observed BLE radios in the latest healthy window/);
  assert.match(elements["map-desc"].textContent, /Zone C 0 observed BLE radios/);
  assert.match(elements["map-desc"].textContent, /observed radios, not people or geographic coverage/);

  vm.runInContext("state.layers.bleActivity = false; renderMap()", context);
  assert.equal(vm.runInContext("state.map.activity.children.length", context), 0);
  assert.equal(legend.hidden, true);
  assert.match(elements["map-desc"].textContent, /BLE activity layer hidden/);

  vm.runInContext("state.layers.bleActivity = true; renderMap()", context);
  assert.equal(legend.hidden, false);
  assert.equal(vm.runInContext("state.map.activity.children.length", context), 3);

  const indexHtml = fs.readFileSync(path.join(web, "index.html"), "utf8");
  assert.match(indexHtml, /id="layer-ble-activity"[^>]*aria-pressed="true"/);
  assert.match(indexHtml, /id="ble-activity-legend"/);
});

test("BLE activity ignores stale, missing and unhealthy windows instead of using older history", () => {
  const { context, elements } = setup();
  context.pins = [
    {
      node_id: "anchor_1", zone_id: "zone_a",
      latitude: 5.3558745083700705, longitude: 100.30038758455308,
    },
    {
      node_id: "anchor_2", zone_id: "zone_b",
      latitude: 5.356242237591961, longitude: 100.30057927038594,
    },
    {
      node_id: "post_01", zone_id: "zone_c",
      latitude: 5.355911641848173, longitude: 100.30033700012709,
    },
  ];
  context.zones = {
    zone_a: {
      status: "ready",
      latest: { window_start: "2026-12-26T02:05:00Z", ble_healthy: true, ble_count: 55 },
      history: [
        { window_start: "2026-12-26T02:09:30Z", ble_healthy: true, ble_count: 44 },
      ],
    },
    zone_b: {
      status: "unknown",
      latest: null,
      history: [
        { window_start: "2026-12-26T02:09:30Z", ble_healthy: true, ble_count: 31 },
      ],
    },
    zone_c: {
      status: "insufficient_data",
      latest: { window_start: "2026-12-26T02:09:30Z", ble_healthy: false, ble_count: 18 },
      history: [
        { window_start: "2026-12-26T02:09:30Z", ble_healthy: true, ble_count: 17 },
      ],
    },
  };
  context.generatedAt = "2026-12-26T02:10:00Z";
  vm.runInContext(
    "state.snapshot = { generated_at: generatedAt, incidents: [], zones, pins }; renderMap()",
    context,
  );

  assert.equal(vm.runInContext("state.map.activity.children.length", context), 0);
  const legend = elements["ble-activity-legend"];
  assert.equal(legend.hidden, false);
  const [head, list, note] = legend.children;
  assert.match(head.children[1].textContent, /Waiting for current healthy 60-second BLE windows/);
  assert.deepEqual(
    list.children.map((item) => item.children[2].textContent),
    ["No current reading", "No current reading", "No current reading"],
  );
  assert.ok(list.children.every((item) => /is-unavailable/.test(item.className)));
  assert.ok(list.children.every((item) => item.children[0].attributes.style === undefined));
  assert.equal(note.textContent, "Observed radios, not people or geographic coverage.");
  assert.match(elements["map-desc"].textContent, /Zone A no current healthy BLE reading/);
  assert.match(elements["map-desc"].textContent, /Zone B no current healthy BLE reading/);
  assert.match(elements["map-desc"].textContent, /Zone C no current healthy BLE reading/);
  assert.doesNotMatch(elements["map-desc"].textContent, /55 observed|44 observed|31 observed|17 observed/);
});

test("shuttle markers show each route's own letter, separate same-route buses and hide stale positions", () => {
  const { context, elements } = setup();
  const now = Date.now();
  const iso = (secondsAgo) => new Date(now - secondsAgo * 1000).toISOString();
  context.shuttleFeed = {
    status: "ok",
    source: "Approved test feed",
    fetched_at: iso(5),
    live_after_seconds: 60,
    hide_after_seconds: 300,
    buses: [
      { id: "a1", route_id: "A", latitude: 5.3574, longitude: 100.3035, heading: 90, fix_at: iso(10) },
      { id: "a2", route_id: "A", latitude: 5.3574, longitude: 100.3035, heading: 180, fix_at: iso(20) },
      { id: "b1", route_id: "B", latitude: 5.3565, longitude: 100.302, fix_at: iso(90) },
      { id: "c1", route_id: "C", latitude: 5.3565, longitude: 100.302, fix_at: iso(301) },
      { id: "d1", route_id: "D", latitude: 95, longitude: 100.3, fix_at: iso(10) },
      { id: "e1", route_id: "E", latitude: 5.3565, longitude: 100.302, fix_at: iso(-120) },
      { id: "bad", route_id: "A", latitude: 5.3565, longitude: 100.302, fix_at: "not-a-time" },
      { id: "t1", route_id: "T310", latitude: 5.355, longitude: 100.4, fix_at: iso(10) },
      { id: "x1", route_id: "Z", latitude: 5.3565, longitude: 100.302, fix_at: iso(10) },
    ],
  };
  context.geometry = new Map(shuttleRouteData.routes.map((route) => [route.route_id, route.path]));
  vm.runInContext(
    "state.shuttleRoutes = geometry; state.snapshot = { incidents: [], shuttles: shuttleFeed }; renderMap()",
    context,
  );

  const markers = vm.runInContext("state.map.shuttles.children", context);
  assert.equal(markers.length, 3);
  assert.deepEqual(markers.map((marker) => marker.attributes["data-route-letter"]), ["A", "A", "B"]);
  assert.deepEqual(markers.map((marker) => marker.children[2].textContent), ["A", "A", "B"]);
  assert.equal(markers[0].children[1].attributes.fill, "#C73A22");
  assert.equal(markers[2].children[1].attributes.fill, "#2B62E3");
  assert.equal(markers[0].attributes["data-bus-status"], "live");
  assert.equal(markers[2].attributes["data-bus-status"], "ageing");
  assert.match(markers[2].attributes.class, /is-ageing/);
  assert.notEqual(markers[0].attributes.transform, markers[1].attributes.transform);
  assert.match(markers[0].children[3].textContent, /Laluan A \(A\) shuttle 1 of 2, live/);
  assert.match(markers[2].children[3].textContent, /ageing, position 9\d?s old/);
  assert.match(markers[2].children[3].textContent, /Not verified by CampusSafe; not part of SOS/);

  const routeLines = vm.runInContext("state.map.shuttleRoutes.children", context);
  assert.deepEqual(routeLines.map((line) => line.attributes["data-route-id"]), ["A", "B"]);
  assert.equal(routeLines[0].attributes.stroke, "#C73A22");
  assert.match(routeLines[0].children[0].textContent, /not a live bus position/);

  const legend = elements["shuttle-legend"];
  assert.equal(legend.hidden, false);
  const [head, routes, note] = legend.children;
  assert.equal(head.children[0].textContent, "Campus shuttles by route letter");
  const status = head.children[1].textContent;
  assert.match(status, /Approved test feed/);
  assert.match(status, /3 buses shown/);
  assert.match(status, /1 hidden older than 300s/);
  assert.match(status, /1 outside mapped view/);
  assert.match(status, /4 ignored invalid/);
  assert.deepEqual(routes.children.map((item) => item.children[0].textContent), ["A", "B", "C", "D", "E", "T310"]);
  assert.match(routes.children[0].children[1].textContent, /Laluan A - 2 buses/);
  assert.match(routes.children[2].children[1].textContent, /Laluan C - no live bus/);
  assert.match(routes.children[5].children[0].attributes.style, /#475569/);
  assert.match(note.textContent, /separate from SOS and incident data/);
  assert.match(elements["map-desc"].textContent, /3 buses shown by route letter \(A 2, B 1\)/);
  assert.match(elements["map-desc"].textContent, /1 hidden older than 300 seconds/);

  vm.runInContext("state.layers.shuttles = false; renderMap()", context);
  assert.equal(vm.runInContext("state.map.shuttles.children.length", context), 0);
  assert.equal(vm.runInContext("state.map.shuttleRoutes.children.length", context), 0);
  assert.equal(legend.hidden, true);
  assert.match(elements["map-desc"].textContent, /Shuttle layer hidden/);

  vm.runInContext(
    "state.layers.shuttles = true; state.snapshot = { incidents: [], shuttles: { status: 'unconfigured', buses: [] } }; renderMap()",
    context,
  );
  assert.equal(vm.runInContext("state.map.shuttles.children.length", context), 0);
  assert.equal(vm.runInContext("state.map.shuttleRoutes.children.length", context), 0);
  assert.equal(legend.hidden, false);
  assert.match(legend.children[0].children[1].textContent, /No approved shuttle feed is configured/);
  assert.match(legend.children[0].children[1].textContent, /no bus positions are shown or estimated/);
  assert.match(elements["map-desc"].textContent, /no approved feed configured; no bus positions shown/);
  assert.ok(legend.children[1].children.every((item) => /is-empty/.test(item.className)));
});

test("shuttle feed failures are explicit and ageing thresholds match 60s and 5min rules", () => {
  const { context, elements } = setup();
  const now = Date.UTC(2026, 11, 28, 5, 0, 0);
  const at = (secondsAgo) => new Date(now - secondsAgo * 1000).toISOString();
  context.feedNow = now;
  context.feed = {
    status: "ok",
    source: "Approved test feed",
    fetched_at: at(0),
    buses: [
      { id: "live", route_id: "A", latitude: 5.3574, longitude: 100.3035, fix_at: at(59) },
      { id: "ageing", route_id: "A", latitude: 5.3574, longitude: 100.3035, fix_at: at(60) },
      { id: "agedge", route_id: "B", latitude: 5.3565, longitude: 100.302, fix_at: at(300) },
      { id: "hidden", route_id: "C", latitude: 5.3565, longitude: 100.302, fix_at: at(301) },
    ],
  };
  const model = JSON.parse(vm.runInContext(
    "state.snapshot = { incidents: [], shuttles: feed }; JSON.stringify(shuttleModel(feedNow))",
    context,
  ));
  assert.deepEqual(
    Object.fromEntries(model.buses.map((bus) => [bus.id, bus.phase])),
    { live: "live", ageing: "ageing", agedge: "ageing" },
  );
  assert.equal(model.hidden, 1);
  assert.equal(model.invalid, 0);

  const actualNow = Date.now();
  const actualAt = (secondsAgo) => new Date(actualNow - secondsAgo * 1000).toISOString();
  context.feed = {
    status: "unavailable",
    source: "Approved test feed",
    fetched_at: actualAt(10),
    buses: [
      { id: "last", route_id: "A", latitude: 5.3574, longitude: 100.3035, fix_at: actualAt(30) },
    ],
  };
  vm.runInContext("state.snapshot = { incidents: [], shuttles: feed }; renderMap()", context);
  const legend = elements["shuttle-legend"];
  assert.match(legend.children[0].children[1].textContent, /Feed unavailable \(Approved test feed\)/);
  assert.match(legend.children[0].children[1].textContent, /showing last positions/);
  assert.match(legend.children[0].children[1].className, /shuttle-legend-warn/);
  assert.equal(vm.runInContext("state.map.shuttles.children.length", context), 1);

  context.feed = { status: "unavailable", source: "Approved test feed", fetched_at: null, buses: [] };
  vm.runInContext("state.snapshot = { incidents: [], shuttles: feed }; renderMap()", context);
  assert.match(legend.children[0].children[1].textContent, /Shuttle feed unavailable \(Approved test feed\) - no bus positions shown/);
  assert.equal(vm.runInContext("state.map.shuttles.children.length", context), 0);
});

test("call post pin turns red for active call-post incidents and returns to normal after resolution", () => {
  const { context, elements } = setup();
  context.pins = [
    {
      node_id: "anchor_1", zone_id: "zone_a",
      latitude: 5.3558745083700705, longitude: 100.30038758455308,
    },
    {
      node_id: "anchor_2", zone_id: "zone_b",
      latitude: 5.356242237591961, longitude: 100.30057927038594,
    },
    {
      node_id: "post_01", zone_id: "zone_c",
      latitude: 5.355911641848173, longitude: 100.30033700012709,
    },
  ];
  context.incident = {
    id: "post-sos-1", source: "call_post", state: "received",
    zone_id: "zone_c", location_source: "fixed_post",
  };
  context.resolvedIncident = { ...context.incident, state: "resolved" };
  context.phoneIncident = {
    id: "phone-sos-1", source: "phone", state: "received",
    zone_id: "zone_c", location_source: "manual_zone",
  };

  vm.runInContext("state.snapshot = { incidents: [], pins }; renderMap()", context);
  let pins = vm.runInContext("state.map.pins.children", context);
  assert.equal(pins.length, 3);
  assert.doesNotMatch(pins[2].attributes.class, /is-incident/);
  assert.equal(pins[2].attributes["data-incident-active"], undefined);
  assert.doesNotMatch(elements["map-desc"].textContent, /Call post incident active/);

  vm.runInContext("state.snapshot = { incidents: [incident], pins }; renderMap()", context);
  pins = vm.runInContext("state.map.pins.children", context);
  assert.doesNotMatch(pins[0].attributes.class, /is-incident/);
  assert.doesNotMatch(pins[1].attributes.class, /is-incident/);
  assert.match(pins[2].attributes.class, /device-pin/);
  assert.match(pins[2].attributes.class, /is-incident/);
  assert.equal(pins[2].attributes["data-incident-active"], "true");
  assert.match(pins[2].children[2].textContent, /Active call-post incident; pin shown red/);
  assert.match(elements["map-desc"].textContent, /Call post incident active: Zone C call post pin shown red/);

  vm.runInContext("state.snapshot = { incidents: [phoneIncident], pins }; renderMap()", context);
  pins = vm.runInContext("state.map.pins.children", context);
  assert.doesNotMatch(pins[2].attributes.class, /is-incident/);
  assert.equal(pins[2].attributes["data-incident-active"], undefined);
  assert.doesNotMatch(elements["map-desc"].textContent, /Call post incident active/);

  vm.runInContext("state.snapshot = { incidents: [resolvedIncident], pins }; renderMap()", context);
  pins = vm.runInContext("state.map.pins.children", context);
  assert.doesNotMatch(pins[2].attributes.class, /is-incident/);
  assert.equal(pins[2].attributes["data-incident-active"], undefined);

  const css = fs.readFileSync(path.join(web, "assets/dashboard.v2.css"), "utf8");
  assert.match(css, /\.device-pin\.is-incident \.device-pin-shape\s*\{[^}]*fill:\s*var\(--negative\)/);
});

test("device pins render separately, preview inside campus and save through the API", async () => {
  const { context, elements } = setup();
  const pins = [
    {
      node_id: "anchor_1", zone_id: "zone_a",
      latitude: 5.3558745083700705, longitude: 100.30038758455308,
      updated_at: "2026-12-26T03:00:00Z",
    },
    {
      node_id: "anchor_2", zone_id: "zone_b",
      latitude: 5.356242237591961, longitude: 100.30057927038594,
      updated_at: "2026-12-26T03:00:00Z",
    },
    {
      node_id: "post_01", zone_id: "zone_c",
      latitude: 5.355911641848173, longitude: 100.30033700012709,
      updated_at: "2026-12-26T03:00:00Z",
    },
  ];
  context.pins = pins;
  vm.runInContext("state.snapshot = { incidents: [], pins }; setPinMode(true)", context);
  assert.equal(elements["pin-panel"].hidden, false);
  assert.match(elements["pin-summary"].textContent, /3 of 3 pins saved on Pi 5/);
  const rendered = vm.runInContext("state.map.pins.children", context);
  assert.equal(rendered.length, 3);
  assert.match(rendered[0].attributes.class, /device-pin/);
  assert.match(rendered[0].children[2].textContent, /Operator-placed device location: Zone A anchor/);
  assert.match(rendered[0].children[2].textContent, /Not a surveyed boundary or GPS-verified position/);
  assert.equal(vm.runInContext("state.map.markers.children.length", context), 0);
  assert.equal(elements["pin-save"].disabled, true);
  assert.match(elements["map-desc"].textContent, /3 operator-placed device pins/);

  const [outsideX, outsideY] = vm.runInContext("mapPosition([100.31099, 5.35205])", context);
  context.outsideX = outsideX;
  context.outsideY = outsideY;
  assert.equal(vm.runInContext("setPinPreviewAt(outsideX, outsideY)", context), false);
  assert.equal(vm.runInContext("state.pinPreview", context), null);
  assert.match(elements["pin-preview-status"].textContent, /Outside the campus boundary/);

  const [insideX, insideY] = vm.runInContext("mapPosition([100.3035504, 5.3574323])", context);
  context.insideX = insideX;
  context.insideY = insideY;
  assert.equal(vm.runInContext("setPinPreviewAt(insideX, insideY)", context), true);
  const preview = vm.runInContext("state.pinPreview", context);
  assert.equal(preview.nodeId, "anchor_1");
  assert.ok(Math.abs(preview.latitude - 5.3574323) < 1e-6);
  assert.ok(Math.abs(preview.longitude - 100.3035504) < 1e-6);
  assert.equal(vm.runInContext("state.map.pins.children.length", context), 4);
  const previewPin = vm.runInContext("state.map.pins.children[3]", context);
  assert.match(previewPin.attributes.class, /is-preview/);
  assert.match(previewPin.children[2].textContent, /Preview operator-placed device location/);
  assert.equal(elements["pin-save"].disabled, false);
  assert.match(elements["pin-preview-status"].textContent, /Preview Zone A anchor/);
  assert.match(elements["pin-preview-status"].textContent, /not GPS-verified/);

  context.calls = [];
  context.savedPin = {
    node_id: "anchor_1", zone_id: "zone_a",
    latitude: 5.3574323, longitude: 100.3035504,
    updated_at: "2026-12-26T04:00:00Z",
  };
  vm.runInContext(
    'authedFetch = async (path, options) => { calls.push({ path, options }); return savedPin; };',
    context,
  );
  assert.equal(await vm.runInContext("savePinPreview()", context), true);
  assert.equal(context.calls.length, 1);
  assert.equal(context.calls[0].path, "/api/pins/anchor_1");
  assert.equal(context.calls[0].options.method, "PUT");
  assert.deepEqual(JSON.parse(context.calls[0].options.body), {
    latitude: 5.3574323, longitude: 100.3035504,
  });
  assert.equal(vm.runInContext("state.pinPreview", context), null);
  assert.equal(vm.runInContext("state.snapshot.pins[0].latitude", context), 5.3574323);
  assert.equal(elements["pin-save"].disabled, true);

  context.window = { confirm: () => true };
  context.deleteCalls = [];
  vm.runInContext(
    'authedFetch = async (path, options) => { deleteCalls.push({ path, options }); return { node_id: "anchor_1", removed: true }; };',
    context,
  );
  assert.equal(await vm.runInContext("removeSavedPin()", context), true);
  assert.equal(context.deleteCalls.length, 1);
  assert.equal(context.deleteCalls[0].path, "/api/pins/anchor_1");
  assert.equal(context.deleteCalls[0].options.method, "DELETE");
  assert.equal(vm.runInContext("state.snapshot.pins.length", context), 2);
  assert.match(elements["pin-preview-status"].textContent, /Zone A anchor has no saved pin/);
});

test("service worker caches only the phone shell and leaves dashboard assets on the network", async () => {
  const swSource = fs.readFileSync(path.join(web, "sw.js"), "utf8");
  const listeners = {};
  const cacheStore = new Map();
  const fetches = [];
  const clientsByUrl = {
    "dashboard-client": { url: "http://gateway.test/" },
    "phone-client": { url: "http://gateway.test/sos" },
  };
  const makeCache = (name) => {
    if (!cacheStore.has(name)) {
      const entries = new Map();
      cacheStore.set(name, {
        entries,
        addAll: async () => {},
        put: async (request, response) => {
          entries.set(typeof request === "string" ? request : request.url, response);
        },
        match: async (request) => entries.get(typeof request === "string" ? request : request.url),
      });
    }
    return cacheStore.get(name);
  };
  const context = vm.createContext({
    URL,
    console,
    caches: {
      open: async (name) => makeCache(name),
      keys: async () => [...cacheStore.keys()],
      delete: async (name) => cacheStore.delete(name),
    },
    fetch: async (request) => {
      fetches.push(request.url);
      return {
        ok: true,
        status: 200,
        clone() { return this; },
      };
    },
  });
  context.self = {
    location: { origin: "http://gateway.test" },
    addEventListener: (type, handler) => { listeners[type] = handler; },
    skipWaiting: async () => {},
    clients: {
      claim: async () => {},
      get: async (id) => clientsByUrl[id] || null,
    },
  };
  vm.runInContext(swSource, context);

  async function dispatchFetch(url, { mode = "cors", clientId = "dashboard-client" } = {}) {
    let responsePromise = null;
    listeners.fetch({
      request: { method: "GET", url, mode },
      clientId,
      respondWith: (promise) => { responsePromise = promise; },
      waitUntil: () => {},
    });
    if (responsePromise) await responsePromise;
    return Boolean(responsePromise);
  }

  assert.equal(await dispatchFetch("http://gateway.test/", { mode: "navigate" }), false);
  assert.equal(await dispatchFetch("http://gateway.test/assets/dashboard.v2.js"), true);
  assert.equal(fetches.at(-1), "http://gateway.test/assets/dashboard.v2.js");
  assert.equal(cacheStore.size, 0);

  assert.equal(
    await dispatchFetch("http://gateway.test/assets/sos.js", { clientId: "phone-client" }),
    true,
  );
  assert.ok(cacheStore.get("campussafe-shell-v3").entries.has("http://gateway.test/assets/sos.js"));
  assert.equal(
    await dispatchFetch("http://gateway.test/sos", { mode: "navigate", clientId: "phone-client" }),
    true,
  );

  const sosSource = fs.readFileSync(path.join(web, "assets/sos.js"), "utf8");
  assert.match(sosSource, /scope:\s*"\/sos"/);
  assert.match(sosSource, /\.unregister\(\)/);
  assert.match(source, /cleanupLegacyDashboardCache/);
  const indexHtml = fs.readFileSync(path.join(web, "index.html"), "utf8");
  assert.match(indexHtml, /\/assets\/dashboard\.v2\.js/);
  assert.match(indexHtml, /\/assets\/dashboard\.v2\.css/);
  assert.doesNotMatch(indexHtml, /\/assets\/dashboard\.js/);
});

test("incident panel follows visual and keyboard order as phone width changes", () => {
  const { context, elements } = setup();
  const main = elements["main-content"];
  const side = elements["side-col"];
  const incident = elements["incident-panel"];
  const map = new Node("map-panel");
  main.append(map);
  side.append(incident);

  vm.runInContext("placeIncidentsOnPhone(true)", context);
  assert.deepEqual(main.children, [incident, map]);
  assert.deepEqual(side.children, []);
  vm.runInContext("placeIncidentsOnPhone(false)", context);
  assert.deepEqual(main.children, [map]);
  assert.deepEqual(side.children, [incident]);
});
