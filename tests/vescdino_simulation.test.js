const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

function createHarness() {
  const elements = new Map();
  const context2d = {
    fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}
  };
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      value: "", checked: false, textContent: "", disabled: false,
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener() {}, click() {}, getContext() { return context2d; }
    });
    return elements.get(id);
  }
  const cleared = [];
  const sandbox = vm.createContext({
    document: { getElementById: element, querySelector: () => element("nav") },
    window: {}, navigator: {}, console, performance, Date, Math,
    setInterval: () => 123, clearInterval: (id) => cleared.push(id), setTimeout() {},
    livePoints: [], liveWatchId: null, latestAccel: { x: 0, y: 0, z: 0 },
    LIVE_STORAGE_KEY: "test", localStorage: { setItem() {}, removeItem() {} },
    state: { vehicles: [] }, getAuthHeaders: () => ({}),
    apiFetch: async () => ({ ok: false }), loadRidesList: async () => {},
    updateLiveMetricsUI() {}, showRideDetail(ride, telemetry) { sandbox.lastRide = { ride, telemetry }; },
    haversineKm: (a, b, c, d) => Math.hypot(c - a, d - b) * 111
  });
  const source = fs.readFileSync(path.join(__dirname, "../web/static/vescdino_simulation.js"), "utf8");
  vm.runInContext(source, sandbox);
  return { run: (code) => vm.runInContext(code, sandbox), sandbox, cleared };
}

test("acceleration reaches 50 at the configured time and tapers", () => {
  const { run } = createHarness();
  assert.ok(Math.abs(run('simulationSpeed(3.5, {max:110, accel:3.5, type:"drag"})') - 50) < 1e-8);
  const speeds = Array.from({ length: 5 }, (_, i) =>
    run('simulationSpeed(' + i + ', {max:110, accel:3.5, type:"drag"})'));
  assert.ok(speeds[1] > speeds[2] - speeds[1]);
  assert.ok(speeds[2] - speeds[1] > speeds[3] - speeds[2]);
  assert.equal(run('simulationSpeed(100, {max:50, accel:8, hold:5, type:"free"})'), 0);
});

test("shared input interpolates drag splits and stops at the target", () => {
  const { run, sandbox } = createHarness();
  run('globalThis.s = beginSession("test", {drag:true, timer:true, target:50, save:false}); s.timer = 123');
  run(`[0, 5, 10, 30, 60].forEach((v, i) => ingestPosition({
    timestamp: [1000, 1500, 2000, 3000, 4000][i],
    coords: {latitude: 55 + i * 0.001, longitude: 37, speed: v / 3.6}
  }, s));`);
  assert.ok(Math.abs(run("s.splits[25]") - 1.75) < 1e-8);
  assert.ok(Math.abs(run("s.splits[50]") - 8 / 3) < 1e-8);
  assert.equal(run("session"), null);
  assert.equal(sandbox.lastRide.telemetry.nPoints, 5);
});

test("simulation coordinates move along the requested bearing", () => {
  const { run } = createHarness();
  const point = run("destination(55, 37, 90, 1000)");
  assert.ok(point[1] > 37);
  assert.ok(Math.abs(point[0] - 55) < 0.001);
});
