const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const web = path.join(__dirname, "../campussafe/web");
const mapData = JSON.parse(fs.readFileSync(path.join(web, "assets/usm-main-campus.json"), "utf8"));
const source = fs.readFileSync(path.join(web, "assets/dashboard.js"), "utf8")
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
  const elements = Object.fromEntries(["campus-map", "map-unplaced", "map-desc", "zone-list", "main-content", "side-col", "incident-panel",
    "map-building-select", "map-building-detail"].map((id) => [id, new Node(id)]));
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
  assert.match(markers[0].children[3].textContent, /DRILL — not monitored for emergencies/);
  assert.match(elements["map-unplaced"].children[0].textContent, /4/);
  assert.equal(elements["map-unplaced"].children[1].children.length, 4);
  assert.match(elements["map-desc"].textContent, /6 active drill incidents: 2 with in-campus GPS positions, 4 without/);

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
  assert.equal(ident.children[1].children[0].textContent, "Observed BLE baseline 10");
  assert.deepEqual(metrics.children.map((metric) => metric.children[0].textContent), ["BLE", "Index"]);
  assert.deepEqual(metrics.children.map((metric) => metric.children[1].textContent), ["5", "50.0"]);
  assert.equal(status.children[0].textContent, "BLE ready");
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
