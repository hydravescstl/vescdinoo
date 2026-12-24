// version: v8 | file: web/static/vescdino_app_v8.js
/**
 * Клиентское ядро Telegram Mini App VescDino:
 * - Распаковка бинарного формата VDN1 (DecompressionStream 'deflate' -> Float32Array)
 * - Алгоритм прореживания LTTB (Largest-Triangle-Three-Buckets) для 60 FPS при 30 000+ точках
 * - 4 синхронизированных графика на чистом HTML5 Canvas с мультитач-зумом и панорамированием
 * - Синхронизация курсора графика с маркером на GPS-карте Leaflet
 * - Live GPS + Accelerometer трекер с буферизацией в localStorage
 */

const API_BASE_URL = "";

function apiFetch(path, options) {
  return fetch(API_BASE_URL + path, options);
}

const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
if (tg) {
  tg.ready();
  tg.expand();
}

function getAuthHeaders() {
  const headers = {};
  if (tg && tg.initData) {
    headers["X-Telegram-Init-Data"] = tg.initData;
  } else {
    headers["X-Dev-User-Id"] = "1000001";
  }
  return headers;
}

// --- Глобальное состояние ---
const state = {
  vehicles: [],
  rides: [],
  currentRide: null,
  telemetry: null,      // Распакованные Float32Array каналы
  viewStartIdx: 0,      // Левая граница видимого окна (индекс)
  viewEndIdx: 0,        // Правая граница видимого окна (индекс)
  cursorIdx: null,      // Текущий индекс под пальцем/мышью
  map: null,
  mapPolyline: null,
  mapMarker: null,
};

// --- Навигация по вкладкам ---
document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-view").forEach((v) => v.classList.remove("active"));
    btn.classList.add("active");
    const targetId = btn.getAttribute("data-target");
    document.getElementById(targetId).classList.add("active");
    if (targetId === "tab-rides" && state.telemetry) {
      requestAnimationFrame(renderAllCharts);
    }
  });
});

// --- Инициализация приложения ---
async function initApp() {
  restoreLiveSessionFromStorage();
  await Promise.all([loadProfileAndVehicles(), loadRidesList()]);
}

async function loadProfileAndVehicles() {
  try {
    const res = await apiFetch("/api/me", { headers: getAuthHeaders() });
    if (!res.ok) return;
    const data = await res.json();
    state.vehicles = data.vehicles || [];
    renderVehiclesSelect();
    renderGarageList();
  } catch (err) {
    console.error("Ошибка загрузки профиля:", err);
  }
}

function renderVehiclesSelect() {
  const sel = document.getElementById("activeVehicleSelect");
  const currentVal = sel.value;
  sel.innerHTML = `<option value="">По умолчанию (20S / 280мм)</option>`;
  state.vehicles.forEach((v) => {
    const opt = document.createElement("option");
    opt.value = v.id;
    opt.textContent = `${v.name} (${v.series_cells}S)`;
    sel.appendChild(opt);
  });
  if (currentVal) sel.value = currentVal;
}

function renderGarageList() {
  const container = document.getElementById("garageList");
  if (!state.vehicles.length) {
    container.innerHTML = `<div class="empty-state">В гараже пока пусто. Добавь свой конфиг выше.</div>`;
    return;
  }
  container.innerHTML = state.vehicles
    .map(
      (v) => `
      <div class="vehicle-card">
        <div>
          <h3>${escapeHtml(v.name)}</h3>
          <p>${v.series_cells}S • ${v.pole_pairs} пар полюсов • колесо ${v.wheel_diameter_mm} мм • райдер ${v.rider_weight_kg} кг</p>
        </div>
        <button class="btn-danger-sm" onclick="deleteVehicle(${v.id})">Удалить</button>
      </div>
    `
    )
    .join("");
}

document.getElementById("vehicleForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const payload = {
    name: document.getElementById("vName").value.trim(),
    series_cells: parseInt(document.getElementById("vSeries").value, 10),
    pole_pairs: parseInt(document.getElementById("vPoles").value, 10),
    wheel_diameter_mm: parseInt(document.getElementById("vWheel").value, 10),
    rider_weight_kg: parseFloat(document.getElementById("vRiderWeight").value) || 50.0,
    max_battery_current_a: parseFloat(document.getElementById("vBatLimit").value) || null,
    max_phase_current_a: parseFloat(document.getElementById("vPhaseLimit").value) || null,
  };

  const res = await apiFetch("/api/vehicles", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...getAuthHeaders() },
    body: JSON.stringify(payload),
  });
  if (res.ok) {
    document.getElementById("vehicleForm").reset();
    await loadProfileAndVehicles();
  }
});

window.deleteVehicle = async function (id) {
  const res = await apiFetch(`/api/vehicles/${id}`, {
    method: "DELETE",
    headers: getAuthHeaders(),
  });
  if (res.ok) await loadProfileAndVehicles();
};

// --- Загрузка CSV и список заездов ---
document.getElementById("csvFileInput").addEventListener("change", (e) => {
  const file = e.target.files[0];
  document.getElementById("fileNameLabel").textContent = file ? file.name : "Выбрать .CSV файл";
});

document.getElementById("uploadForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fileInput = document.getElementById("csvFileInput");
  if (!fileInput.files.length) return;

  const btn = document.getElementById("uploadSubmitBtn");
  const statusEl = document.getElementById("uploadStatus");
  btn.disabled = true;
  statusEl.textContent = "Расчёт физики, DCIR и упаковка массивов...";
  statusEl.classList.remove("hidden");

  const formData = new FormData();
  formData.append("file", fileInput.files[0]);
  const title = document.getElementById("rideTitleInput").value.trim();
  if (title) formData.append("title", title);
  const vehId = document.getElementById("activeVehicleSelect").value;
  if (vehId) formData.append("vehicle_id", vehId);

  try {
    const res = await apiFetch("/api/rides/upload", {
      method: "POST",
      headers: getAuthHeaders(),
      body: formData,
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || "Ошибка загрузки файла");
    }
    statusEl.classList.add("hidden");
    document.getElementById("uploadForm").reset();
    document.getElementById("fileNameLabel").textContent = "Выбрать .CSV файл";
    await loadRidesList();
    await openRideDetail(data.ride.id);
  } catch (err) {
    statusEl.textContent = `Ошибка: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

async function loadRidesList() {
  const container = document.getElementById("ridesListContainer");
  try {
    const res = await apiFetch("/api/rides", { headers: getAuthHeaders() });
    const data = await res.json();
    state.rides = data.rides || [];
    if (!state.rides.length) {
      container.innerHTML = `<div class="empty-state">Заездов пока нет. Загрузи CSV-лог VESC или запиши Live GPS трек.</div>`;
      return;
    }
    container.innerHTML = state.rides
      .map((r) => {
        const dcirStr = r.calculated_dcir_mohm ? ` • DCIR ${r.calculated_dcir_mohm} мОм` : "";
        return `
          <div class="ride-item" onclick="openRideDetail('${r.id}')">
            <div class="ride-item-main">
              <h3>${escapeHtml(r.title || "Заезд")}</h3>
              <div class="ride-item-meta">
                <span>${r.distance_km.toFixed(2)} км</span>
                <span>${formatDuration(r.duration_sec)}</span>
                <span>${r.efficiency_wh_km.toFixed(1)} Вт·ч/км${dcirStr}</span>
              </div>
            </div>
            <div class="ride-item-stats">
              <div class="ride-item-speed">${r.max_speed_kmh.toFixed(1)} км/ч</div>
              <div class="ride-item-power">${Math.round(r.peak_power_w)} Вт</div>
            </div>
          </div>
        `;
      })
      .join("");
  } catch (err) {
    container.innerHTML = `<div class="empty-state">Не удалось загрузить список заездов.</div>`;
  }
}

document.getElementById("backToListBtn").addEventListener("click", () => {
  document.getElementById("rideDetailView").classList.add("hidden");
  document.getElementById("ridesListContainer").classList.remove("hidden");
  state.telemetry = null;
});

document.getElementById("deleteRideBtn").addEventListener("click", async () => {
  if (!state.currentRide) return;
  const res = await apiFetch(`/api/rides/${state.currentRide.id}`, {
    method: "DELETE",
    headers: getAuthHeaders(),
  });
  if (res.ok) {
    document.getElementById("rideDetailView").classList.add("hidden");
    document.getElementById("ridesListContainer").classList.remove("hidden");
    state.telemetry = null;
    await loadRidesList();
  }
});

// --- Распаковка бинарного формата VDN1 ---
async function unpackVDN1(arrayBuffer) {
  let rawBuffer = arrayBuffer;
  const magicCheck = new Uint8Array(arrayBuffer, 0, 4);
  const isRaw =
    magicCheck[0] === 0x56 &&
    magicCheck[1] === 0x44 &&
    magicCheck[2] === 0x4e &&
    magicCheck[3] === 0x31;

  if (!isRaw) {
    const ds = new DecompressionStream("deflate");
    const writer = ds.writable.getWriter();
    writer.write(new Uint8Array(arrayBuffer));
    writer.close();
    rawBuffer = await new Response(ds.readable).arrayBuffer();
  }

  const view = new DataView(rawBuffer);
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3)
  );
  if (magic !== "VDN1") {
    throw new Error("Неверный формат телеметрии VDN1");
  }

  const nPoints = view.getUint32(4, true);
  const flags = view.getUint32(8, true);
  const hasGps = (flags & 1) !== 0;

  const baseChannels = [
    "time_s",
    "speed_kmh",
    "voltage_v",
    "current_bat_a",
    "current_phase_a",
    "power_w",
    "duty_cycle",
    "temp_mosfet_c",
    "temp_motor_c",
  ];
  const channels = hasGps ? [...baseChannels, "lat", "lon"] : baseChannels;

  const result = { nPoints, hasGps };
  let offset = 12;
  const byteLen = nPoints * 4;

  for (const ch of channels) {
    result[ch] = new Float32Array(rawBuffer, offset, nPoints);
    offset += byteLen;
  }
  return result;
}

window.openRideDetail = async function (rideId) {
  const [metaRes, binRes] = await Promise.all([
    apiFetch(`/api/rides/${rideId}`, { headers: getAuthHeaders() }),
    apiFetch(`/api/rides/${rideId}/binary`, { headers: getAuthHeaders() }),
  ]);

  if (!metaRes.ok || !binRes.ok) return;

  const metaData = await metaRes.json();
  const ride = metaData.ride;
  const binBuffer = await binRes.arrayBuffer();
  const telemetry = await unpackVDN1(binBuffer);

  state.currentRide = ride;
  state.telemetry = telemetry;
  state.viewStartIdx = 0;
  state.viewEndIdx = telemetry.nPoints - 1;
  state.cursorIdx = null;

  document.getElementById("detailTitle").textContent = ride.title || "Заезд";
  document.getElementById("kpiMaxSpeed").innerHTML = `${ride.max_speed_kmh.toFixed(1)} <small>км/ч</small>`;
  document.getElementById("kpiPeakPower").innerHTML = `${Math.round(ride.peak_power_w)} <small>Вт</small>`;
  document.getElementById("kpiDcir").innerHTML = ride.calculated_dcir_mohm
    ? `${ride.calculated_dcir_mohm.toFixed(1)} <small>мОм (${ride.dcir_samples_count})</small>`
    : `— <small>нет рывков</small>`;
  document.getElementById("kpiSag").innerHTML = `${ride.max_voltage_sag_v.toFixed(1)} <small>В (мин ${ride.min_voltage_v.toFixed(1)}В)</small>`;
  document.getElementById("kpiCurrents").innerHTML = `${ride.peak_battery_current_a.toFixed(0)} / ${ride.peak_phase_current_a.toFixed(0)} <small>А</small>`;
  document.getElementById("kpiEfficiency").innerHTML = `${ride.efficiency_wh_km.toFixed(1)} <small>Вт·ч/км • ${ride.distance_km.toFixed(2)} км</small>`;

  const bnContainer = document.getElementById("bottlenecksContainer");
  const bns = ride.bottlenecks || [];
  bnContainer.innerHTML = bns
    .map(
      (b) =>
        `<div class="bn-item ${b.severity}"><b>[${b.time_sec}с]</b> ${escapeHtml(b.description)}</div>`
    )
    .join("");

  document.getElementById("ridesListContainer").classList.add("hidden");
  document.getElementById("rideDetailView").classList.remove("hidden");

  renderAllCharts();
  setupRideMap(telemetry);
};

// --- Алгоритм прореживания LTTB (Largest-Triangle-Three-Buckets) ---
function downsampleLTTB(xArr, yArr, startIdx, endIdx, threshold) {
  const dataLength = endIdx - startIdx + 1;
  if (threshold >= dataLength || threshold <= 2) {
    const out = [];
    for (let i = startIdx; i <= endIdx; i++) {
      out.push({ idx: i, x: xArr[i], y: yArr[i] });
    }
    return out;
  }

  const sampled = [];
  const every = (dataLength - 2) / (threshold - 2);
  let a = startIdx;
  sampled.push({ idx: a, x: xArr[a], y: yArr[a] });

  for (let i = 0; i < threshold - 2; i++) {
    let avgRangeStart = Math.floor((i + 1) * every) + 1 + startIdx;
    let avgRangeEnd = Math.floor((i + 2) * every) + 1 + startIdx;
    if (avgRangeEnd > endIdx) avgRangeEnd = endIdx + 1;

    let avgX = 0;
    let avgY = 0;
    const avgRangeLength = avgRangeEnd - avgRangeStart;
    for (let j = avgRangeStart; j < avgRangeEnd; j++) {
      avgX += xArr[j];
      avgY += yArr[j];
    }
    avgX /= avgRangeLength || 1;
    avgY /= avgRangeLength || 1;

    let rangeOffs = Math.floor(i * every) + 1 + startIdx;
    const rangeTo = Math.floor((i + 1) * every) + 1 + startIdx;

    const pointAX = xArr[a];
    const pointAY = yArr[a];

    let maxArea = -1;
    let nextA = rangeOffs;

    for (; rangeOffs < rangeTo && rangeOffs <= endIdx; rangeOffs++) {
      const area = Math.abs(
        (pointAX - avgX) * (yArr[rangeOffs] - pointAY) -
        (pointAX - xArr[rangeOffs]) * (avgY - pointAY)
      );
      if (area > maxArea) {
        maxArea = area;
        nextA = rangeOffs;
      }
    }

    sampled.push({ idx: nextA, x: xArr[nextA], y: yArr[nextA] });
    a = nextA;
  }

  sampled.push({ idx: endIdx, x: xArr[endIdx], y: yArr[endIdx] });
  return sampled;
}

// --- Отрисовка 4 синхронизированных графиков на Canvas ---
function renderAllCharts() {
  const t = state.telemetry;
  if (!t) return;

  drawSingleCanvas("canvasSpeed", [
    { data: t.speed_kmh, color: "#00e5ff", fill: "rgba(0, 229, 255, 0.12)" },
  ]);

  drawSingleCanvas("canvasVoltage", [
    { data: t.voltage_v, color: "#00e676", fill: "rgba(0, 230, 118, 0.10)" },
  ]);

  drawSingleCanvas("canvasCurrents", [
    { data: t.current_phase_a, color: "#ff9100", fill: null },
    { data: t.current_bat_a, color: "#00e5ff", fill: "rgba(0, 229, 255, 0.10)" },
  ]);

  drawSingleCanvas("canvasTemps", [
    { data: t.temp_motor_c, color: "#b388ff", fill: null },
    { data: t.temp_mosfet_c, color: "#ff3d57", fill: null },
  ]);

  updateCursorReadout();
}

function drawSingleCanvas(canvasId, seriesList) {
  const canvas = document.getElementById(canvasId);
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;

  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);

  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const w = rect.width;
  const h = rect.height;
  const padLeft = 36;
  const padRight = 8;
  const padTop = 8;
  const padBottom = 16;
  const plotW = w - padLeft - padRight;
  const plotH = h - padTop - padBottom;

  ctx.clearRect(0, 0, w, h);

  const tArr = state.telemetry.time_s;
  const sIdx = state.viewStartIdx;
  const eIdx = state.viewEndIdx;
  const tMin = tArr[sIdx];
  const tMax = tArr[eIdx];
  const tSpan = Math.max(0.001, tMax - tMin);

  let yMin = Infinity;
  let yMax = -Infinity;
  for (const s of seriesList) {
    for (let i = sIdx; i <= eIdx; i++) {
      const val = s.data[i];
      if (val < yMin) yMin = val;
      if (val > yMax) yMax = val;
    }
  }
  if (!isFinite(yMin) || !isFinite(yMax)) {
    yMin = 0;
    yMax = 1;
  }
  if (Math.abs(yMax - yMin) < 0.1) {
    yMin -= 1;
    yMax += 1;
  }
  const yPad = (yMax - yMin) * 0.08;
  yMin -= yPad;
  yMax += yPad;
  const ySpan = yMax - yMin;

  ctx.strokeStyle = "#1f2736";
  ctx.lineWidth = 1;
  ctx.fillStyle = "#7a869a";
  ctx.font = "10px monospace";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";

  const gridLines = 3;
  for (let g = 0; g <= gridLines; g++) {
    const ratio = g / gridLines;
    const yPos = padTop + plotH - ratio * plotH;
    const val = yMin + ratio * ySpan;
    ctx.beginPath();
    ctx.moveTo(padLeft, yPos);
    ctx.lineTo(padLeft + plotW, yPos);
    ctx.stroke();
    ctx.fillText(val.toFixed(val >= 100 ? 0 : 1), padLeft - 4, yPos);
  }

  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillText(`${tMin.toFixed(1)}с`, padLeft + 14, padTop + plotH + 3);
  ctx.fillText(`${tMax.toFixed(1)}с`, padLeft + plotW - 14, padTop + plotH + 3);

  const targetBuckets = Math.max(60, Math.floor(plotW));

  for (const s of seriesList) {
    const pts = downsampleLTTB(tArr, s.data, sIdx, eIdx, targetBuckets);
    if (pts.length < 2) continue;

    ctx.beginPath();
    pts.forEach((pt, idx) => {
      const px = padLeft + ((pt.x - tMin) / tSpan) * plotW;
      const py = padTop + plotH - ((pt.y - yMin) / ySpan) * plotH;
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });

    ctx.strokeStyle = s.color;
    ctx.lineWidth = 1.6;
    ctx.stroke();

    if (s.fill) {
      const lastPt = pts[pts.length - 1];
      const firstPt = pts[0];
      ctx.lineTo(padLeft + ((lastPt.x - tMin) / tSpan) * plotW, padTop + plotH);
      ctx.lineTo(padLeft + ((firstPt.x - tMin) / tSpan) * plotW, padTop + plotH);
      ctx.closePath();
      ctx.fillStyle = s.fill;
      ctx.fill();
    }
  }

  if (state.cursorIdx !== null && state.cursorIdx >= sIdx && state.cursorIdx <= eIdx) {
    const cx = padLeft + ((tArr[state.cursorIdx] - tMin) / tSpan) * plotW;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.65)";
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, padTop);
    ctx.lineTo(cx, padTop + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

function updateCursorReadout() {
  const t = state.telemetry;
  if (!t || state.cursorIdx === null) return;
  const i = state.cursorIdx;

  document.getElementById("cursorReadout").textContent = `Время: ${t.time_s[i].toFixed(2)} с • Мощность: ${Math.round(t.power_w[i])} Вт • ШИМ: ${(t.duty_cycle[i] * 100).toFixed(0)}%`;
  document.getElementById("valSpeed").textContent = `${t.speed_kmh[i].toFixed(1)} км/ч`;
  document.getElementById("valVoltage").textContent = `${t.voltage_v[i].toFixed(2)} В`;
  document.getElementById("valCurrents").textContent = `${t.current_bat_a[i].toFixed(1)} / ${t.current_phase_a[i].toFixed(1)} А`;
  document.getElementById("valTemps").textContent = `${t.temp_mosfet_c[i].toFixed(1)} / ${t.temp_motor_c[i].toFixed(1)} °C`;

  if (t.hasGps && state.mapMarker && t.lat[i] !== 0 && t.lon[i] !== 0) {
    state.mapMarker.setLatLng([t.lat[i], t.lon[i]]);
  }
}

// --- Мультитач-зум, колесо мыши и скролл по графикам ---
const chartsStack = document.getElementById("chartsStack");
let pinchStartDist = null;
let pinchStartRange = null;

function setCursorFromClientX(clientX, targetCanvas) {
  if (!state.telemetry) return;
  const rect = targetCanvas.getBoundingClientRect();
  const padLeft = 36;
  const padRight = 8;
  const plotW = rect.width - padLeft - padRight;
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left - padLeft) / plotW));
  const idx = Math.round(state.viewStartIdx + ratio * (state.viewEndIdx - state.viewStartIdx));
  state.cursorIdx = Math.max(0, Math.min(state.telemetry.nPoints - 1, idx));
  requestAnimationFrame(renderAllCharts);
}

function applyZoom(factor, centerRatio = 0.5) {
  if (!state.telemetry) return;
  const total = state.telemetry.nPoints;
  const curSpan = state.viewEndIdx - state.viewStartIdx;
  const newSpan = Math.max(20, Math.min(total - 1, Math.round(curSpan * factor)));
  const centerIdx = state.viewStartIdx + Math.round(curSpan * centerRatio);

  let newStart = centerIdx - Math.round(newSpan * centerRatio);
  let newEnd = newStart + newSpan;

  if (newStart < 0) {
    newStart = 0;
    newEnd = Math.min(total - 1, newSpan);
  }
  if (newEnd >= total) {
    newEnd = total - 1;
    newStart = Math.max(0, newEnd - newSpan);
  }

  state.viewStartIdx = newStart;
  state.viewEndIdx = newEnd;
  requestAnimationFrame(renderAllCharts);
}

chartsStack.addEventListener("mousemove", (e) => {
  if (e.target.tagName === "CANVAS") {
    setCursorFromClientX(e.clientX, e.target);
  }
});

chartsStack.addEventListener(
  "wheel",
  (e) => {
    if (!state.telemetry) return;
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1.25 : 0.8;
    applyZoom(factor, 0.5);
  },
  { passive: false }
);

chartsStack.addEventListener(
  "touchstart",
  (e) => {
    if (!state.telemetry) return;
    if (e.touches.length === 2) {
      pinchStartDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      pinchStartRange = [state.viewStartIdx, state.viewEndIdx];
    } else if (e.touches.length === 1 && e.target.tagName === "CANVAS") {
      setCursorFromClientX(e.touches[0].clientX, e.target);
    }
  },
  { passive: true }
);

chartsStack.addEventListener(
  "touchmove",
  (e) => {
    if (!state.telemetry) return;
    if (e.touches.length === 2 && pinchStartDist && pinchStartRange) {
      e.preventDefault();
      const curDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      const scale = pinchStartDist / Math.max(10, curDist);
      const origSpan = pinchStartRange[1] - pinchStartRange[0];
      const newSpan = Math.max(20, Math.min(state.telemetry.nPoints - 1, Math.round(origSpan * scale)));
      const mid = Math.round((pinchStartRange[0] + pinchStartRange[1]) / 2);
      state.viewStartIdx = Math.max(0, mid - Math.floor(newSpan / 2));
      state.viewEndIdx = Math.min(state.telemetry.nPoints - 1, state.viewStartIdx + newSpan);
      requestAnimationFrame(renderAllCharts);
    } else if (e.touches.length === 1 && e.target.tagName === "CANVAS") {
      setCursorFromClientX(e.touches[0].clientX, e.target);
    }
  },
  { passive: false }
);

document.getElementById("resetZoomBtn").addEventListener("click", () => {
  if (!state.telemetry) return;
  state.viewStartIdx = 0;
  state.viewEndIdx = state.telemetry.nPoints - 1;
  requestAnimationFrame(renderAllCharts);
});

window.addEventListener("resize", () => {
  if (state.telemetry) requestAnimationFrame(renderAllCharts);
});

// --- Карта GPS трека (Leaflet + CartoDB Dark Matter) ---
function setupRideMap(telemetry) {
  const mapCard = document.getElementById("mapCard");
  const coords = [];
  if (telemetry.hasGps) {
    for (let i = 0; i < telemetry.nPoints; i += 2) {
      if (telemetry.lat[i] !== 0 && telemetry.lon[i] !== 0) {
        coords.push([telemetry.lat[i], telemetry.lon[i]]);
      }
    }
  }

  if (coords.length < 2) {
    mapCard.classList.add("hidden");
    return;
  }

  mapCard.classList.remove("hidden");
  if (!state.map) {
    state.map = L.map("rideMap", { zoomControl: false });
    L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
      attribution: "&copy; OpenStreetMap &copy; CARTO",
      maxZoom: 19,
    }).addTo(state.map);
  }

  if (state.mapPolyline) state.map.removeLayer(state.mapPolyline);
  if (state.mapMarker) state.map.removeLayer(state.mapMarker);

  state.mapPolyline = L.polyline(coords, { color: "#00e5ff", weight: 4 }).addTo(state.map);
  state.mapMarker = L.circleMarker(coords[0], {
    radius: 7,
    fillColor: "#ff3d57",
    color: "#ffffff",
    weight: 2,
    fillOpacity: 1,
  }).addTo(state.map);

  setTimeout(() => {
    state.map.invalidateSize();
    state.map.fitBounds(state.mapPolyline.getBounds(), { padding: [20, 20] });
  }, 150);
}

// --- Live GPS + Акселерометр трекер ---
const LIVE_STORAGE_KEY = "vescdino_live_points_v8";
let liveWatchId = null;
let livePoints = [];
let latestAccel = { x: 0, y: 0, z: 0 };

function restoreLiveSessionFromStorage() {
  try {
    const saved = localStorage.getItem(LIVE_STORAGE_KEY);
    if (saved) {
      livePoints = JSON.parse(saved);
      if (livePoints.length > 0) {
        updateLiveMetricsUI();
        document.getElementById("liveUploadBox").classList.remove("hidden");
      }
    }
  } catch (e) {
    livePoints = [];
  }
}

window.addEventListener("devicemotion", (e) => {
  const acc = e.acceleration || e.accelerationIncludingGravity;
  if (acc) {
    latestAccel = {
      x: acc.x || 0,
      y: acc.y || 0,
      z: acc.z || 0,
    };
    const gTotal = Math.hypot(latestAccel.x, latestAccel.y, latestAccel.z) / 9.81;
    document.getElementById("liveGForceVal").textContent = `${gTotal.toFixed(2)} g`;
  }
});

document.getElementById("liveStartBtn").addEventListener("click", () => {
  if (!("geolocation" in navigator)) {
    alert("Геолокация не поддерживается этим устройством.");
    return;
  }

  livePoints = [];
  localStorage.removeItem(LIVE_STORAGE_KEY);
  document.getElementById("liveUploadBox").classList.add("hidden");
  document.getElementById("liveStartBtn").classList.add("hidden");
  document.getElementById("liveStopBtn").classList.remove("hidden");

  const badge = document.getElementById("liveStateBadge");
  badge.textContent = "ЗАПИСЬ GPS";
  badge.classList.add("recording");

  liveWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const speedKmh = pos.coords.speed !== null && pos.coords.speed >= 0 ? pos.coords.speed * 3.6 : 0;
      const pt = {
        t_ms: pos.timestamp || Date.now(),
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        speed_kmh: speedKmh,
        accel_x: latestAccel.x,
        accel_y: latestAccel.y,
        accel_z: latestAccel.z,
      };
      livePoints.push(pt);
      localStorage.setItem(LIVE_STORAGE_KEY, JSON.stringify(livePoints));
      document.getElementById("liveSpeedVal").textContent = speedKmh.toFixed(1);
      updateLiveMetricsUI();
    },
    (err) => {
      console.warn("GPS ошибка:", err);
    },
    { enableHighAccuracy: true, maximumAge: 500, timeout: 10000 }
  );
});

document.getElementById("liveStopBtn").addEventListener("click", () => {
  if (liveWatchId !== null) {
    navigator.geolocation.clearWatch(liveWatchId);
    liveWatchId = null;
  }
  document.getElementById("liveStopBtn").classList.add("hidden");
  document.getElementById("liveStartBtn").classList.remove("hidden");

  const badge = document.getElementById("liveStateBadge");
  badge.textContent = "ПАУЗА";
  badge.classList.remove("recording");

  if (livePoints.length >= 5) {
    document.getElementById("liveUploadBox").classList.remove("hidden");
  }
});

function updateLiveMetricsUI() {
  document.getElementById("livePointsCount").textContent = livePoints.length;
  let maxSpd = 0;
  let distKm = 0;
  for (let i = 0; i < livePoints.length; i++) {
    if (livePoints[i].speed_kmh > maxSpd) maxSpd = livePoints[i].speed_kmh;
    if (i > 0) {
      distKm += haversineKm(
        livePoints[i - 1].lat,
        livePoints[i - 1].lon,
        livePoints[i].lat,
        livePoints[i].lon
      );
    }
  }
  document.getElementById("liveMaxSpeedVal").textContent = `${maxSpd.toFixed(1)} км/ч`;
  document.getElementById("liveDistVal").textContent = `${distKm.toFixed(2)} км`;
}

document.getElementById("liveSaveServerBtn").addEventListener("click", async () => {
  if (livePoints.length < 5) return;
  const btn = document.getElementById("liveSaveServerBtn");
  btn.disabled = true;
  btn.textContent = "Отправка...";

  const payload = {
    title: document.getElementById("liveRideTitle").value.trim() || "Live GPS Заезд",
    vehicle_id: parseInt(document.getElementById("activeVehicleSelect").value, 10) || null,
    points: livePoints,
  };

  try {
    const res = await apiFetch("/api/rides/live", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getAuthHeaders() },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Ошибка сохранения");

    livePoints = [];
    localStorage.removeItem(LIVE_STORAGE_KEY);
    document.getElementById("liveUploadBox").classList.add("hidden");
    await loadRidesList();

    document.querySelector('.nav-item[data-target="tab-rides"]').click();
    await openRideDetail(data.ride.id);
  } catch (err) {
    alert(`Ошибка выгрузки: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Выгрузить на сервер";
  }
});

document.getElementById("liveDiscardBtn").addEventListener("click", () => {
  livePoints = [];
  localStorage.removeItem(LIVE_STORAGE_KEY);
  document.getElementById("liveUploadBox").classList.add("hidden");
  document.getElementById("livePointsCount").textContent = "0";
  document.getElementById("liveDistVal").textContent = "0.00 км";
  document.getElementById("liveMaxSpeedVal").textContent = "0.0 км/ч";
  document.getElementById("liveSpeedVal").textContent = "0.0";
});

// --- Вспомогательные функции ---
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatDuration(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m}м ${s}с` : `${s}с`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

initApp();
