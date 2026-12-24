// Shared GPS recording, drag timing and simulated position source.
const simEl = (id) => document.getElementById(id);
let session = null;
let sessionSequence = 0;
let resultSession = null;
let liveMap = null;
let liveLine = null;
let liveMarker = null;
let lastStorageWrite = 0;
let startAudioContext = null;
const splitSpeeds = [25, 50, 100, 120];

function openSimulation() {
  document.querySelector('.nav-item[data-target="tab-live"]').click();
  simEl("simulationForm").classList.remove("hidden");
}
simEl("openSimulationBtn").addEventListener("click", openSimulation);
simEl("toggleSimulationBtn").addEventListener("click", () => {
  simEl("simulationForm").classList.toggle("hidden");
});
simEl("simUseGpsBtn").addEventListener("click", () => {
  if (!navigator.geolocation) { simEl("simStatus").textContent = "GPS недоступен."; return; }
  navigator.geolocation.getCurrentPosition((pos) => {
    simEl("simLat").value = pos.coords.latitude.toFixed(6);
    simEl("simLon").value = pos.coords.longitude.toFixed(6);
    simEl("simStatus").textContent = "Стартовая точка обновлена.";
  }, (err) => { simEl("simStatus").textContent = "GPS: " + err.message; }, { timeout: 10000 });
});
simEl("simPreset").addEventListener("change", () => {
  const preset = simEl("simPreset").value;
  if (preset === "city") setPreset(50, 8, 15, 0.5);
  if (preset === "power") setPreset(110, 3.5, 15, 0.7);
});
function setPreset(max, accel, hold, noise) {
  simEl("simMax").value = max;
  simEl("simAccel").value = accel;
  simEl("simHold").value = hold;
  simEl("simNoise").value = noise;
}
["simMax", "simAccel", "simHold", "simNoise"].forEach((id) => {
  simEl(id).addEventListener("input", () => { simEl("simPreset").value = "custom"; });
});
function beepStart() {
  try {
    const ctx = startAudioContext || new (window.AudioContext || window.webkitAudioContext)();
    startAudioContext = ctx;
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.value = 0.06;
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(); osc.stop(ctx.currentTime + 0.12);
    osc.onended = () => { osc.disconnect(); gain.disconnect(); };
  } catch (_) { /* Audio may be disabled in the host. */ }
}
function flashStart() {
  const flash = document.createElement("div");
  flash.className = "simulation-flash";
  document.body.appendChild(flash);
  setTimeout(() => flash.remove(), 350);
}
function beginSession(mode, options) {
  if (session) return null;
  const s = {
    mode, options, sequence: ++sessionSequence, distanceKm: 0, maxSpeed: 0,
    splits: {}, zeroMs: null, firstMs: null, previous: null, timer: null,
    countdown: null, finished: false, coords: [], lastDraw: 0
  };
  session = s;
  livePoints = [];
  resultSession = null;
  lastStorageWrite = 0;
  simEl("liveUploadBox").classList.add("hidden");
  simEl("liveStartBtn").classList.add("hidden");
  simEl("liveStopBtn").classList.remove("hidden");
  simEl("liveStateBadge").textContent = mode === "test" ? "СИМУЛЯЦИЯ" : "ЗАПИСЬ GPS";
  simEl("liveStateBadge").classList.add("recording");
  simEl("liveStateBadge").classList.toggle("simulated", mode === "test");
  simEl("liveMap").classList.remove("hidden");
  simEl("liveSimChart").classList.remove("hidden");
  simEl("liveChartLegend").classList.remove("hidden");
  simEl("liveSplits").textContent = "";
  updateLiveMetricsUI();
  simEl("liveSpeedVal").textContent = "0.0";
  simEl("liveTimeVal").textContent = "0.00 с";
  if (liveLine && liveMap) liveLine.setLatLngs([]);
  return s;
}
function afterCountdown(s, enabled, start) {
  if (!enabled) { start(); return; }
  try {
    startAudioContext ||= new (window.AudioContext || window.webkitAudioContext)();
    if (startAudioContext.state === "suspended") startAudioContext.resume().catch(() => {});
  } catch (_) {}
  let remaining = 5;
  simEl("liveStateBadge").textContent = "СТАРТ ЧЕРЕЗ 5";
  s.countdown = setInterval(() => {
    if (session !== s) { clearInterval(s.countdown); return; }
    remaining--;
    if (remaining > 0) {
      simEl("liveStateBadge").textContent = "СТАРТ ЧЕРЕЗ " + remaining;
    } else {
      clearInterval(s.countdown); s.countdown = null;
      beepStart(); flashStart();
      simEl("liveStateBadge").textContent = s.mode === "test" ? "СИМУЛЯЦИЯ" : "ОЖИДАНИЕ 5 КМ/Ч";
      start();
    }
  }, 1000);
}
function startGpsRecording() {
  if (!navigator.geolocation) { alert("Геолокация не поддерживается."); return; }
  const s = beginSession("gps", {
    drag: simEl("dragEnabled").checked,
    timer: simEl("dragEnabled").checked && simEl("dragCountdown").checked,
    target: Number(simEl("simTarget").value)
  });
  if (!s) return;
  localStorage.removeItem(LIVE_STORAGE_KEY);
  afterCountdown(s, s.options.timer, () => {
    if (session !== s) return;
    liveWatchId = navigator.geolocation.watchPosition(
      (pos) => { if (session === s) ingestPosition(pos, s); },
      (err) => { simEl("simStatus").textContent = "GPS: " + err.message; console.warn(err); },
      { enableHighAccuracy: true, maximumAge: 500, timeout: 10000 }
    );
  });
}
function stopGpsRecording() { if (session) finishSession(session, false); }

// Both watchPosition and the simulator call this function with a Position-like object.
function ingestPosition(pos, s, telemetry = {}) {
  if (session !== s || s.finished) return;
  const t = pos.timestamp;
  const lat = pos.coords.latitude;
  const lon = pos.coords.longitude;
  if (![t, lat, lon].every(Number.isFinite)) return;
  const prev = s.previous;
  if (prev && t <= prev.t_ms) return;
  const dt = prev ? (t - prev.t_ms) / 1000 : 0;
  const moved = prev ? haversineKm(prev.lat, prev.lon, lat, lon) : 0;
  const speed = Number.isFinite(pos.coords.speed) && pos.coords.speed >= 0
    ? pos.coords.speed * 3.6 : (dt > 0 ? moved * 3600 / dt : 0);
  const pt = {
    t_ms: t, lat, lon, speed_kmh: speed,
    accel_x: telemetry.accel_x ?? latestAccel.x,
    accel_y: telemetry.accel_y ?? latestAccel.y,
    accel_z: telemetry.accel_z ?? latestAccel.z,
    ...telemetry
  };
  if (s.firstMs === null) s.firstMs = t;
  if (prev) {
    // Integrate speed when supplied, avoiding accumulated GPS jitter at rest.
    s.distanceKm += Number.isFinite(pos.coords.speed)
      ? (prev.speed_kmh + speed) * 0.5 * dt / 3600 : moved;
  }
  s.maxSpeed = Math.max(s.maxSpeed, speed);
  if (s.options.drag) updateDragSplits(s, prev, pt);
  s.previous = pt;
  livePoints.push(pt);
  s.coords.push([lat, lon]);
  simEl("liveSpeedVal").textContent = speed.toFixed(1);
  simEl("liveDistVal").textContent = s.distanceKm.toFixed(2) + " км";
  simEl("liveMaxSpeedVal").textContent = s.maxSpeed.toFixed(1) + " км/ч";
  simEl("livePointsCount").textContent = livePoints.length;
  simEl("liveTimeVal").textContent = ((t - (s.zeroMs ?? s.firstMs)) / 1000).toFixed(2) + " с";
  if (s.mode === "gps" && Date.now() - lastStorageWrite > 1000) {
    try { localStorage.setItem(LIVE_STORAGE_KEY, JSON.stringify(livePoints)); } catch (_) {}
    lastStorageWrite = Date.now();
  }
  drawLivePosition(s);
  if (s.options.drag && s.splits[String(s.options.target)] != null) finishSession(s, true);
}
function updateDragSplits(s, prev, pt) {
  const startSpeed = s.options.timer ? 5 : 0;
  if (s.zeroMs === null) {
    if (startSpeed === 0 && pt.speed_kmh > 0) {
      s.zeroMs = prev ? prev.t_ms : pt.t_ms;
    } else if (pt.speed_kmh >= startSpeed && startSpeed > 0) {
      if (prev && pt.speed_kmh > prev.speed_kmh) {
        const crossing = prev.t_ms + (pt.t_ms - prev.t_ms) *
          (startSpeed - prev.speed_kmh) / (pt.speed_kmh - prev.speed_kmh);
        const slope = (pt.speed_kmh - prev.speed_kmh) / (pt.t_ms - prev.t_ms);
        s.zeroMs = Math.max(s.firstMs, crossing - startSpeed / slope);
      } else s.zeroMs = pt.t_ms;
    }
  }
  if (s.zeroMs === null || !prev || pt.speed_kmh <= prev.speed_kmh) return;
  splitSpeeds.forEach((v) => {
    if (v <= s.options.target && s.splits[v] == null && prev.speed_kmh < v && pt.speed_kmh >= v) {
      const cross = prev.t_ms + (pt.t_ms - prev.t_ms) *
        (v - prev.speed_kmh) / (pt.speed_kmh - prev.speed_kmh);
      s.splits[v] = Math.max(0.001, (cross - s.zeroMs) / 1000);
    }
  });
  simEl("liveSplits").textContent = splitSpeeds.filter((v) => v <= s.options.target)
    .map((v) => "0–" + v + ": " + (s.splits[v] == null ? "—" : s.splits[v].toFixed(2) + " с")).join("  ·  ");
}
function drawLivePosition(s) {
  if (typeof L !== "undefined" && s.coords.length) {
    if (!liveMap) {
      liveMap = L.map("liveMap", { zoomControl: false }).setView(s.coords[0], 15);
      L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
        attribution: "&copy; OpenStreetMap &copy; CARTO", maxZoom: 19
      }).addTo(liveMap);
      liveLine = L.polyline([], { color: "#00e5ff", weight: 4 }).addTo(liveMap);
      liveMarker = L.circleMarker(s.coords[0], { radius: 7, color: "#fff", fillColor: "#ff3d57", fillOpacity: 1 }).addTo(liveMap);
      setTimeout(() => liveMap && liveMap.invalidateSize(), 100);
    }
    liveLine.setLatLngs(s.coords);
    liveMarker.setLatLng(s.coords[s.coords.length - 1]);
    if (s.coords.length % 15 === 0) liveMap.panTo(s.coords[s.coords.length - 1], { animate: false });
  }
  if (Date.now() - s.lastDraw < 150) return;
  s.lastDraw = Date.now();
  const canvas = simEl("liveSimChart");
  const ctx = canvas.getContext("2d");
  const w = canvas.clientWidth || 320, h = 100;
  canvas.width = w; canvas.height = h;
  ctx.fillStyle = "#131822"; ctx.fillRect(0, 0, w, h);
  const points = livePoints.slice(-300);
  if (points.length < 2) return;
  const max = Math.max(10, ...points.map((p) => p.speed_kmh));
  ctx.strokeStyle = "#00e5ff"; ctx.lineWidth = 2; ctx.beginPath();
  points.forEach((p, i) => {
    const x = i * w / (points.length - 1), y = h - 8 - p.speed_kmh / max * (h - 16);
    if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
  });
    ctx.stroke();
    const extra = [
      ["voltage_v", "#ffb300"], ["current_bat_a", "#ff9100"], ["temp_motor_c", "#b388ff"]
    ];
    extra.forEach(([key, color]) => {
      if (!points.some((p) => Number.isFinite(p[key]))) return;
      const top = Math.max(1, ...points.map((p) => p[key] || 0));
      ctx.strokeStyle = color; ctx.beginPath();
      points.forEach((p, i) => {
        const x = i * w / (points.length - 1), y = h - 8 - (p[key] || 0) / top * (h - 16);
        if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      });
      ctx.stroke();
    });
}

function destination(lat, lon, heading, meters) {
  const rad = Math.PI / 180, d = meters / 6371000, b = heading * rad;
  const a = lat * rad, l = lon * rad;
  const a2 = Math.asin(Math.sin(a) * Math.cos(d) + Math.cos(a) * Math.sin(d) * Math.cos(b));
  const l2 = l + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(a), Math.cos(d) - Math.sin(a) * Math.sin(a2));
  return [a2 / rad, ((l2 / rad + 540) % 360) - 180];
}
function simulationSpeed(t, cfg) {
  const ramp = simulationRamp(cfg);
  const factor = 1 - Math.exp(-3);
  const speed = t >= ramp ? cfg.max : cfg.max * (1 - Math.exp(-3 * t / ramp)) / factor;
  if (cfg.type === "drag") return Math.min(cfg.max, speed);
  if (t <= ramp + cfg.hold) return Math.min(cfg.max, speed);
  return cfg.max * Math.max(0, 1 - (t - ramp - cfg.hold) / 4);
}
function simulationRamp(cfg) {
  const factor = 1 - Math.exp(-3);
  const fraction = Math.min(1, 50 / cfg.max);
  const ref = -Math.log(1 - fraction * factor) / 3;
  return cfg.accel / ref;
}
function simulationTelemetry(speed, previousSpeed, dt, elapsed, cfg) {
  if (!cfg.telemetry) return {};
  const vehicle = state.vehicles.find((v) => String(v.id) === simEl("activeVehicleSelect").value);
  const series = vehicle ? vehicle.series_cells : (cfg.max > 60 ? 20 : 13);
  const limit = vehicle && vehicle.max_battery_current_a || (cfg.max > 60 ? 90 : 30);
  const phaseLimit = vehicle && vehicle.max_phase_current_a || limit * 2.2;
  const accel = dt ? (speed - previousSpeed) / 3.6 / dt : 0;
  const load = Math.min(1, Math.max(0.08, speed / cfg.max * 0.55 + Math.max(0, accel) * 0.18));
  const bat = Math.min(limit, limit * load);
  const voltage = Math.max(0, series * 4.05 - bat * series * 0.004);
  return {
    voltage_v: voltage, current_bat_a: bat, current_phase_a: Math.min(phaseLimit, bat * (2.1 - speed / cfg.max * 0.7)),
    temp_mosfet_c: Math.min(110, 25 + elapsed * load * 0.12),
    temp_motor_c: Math.min(140, 25 + elapsed * load * 0.2),
    accel_x: accel, accel_y: 0, accel_z: 0
  };
}
simEl("simulationForm").addEventListener("submit", (event) => {
  event.preventDefault();
  if (session) { simEl("simStatus").textContent = "Сначала останови текущую запись."; return; }
  const cfg = {
    type: simEl("simType").value, target: Number(simEl("simTarget").value),
    max: Number(simEl("simMax").value), accel: Number(simEl("simAccel").value),
    hold: Number(simEl("simHold").value), noise: Number(simEl("simNoise").value),
    heading: Number(simEl("simHeading").value), lat: Number(simEl("simLat").value),
    lon: Number(simEl("simLon").value), rate: Number(simEl("simRate").value),
    timer: simEl("simTimer").checked, save: simEl("simSave").checked, telemetry: simEl("simTelemetry").checked
  };
  if (cfg.type === "drag" && cfg.target > cfg.max) {
    simEl("simStatus").textContent = "Цель выше максимальной скорости пресета."; return;
  }
  document.querySelector('.nav-item[data-target="tab-live"]').click();
  const s = beginSession("test", { ...cfg, drag: cfg.type === "drag" });
  if (!s) return;
  simEl("simStatus").textContent = "Симуляция запущена.";
  afterCountdown(s, cfg.timer, () => {
    const epoch = Date.now(), wall = performance.now();
    let t = 0, meters = 0, lastSpeed = 0;
    const emit = () => {
      const speed = simulationSpeed(t, cfg);
      if (t > 0) meters += (lastSpeed + speed) / 7.2 * 0.15;
      const jitter = cfg.noise * Math.random();
      const center = destination(cfg.lat, cfg.lon, cfg.heading, meters);
      const point = destination(center[0], center[1], Math.random() * 360, jitter);
      const telemetry = simulationTelemetry(speed, lastSpeed, 0.15, t, cfg);
      ingestPosition({ timestamp: epoch + t * 1000, coords: {
        latitude: point[0], longitude: point[1], speed: speed / 3.6
      } }, s, telemetry);
      lastSpeed = speed;
    };
    emit();
    s.timer = setInterval(() => {
      const wanted = (performance.now() - wall) / 1000 * cfg.rate;
      while (t + 0.15 <= wanted && session === s) {
        t += 0.15;
        emit();
        if (cfg.type === "free" && t >= simulationRamp(cfg) + cfg.hold + 4) {
          finishSession(s, true); break;
        }
        if (cfg.type === "drag" && t > simulationRamp(cfg) + 1) {
          finishSession(s, true); break;
        }
      }
    }, 150);
  });
});

function finishSession(s, completed) {
  if (session !== s || s.finished) return;
  s.finished = true;
  clearInterval(s.timer); clearInterval(s.countdown);
  if (liveWatchId !== null) { navigator.geolocation.clearWatch(liveWatchId); liveWatchId = null; }
  session = null;
  simEl("liveStopBtn").classList.add("hidden");
  simEl("liveStartBtn").classList.remove("hidden");
  simEl("liveStateBadge").textContent = s.mode === "test" ? "СИМУЛЯЦИЯ · СТОП" : "ПАУЗА";
  simEl("liveStateBadge").classList.remove("recording");
  simEl("liveStateBadge").classList.remove("simulated");
  if (s.mode === "gps") {
    try { localStorage.setItem(LIVE_STORAGE_KEY, JSON.stringify(livePoints)); } catch (_) {}
  }
  if (livePoints.length < 5) return;
  if (s.mode === "gps" && !s.options.drag) {
    simEl("liveUploadBox").classList.remove("hidden"); return;
  }
  const result = {
    mode: s.mode, points: livePoints.slice(), splits: { ...s.splits },
    target: s.options.target, completed, distanceKm: s.distanceKm, maxSpeed: s.maxSpeed,
    rideId: null, dragSaved: false
  };
  resultSession = result;
  const { ride, telemetry } = localRideResult(result);
  document.querySelector('.nav-item[data-target="tab-rides"]').click();
  showRideDetail(ride, telemetry);
  showResultTools(result);
  if (s.mode === "test" && s.options.save && completed) saveResult(result);
}

function localRideResult(result) {
  const pts = result.points;
  const t0 = pts[0].t_ms;
  const channels = ["speed_kmh", "voltage_v", "current_bat_a", "current_phase_a",
    "temp_mosfet_c", "temp_motor_c", "lat", "lon"];
  const telemetry = { nPoints: pts.length, hasGps: true,
    time_s: Float32Array.from(pts, (p) => (p.t_ms - t0) / 1000) };
  channels.forEach((key) => { telemetry[key] = Float32Array.from(pts, (p) => p[key] || 0); });
  telemetry.power_w = Float32Array.from(pts, (p) => (p.voltage_v || 0) * (p.current_bat_a || 0));
  telemetry.duty_cycle = new Float32Array(pts.length);
  const peak = (key) => pts.reduce((m, p) => Math.max(m, p[key] || 0), 0);
  const startVoltage = pts[0].voltage_v || 0;
  const minVoltage = pts.reduce((m, p) => Math.min(m, p.voltage_v || 0), startVoltage);
  const ride = {
    id: null, title: result.mode === "test" ? "TEST · Симуляция" : "Драг-заезд GPS",
    max_speed_kmh: result.maxSpeed, distance_km: result.distanceKm,
    peak_power_w: telemetry.power_w.reduce((m, v) => Math.max(m, v), 0),
    calculated_dcir_mohm: null, max_voltage_sag_v: startVoltage - minVoltage,
    min_voltage_v: minVoltage, peak_battery_current_a: peak("current_bat_a"),
    peak_phase_current_a: peak("current_phase_a"), efficiency_wh_km: 0, bottlenecks: []
  };
  let energyWh = 0;
  for (let i = 1; i < pts.length; i++) {
    energyWh += (telemetry.power_w[i - 1] + telemetry.power_w[i]) * 0.5 *
      (pts[i].t_ms - pts[i - 1].t_ms) / 3600000;
  }
  ride.efficiency_wh_km = result.distanceKm > 0 ? energyWh / result.distanceKm : 0;
  return { ride, telemetry };
}
function resultText(result) {
  const lines = [result.mode === "test" ? "[ТЕСТ / СИМУЛЯЦИЯ]" : "[GPS]",
    "Макс. скорость: " + result.maxSpeed.toFixed(1) + " км/ч",
    "Дистанция: " + result.distanceKm.toFixed(3) + " км"];
  splitSpeeds.forEach((v) => {
    if (result.splits[v] != null) lines.push("0–" + v + " км/ч: " + result.splits[v].toFixed(3) + " с");
  });
  return lines.join("\n");
}
function showResultTools(result) {
  simEl("testResultTools").classList.remove("hidden");
  simEl("resultModeBadge").textContent = result.mode === "test" ? "СИМУЛЯЦИЯ" : "GPS";
  simEl("dragReportText").textContent = resultText(result);
  simEl("testSaveStatus").textContent = "";
  simEl("saveTestResultBtn").disabled = false;
}
async function saveResult(result) {
  const btn = simEl("saveTestResultBtn");
  if (btn.disabled) return;
  btn.disabled = true;
  simEl("testSaveStatus").textContent = "Сохранение…";
  try {
    if (!result.rideId) {
      // The API limits uploads to 10,000 points. Preserve both endpoints when thinning.
      const step = Math.max(1, Math.ceil((result.points.length - 1) / 9998));
      const points = result.points.filter((_, i) => i % step === 0);
      if (points[points.length - 1] !== result.points[result.points.length - 1]) points.push(result.points[result.points.length - 1]);
      const response = await apiFetch("/api/rides/live", {
        method: "POST", headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({ title: result.mode === "test" ? "Симуляция" : "Драг GPS",
          start_mode: result.mode, vehicle_id: Number(simEl("activeVehicleSelect").value) || null, points })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || "Ошибка сохранения заезда");
      result.rideId = data.ride.id;
      state.currentRide = { ...state.currentRide, id: result.rideId };
    }
    if (Object.keys(result.splits).length && !result.dragSaved) {
      const response = await apiFetch("/api/drag-runs", {
        method: "POST", headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({ start_mode: result.mode, target_kmh: result.target,
          splits: result.splits, ride_id: result.rideId })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || "Ошибка сохранения отсечек");
      result.dragSaved = true;
    }
    simEl("testSaveStatus").textContent = "Сохранено в профиль.";
    await loadRidesList(); await loadDragHistory();
  } catch (err) {
    simEl("testSaveStatus").textContent = "Не удалось сохранить: " + err.message;
    btn.disabled = false;
  }
}
simEl("saveTestResultBtn").addEventListener("click", () => { if (resultSession) saveResult(resultSession); });
simEl("copyDragReportBtn").addEventListener("click", async () => {
  if (!resultSession) return;
  try {
    await navigator.clipboard.writeText(resultText(resultSession));
    simEl("testSaveStatus").textContent = "Отчёт скопирован.";
  } catch (_) {
    simEl("testSaveStatus").textContent = "Копирование недоступно в этом браузере.";
  }
});
simEl("downloadDragPngBtn").addEventListener("click", () => {
  if (!resultSession) return;
  const lines = resultText(resultSession).split("\n");
  const canvas = document.createElement("canvas");
  canvas.width = 900; canvas.height = 120 + lines.length * 52;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0b0e14"; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#00e5ff"; ctx.font = "bold 36px sans-serif";
  ctx.fillText("VescDino · " + (resultSession.mode === "test" ? "СИМУЛЯЦИЯ" : "GPS"), 40, 60);
  ctx.fillStyle = "#eef2f8"; ctx.font = "28px sans-serif";
  lines.forEach((line, i) => ctx.fillText(line, 40, 115 + i * 52));
  const link = document.createElement("a");
  link.download = resultSession.mode === "test" ? "vescdino-simulation.png" : "vescdino-gps.png";
  link.href = canvas.toDataURL("image/png"); link.click();
});
async function loadDragHistory() {
  try {
    const response = await apiFetch("/api/drag-runs", { headers: getAuthHeaders() });
    if (!response.ok) return;
    const data = await response.json();
    const runs = data.runs || [];
    simEl("dragHistory").textContent = runs.length ? "История драг-заездов: " + runs.slice(0, 5).map((r) =>
      (r.start_mode === "test" ? "TEST " : "GPS ") + "0–" + r.target_kmh + ": " +
      (r.splits[r.target_kmh] != null ? r.splits[r.target_kmh].toFixed(2) + " с" : "—")
    ).join("  ·  ") : "";
  } catch (_) {}
}
loadDragHistory();
