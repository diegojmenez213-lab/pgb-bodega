// venezuela/modules/analitica.js
import {
  getTenantRefs,
  getDocs,
  query,
  where,
  normalizarIdVE,
  obtenerFechaLocalIso
} from "../core/db.js";

const DIAS_90_MS = 90 * 24 * 60 * 60 * 1000;
const DIAS_120_MS = 120 * 24 * 60 * 60 * 1000;

const PALETA_SERIES = [
  "#0f172a", // Slate 900
  "#0284c7", // Sky 600
  "#059669", // Emerald 600
  "#d97706", // Amber 600
  "#7c3aed", // Violet 600
  "#e11d48", // Rose 600
  "#0d9488", // Teal 600
  "#ea580c", // Orange 600
  "#2563eb", // Blue 600
  "#4f46e5"  // Indigo 600
];

function redondear2(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

function escaparHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizarBusqueda(txt = "") {
  return String(txt || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

function formatearMilesComa(valor, { mostrarCero = true, forzarComa = false } = {}) {
  const num = Number(valor || 0);
  if (!Number.isFinite(num) || (Math.abs(num) < 1e-9 && !mostrarCero && !forzarComa)) {
    return forzarComa ? "0," : "0";
  }
  const redondeado = Math.round(num * 100) / 100;
  const negativo = redondeado < 0;
  const absVal = Math.abs(redondeado);
  const enteraNum = Math.floor(absVal + 1e-9);
  const enteraFmt = String(enteraNum).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const decRaw = Math.round((absVal - enteraNum) * 100);

  if (decRaw > 0) {
    const decStr = String(decRaw).padStart(2, "0").replace(/0+$/, "");
    return `${negativo ? "-" : ""}${enteraFmt},${decStr}`;
  }
  if (forzarComa) {
    return `${negativo ? "-" : ""}${enteraFmt},`;
  }
  return `${negativo ? "-" : ""}${enteraFmt}`;
}

function getTasaActiva(state) {
  const t = state.tasas || {};
  const bcv = state.modoTasaBCV === "manana" && t.bcvManana ? t.bcvManana : t.bcvHoy;
  return {
    ...t,
    bcvActiva: Number(bcv || 0),
    usdtActiva: Number(t.usdt || 0),
    eurActiva: Number(t.eur || 0)
  };
}

function convertirSaldoAUsdt(saldo, monedaDeuda = "USDT", tasas = {}) {
  const val = Math.max(0, Number(saldo || 0));
  if (!monedaDeuda || monedaDeuda === "USDT") return redondear2(val);
  const tUsdt = Number(tasas.usdtActiva || 0);
  if (tUsdt <= 0) return redondear2(val);
  if (monedaDeuda === "EUR_BCV") {
    const tEur = Number(tasas.eurActiva || 0);
    return tEur > 0 ? redondear2((val * tEur) / tUsdt) : redondear2(val);
  }
  if (monedaDeuda === "USD_BCV") {
    const tBcv = Number(tasas.bcvActiva || 0);
    return tBcv > 0 ? redondear2((val * tBcv) / tUsdt) : redondear2(val);
  }
  return redondear2(val);
}

function leerSaldoFavorCliente(cli = {}) {
  return Math.max(0, Number(cli?.saldoAFavorUsd ?? cli?.saldoFavorUsd ?? 0));
}

function convertirFavorClienteAUsdt(cli = {}, tasas = {}) {
  const monto = leerSaldoFavorCliente(cli);
  if (monto <= 0.01) return 0;
  const modo = String(cli?.saldoFavorTasaModo || "").toUpperCase();
  const met = String(cli?.saldoFavorMetodo || "").toLowerCase();
  const esUsdt = modo === "USDT" || (!modo && (met.includes("usdt") || met.includes("binance") || met.includes("zelle") || met.includes("efectivo usd")));
  if (esUsdt) return redondear2(monto);

  const tBcv = Number(tasas.bcvActiva || 0);
  const tEur = Number(tasas.eurActiva || 0);
  const tUsdt = Number(tasas.usdtActiva || 0);
  const esEur = modo === "EUR" || (!modo && met.includes("eur"));
  const tasaOrig = esEur ? (tEur > 0 ? tEur : tBcv) : (tBcv > 0 ? tBcv : tUsdt);
  if (tasaOrig > 0 && tUsdt > 0) {
    return redondear2((monto * tasaOrig) / tUsdt);
  }
  return redondear2(monto);
}

function etiquetaMontoFavorOriginal(cli = {}) {
  const monto = leerSaldoFavorCliente(cli);
  const modo = String(cli?.saldoFavorTasaModo || "").toUpperCase();
  const met = String(cli?.saldoFavorMetodo || "").trim();
  const esUsdt = modo === "USDT" || (!modo && met.toLowerCase().includes("usdt"));
  const esEur = modo === "EUR" || (!modo && met.toLowerCase().includes("eur"));
  const base = esUsdt
    ? `${formatearMilesComa(monto)} USDT`
    : (esEur ? `€${formatearMilesComa(monto)}` : `$${formatearMilesComa(monto)} BCV`);
  return met ? `${base} (${met})` : base;
}

function construirMapaTiposCategorias(empresa = {}) {
  const porId = new Map();
  const porLabel = new Map();
  const lista = Array.isArray(empresa?.categoriasGasto) ? empresa.categoriasGasto : [];
  for (const c of lista) {
    const tipo = c.tipoGasto === "operativo" ? "operativo" : (c.tipoGasto === "directo" ? "directo" : "");
    if (!tipo) continue;
    if (c.id) porId.set(String(c.id).trim().toLowerCase(), tipo);
    if (c.label) porLabel.set(String(c.label).trim().toLowerCase(), tipo);
  }
  return { porId, porLabel };
}

function resolverTipoGastoMovimiento(g = {}, mapaCats = { porId: new Map(), porLabel: new Map() }) {
  if (g.tipoGasto === "operativo" || g.tipoGasto === "directo") {
    return g.tipoGasto;
  }
  const cid = String(g.categoriaId || "").trim().toLowerCase();
  const clbl = String(g.categoriaNombre || "").trim().toLowerCase();
  if (cid && mapaCats.porId.has(cid)) return mapaCats.porId.get(cid);
  if (clbl && mapaCats.porLabel.has(clbl)) return mapaCats.porLabel.get(clbl);

  if (
    cid === "delivery" ||
    cid === "gasolina_moto" ||
    cid === "gasolina_delivery" ||
    cid === "publicidad" ||
    clbl.includes("delivery") ||
    clbl.includes("gasolina") ||
    clbl.includes("publicidad") ||
    clbl.includes("operativ")
  ) {
    return "operativo";
  }
  return "directo";
}

function esGastoFuncionalDelivery(g = {}) {
  const catId = String(g.categoriaId || "").toLowerCase();
  const catNom = String(g.categoriaNombre || "").toLowerCase();
  return (
    catId === "delivery" ||
    catId === "gasolina_moto" ||
    catId === "gasolina_delivery" ||
    catNom.includes("delivery") ||
    catNom.includes("gasolina")
  );
}

function calcularUsdtHistoricoGasto(g = {}, fallbackTasas = {}) {
  const montoOriginal = Number(g.montoOriginal ?? g.montoUsd ?? 0);
  const montoBs = Number(g.montoBs || 0);
  const tasaUsdtDia = Number(g.tasaUsdtUsada || 0) > 0
    ? Number(g.tasaUsdtUsada)
    : Number(fallbackTasas.usdtActiva || 0);
  const tasaBcvDia = Number(g.tasaBcvUsada || 0) > 0
    ? Number(g.tasaBcvUsada)
    : Number(fallbackTasas.bcvActiva || 0);
  const tasaEurDia = Number(g.tasaEurUsada || 0) > 0
    ? Number(g.tasaEurUsada)
    : Number(fallbackTasas.eurActiva || 0);

  const metodo = String(g.metodo || "").toLowerCase();
  const monedaOrig = String(g.monedaOriginal || "").toUpperCase();

  let montoUsdtDia = 0;
  if (Number(g.montoUsdt || 0) > 0 && !g.tasaUsdtUsada) {
    montoUsdtDia = Number(g.montoUsdt);
  } else if (monedaOrig === "BS" || metodo.includes("bs")) {
    const bsVal = montoBs > 0 ? montoBs : montoOriginal;
    if (bsVal > 0 && tasaUsdtDia > 0) {
      montoUsdtDia = bsVal / tasaUsdtDia;
    } else if (bsVal > 0 && tasaBcvDia > 0) {
      montoUsdtDia = bsVal / tasaBcvDia;
    } else {
      montoUsdtDia = Number(g.montoUsd || 0);
    }
  } else if (monedaOrig === "EUR" || metodo.includes("eur")) {
    const eurVal = montoOriginal > 0 ? montoOriginal : Number(g.montoUsd || 0);
    const bsEquiv = montoBs > 0 ? montoBs : (tasaEurDia > 0 ? eurVal * tasaEurDia : 0);
    montoUsdtDia = bsEquiv > 0 && tasaUsdtDia > 0 ? bsEquiv / tasaUsdtDia : eurVal;
  } else if (monedaOrig === "USDT" || metodo.includes("usdt") || metodo.includes("binance")) {
    montoUsdtDia = montoOriginal > 0 ? montoOriginal : Number(g.montoUsdt || g.montoUsd || 0);
  } else {
    const usdVal = montoOriginal > 0 ? montoOriginal : Number(g.montoUsd || 0);
    if (tasaUsdtDia > 0 && tasaBcvDia > 0 && Math.abs(tasaUsdtDia - tasaBcvDia) > 0.01) {
      montoUsdtDia = (usdVal * tasaBcvDia) / tasaUsdtDia;
    } else {
      montoUsdtDia = usdVal;
    }
  }

  return {
    montoUsdtDia: redondear2(Math.max(0, montoUsdtDia)),
    tasaUsdtDia: redondear2(tasaUsdtDia),
    montoOriginal: redondear2(montoOriginal),
    montoBs: redondear2(montoBs)
  };
}

function diasEntre(inicioTs, finTs) {
  if (!inicioTs || !finTs) return 0;
  return Math.max(0, (finTs - inicioTs) / 86400000);
}

function inicioRangoPreset(preset, ahora = Date.now()) {
  const hoyIso = obtenerFechaLocalIso(ahora);
  const [y, m, d] = hoyIso.split("-").map(Number);

  if (preset === "semana") {
    const dtMediodia = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    const diaSem = dtMediodia.getUTCDay();
    const diffLunes = diaSem === 0 ? -6 : 1 - diaSem;
    const lunesDate = new Date(dtMediodia.getTime() + diffLunes * 86400000);
    const lunesIso = lunesDate.toISOString().slice(0, 10);
    return new Date(`${lunesIso}T00:00:00-04:00`).getTime();
  }
  if (preset === "mes") {
    const mesIso = `${y}-${String(m).padStart(2, "0")}-01`;
    return new Date(`${mesIso}T00:00:00-04:00`).getTime();
  }
  if (preset === "3meses") {
    return ahora - DIAS_90_MS;
  }
  return 0;
}

function parseFechaLocalInicioTs(isoStr) {
  if (!isoStr || !/^\d{4}-\d{2}-\d{2}$/.test(isoStr)) return 0;
  return new Date(`${isoStr}T00:00:00-04:00`).getTime();
}

function parseFechaLocalFinTs(isoStr) {
  if (!isoStr || !/^\d{4}-\d{2}-\d{2}$/.test(isoStr)) return 0;
  return new Date(`${isoStr}T23:59:59.999-04:00`).getTime();
}

function formatearFechaCorta(isoStr) {
  if (!isoStr || !/^\d{4}-\d{2}-\d{2}$/.test(isoStr)) return isoStr || "";
  const [, m, d] = isoStr.split("-");
  return `${d}/${m}`;
}

function formatearMesCorto(ymStr) {
  if (!ymStr || !/^\d{4}-\d{2}$/.test(ymStr)) return ymStr || "";
  const [y, m] = ymStr.split("-");
  const meses = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
  return `${meses[Number(m) - 1] || m} ${y.slice(2)}`;
}

function obtenerClaveBucket(ts, fechaIsoFallback, granularidad) {
  const iso = fechaIsoFallback && /^\d{4}-\d{2}-\d{2}$/.test(fechaIsoFallback)
    ? fechaIsoFallback
    : (ts ? obtenerFechaLocalIso(Number(ts)) : "0000-00-00");

  if (granularidad === "mes") {
    const ym = iso.slice(0, 7);
    return { key: ym, label: formatearMesCorto(ym) };
  }
  if (granularidad === "semana") {
    const [y, m, day] = iso.split("-").map(Number);
    const dtMediodia = new Date(Date.UTC(y || 2026, (m || 1) - 1, day || 1, 12, 0, 0));
    const diaSem = dtMediodia.getUTCDay();
    const diffLunes = diaSem === 0 ? -6 : 1 - diaSem;
    const lunesDate = new Date(dtMediodia.getTime() + diffLunes * 86400000);
    const lunesIso = lunesDate.toISOString().slice(0, 10);
    return { key: lunesIso, label: `Sem ${formatearFechaCorta(lunesIso)}` };
  }
  return { key: iso, label: formatearFechaCorta(iso) };
}

async function cargarChartJS() {
  if (window.Chart) return window.Chart;
  await new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-nexus-chartjs="1"]');
    if (existing) {
      existing.addEventListener("load", resolve, { once: true });
      existing.addEventListener("error", () => reject(new Error("No se pudo cargar Chart.js")), { once: true });
      return;
    }
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/chart.js@4.4.3/dist/chart.umd.min.js";
    s.dataset.nexusChartjs = "1";
    s.onload = resolve;
    s.onerror = () => reject(new Error("No se pudo cargar Chart.js"));
    document.head.appendChild(s);
  });
  return window.Chart;
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const usaDobleInventario = state.empresa?.modulos?.dobleInventario !== false;
  const esModoCalzado = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );
  const lblAlm = esModoCalzado ? "Tienda" : "Almacén";
  const lblAlmLargo = esModoCalzado ? "Tienda / Vitrina" : "Almacén Físico";
  const lblPla = esModoCalzado ? "Depósito" : "Planta";

  const botonesCompHtml = usaDobleInventario
    ? `
      <button type="button" data-comp="origen" class="btn-comp py-2 px-3 rounded-xl border-2 text-xs font-extrabold cursor-pointer transition bg-slate-950 text-white border-slate-950">
        🏭 ${lblAlm} vs. ${lblPla}
      </button>
      <button type="button" data-comp="proveedores" class="btn-comp py-2 px-3 rounded-xl border text-xs font-extrabold cursor-pointer transition bg-white text-slate-700 border-slate-300 hover:border-slate-500">
        🤝 Comparar Proveedores
      </button>
      <button type="button" data-comp="evolucion" class="btn-comp py-2 px-3 rounded-xl border text-xs font-extrabold cursor-pointer transition bg-white text-slate-700 border-slate-300 hover:border-slate-500">
        📈 Evolución del Negocio
      </button>
    `
    : `
      <button type="button" data-comp="evolucion" class="btn-comp py-2 px-3 rounded-xl border-2 text-xs font-extrabold cursor-pointer transition bg-slate-950 text-white border-slate-950">
        📈 Evolución del Negocio
      </button>
      <button type="button" data-comp="categorias" class="btn-comp py-2 px-3 rounded-xl border text-xs font-extrabold cursor-pointer transition bg-white text-slate-700 border-slate-300 hover:border-slate-500">
        🏷️ Comparar Categorías
      </button>
      <button type="button" data-comp="marcas" class="btn-comp py-2 px-3 rounded-xl border text-xs font-extrabold cursor-pointer transition bg-white text-slate-700 border-slate-300 hover:border-slate-500">
        ✦ Comparar Marcas
      </button>
    `;

  root.innerHTML = `
    <div id="analiticaGerencialWrap" class="space-y-4 max-w-6xl mx-auto pb-8">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Analítica de Negocio</h1>
          <p class="text-xs text-slate-500">
            Comparativa en vivo de ventas, inversión en stock, gastos, delivery, saldos a favor y ganancia neta real en USDT.
          </p>
        </div>
        <button id="btnIrCierreDesdeAnalitica" type="button" class="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer">
          🔒 Ir a Arqueo y Cierre →
        </button>
      </div>

      <!-- Barra de tiempo: atajos + selector Desde / Hasta -->
      <div class="ve-card p-3.5 bg-white space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap gap-1.5" id="filtroPresetBtns">
            <button type="button" data-preset="semana" class="btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Esta Semana</button>
            <button type="button" data-preset="mes" class="btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer">Este Mes</button>
            <button type="button" data-preset="3meses" class="btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Últimos 3 Meses</button>
            <button type="button" data-preset="todo" class="btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">☁️ Todo</button>
          </div>
          <div id="badgeRangoActivo" class="text-[11px] font-bold text-slate-500"></div>
        </div>

        <div class="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
          <div class="flex items-center gap-1.5">
            <label for="inpFechaDesde" class="text-[11px] font-extrabold text-slate-600 shrink-0">Desde:</label>
            <input id="inpFechaDesde" type="date" class="w-full sm:w-auto bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-bold text-slate-800 outline-none focus:border-slate-950" />
          </div>
          <div class="flex items-center gap-1.5">
            <label for="inpFechaHasta" class="text-[11px] font-extrabold text-slate-600 shrink-0">Hasta:</label>
            <input id="inpFechaHasta" type="date" class="w-full sm:w-auto bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-bold text-slate-800 outline-none focus:border-slate-950" />
          </div>
          <button id="btnLimpiarFechas" type="button" class="hidden col-span-2 sm:col-span-1 px-2.5 py-1.5 rounded-xl bg-rose-50 text-rose-700 border border-rose-200 text-[11px] font-extrabold cursor-pointer">
            ✕ Quitar fechas exactas
          </button>
        </div>
      </div>

      <!-- Tarjeta Desplegable de Inversión Neta Total (Capital Invertido en el Negocio) -->
      <div id="cardInversionNetaTotal" class="ve-card p-4 bg-white border-2 border-slate-900/15 space-y-3">
        <button type="button" id="btnToggleInvNeta" class="w-full text-left flex flex-wrap items-center justify-between gap-2 cursor-pointer">
          <div>
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">💎 Inversión Neta Total</span>
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">Capital actual en inventario</span>
            </div>
            <div id="kpiInvNetaTotal" class="font-mono-ve text-2xl font-extrabold text-slate-950 mt-1">0 USDT</div>
            <div id="kpiInvNetaSub" class="text-[11px] font-bold text-slate-500 mt-0.5">0 und en stock • Toca para filtrar por categoría o marca</div>
          </div>
          <div class="px-3 py-1.5 rounded-xl bg-slate-950 text-white text-[11px] font-extrabold flex items-center gap-1.5 shrink-0">
            <span>Desglosar / Buscar</span>
            <span id="icoInvNeta">▾</span>
          </div>
        </button>

        <div id="panelDesgloseInvNeta" class="hidden pt-3 border-t border-slate-200 space-y-3 text-xs">
          <!-- Total dinámico filtrado arriba -->
          <div class="p-3 rounded-xl bg-slate-950 text-white flex flex-wrap items-center justify-between gap-2">
            <div>
              <div id="lblInvNetaSelTitulo" class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-400">Total Invertido (Todo el Inventario)</div>
              <div id="valInvNetaSelTotal" class="font-mono-ve text-xl font-extrabold text-white mt-0.5">0 USDT</div>
              <div id="subInvNetaSelMeta" class="text-[11px] font-semibold text-slate-300 mt-0.5">0 und • 0 modelo(s)</div>
            </div>
            <button type="button" id="btnLimpiarFiltrosInvNeta" class="hidden px-3 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-white text-[11px] font-extrabold cursor-pointer shrink-0">
              ✕ Limpiar selección
            </button>
          </div>

          <!-- Buscador libre -->
          <div class="flex items-center gap-1.5">
            <input id="inpBusqInvNeta" type="text" autocomplete="off" placeholder="Buscar modelo, código, marca, color o talla..." class="flex-1 min-w-0 bg-slate-50 border border-slate-300 focus:bg-white focus:border-slate-950 rounded-xl px-3 py-2 text-xs font-bold outline-none" />
            <button type="button" id="btnLimpiarBusqInvNeta" class="hidden px-2 py-2 rounded-xl text-[11px] font-extrabold text-rose-600 hover:bg-rose-50 cursor-pointer shrink-0">✕</button>
          </div>

          <!-- Multiselección de Categorías -->
          <div class="space-y-1.5">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Categorías (puedes marcar una o varias para sumarlas):</div>
            <div id="invNetaChipsCat" class="flex flex-wrap gap-1.5"></div>
          </div>

          <!-- Multiselección de Marcas -->
          <div class="space-y-1.5">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Marcas (puedes marcar una o varias, ej. Nike + Adidas):</div>
            <div id="invNetaChipsMarca" class="flex flex-wrap gap-1.5"></div>
          </div>

          <!-- Desglose por Modelo / Producto -->
          <div class="space-y-1.5 pt-1 border-t border-slate-100">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Desglose del Capital Invertido</span>
              <span id="badgeInvNetaCountModelos" class="font-mono-ve text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">0</span>
            </div>
            <div id="invNetaListaModelos" class="space-y-1.5 max-h-72 overflow-y-auto pr-0.5"></div>
          </div>
        </div>
      </div>

      <!-- KPIs Gerenciales del Período (6 tarjetas equilibradas) -->
      <div class="grid grid-cols-2 lg:grid-cols-3 gap-3">
        <div class="ve-card p-3.5 bg-white">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Total Vendido</div>
          <div id="kpiVendidoUsd" class="font-mono-ve text-lg font-extrabold text-slate-950 mt-1">0 USDT</div>
          <div id="kpiNotasCount" class="text-[11px] font-bold text-slate-500 mt-0.5">0 notas • 0 unds</div>
        </div>

        <div class="ve-card p-3.5 bg-white">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Inversión / Costo</div>
          <div id="kpiInversionUsd" class="font-mono-ve text-lg font-extrabold text-sky-800 mt-1">0 USDT</div>
          <div id="kpiInversionSub" class="text-[11px] font-bold text-slate-500 mt-0.5">Costo mercancía vendida</div>
        </div>

        <div id="cardGananciaNeta" class="ve-card p-3.5 border-emerald-200 bg-emerald-50/40">
          <button type="button" id="btnToggleDesgloseGanancia" class="w-full text-left cursor-pointer">
            <div class="flex items-center justify-between gap-1">
              <span class="text-[10px] font-extrabold uppercase text-emerald-800">Ganancia Neta Real</span>
              <span id="icoDesgloseGanancia" class="text-[10px] font-extrabold text-emerald-800">▾</span>
            </div>
            <div id="kpiGananciaUsd" class="font-mono-ve text-lg font-extrabold text-emerald-700 mt-1">0 USDT</div>
            <div id="kpiGananciaDetalle" class="text-[11px] font-bold text-emerald-800/80 mt-0.5">Ventas + Delivery − Gastos • Toca</div>
          </button>
          <div id="panelDesgloseGanancia" class="hidden mt-2.5 pt-2.5 border-t border-emerald-200/90 space-y-1 text-[11px] font-mono-ve"></div>
        </div>

        <div class="ve-card p-3.5 border-sky-200 bg-sky-50/40">
          <div class="text-[10px] font-extrabold uppercase text-sky-800">Delivery</div>
          <div id="kpiDeliveryNeto" class="font-mono-ve text-lg font-extrabold text-sky-900 mt-1">0 USDT</div>
          <div id="kpiDeliverySub" class="text-[11px] font-bold text-sky-800/80 mt-0.5">Cobrado 0 • Gasolina 0 USDT</div>
        </div>

        <div id="cardSaldosFavorClientes" class="ve-card p-3.5 border-violet-200 bg-violet-50/40">
          <button type="button" id="btnToggleDesgloseFavor" class="w-full text-left cursor-pointer">
            <div class="flex items-center justify-between gap-1">
              <span class="text-[10px] font-extrabold uppercase text-violet-900">Saldos a Favor Clientes</span>
              <span id="icoDesgloseFavor" class="text-[10px] font-extrabold text-violet-900">▾</span>
            </div>
            <div id="kpiSaldoFavorTotal" class="font-mono-ve text-lg font-extrabold text-violet-900 mt-1">0 USDT</div>
            <div id="kpiSaldoFavorSub" class="text-[11px] font-bold text-violet-800/80 mt-0.5">Pasivo aparte • No altera ganancia</div>
          </button>
          <div id="panelDesgloseFavor" class="hidden mt-2.5 pt-2.5 border-t border-violet-200/90 space-y-1 text-[11px] max-h-44 overflow-y-auto"></div>
        </div>

        <div class="ve-card p-3.5 bg-white">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Margen Neto Real</div>
          <div id="kpiMargenPct" class="font-mono-ve text-lg font-extrabold text-amber-700 mt-1">0%</div>
          <div id="kpiCarteraSub" class="text-[11px] font-bold text-slate-500 mt-0.5">Crédito activo: 0 USDT</div>
        </div>
      </div>

      <!-- Tarjeta Desplegable de Gastos -->
      <details id="panelGastosOperativosAnalitica" class="hidden ve-card p-4 border-amber-200 bg-amber-50/35">
        <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2 select-none">
          <div>
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-xs font-extrabold uppercase tracking-wider text-amber-950">Gastos</span>
              <span id="badgeGastosResumen" class="text-[11px] font-bold text-slate-600"></span>
            </div>
            <p id="subGastosDirectosOperativos" class="text-[11px] font-semibold text-slate-700 mt-0.5"></p>
          </div>
          <div class="text-right font-mono-ve">
            <div class="text-sm font-extrabold text-rose-700" id="totalGastosAnaliticaBadge">-0 USDT</div>
            <div class="text-[10px] font-bold text-slate-500" id="totalGastosUsdtDiaBadge">Tasa USDT de cada día</div>
          </div>
        </summary>

        <div class="mt-3 pt-3 border-t border-amber-200/80 space-y-2.5">
          <div id="listaMovimientosGastosDesplegable" class="space-y-1.5 max-h-80 overflow-y-auto"></div>
        </div>
      </details>

      <!-- Constructor de Gráfica Comparativa -->
      <div class="ve-card p-4 bg-white space-y-3.5 border-slate-300">
        <div class="space-y-2.5">
          <div>
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 mb-1.5">1. ¿Qué quieres comparar?</div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-1.5" id="grupoModoComp">
              ${botonesCompHtml}
            </div>
          </div>

          <div id="panelSubFiltrosComp" class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
            <div id="tituloSubFiltro" class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500"></div>
            <div id="chipsSubFiltro" class="flex flex-wrap gap-1.5"></div>
          </div>

          <div class="grid grid-cols-1 lg:grid-cols-12 gap-2.5 pt-1">
            <div id="wrapSelectorMetrica" class="lg:col-span-8">
              <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 mb-1.5">2. ¿Qué número quieres medir?</div>
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5" id="grupoMetrica">
                <button type="button" data-met="ventas" class="btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-emerald-700 text-white border-emerald-700">Ventas (USDT)</button>
                <button type="button" data-met="inversion" class="btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300">Inversión (USDT)</button>
                <button type="button" data-met="ganancia" class="btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300">Ganancia (USDT)</button>
                <button type="button" data-met="unidades" class="btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300">Unidades</button>
              </div>
            </div>

            <div class="lg:col-span-4">
              <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 mb-1.5">3. Tipo de Gráfica</div>
              <div class="grid grid-cols-2 gap-1.5" id="grupoTipoChart">
                <button type="button" data-tipo="line" class="btn-tipo py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-slate-950 text-white border-slate-950">📉 Líneas</button>
                <button type="button" data-tipo="bar" class="btn-tipo py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300">📊 Barras</button>
              </div>
            </div>
          </div>
        </div>

        <div id="insightComparativa" class="p-3 rounded-xl bg-sky-50/80 border border-sky-200 text-xs text-sky-950 font-semibold leading-relaxed">
          Analizando movimientos...
        </div>

        <div class="relative w-full h-64 sm:h-80 bg-white rounded-xl border border-slate-200 p-2.5">
          <canvas id="canvasAnaliticaPrincipal"></canvas>
          <div id="msgSinDatosChart" class="hidden absolute inset-0 flex items-center justify-center text-xs font-bold text-slate-400 bg-white/90 rounded-xl">
            No hay ventas registradas con estos filtros en el período elegido.
          </div>
        </div>
      </div>

      <!-- Ranking de Productos Más Vendidos -->
      <div class="ve-card p-4 bg-white space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-900">
              Top Productos Más Vendidos (Según filtro activo)
            </h2>
            <p id="subTopProductos" class="text-[11px] text-slate-500">
              ${usaDobleInventario
                ? `Desglose por unidades, inversión (costo), venta y origen ${lblAlm} / ${lblPla}.`
                : "Desglose por producto, variante, unidades, costo y ganancia generada."}
            </p>
          </div>
          <span id="badgeTopProductos" class="px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-800 text-[11px] font-extrabold">0</span>
        </div>

        <div id="listaTopProductos" class="space-y-2 max-h-96 overflow-y-auto">
          <div class="text-xs text-slate-400 py-6 text-center">Cargando ranking de productos...</div>
        </div>
      </div>

      <!-- Comportamiento de Crédito (Cartera) -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <details class="ve-card p-4 bg-white border-rose-200" open>
          <summary class="cursor-pointer flex items-center justify-between gap-2">
            <div>
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-rose-800">
                Se Pasan de los Días de Crédito (Riesgo)
              </h2>
              <p class="text-[11px] text-slate-500">Ordenados por mayor exceso de días sobre el plazo pactado.</p>
            </div>
            <span id="badgePeores" class="px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[11px] font-extrabold">0</span>
          </summary>
          <div id="listaPeoresClientes" class="mt-3 space-y-2 max-h-80 overflow-y-auto">
            <div class="text-xs text-slate-400 py-6 text-center">Analizando historial...</div>
          </div>
        </details>

        <details class="ve-card p-4 bg-white border-emerald-200" open>
          <summary class="cursor-pointer flex items-center justify-between gap-2">
            <div>
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-emerald-800">
                Mejores Clientes (Pagan al Día o Antes)
              </h2>
              <p class="text-[11px] text-slate-500">Cumplen dentro o antes del plazo de días de crédito.</p>
            </div>
            <span id="badgeMejores" class="px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[11px] font-extrabold">0</span>
          </summary>
          <div id="listaMejoresClientes" class="mt-3 space-y-2 max-h-80 overflow-y-auto">
            <div class="text-xs text-slate-400 py-6 text-center">Analizando historial...</div>
          </div>
        </details>
      </div>
    </div>
  `;

  const wrapEl = root.querySelector("#analiticaGerencialWrap");
  let chartInstance = null;
  let todoCatalogo = [];
  let todasNotas = [];
  let todosGastos = [];
  let todosClientes = [];
  let mapaMetaPorProdId = new Map();
  let mapaMetaPorCodigo = new Map();
  let listaProveedoresDisponibles = [];
  let archivoCompletoCargado = false;
  let desgloseGananciaAbierto = false;
  let desgloseFavorAbierto = false;

  // Estado de Inversión Neta Total (Capital en Inventario)
  let invNetaAbierta = false;
  const invCatsSel = new Set();
  const invMarcasSel = new Set();

  let presetActivo = "mes";
  let fechaDesdeIso = "";
  let fechaHastaIso = "";
  let modoComparacion = usaDobleInventario ? "origen" : "evolucion";
  let metricaActiva = "ventas";
  let tipoChart = "line";

  let provFiltroEnOrigen = "";
  let proveedoresSeleccionados = new Set();
  let origenFiltroEnProv = "todos";

  let catFiltroEnEvol = "";
  let categoriasSeleccionadas = new Set();
  let marcasSeleccionadas = new Set();
  let catFiltroEnMarcas = "";

  const inpDesde = root.querySelector("#inpFechaDesde");
  const inpHasta = root.querySelector("#inpFechaHasta");
  const btnLimpiarFechas = root.querySelector("#btnLimpiarFechas");
  const inpBusqInvNeta = root.querySelector("#inpBusqInvNeta");
  const btnLimpiarBusqInvNeta = root.querySelector("#btnLimpiarBusqInvNeta");

  root.querySelector("#btnToggleInvNeta").addEventListener("click", () => {
    invNetaAbierta = !invNetaAbierta;
    root.querySelector("#panelDesgloseInvNeta")?.classList.toggle("hidden", !invNetaAbierta);
    const ico = root.querySelector("#icoInvNeta");
    if (ico) ico.textContent = invNetaAbierta ? "▴" : "▾";
    if (invNetaAbierta) renderInversionNetaTotal();
  });

  root.querySelector("#btnToggleDesgloseGanancia").addEventListener("click", () => {
    desgloseGananciaAbierto = !desgloseGananciaAbierto;
    root.querySelector("#panelDesgloseGanancia")?.classList.toggle("hidden", !desgloseGananciaAbierto);
    const ico = root.querySelector("#icoDesgloseGanancia");
    if (ico) ico.textContent = desgloseGananciaAbierto ? "▴" : "▾";
  });

  root.querySelector("#btnToggleDesgloseFavor").addEventListener("click", () => {
    desgloseFavorAbierto = !desgloseFavorAbierto;
    root.querySelector("#panelDesgloseFavor")?.classList.toggle("hidden", !desgloseFavorAbierto);
    const ico = root.querySelector("#icoDesgloseFavor");
    if (ico) ico.textContent = desgloseFavorAbierto ? "▴" : "▾";
  });

  root.querySelector("#btnIrCierreDesdeAnalitica").addEventListener("click", () => {
    if (typeof window.NEXUS_VE_NAV === "function") {
      window.NEXUS_VE_NAV("cierre-caja");
    }
  });

  function indexarCatalogoMeta(listaCat = [], listaProv = []) {
    todoCatalogo = Array.isArray(listaCat) ? listaCat : [];
    mapaMetaPorProdId = new Map();
    mapaMetaPorCodigo = new Map();
    for (const p of todoCatalogo) {
      const meta = {
        proveedor: String(p.proveedor || "").trim().toUpperCase(),
        categoria: String(p.categoria || "").trim().toUpperCase(),
        marca: String(p.marca || "").trim().toUpperCase(),
        talla: String(p.talla || "").trim(),
        colorProducto: String(p.colorProducto || "").trim()
      };
      if (p.id) mapaMetaPorProdId.set(p.id, meta);
      const cod = String(p.codigo || "").trim().toUpperCase();
      if (cod && !mapaMetaPorCodigo.has(cod)) mapaMetaPorCodigo.set(cod, meta);
    }
    listaProveedoresDisponibles = listaProv;
  }

  /* ===== INVERSIÓN NETA TOTAL (CAPITAL ACTUAL EN INVENTARIO) ===== */
  function renderInversionNetaTotal() {
    if (!wrapEl.isConnected) return;

    const conStock = todoCatalogo
      .map((p) => {
        const stock = Math.max(0, Number(p.stockAlmacen || 0));
        const costo = Math.max(0, Number(p.costoUsd || 0));
        return {
          ...p,
          _stock: stock,
          _costo: costo,
          _invUsd: redondear2(stock * costo),
          _cat: String(p.categoria || "SIN CATEGORÍA").trim().toUpperCase() || "SIN CATEGORÍA",
          _marca: String(p.marca || "GENÉRICO").trim().toUpperCase() || "GENÉRICO"
        };
      })
      .filter((p) => p._stock > 0);

    const invTotalGlobal = redondear2(conStock.reduce((s, p) => s + p._invUsd, 0));
    const undsTotalGlobal = conStock.reduce((s, p) => s + p._stock, 0);
    const sinCostoCount = conStock.filter((p) => p._costo <= 0).length;

    root.querySelector("#kpiInvNetaTotal").textContent = `${formatearMilesComa(invTotalGlobal)} USDT`;
    root.querySelector("#kpiInvNetaSub").textContent =
      `${undsTotalGlobal} und en stock (${conStock.length} variantes)${sinCostoCount ? ` • ${sinCostoCount} sin costo` : ""} • Toca para filtrar`;

    if (!invNetaAbierta) return;

    // Categorías con stock disponible
    const mapaCats = new Map();
    for (const p of conStock) {
      const prev = mapaCats.get(p._cat) || { inv: 0, unds: 0 };
      prev.inv = redondear2(prev.inv + p._invUsd);
      prev.unds += p._stock;
      mapaCats.set(p._cat, prev);
    }
    for (const c of Array.from(invCatsSel)) {
      if (!mapaCats.has(c)) invCatsSel.delete(c);
    }

    const catsOrd = Array.from(mapaCats.entries()).sort((a, b) => b[1].inv - a[1].inv || a[0].localeCompare(b[0], "es"));
    const clsCat = (act) => act
      ? "btn-inv-cat px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
      : "btn-inv-cat px-2.5 py-1.5 rounded-xl text-[11px] font-bold bg-slate-100 hover:bg-slate-200 text-slate-800 cursor-pointer";

    root.querySelector("#invNetaChipsCat").innerHTML =
      `<button type="button" data-invcat="__TODAS__" class="${clsCat(invCatsSel.size === 0)}">Todas (${formatearMilesComa(invTotalGlobal)} USDT)</button>` +
      catsOrd.map(([cat, st]) => `
        <button type="button" data-invcat="${encodeURIComponent(cat)}" class="${clsCat(invCatsSel.has(cat))}">
          ${escaparHtml(cat)} • <span class="font-mono-ve">$${formatearMilesComa(st.inv)}</span>
        </button>
      `).join("");

    // Pool filtrado por categorías para mostrar las marcas disponibles
    const poolPorCat = invCatsSel.size > 0
      ? conStock.filter((p) => invCatsSel.has(p._cat))
      : conStock;

    const mapaMarcas = new Map();
    for (const p of poolPorCat) {
      const prev = mapaMarcas.get(p._marca) || { inv: 0, unds: 0 };
      prev.inv = redondear2(prev.inv + p._invUsd);
      prev.unds += p._stock;
      mapaMarcas.set(p._marca, prev);
    }
    for (const m of Array.from(invMarcasSel)) {
      if (!mapaMarcas.has(m)) invMarcasSel.delete(m);
    }

    const marcasOrd = Array.from(mapaMarcas.entries()).sort((a, b) => b[1].inv - a[1].inv || a[0].localeCompare(b[0], "es"));
    const clsMar = (act) => act
      ? "btn-inv-marca px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold bg-sky-800 text-white cursor-pointer"
      : "btn-inv-marca px-2.5 py-1.5 rounded-xl text-[11px] font-bold bg-white border border-slate-300 hover:border-sky-800 text-slate-800 cursor-pointer";

    root.querySelector("#invNetaChipsMarca").innerHTML =
      `<button type="button" data-invmarca="__TODAS__" class="${clsMar(invMarcasSel.size === 0)}">Todas (${marcasOrd.length})</button>` +
      marcasOrd.map(([mar, st]) => `
        <button type="button" data-invmarca="${encodeURIComponent(mar)}" class="${clsMar(invMarcasSel.has(mar))}">
          ${escaparHtml(mar)} • <span class="font-mono-ve">$${formatearMilesComa(st.inv)}</span>
        </button>
      `).join("");

    // Filtro final (Categorías + Marcas + Buscador libre)
    const qNorm = normalizarBusqueda(inpBusqInvNeta?.value || "");
    const terminos = qNorm ? qNorm.split(/\s+/).filter(Boolean) : [];
    btnLimpiarBusqInvNeta?.classList.toggle("hidden", !qNorm);

    const filtrados = poolPorCat.filter((p) => {
      if (invMarcasSel.size > 0 && !invMarcasSel.has(p._marca)) return false;
      if (terminos.length) {
        const txt = normalizarBusqueda(`${p.codigo || ""} ${p.descripcion || ""} ${p._marca} ${p._cat} ${p.colorProducto || ""} ${p.talla || ""}`);
        if (!terminos.every((t) => txt.includes(t))) return false;
      }
      return true;
    });

    const invFiltrada = redondear2(filtrados.reduce((s, p) => s + p._invUsd, 0));
    const undsFiltradas = filtrados.reduce((s, p) => s + p._stock, 0);
    const pctDelTotal = invTotalGlobal > 0 ? Math.round((invFiltrada / invTotalGlobal) * 100) : 0;

    // Agrupado por Modelo para un desglose limpio y entendible
    const mapaModelos = new Map();
    for (const p of filtrados) {
      const claveMod = `${p._cat}__${p._marca}__${String(p.descripcion || p.codigo || "PRODUCTO").trim().toUpperCase()}`;
      if (!mapaModelos.has(claveMod)) {
        mapaModelos.set(claveMod, {
          nombre: p.descripcion || p.codigo || "Producto",
          categoria: p._cat,
          marca: p._marca,
          unds: 0,
          variantes: 0,
          invUsd: 0,
          colores: new Set(),
          tallas: new Set()
        });
      }
      const mod = mapaModelos.get(claveMod);
      mod.unds += p._stock;
      mod.variantes += 1;
      mod.invUsd = redondear2(mod.invUsd + p._invUsd);
      if (p.colorProducto) mod.colores.add(String(p.colorProducto).trim().toUpperCase());
      if (p.talla) mod.tallas.add(String(p.talla).trim().toUpperCase());
    }

    const modelosOrd = Array.from(mapaModelos.values()).sort((a, b) => b.invUsd - a.invUsd || b.unds - a.unds);
    const hayFiltro = invCatsSel.size > 0 || invMarcasSel.size > 0 || terminos.length > 0;

    const partesTit = [];
    if (invCatsSel.size > 0) partesTit.push(Array.from(invCatsSel).join(" + "));
    if (invMarcasSel.size > 0) partesTit.push(Array.from(invMarcasSel).join(" + "));
    if (qNorm) partesTit.push(`"${inpBusqInvNeta.value.trim()}"`);

    root.querySelector("#lblInvNetaSelTitulo").textContent = hayFiltro
      ? `Inversión en: ${partesTit.join(" • ")}`
      : "Total Invertido (Todo el Inventario)";
    root.querySelector("#valInvNetaSelTotal").textContent = `${formatearMilesComa(invFiltrada)} USDT`;
    root.querySelector("#subInvNetaSelMeta").textContent =
      `${undsFiltradas} und • ${modelosOrd.length} modelo(s)${hayFiltro && invTotalGlobal > 0 ? ` • ${pctDelTotal}% del capital total` : ""}`;
    root.querySelector("#btnLimpiarFiltrosInvNeta").classList.toggle("hidden", !hayFiltro);
    root.querySelector("#badgeInvNetaCountModelos").textContent = `${modelosOrd.length} modelo(s)`;

    const listaEl = root.querySelector("#invNetaListaModelos");
    if (!modelosOrd.length) {
      listaEl.innerHTML = `<div class="text-xs text-slate-400 font-bold text-center py-6">No hay stock registrado con estos filtros.</div>`;
      return;
    }

    listaEl.innerHTML = modelosOrd.slice(0, 80).map((m) => {
      const costoProm = m.unds > 0 ? redondear2(m.invUsd / m.unds) : 0;
      const detalles = [];
      if (m.colores.size) detalles.push(Array.from(m.colores).slice(0, 4).join(", "));
      if (m.tallas.size) detalles.push(`Tallas: ${Array.from(m.tallas).sort((a, b) => a.localeCompare(b, "es", { numeric: true })).join(", ")}`);
      return `
        <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">${escaparHtml(m.categoria)}</span>
              ${m.marca && m.marca !== "GENÉRICO" ? `<span class="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-sky-100 text-sky-900">${escaparHtml(m.marca)}</span>` : ""}
              <span class="text-xs font-extrabold text-slate-950 truncate">${escaparHtml(m.nombre)}</span>
            </div>
            ${detalles.length ? `<div class="text-[10px] font-semibold text-slate-500 truncate mt-0.5">${escaparHtml(detalles.join(" • "))}</div>` : ""}
          </div>
          <div class="text-right font-mono-ve shrink-0">
            <div class="text-xs font-extrabold text-slate-950">${formatearMilesComa(m.invUsd)} USDT</div>
            <div class="text-[10px] font-bold text-slate-500">${m.unds} und • ~$${formatearMilesComa(costoProm)}/u</div>
          </div>
        </div>
      `;
    }).join("") + (modelosOrd.length > 80 ? `<div class="text-[11px] text-center text-slate-400 font-bold py-1.5">Mostrando top 80 de ${modelosOrd.length} modelos. Usa el buscador.</div>` : "");
  }

  root.querySelector("#invNetaChipsCat").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-inv-cat");
    if (!btn) return;
    const raw = btn.dataset.invcat;
    if (raw === "__TODAS__") {
      invCatsSel.clear();
    } else {
      const cat = decodeURIComponent(raw || "");
      if (invCatsSel.has(cat)) invCatsSel.delete(cat);
      else invCatsSel.add(cat);
    }
    renderInversionNetaTotal();
  });

  root.querySelector("#invNetaChipsMarca").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-inv-marca");
    if (!btn) return;
    const raw = btn.dataset.invmarca;
    if (raw === "__TODAS__") {
      invMarcasSel.clear();
    } else {
      const mar = decodeURIComponent(raw || "");
      if (invMarcasSel.has(mar)) invMarcasSel.delete(mar);
      else invMarcasSel.add(mar);
    }
    renderInversionNetaTotal();
  });

  inpBusqInvNeta?.addEventListener("input", renderInversionNetaTotal);
  btnLimpiarBusqInvNeta?.addEventListener("click", () => {
    inpBusqInvNeta.value = "";
    renderInversionNetaTotal();
  });
  root.querySelector("#btnLimpiarFiltrosInvNeta").addEventListener("click", () => {
    invCatsSel.clear();
    invMarcasSel.clear();
    if (inpBusqInvNeta) inpBusqInvNeta.value = "";
    renderInversionNetaTotal();
  });

  function resolverMetaProducto(it) {
    const pid = it?.prodId || it?.id || "";
    if (pid && mapaMetaPorProdId.has(pid)) return mapaMetaPorProdId.get(pid);
    const cod = String(it?.codigo || "").trim().toUpperCase();
    if (cod && mapaMetaPorCodigo.has(cod)) return mapaMetaPorCodigo.get(cod);
    return null;
  }

  function resolverProveedorItem(it) {
    const directo = String(it?.proveedor || "").trim().toUpperCase();
    if (directo) return directo;
    return resolverMetaProducto(it)?.proveedor || "SIN PROVEEDOR";
  }

  function resolverCategoriaItem(it) {
    const directo = String(it?.categoria || "").trim().toUpperCase();
    if (directo && directo !== "SIN CATEGORÍA") return directo;
    return resolverMetaProducto(it)?.categoria || "SIN CATEGORÍA";
  }

  function resolverMarcaItem(it) {
    const directo = String(it?.marca || "").trim().toUpperCase();
    if (directo) return directo;
    return resolverMetaProducto(it)?.marca || "GENÉRICO";
  }

  function obtenerRangoActualTs() {
    const ahora = Date.now();
    if (presetActivo === "custom") {
      const d1 = parseFechaLocalInicioTs(fechaDesdeIso);
      const d2 = parseFechaLocalFinTs(fechaHastaIso);
      return {
        desdeTs: d1 || 0,
        hastaTs: d2 || ahora,
        etiqueta: `${fechaDesdeIso || "Inicio"} → ${fechaHastaIso || "Hoy"}`
      };
    }
    if (presetActivo === "semana") {
      return { desdeTs: inicioRangoPreset("semana", ahora), hastaTs: ahora, etiqueta: "Esta Semana" };
    }
    if (presetActivo === "mes") {
      return { desdeTs: inicioRangoPreset("mes", ahora), hastaTs: ahora, etiqueta: "Este Mes" };
    }
    if (presetActivo === "3meses") {
      return { desdeTs: inicioRangoPreset("3meses", ahora), hastaTs: ahora, etiqueta: "Últimos 3 Meses" };
    }
    return { desdeTs: 0, hastaTs: ahora, etiqueta: "Todo el Historial (Nube)" };
  }

  function filtrarNotasEnRango() {
    const { desdeTs, hastaTs } = obtenerRangoActualTs();
    return todasNotas.filter((n) => {
      if (n.anulada) return false;
      const ts = Number(n.creadoTs || 0);
      if (desdeTs && ts < desdeTs) return false;
      if (hastaTs && ts > hastaTs) return false;
      return true;
    });
  }

  function filtrarGastosEnRango() {
    const { desdeTs, hastaTs } = obtenerRangoActualTs();
    return todosGastos.filter((g) => {
      const ts = Number(g.creadoTs || 0);
      if (desdeTs && ts < desdeTs) return false;
      if (hastaTs && ts > hastaTs) return false;
      return true;
    });
  }

  function extraerLineasVendidas(notasRango) {
    const lineas = [];
    for (const n of notasRango) {
      const ts = Number(n.creadoTs || 0);
      const fechaIso = n.fechaIso || (ts ? obtenerFechaLocalIso(ts) : "");
      const items = Array.isArray(n.items) ? n.items : [];
      for (const it of items) {
        const cant = Math.max(0, Number(it.cantidad || 0));
        if (cant <= 0) continue;
        const venta = redondear2(cant * Number(it.precioUsd || 0));
        const costo = redondear2(cant * Number(it.costoUsd || 0));
        const ganancia = redondear2(venta - costo);
        const origen = it.origen === "planta" ? "planta" : "almacen";
        const meta = resolverMetaProducto(it);

        lineas.push({
          ts,
          fechaIso,
          codigo: String(it.codigo || it.id || "---").trim().toUpperCase(),
          descripcion: String(it.descripcion || it.codigo || "Producto").trim(),
          talla: String(it.talla || meta?.talla || "").trim(),
          colorProducto: String(it.colorProducto || meta?.colorProducto || "").trim(),
          categoria: resolverCategoriaItem(it),
          marca: resolverMarcaItem(it),
          proveedor: resolverProveedorItem(it),
          origen,
          cantidad: cant,
          ventaUsd: venta,
          costoUsd: costo,
          gananciaUsd: ganancia
        });
      }
    }
    return lineas;
  }

  function valorMetrica(linea, metrica = metricaActiva) {
    if (metrica === "inversion") return linea.costoUsd;
    if (metrica === "ganancia") return linea.gananciaUsd;
    if (metrica === "unidades") return linea.cantidad;
    return linea.ventaUsd;
  }

  function formatearValorMetrica(val, metrica = metricaActiva) {
    const num = Number(val || 0);
    if (metrica === "unidades") return `${Math.round(num)} und`;
    return `${formatearMilesComa(num)} USDT`;
  }

  function detectarValoresUnicos(campo) {
    const set = new Set();
    if (campo === "proveedor") {
      for (const p of listaProveedoresDisponibles) {
        const nom = String(p.nombre || "").trim().toUpperCase();
        if (nom) set.add(nom);
      }
    }
    for (const meta of mapaMetaPorProdId.values()) {
      const v = String(meta[campo] || "").trim().toUpperCase();
      if (v && v !== "SIN PROVEEDOR" && v !== "SIN CATEGORÍA" && v !== "GENÉRICO") set.add(v);
    }
    for (const n of todasNotas) {
      if (n.anulada || !Array.isArray(n.items)) continue;
      for (const it of n.items) {
        const v = campo === "proveedor"
          ? resolverProveedorItem(it)
          : (campo === "categoria" ? resolverCategoriaItem(it) : resolverMarcaItem(it));
        if (v && v !== "SIN PROVEEDOR" && v !== "SIN CATEGORÍA" && v !== "GENÉRICO") set.add(v);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, "es"));
  }

  function renderSubFiltros() {
    const panel = root.querySelector("#panelSubFiltrosComp");
    const titulo = root.querySelector("#tituloSubFiltro");
    const chips = root.querySelector("#chipsSubFiltro");
    const wrapMet = root.querySelector("#wrapSelectorMetrica");

    wrapMet.classList.toggle("opacity-45", modoComparacion === "evolucion");
    wrapMet.classList.toggle("pointer-events-none", modoComparacion === "evolucion");

    if (usaDobleInventario) {
      const provs = detectarValoresUnicos("proveedor");

      if (modoComparacion === "origen") {
        panel.classList.remove("hidden");
        titulo.textContent = `Filtrar ${lblAlm} vs. ${lblPla} por Proveedor (opcional):`;
        const clsBtn = (act) =>
          act
            ? "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
            : "px-2.5 py-1 rounded-full text-[11px] font-bold bg-white border border-slate-300 text-slate-700 hover:border-slate-900 cursor-pointer";

        chips.innerHTML =
          `<button type="button" data-sub-prov="" class="${clsBtn(provFiltroEnOrigen === "")}">Todos los Proveedores</button>` +
          provs.map((pr) => `
            <button type="button" data-sub-prov="${encodeURIComponent(pr)}" class="${clsBtn(provFiltroEnOrigen === pr)}">${escaparHtml(pr)}</button>
          `).join("");
        return;
      }

      if (modoComparacion === "proveedores") {
        panel.classList.remove("hidden");
        titulo.textContent = "Toca los proveedores que quieres enfrentar (o deja Todos):";
        const todosActivos = proveedoresSeleccionados.size === 0;
        const clsProv = (act) =>
          act
            ? "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-sky-800 text-white cursor-pointer"
            : "px-2.5 py-1 rounded-full text-[11px] font-bold bg-white border border-slate-300 text-slate-700 hover:border-sky-800 cursor-pointer";

        const chipsProvs =
          `<button type="button" data-toggle-prov="__TODOS__" class="${clsProv(todosActivos)}">Todos (${provs.length})</button>` +
          provs.map((pr) => `
            <button type="button" data-toggle-prov="${encodeURIComponent(pr)}" class="${clsProv(proveedoresSeleccionados.has(pr))}">${escaparHtml(pr)}</button>
          `).join("");

        const clsOri = (act) =>
          act
            ? "px-2 py-0.5 rounded-lg text-[10px] font-extrabold bg-slate-900 text-white cursor-pointer"
            : "px-2 py-0.5 rounded-lg text-[10px] font-bold bg-white border border-slate-300 text-slate-600 cursor-pointer";

        chips.innerHTML = `
          <div class="w-full flex flex-wrap gap-1.5">${chipsProvs}</div>
          <div class="w-full flex items-center gap-1.5 pt-1.5 border-t border-slate-200/80">
            <span class="text-[10px] font-extrabold text-slate-500">Origen:</span>
            <button type="button" data-ori-prov="todos" class="${clsOri(origenFiltroEnProv === "todos")}">${lblAlm} + ${lblPla}</button>
            <button type="button" data-ori-prov="almacen" class="${clsOri(origenFiltroEnProv === "almacen")}">Solo ${lblAlm}</button>
            <button type="button" data-ori-prov="planta" class="${clsOri(origenFiltroEnProv === "planta")}">Solo ${lblPla}</button>
          </div>
        `;
        return;
      }

      panel.classList.remove("hidden");
      titulo.textContent = "Filtrar evolución por origen:";
      const clsOri = (act) =>
        act
          ? "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
          : "px-2.5 py-1 rounded-full text-[11px] font-bold bg-white border border-slate-300 text-slate-700 cursor-pointer";

      chips.innerHTML = `
        <button type="button" data-ori-prov="todos" class="${clsOri(origenFiltroEnProv === "todos")}">Todo el Negocio</button>
        <button type="button" data-ori-prov="almacen" class="${clsOri(origenFiltroEnProv === "almacen")}">Solo ${lblAlmLargo}</button>
        <button type="button" data-ori-prov="planta" class="${clsOri(origenFiltroEnProv === "planta")}">Solo ${lblPla}</button>
      `;
      return;
    }

    const cats = detectarValoresUnicos("categoria");
    const marcas = detectarValoresUnicos("marca");

    if (modoComparacion === "evolucion") {
      if (!cats.length) {
        panel.classList.add("hidden");
        return;
      }
      panel.classList.remove("hidden");
      titulo.textContent = "Filtrar evolución por categoría (o ver Todo el Negocio con gastos):";
      const clsCat = (act) =>
        act
          ? "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
          : "px-2.5 py-1 rounded-full text-[11px] font-bold bg-white border border-slate-300 text-slate-700 hover:border-slate-900 cursor-pointer";

      chips.innerHTML =
        `<button type="button" data-evol-cat="" class="${clsCat(catFiltroEnEvol === "")}">Todo el Negocio</button>` +
        cats.map((c) => `
          <button type="button" data-evol-cat="${encodeURIComponent(c)}" class="${clsCat(catFiltroEnEvol === c)}">${escaparHtml(c)}</button>
        `).join("");
      return;
    }

    if (modoComparacion === "categorias") {
      panel.classList.remove("hidden");
      titulo.textContent = "Toca las categorías que quieres comparar (o deja Todas):";
      const todasActivas = categoriasSeleccionadas.size === 0;
      const clsCat = (act) =>
        act
          ? "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-violet-800 text-white cursor-pointer"
          : "px-2.5 py-1 rounded-full text-[11px] font-bold bg-white border border-slate-300 text-slate-700 hover:border-violet-800 cursor-pointer";

      chips.innerHTML =
        `<button type="button" data-toggle-cat="__TODAS__" class="${clsCat(todasActivas)}">Todas (${cats.length})</button>` +
        cats.map((c) => `
          <button type="button" data-toggle-cat="${encodeURIComponent(c)}" class="${clsCat(categoriasSeleccionadas.has(c))}">${escaparHtml(c)}</button>
        `).join("");
      return;
    }

    panel.classList.remove("hidden");
    titulo.textContent = "Toca las marcas que quieres comparar (o deja Todas):";
    const todasMarcas = marcasSeleccionadas.size === 0;
    const clsMar = (act) =>
      act
        ? "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-sky-800 text-white cursor-pointer"
        : "px-2.5 py-1 rounded-full text-[11px] font-bold bg-white border border-slate-300 text-slate-700 hover:border-sky-800 cursor-pointer";

    const chipsMarcas =
      `<button type="button" data-toggle-marca="__TODAS__" class="${clsMar(todasMarcas)}">Todas (${marcas.length})</button>` +
      marcas.map((m) => `
        <button type="button" data-toggle-marca="${encodeURIComponent(m)}" class="${clsMar(marcasSeleccionadas.has(m))}">${escaparHtml(m)}</button>
      `).join("");

    const clsCatSub = (act) =>
      act
        ? "px-2 py-0.5 rounded-lg text-[10px] font-extrabold bg-slate-900 text-white cursor-pointer"
        : "px-2 py-0.5 rounded-lg text-[10px] font-bold bg-white border border-slate-300 text-slate-600 cursor-pointer";

    chips.innerHTML = `
      <div class="w-full flex flex-wrap gap-1.5">${chipsMarcas}</div>
      ${cats.length ? `
        <div class="w-full flex flex-wrap items-center gap-1.5 pt-1.5 border-t border-slate-200/80">
          <span class="text-[10px] font-extrabold text-slate-500">Categoría:</span>
          <button type="button" data-cat-marcas="" class="${clsCatSub(catFiltroEnMarcas === "")}">Todas</button>
          ${cats.map((c) => `
            <button type="button" data-cat-marcas="${encodeURIComponent(c)}" class="${clsCatSub(catFiltroEnMarcas === c)}">${escaparHtml(c)}</button>
          `).join("")}
        </div>
      ` : ""}
    `;
  }

  function calcularGranularidad(lineas, gastosRango = []) {
    const { desdeTs, hastaTs } = obtenerRangoActualTs();
    let minTs = desdeTs;
    const todosTs = [
      ...lineas.map((l) => l.ts || 0),
      ...gastosRango.map((g) => Number(g.creadoTs || 0))
    ].filter((t) => t > 0);
    if (!minTs && todosTs.length) {
      minTs = Math.min(...todosTs);
    }
    const dias = minTs ? diasEntre(minTs, hastaTs || Date.now()) : 30;
    if (dias <= 45) return "dia";
    if (dias <= 185) return "semana";
    return "mes";
  }

  async function pintarGraficaYRanking() {
    if (!wrapEl.isConnected) return;

    const rangoInfo = obtenerRangoActualTs();
    const tasas = getTasaActiva(state);
    const mapaCats = construirMapaTiposCategorias(state.empresa);
    root.querySelector("#badgeRangoActivo").textContent = `Período: ${rangoInfo.etiqueta}`;

    const notasRango = filtrarNotasEnRango();
    const gastosRango = filtrarGastosEnRango();
    const lineasTodas = extraerLineasVendidas(notasRango);

    const totalVendidoUsdt = redondear2(notasRango.reduce((acc, n) => acc + Number(n.totalUsd || 0), 0));
    const totalEnviosCobradosUsdt = redondear2(notasRango.reduce((acc, n) => acc + Number(n.montoEnvioUsd || 0), 0));
    const totalInversionUsdt = redondear2(notasRango.reduce((acc, n) => acc + Number(n.costoTotalUsd || 0), 0));
    const utilidadBrutaUsdt = redondear2(notasRango.reduce((acc, n) => acc + Number(n.utilidadUsd || 0), 0));

    let totalGastosUsdt = 0;
    let totalGastosOperativosUsdt = 0;
    let totalGastosDirectosUsdt = 0;
    let gastoFuncionalDeliveryUsdt = 0;

    const gastosDetallados = gastosRango.map((g) => {
      const eqDia = calcularUsdtHistoricoGasto(g, tasas);
      const tipoDefinido = resolverTipoGastoMovimiento(g, mapaCats);
      const operativo = tipoDefinido === "operativo";
      const funcionalDel = esGastoFuncionalDelivery(g);
      const mUsdt = eqDia.montoUsdtDia;

      totalGastosUsdt = redondear2(totalGastosUsdt + mUsdt);
      if (operativo) {
        totalGastosOperativosUsdt = redondear2(totalGastosOperativosUsdt + mUsdt);
      } else {
        totalGastosDirectosUsdt = redondear2(totalGastosDirectosUsdt + mUsdt);
      }
      if (funcionalDel) {
        gastoFuncionalDeliveryUsdt = redondear2(gastoFuncionalDeliveryUsdt + mUsdt);
      }

      const fechaGasto = g.fechaIso || (g.creadoTs ? obtenerFechaLocalIso(Number(g.creadoTs)) : "");
      return {
        ...g,
        fechaGasto,
        montoUsdtDia: mUsdt,
        tasaUsdtDia: eqDia.tasaUsdtDia,
        montoOriginal: eqDia.montoOriginal,
        montoBs: eqDia.montoBs,
        operativo
      };
    });

    const deliveryBalanceUsdt = redondear2(totalEnviosCobradosUsdt - gastoFuncionalDeliveryUsdt);

    const gananciaNetaRealUsdt = redondear2(
      utilidadBrutaUsdt + totalEnviosCobradosUsdt - totalGastosOperativosUsdt - totalGastosDirectosUsdt
    );

    const clientesConFavor = todosClientes
      .map((c) => ({
        id: c.id || c.documento || "",
        nombre: c.nombre || c.id || "Cliente",
        favorUsdt: convertirFavorClienteAUsdt(c, tasas),
        etiquetaOrig: etiquetaMontoFavorOriginal(c)
      }))
      .filter((c) => c.favorUsdt > 0.01)
      .sort((a, b) => b.favorUsdt - a.favorUsdt);

    const saldoFavorClientesUsdt = redondear2(
      clientesConFavor.reduce((acc, c) => acc + c.favorUsdt, 0)
    );

    const totalUnidades = lineasTodas.reduce((acc, l) => acc + l.cantidad, 0);
    const margenNetoPct = totalVendidoUsdt > 0 ? (gananciaNetaRealUsdt / totalVendidoUsdt) * 100 : 0;

    let carteraActivaUsdt = 0;
    for (const n of todasNotas) {
      if (n.anulada) continue;
      const saldo = Number(n.saldoPendienteUsd ?? (n.esCredito ? n.totalUsd : 0) ?? 0);
      if (saldo > 0.01) {
        carteraActivaUsdt = redondear2(
          carteraActivaUsdt + convertirSaldoAUsdt(saldo, n.monedaCredito || "USDT", tasas)
        );
      }
    }

    root.querySelector("#kpiVendidoUsd").textContent = `${formatearMilesComa(totalVendidoUsdt)} USDT`;
    root.querySelector("#kpiNotasCount").textContent = `${notasRango.length} nota(s) • ${totalUnidades} und`;
    root.querySelector("#kpiInversionUsd").textContent = `${formatearMilesComa(totalInversionUsdt)} USDT`;
    root.querySelector("#kpiInversionSub").textContent = `Costo mercancía vendida`;

    const cardGanancia = root.querySelector("#cardGananciaNeta");
    const kpiGananciaEl = root.querySelector("#kpiGananciaUsd");
    kpiGananciaEl.textContent = `${gananciaNetaRealUsdt < 0 ? "-" : ""}${formatearMilesComa(Math.abs(gananciaNetaRealUsdt))} USDT`;
    if (gananciaNetaRealUsdt >= 0) {
      cardGanancia.className = "ve-card p-3.5 border-emerald-200 bg-emerald-50/40";
      kpiGananciaEl.className = "font-mono-ve text-lg font-extrabold text-emerald-700 mt-1";
    } else {
      cardGanancia.className = "ve-card p-3.5 border-rose-200 bg-rose-50/40";
      kpiGananciaEl.className = "font-mono-ve text-lg font-extrabold text-rose-700 mt-1";
    }

    root.querySelector("#kpiGananciaDetalle").textContent = "Ventas + Delivery − Gastos • Toca para ver";

    const panelDesgloseEl = root.querySelector("#panelDesgloseGanancia");
    if (panelDesgloseEl) {
      panelDesgloseEl.classList.toggle("hidden", !desgloseGananciaAbierto);
      panelDesgloseEl.innerHTML = `
        <div class="flex justify-between gap-2 text-slate-800">
          <span>Ventas (utilidad):</span>
          <span class="font-extrabold text-emerald-800">+${formatearMilesComa(utilidadBrutaUsdt)} USDT</span>
        </div>
        <div class="flex justify-between gap-2 text-slate-800">
          <span>Delivery / Envíos:</span>
          <span class="font-extrabold text-sky-900">+${formatearMilesComa(totalEnviosCobradosUsdt)} USDT</span>
        </div>
        <div class="flex justify-between gap-2 text-slate-800">
          <span>Gastos Operativos:</span>
          <span class="font-extrabold text-rose-700">-${formatearMilesComa(totalGastosOperativosUsdt)} USDT</span>
        </div>
        <div class="flex justify-between gap-2 text-slate-800">
          <span>Gastos Directos / Netos:</span>
          <span class="font-extrabold text-rose-700">-${formatearMilesComa(totalGastosDirectosUsdt)} USDT</span>
        </div>
        <div class="flex justify-between gap-2 pt-1 border-t border-emerald-200 text-xs font-extrabold text-slate-950">
          <span>Ganancia Neta Total:</span>
          <span>${gananciaNetaRealUsdt < 0 ? "-" : ""}${formatearMilesComa(Math.abs(gananciaNetaRealUsdt))} USDT</span>
        </div>
      `;
    }

    const delEl = root.querySelector("#kpiDeliveryNeto");
    delEl.textContent = `${deliveryBalanceUsdt < 0 ? "-" : ""}${formatearMilesComa(Math.abs(deliveryBalanceUsdt))} USDT`;
    delEl.className = deliveryBalanceUsdt >= 0
      ? "font-mono-ve text-lg font-extrabold text-sky-900 mt-1"
      : "font-mono-ve text-lg font-extrabold text-rose-700 mt-1";
    root.querySelector("#kpiDeliverySub").textContent = `Cobrado ${formatearMilesComa(totalEnviosCobradosUsdt)} • Gasolina ${formatearMilesComa(gastoFuncionalDeliveryUsdt)} USDT`;

    root.querySelector("#kpiSaldoFavorTotal").textContent = `${formatearMilesComa(saldoFavorClientesUsdt)} USDT`;
    root.querySelector("#kpiSaldoFavorSub").textContent = clientesConFavor.length
      ? `${clientesConFavor.length} cliente(s) • No afecta ganancia`
      : "Sin saldos a favor pendientes";

    const panelFavorEl = root.querySelector("#panelDesgloseFavor");
    if (panelFavorEl) {
      panelFavorEl.classList.toggle("hidden", !desgloseFavorAbierto);
      panelFavorEl.innerHTML = clientesConFavor.length
        ? clientesConFavor.map((c) => `
            <div class="flex items-center justify-between gap-2 text-violet-950">
              <span class="truncate font-semibold">${escaparHtml(c.nombre)}</span>
              <span class="font-mono-ve font-extrabold shrink-0" title="${escaparHtml(c.etiquetaOrig)}">${formatearMilesComa(c.favorUsdt)} USDT</span>
            </div>
          `).join("")
        : `<div class="text-slate-500 font-semibold">Ningún cliente tiene saldo a favor pendiente.</div>`;
    }

    root.querySelector("#kpiMargenPct").textContent = `${formatearMilesComa(margenNetoPct)}%`;
    root.querySelector("#kpiCarteraSub").textContent = `Crédito activo: ${formatearMilesComa(carteraActivaUsdt)} USDT`;

    const panelGastosOp = root.querySelector("#panelGastosOperativosAnalitica");
    if (gastosDetallados.length > 0) {
      panelGastosOp.classList.remove("hidden");
      root.querySelector("#badgeGastosResumen").textContent = `${gastosDetallados.length} mov. (toca para desplegar)`;
      root.querySelector("#subGastosDirectosOperativos").innerHTML =
        `Gastos Directos: <strong class="text-rose-700">-${formatearMilesComa(totalGastosDirectosUsdt)} USDT</strong> • ` +
        `Gastos Operativos: <strong class="text-amber-900">-${formatearMilesComa(totalGastosOperativosUsdt)} USDT</strong>`;
      root.querySelector("#totalGastosAnaliticaBadge").textContent = `-${formatearMilesComa(totalGastosUsdt)} USDT`;
      root.querySelector("#totalGastosUsdtDiaBadge").textContent = `Acumulado a tasa USDT del día`;

      const listaGastosEl = root.querySelector("#listaMovimientosGastosDesplegable");
      listaGastosEl.innerHTML = gastosDetallados.map((g) => {
        const tipoLabel = g.operativo ? "Gasto Operativo" : "Gasto Directo";
        const badgeCls = g.operativo
          ? "bg-amber-100 text-amber-950"
          : "bg-slate-200 text-slate-800";

        const met = g.metodo || "Efectivo USD";
        const esBs = met.toLowerCase().includes("bs");
        const esEur = met.toLowerCase().includes("eur");
        const montoMetodoTxt = esBs
          ? `${escaparHtml(met)}: Bs. ${formatearMilesComa(g.montoBs > 0 ? g.montoBs : g.montoOriginal)}`
          : (esEur
              ? `${escaparHtml(met)}: € ${formatearMilesComa(g.montoOriginal)}`
              : `${escaparHtml(met)}: ${formatearMilesComa(g.montoOriginal)}`);

        const tasaDiaTxt = g.tasaUsdtDia > 0
          ? ` • Tasa USDT día: ${formatearMilesComa(g.tasaUsdtDia)} Bs`
          : "";

        return `
          <div class="p-2.5 rounded-xl bg-white border border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="font-extrabold text-slate-900">${escaparHtml(g.categoriaNombre || "Gasto")}</span>
                <span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full ${badgeCls}">${tipoLabel}</span>
                <span class="text-[10px] font-mono-ve font-bold text-slate-500">${escaparHtml(g.fechaGasto || "")}</span>
              </div>
              <div class="text-[11px] font-semibold text-slate-700">${escaparHtml(g.motivo || "Sin concepto")}</div>
              <div class="text-[10px] font-mono-ve text-slate-600">
                <strong>${montoMetodoTxt}</strong>${tasaDiaTxt}
              </div>
            </div>
            <div class="text-right font-mono-ve shrink-0">
              <div class="text-xs font-extrabold text-rose-700">-${formatearMilesComa(g.montoUsdtDia)} USDT</div>
            </div>
          </div>
        `;
      }).join("");
    } else {
      panelGastosOp.classList.add("hidden");
    }

    let lineasFiltradas = lineasTodas;
    if (usaDobleInventario) {
      if (modoComparacion === "origen" && provFiltroEnOrigen) {
        lineasFiltradas = lineasTodas.filter((l) => l.proveedor === provFiltroEnOrigen);
      } else if (modoComparacion === "proveedores") {
        lineasFiltradas = lineasTodas.filter((l) => {
          if (proveedoresSeleccionados.size > 0 && !proveedoresSeleccionados.has(l.proveedor)) return false;
          if (origenFiltroEnProv !== "todos" && l.origen !== origenFiltroEnProv) return false;
          return true;
        });
      } else if (modoComparacion === "evolucion" && origenFiltroEnProv !== "todos") {
        lineasFiltradas = lineasTodas.filter((l) => l.origen === origenFiltroEnProv);
      }
    } else {
      if (modoComparacion === "evolucion" && catFiltroEnEvol) {
        lineasFiltradas = lineasTodas.filter((l) => l.categoria === catFiltroEnEvol);
      } else if (modoComparacion === "categorias" && categoriasSeleccionadas.size > 0) {
        lineasFiltradas = lineasTodas.filter((l) => categoriasSeleccionadas.has(l.categoria));
      } else if (modoComparacion === "marcas") {
        lineasFiltradas = lineasTodas.filter((l) => {
          if (marcasSeleccionadas.size > 0 && !marcasSeleccionadas.has(l.marca)) return false;
          if (catFiltroEnMarcas && l.categoria !== catFiltroEnMarcas) return false;
          return true;
        });
      }
    }

    const incluirGastosEnEvolucion = modoComparacion === "evolucion" && (
      usaDobleInventario ? origenFiltroEnProv === "todos" : catFiltroEnEvol === ""
    );

    const insightEl = root.querySelector("#insightComparativa");
    const msgVacioEl = root.querySelector("#msgSinDatosChart");
    let labelsChart = [];
    let datasetsChart = [];
    const hayDatosParaChart = lineasFiltradas.length > 0 || (incluirGastosEnEvolucion && gastosRango.length > 0);

    if (!hayDatosParaChart) {
      msgVacioEl.classList.remove("hidden");
      insightEl.textContent = "No hay movimientos en este período con el filtro seleccionado.";
    } else {
      msgVacioEl.classList.add("hidden");
      const granularidad = calcularGranularidad(lineasFiltradas, incluirGastosEnEvolucion ? gastosRango : []);

      const bucketsMap = new Map();
      for (const l of lineasFiltradas) {
        const b = obtenerClaveBucket(l.ts, l.fechaIso, granularidad);
        if (!bucketsMap.has(b.key)) bucketsMap.set(b.key, b.label);
      }
      if (incluirGastosEnEvolucion) {
        for (const n of notasRango) {
          if (Number(n.montoEnvioUsd || 0) <= 0.005) continue;
          const b = obtenerClaveBucket(Number(n.creadoTs || 0), n.fechaIso, granularidad);
          if (!bucketsMap.has(b.key)) bucketsMap.set(b.key, b.label);
        }
        for (const g of gastosRango) {
          const b = obtenerClaveBucket(Number(g.creadoTs || 0), g.fechaIso, granularidad);
          if (!bucketsMap.has(b.key)) bucketsMap.set(b.key, b.label);
        }
      }
      const bucketKeys = Array.from(bucketsMap.keys()).sort();
      const bucketLabels = bucketKeys.map((k) => bucketsMap.get(k));

      if (usaDobleInventario && modoComparacion === "origen") {
        let totAlm = 0;
        let totPla = 0;
        const serieAlm = new Map();
        const seriePla = new Map();

        for (const l of lineasFiltradas) {
          const val = valorMetrica(l);
          const b = obtenerClaveBucket(l.ts, l.fechaIso, granularidad);
          if (l.origen === "almacen") {
            totAlm += val;
            serieAlm.set(b.key, (serieAlm.get(b.key) || 0) + val);
          } else {
            totPla += val;
            seriePla.set(b.key, (seriePla.get(b.key) || 0) + val);
          }
        }

        const totalAmbos = totAlm + totPla;
        const pctAlm = totalAmbos > 0 ? Math.round((totAlm / totalAmbos) * 100) : 0;
        const pctPla = totalAmbos > 0 ? 100 - pctAlm : 0;
        const tagProv = provFiltroEnOrigen ? ` de <strong>${escaparHtml(provFiltroEnOrigen)}</strong>` : "";

        insightEl.innerHTML = totPla >= totAlm
          ? `En este período${tagProv}, <strong>${lblPla} (${pctPla}%)</strong> superó a <strong>${lblAlm} (${pctAlm}%)</strong>: <strong>${formatearValorMetrica(totPla)}</strong> frente a <strong>${formatearValorMetrica(totAlm)}</strong>.`
          : `En este período${tagProv}, <strong>${lblAlmLargo} (${pctAlm}%)</strong> superó a <strong>${lblPla} (${pctPla}%)</strong>: <strong>${formatearValorMetrica(totAlm)}</strong> frente a <strong>${formatearValorMetrica(totPla)}</strong>.`;

        if (tipoChart === "bar") {
          labelsChart = [lblAlmLargo, lblPla];
          datasetsChart = [{
            label: metricaActiva.toUpperCase(),
            data: [redondear2(totAlm), redondear2(totPla)],
            backgroundColor: ["#059669", "#0284c7"],
            borderRadius: 10
          }];
        } else {
          labelsChart = bucketLabels;
          datasetsChart = [
            {
              label: lblAlmLargo,
              data: bucketKeys.map((k) => redondear2(serieAlm.get(k) || 0)),
              borderColor: "#059669",
              backgroundColor: "rgba(5, 150, 105, 0.14)",
              tension: 0.3,
              fill: true
            },
            {
              label: lblPla,
              data: bucketKeys.map((k) => redondear2(seriePla.get(k) || 0)),
              borderColor: "#0284c7",
              backgroundColor: "rgba(2, 132, 199, 0.14)",
              tension: 0.3,
              fill: true
            }
          ];
        }
      } else if (
        modoComparacion === "proveedores" ||
        modoComparacion === "categorias" ||
        modoComparacion === "marcas"
      ) {
        const campoGrupo = modoComparacion === "proveedores"
          ? "proveedor"
          : (modoComparacion === "categorias" ? "categoria" : "marca");

        const totalesPorGrupo = new Map();
        const seriesPorGrupo = new Map();

        for (const l of lineasFiltradas) {
          const grupo = l[campoGrupo] || "OTROS";
          const val = valorMetrica(l);
          const b = obtenerClaveBucket(l.ts, l.fechaIso, granularidad);
          totalesPorGrupo.set(grupo, (totalesPorGrupo.get(grupo) || 0) + val);
          if (!seriesPorGrupo.has(grupo)) seriesPorGrupo.set(grupo, new Map());
          const m = seriesPorGrupo.get(grupo);
          m.set(b.key, (m.get(b.key) || 0) + val);
        }

        const rankingGrupos = Array.from(totalesPorGrupo.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8);

        if (rankingGrupos.length >= 2) {
          const [g1, v1] = rankingGrupos[0];
          const [g2, v2] = rankingGrupos[1];
          const diffPct = v2 > 0 ? Math.round(((v1 - v2) / v2) * 100) : 100;
          insightEl.innerHTML = `Lidera <strong>${escaparHtml(g1)}</strong> con <strong>${formatearValorMetrica(v1)}</strong>, superando en un <strong>${diffPct}%</strong> a <strong>${escaparHtml(g2)}</strong> (${formatearValorMetrica(v2)}).`;
        } else if (rankingGrupos.length === 1) {
          const [g1, v1] = rankingGrupos[0];
          insightEl.innerHTML = `<strong>${escaparHtml(g1)}</strong> acumula <strong>${formatearValorMetrica(v1)}</strong> en el período seleccionado.`;
        }

        if (tipoChart === "bar") {
          labelsChart = rankingGrupos.map(([nom]) => nom);
          datasetsChart = [{
            label: metricaActiva.toUpperCase(),
            data: rankingGrupos.map(([, val]) => redondear2(val)),
            backgroundColor: rankingGrupos.map((_, i) => PALETA_SERIES[i % PALETA_SERIES.length]),
            borderRadius: 10
          }];
        } else {
          labelsChart = bucketLabels;
          datasetsChart = rankingGrupos.map(([nom], idx) => {
            const color = PALETA_SERIES[idx % PALETA_SERIES.length];
            const mapaBucket = seriesPorGrupo.get(nom) || new Map();
            return {
              label: nom,
              data: bucketKeys.map((k) => redondear2(mapaBucket.get(k) || 0)),
              borderColor: color,
              backgroundColor: color,
              tension: 0.3,
              fill: false
            };
          });
        }
      } else {
        const sVentas = new Map();
        const sCosto = new Map();
        const sGastos = new Map();
        const sGananciaNeta = new Map();
        let sumV = 0;
        let sumC = 0;
        let sumGBruta = 0;
        let sumEnvios = 0;
        let sumGasOp = 0;

        for (const l of lineasFiltradas) {
          const b = obtenerClaveBucket(l.ts, l.fechaIso, granularidad);
          sVentas.set(b.key, (sVentas.get(b.key) || 0) + l.ventaUsd);
          sCosto.set(b.key, (sCosto.get(b.key) || 0) + l.costoUsd);
          sGananciaNeta.set(b.key, (sGananciaNeta.get(b.key) || 0) + l.gananciaUsd);
          sumV += l.ventaUsd;
          sumC += l.costoUsd;
          sumGBruta += l.gananciaUsd;
        }

        if (incluirGastosEnEvolucion) {
          for (const n of notasRango) {
            const env = Number(n.montoEnvioUsd || 0);
            if (env <= 0.005) continue;
            const b = obtenerClaveBucket(Number(n.creadoTs || 0), n.fechaIso, granularidad);
            sVentas.set(b.key, (sVentas.get(b.key) || 0) + env);
            sGananciaNeta.set(b.key, (sGananciaNeta.get(b.key) || 0) + env);
            sumV += env;
            sumEnvios += env;
          }
          for (const g of gastosDetallados) {
            const b = obtenerClaveBucket(Number(g.creadoTs || 0), g.fechaGasto, granularidad);
            const m = g.montoUsdtDia;
            sGastos.set(b.key, (sGastos.get(b.key) || 0) + m);
            sGananciaNeta.set(b.key, (sGananciaNeta.get(b.key) || 0) - m);
            sumGasOp += m;
          }
        }

        const sumGReal = redondear2(sumGBruta + sumEnvios - sumGasOp);
        const retornoNum = sumC > 0 ? (sumGBruta / sumC) * 100 : 0;
        const txtEnv = sumEnvios > 0.005 ? ` + <strong>${formatearMilesComa(sumEnvios)} USDT</strong> delivery/envíos` : "";
        const txtGas = sumGasOp > 0.005 ? ` − <strong>${formatearMilesComa(sumGasOp)} USDT</strong> gastos` : "";
        insightEl.innerHTML = `Ventas (utilidad): <strong>${formatearMilesComa(sumGBruta)} USDT</strong> (+${formatearMilesComa(retornoNum)}% sobre costo)${txtEnv}${txtGas} = <strong>ganancia neta real de ${sumGReal < 0 ? "-" : ""}${formatearMilesComa(Math.abs(sumGReal))} USDT</strong>.`;

        if (tipoChart === "bar") {
          labelsChart = sumGasOp > 0.005
            ? ["Ventas (USDT)", "Inversión (USDT)", "Gastos (USDT)", "Ganancia Neta (USDT)"]
            : ["Ventas (USDT)", "Inversión (USDT)", "Ganancia Neta (USDT)"];
          datasetsChart = [{
            label: "Totales USDT",
            data: sumGasOp > 0.005
              ? [redondear2(sumV), redondear2(sumC), redondear2(sumGasOp), sumGReal]
              : [redondear2(sumV), redondear2(sumC), sumGReal],
            backgroundColor: sumGasOp > 0.005
              ? ["#0f172a", "#0284c7", "#d97706", "#059669"]
              : ["#0f172a", "#0284c7", "#059669"],
            borderRadius: 10
          }];
        } else {
          labelsChart = bucketLabels;
          datasetsChart = [
            {
              label: "Ventas (USDT)",
              data: bucketKeys.map((k) => redondear2(sVentas.get(k) || 0)),
              borderColor: "#0f172a",
              backgroundColor: "rgba(15, 23, 42, 0.08)",
              tension: 0.3,
              fill: true
            },
            {
              label: "Inversión (USDT)",
              data: bucketKeys.map((k) => redondear2(sCosto.get(k) || 0)),
              borderColor: "#0284c7",
              backgroundColor: "rgba(2, 132, 199, 0.08)",
              tension: 0.3,
              fill: false
            }
          ];
          if (sumGasOp > 0.005) {
            datasetsChart.push({
              label: "Gastos (USDT)",
              data: bucketKeys.map((k) => redondear2(sGastos.get(k) || 0)),
              borderColor: "#d97706",
              backgroundColor: "rgba(217, 119, 6, 0.10)",
              tension: 0.3,
              fill: false
            });
          }
          datasetsChart.push({
            label: "Ganancia Neta (USDT)",
            data: bucketKeys.map((k) => redondear2(sGananciaNeta.get(k) || 0)),
            borderColor: "#059669",
            backgroundColor: "rgba(5, 150, 105, 0.12)",
            tension: 0.3,
            fill: true
          });
        }
      }
    }

    try {
      const ChartLib = await cargarChartJS();
      if (!wrapEl.isConnected) return;
      const canvas = root.querySelector("#canvasAnaliticaPrincipal");
      if (chartInstance) {
        chartInstance.destroy();
        chartInstance = null;
      }

      if (hayDatosParaChart) {
        const esUnidades = modoComparacion !== "evolucion" && metricaActiva === "unidades";
        const datasetsFinales = tipoChart === "line"
          ? datasetsChart.map((ds) => ({
              ...ds,
              borderWidth: 2.5,
              pointRadius: 5,
              pointHoverRadius: 7,
              spanGaps: true
            }))
          : datasetsChart;

        chartInstance = new ChartLib(canvas, {
          type: tipoChart,
          data: { labels: labelsChart, datasets: datasetsFinales },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: "index", intersect: false },
            plugins: {
              legend: {
                display: tipoChart === "line",
                position: "bottom",
                labels: { boxWidth: 12, font: { size: 11, weight: "bold" } }
              },
              tooltip: {
                callbacks: {
                  label(ctx) {
                    const val = Number(ctx.parsed.y || 0);
                    return esUnidades
                      ? `${ctx.dataset.label}: ${Math.round(val)} und`
                      : `${ctx.dataset.label}: ${formatearMilesComa(val)} USDT`;
                  }
                }
              }
            },
            scales: {
              x: {
                grid: { display: false },
                ticks: { font: { size: 10, weight: "bold" }, maxRotation: 0 }
              },
              y: {
                beginAtZero: true,
                ticks: {
                  font: { size: 10, weight: "bold" },
                  callback(val) {
                    return esUnidades ? `${val}` : `${formatearMilesComa(val)} USDT`;
                  }
                }
              }
            }
          }
        });
      }
    } catch (err) {
      console.warn("Chart.js:", err);
    }

    const mapaProds = new Map();
    for (const l of lineasFiltradas) {
      const key = `${l.proveedor}__${l.codigo}__${l.talla}`;
      if (!mapaProds.has(key)) {
        mapaProds.set(key, {
          codigo: l.codigo,
          descripcion: l.descripcion,
          categoria: l.categoria,
          marca: l.marca,
          talla: l.talla,
          colorProducto: l.colorProducto,
          proveedor: l.proveedor,
          undAlm: 0,
          undPla: 0,
          cantidad: 0,
          costoUsd: 0,
          ventaUsd: 0,
          gananciaUsd: 0
        });
      }
      const p = mapaProds.get(key);
      if (l.origen === "almacen") p.undAlm += l.cantidad;
      else p.undPla += l.cantidad;
      p.cantidad += l.cantidad;
      p.costoUsd += l.costoUsd;
      p.ventaUsd += l.ventaUsd;
      p.gananciaUsd += l.gananciaUsd;
    }

    const topProds = Array.from(mapaProds.values())
      .sort((a, b) => {
        if (metricaActiva === "unidades") return b.cantidad - a.cantidad;
        if (metricaActiva === "inversion") return b.costoUsd - a.costoUsd;
        if (metricaActiva === "ganancia") return b.gananciaUsd - a.gananciaUsd;
        return b.ventaUsd - a.ventaUsd;
      })
      .slice(0, 12);

    root.querySelector("#badgeTopProductos").textContent = String(mapaProds.size);
    root.querySelector("#listaTopProductos").innerHTML = topProds.length
      ? topProds.map((p, idx) => `
        <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="w-5 h-5 rounded-full bg-slate-900 text-white text-[10px] font-extrabold inline-flex items-center justify-center shrink-0">${idx + 1}</span>
              <span class="font-mono-ve font-extrabold text-slate-950">${escaparHtml(p.codigo)}</span>
              ${!usaDobleInventario && p.categoria && p.categoria !== "SIN CATEGORÍA" ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">${escaparHtml(p.categoria)}</span>` : ""}
              ${!usaDobleInventario && p.marca && p.marca !== "GENÉRICO" ? `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-white border border-slate-200 text-slate-700">${escaparHtml(p.marca)}</span>` : ""}
              ${p.talla ? `<span class="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-violet-100 text-violet-900">${escaparHtml(p.talla)}</span>` : ""}
              ${p.colorProducto ? `<span class="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-pink-100 text-pink-900">${escaparHtml(p.colorProducto)}</span>` : ""}
              ${usaDobleInventario ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-50 border border-sky-200 text-sky-900">${escaparHtml(p.proveedor)}</span>` : ""}
              ${usaDobleInventario && p.undAlm > 0 ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">${lblAlm}: ${p.undAlm}</span>` : ""}
              ${usaDobleInventario && p.undPla > 0 ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-100 text-sky-800">${lblPla}: ${p.undPla}</span>` : ""}
            </div>
            <div class="text-[11px] font-semibold text-slate-700 truncate mt-1">${escaparHtml(p.descripcion)}</div>
          </div>
          <div class="text-right font-mono-ve shrink-0">
            <div class="text-xs font-extrabold text-slate-950">${p.cantidad} und • ${formatearMilesComa(p.ventaUsd)} USDT</div>
            <div class="text-[10px] font-bold text-slate-500">
              Costo: ${formatearMilesComa(p.costoUsd)} • <span class="text-emerald-700">Gan: +${formatearMilesComa(p.gananciaUsd)} USDT</span>
            </div>
          </div>
        </div>
      `).join("")
      : `<div class="text-xs text-slate-400 py-6 text-center">Sin productos vendidos en este filtro.</div>`;
  }

  function pintarRankingCartera() {
    if (!wrapEl.isConnected) return;
    const ahora = Date.now();
    const porCliente = new Map();

    for (const n of todasNotas) {
      if (n.anulada) continue;
      const saldo = Number(n.saldoPendienteUsd ?? (n.esCredito ? n.totalUsd : 0) ?? 0);
      const fueCredito = Boolean(n.esCredito) || Number(n.diasCredito || 0) > 0 || saldo > 0.01 || (Array.isArray(n.abonos) && n.abonos.length > 0);
      if (!fueCredito) continue;

      const docId = normalizarIdVE(n.cliente?.documento || "") || "V-00000000";
      const nombre = (n.cliente?.nombre || "").trim() || "Consumidor Final";
      const plazo = Math.max(1, Number(n.diasCredito || 15));
      const inicioTs = Number(n.creadoTs || 0);

      let finReferenciaTs = ahora;
      if (saldo <= 0.01) {
        const ultimoAbonoTs = Array.isArray(n.abonos) && n.abonos.length
          ? Math.max(...n.abonos.map((a) => Number(a.ts || 0)))
          : 0;
        finReferenciaTs = Number(n.saldadaTs || ultimoAbonoTs || n.venceTs || inicioTs);
      }

      const diasTomados = diasEntre(inicioTs, finReferenciaTs);
      const diferenciaDias = Number((diasTomados - plazo).toFixed(1));

      if (!porCliente.has(docId)) {
        porCliente.set(docId, {
          documento: docId,
          nombre,
          totalCreditoUsd: 0,
          saldoPendienteUsd: 0,
          operaciones: 0,
          vecesPasado: 0,
          sumaExcesoDias: 0,
          sumaDiasTomados: 0,
          sumaPlazos: 0
        });
      }

      const c = porCliente.get(docId);
      c.totalCreditoUsd += Number(n.totalUsd || 0);
      c.saldoPendienteUsd += saldo;
      c.operaciones += 1;
      c.sumaDiasTomados += diasTomados;
      c.sumaPlazos += plazo;
      if (diferenciaDias > 0.5) {
        c.vecesPasado += 1;
        c.sumaExcesoDias += diferenciaDias;
      }
    }

    const evaluados = Array.from(porCliente.values()).map((c) => {
      const promDias = c.operaciones ? (c.sumaDiasTomados / c.operaciones).toFixed(1) : "0.0";
      const promPlazo = c.operaciones ? (c.sumaPlazos / c.operaciones).toFixed(0) : "15";
      const promExceso = c.vecesPasado ? (c.sumaExcesoDias / c.vecesPasado).toFixed(1) : "0.0";
      const scoreAtraso = c.sumaExcesoDias + (c.saldoPendienteUsd > 0.01 && c.vecesPasado > 0 ? 15 : 0);
      return { ...c, promDias, promPlazo, promExceso, scoreAtraso };
    });

    const peores = evaluados.filter((c) => c.vecesPasado > 0).sort((a, b) => b.scoreAtraso - a.scoreAtraso);
    const mejores = evaluados.filter((c) => c.vecesPasado === 0).sort((a, b) => b.totalCreditoUsd - a.totalCreditoUsd);

    root.querySelector("#badgePeores").textContent = String(peores.length);
    root.querySelector("#badgeMejores").textContent = String(mejores.length);

    root.querySelector("#listaPeoresClientes").innerHTML = peores.length
      ? peores.map((c) => `
        <div class="p-3 rounded-xl bg-rose-50/60 border border-rose-200 flex items-center justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="text-xs font-extrabold text-slate-900 truncate">${escaparHtml(c.nombre)} <span class="font-mono-ve text-[10px] text-slate-500">(${escaparHtml(c.documento)})</span></div>
            <div class="text-[11px] text-rose-800 font-semibold mt-0.5">
              Se pasó en <strong>${c.vecesPasado}</strong> de ${c.operaciones} crédito(s) • Prom. exceso: <strong>+${c.promExceso}d</strong> (tarda ~${c.promDias}d vs plazo ${c.promPlazo}d)
            </div>
          </div>
          <div class="text-right shrink-0">
            <div class="font-mono-ve text-xs font-extrabold text-rose-700">$${formatearMilesComa(c.totalCreditoUsd)}</div>
            ${c.saldoPendienteUsd > 0.01 ? `<div class="font-mono-ve text-[10px] font-bold text-rose-900">Debe: $${formatearMilesComa(c.saldoPendienteUsd)}</div>` : `<div class="text-[10px] font-bold text-slate-500">Al día hoy</div>`}
          </div>
        </div>
      `).join("")
      : `<div class="text-xs text-slate-400 py-6 text-center">Ningún cliente se ha pasado de sus días de crédito.</div>`;

    root.querySelector("#listaMejoresClientes").innerHTML = mejores.length
      ? mejores.map((c) => `
        <div class="p-3 rounded-xl bg-emerald-50/60 border border-emerald-200 flex items-center justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="text-xs font-extrabold text-slate-900 truncate">${escaparHtml(c.nombre)} <span class="font-mono-ve text-[10px] text-slate-500">(${escaparHtml(c.documento)})</span></div>
            <div class="text-[11px] text-emerald-800 font-semibold mt-0.5">
              <strong>100% puntual</strong> en ${c.operaciones} crédito(s) • Prom. pago: <strong>${c.promDias}d</strong> (plazo ${c.promPlazo}d)
            </div>
          </div>
          <div class="text-right shrink-0">
            <div class="font-mono-ve text-xs font-extrabold text-emerald-800">$${formatearMilesComa(c.totalCreditoUsd)}</div>
            ${c.saldoPendienteUsd > 0.01 ? `<div class="font-mono-ve text-[10px] font-bold text-amber-800">Pendiente: $${formatearMilesComa(c.saldoPendienteUsd)}</div>` : `<div class="text-[10px] font-bold text-emerald-700">Pagado</div>`}
          </div>
        </div>
      `).join("")
      : `<div class="text-xs text-slate-400 py-6 text-center">Aún no hay clientes con historial puntual a crédito.</div>`;
  }

  async function refrescarTodo() {
    if (!wrapEl.isConnected) return;
    renderInversionNetaTotal();
    renderSubFiltros();
    await pintarGraficaYRanking();
    pintarRankingCartera();
  }

  function actualizarBotonesPresetUI() {
    root.querySelectorAll(".btn-preset").forEach((b) => {
      const act = b.dataset.preset === presetActivo;
      b.className = act
        ? "btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer";
    });
    btnLimpiarFechas.classList.toggle("hidden", presetActivo !== "custom");
  }

  root.querySelector("#filtroPresetBtns").addEventListener("click", async (e) => {
    const btn = e.target.closest(".btn-preset");
    if (!btn) return;
    presetActivo = btn.dataset.preset;
    fechaDesdeIso = "";
    fechaHastaIso = "";
    inpDesde.value = "";
    inpHasta.value = "";
    actualizarBotonesPresetUI();

    if (presetActivo === "todo" && !archivoCompletoCargado) {
      await cargarDatos(true);
    } else {
      await pintarGraficaYRanking();
    }
  });

  async function manejarCambioFechaManual() {
    fechaDesdeIso = inpDesde.value;
    fechaHastaIso = inpHasta.value;
    if (!fechaDesdeIso && !fechaHastaIso) {
      presetActivo = "mes";
      actualizarBotonesPresetUI();
      await pintarGraficaYRanking();
      return;
    }

    presetActivo = "custom";
    actualizarBotonesPresetUI();

    const desdeTs = parseFechaLocalInicioTs(fechaDesdeIso);
    const limiteLive = Number(state.limiteVentanaLiveTs || (Date.now() - DIAS_120_MS));
    if (!archivoCompletoCargado && (!desdeTs || desdeTs < limiteLive)) {
      await cargarDatos(true);
    } else {
      await pintarGraficaYRanking();
    }
  }

  inpDesde.addEventListener("change", manejarCambioFechaManual);
  inpHasta.addEventListener("change", manejarCambioFechaManual);

  btnLimpiarFechas.addEventListener("click", async () => {
    fechaDesdeIso = "";
    fechaHastaIso = "";
    inpDesde.value = "";
    inpHasta.value = "";
    presetActivo = "mes";
    actualizarBotonesPresetUI();
    await pintarGraficaYRanking();
  });

  root.querySelector("#grupoModoComp").addEventListener("click", async (e) => {
    const btn = e.target.closest(".btn-comp");
    if (!btn) return;
    modoComparacion = btn.dataset.comp;
    root.querySelectorAll(".btn-comp").forEach((b) => {
      const act = b.dataset.comp === modoComparacion;
      b.className = act
        ? "btn-comp py-2 px-3 rounded-xl border-2 text-xs font-extrabold cursor-pointer transition bg-slate-950 text-white border-slate-950"
        : "btn-comp py-2 px-3 rounded-xl border text-xs font-extrabold cursor-pointer transition bg-white text-slate-700 border-slate-300 hover:border-slate-500";
    });
    renderSubFiltros();
    await pintarGraficaYRanking();
  });

  root.querySelector("#chipsSubFiltro").addEventListener("click", async (e) => {
    const btnSubProv = e.target.closest("[data-sub-prov]");
    if (btnSubProv) {
      provFiltroEnOrigen = decodeURIComponent(btnSubProv.dataset.subProv || "");
      renderSubFiltros();
      await pintarGraficaYRanking();
      return;
    }

    const btnToggleProv = e.target.closest("[data-toggle-prov]");
    if (btnToggleProv) {
      const val = decodeURIComponent(btnToggleProv.dataset.toggleProv || "");
      if (val === "__TODOS__") proveedoresSeleccionados.clear();
      else if (proveedoresSeleccionados.has(val)) proveedoresSeleccionados.delete(val);
      else proveedoresSeleccionados.add(val);
      renderSubFiltros();
      await pintarGraficaYRanking();
      return;
    }

    const btnOri = e.target.closest("[data-ori-prov]");
    if (btnOri) {
      origenFiltroEnProv = btnOri.dataset.oriProv || "todos";
      renderSubFiltros();
      await pintarGraficaYRanking();
      return;
    }

    const btnEvolCat = e.target.closest("[data-evol-cat]");
    if (btnEvolCat) {
      catFiltroEnEvol = decodeURIComponent(btnEvolCat.dataset.evolCat || "");
      renderSubFiltros();
      await pintarGraficaYRanking();
      return;
    }

    const btnToggleCat = e.target.closest("[data-toggle-cat]");
    if (btnToggleCat) {
      const val = decodeURIComponent(btnToggleCat.dataset.toggleCat || "");
      if (val === "__TODAS__") categoriasSeleccionadas.clear();
      else if (categoriasSeleccionadas.has(val)) categoriasSeleccionadas.delete(val);
      else categoriasSeleccionadas.add(val);
      renderSubFiltros();
      await pintarGraficaYRanking();
      return;
    }

    const btnToggleMarca = e.target.closest("[data-toggle-marca]");
    if (btnToggleMarca) {
      const val = decodeURIComponent(btnToggleMarca.dataset.toggleMarca || "");
      if (val === "__TODAS__") marcasSeleccionadas.clear();
      else if (marcasSeleccionadas.has(val)) marcasSeleccionadas.delete(val);
      else marcasSeleccionadas.add(val);
      renderSubFiltros();
      await pintarGraficaYRanking();
      return;
    }

    const btnCatMarcas = e.target.closest("[data-cat-marcas]");
    if (btnCatMarcas) {
      catFiltroEnMarcas = decodeURIComponent(btnCatMarcas.dataset.catMarcas || "");
      renderSubFiltros();
      await pintarGraficaYRanking();
    }
  });

  root.querySelector("#grupoMetrica").addEventListener("click", async (e) => {
    const btn = e.target.closest(".btn-met");
    if (!btn) return;
    metricaActiva = btn.dataset.met;
    root.querySelectorAll(".btn-met").forEach((b) => {
      const act = b.dataset.met === metricaActiva;
      b.className = act
        ? "btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-emerald-700 text-white border-emerald-700"
        : "btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300";
    });
    await pintarGraficaYRanking();
  });

  root.querySelector("#grupoTipoChart").addEventListener("click", async (e) => {
    const btn = e.target.closest(".btn-tipo");
    if (!btn) return;
    tipoChart = btn.dataset.tipo;
    root.querySelectorAll(".btn-tipo").forEach((b) => {
      const act = b.dataset.tipo === tipoChart;
      b.className = act
        ? "btn-tipo py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-slate-950 text-white border-slate-950"
        : "btn-tipo py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300";
    });
    await pintarGraficaYRanking();
  });

  const onTasaChanged = async () => {
    if (!wrapEl.isConnected) return;
    await pintarGraficaYRanking();
  };
  window.addEventListener("ve-tasa-changed", onTasaChanged);

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["notasEntrega", "gastosCaja", "catalogo", "proveedores", "clientes", "empresa"], async () => {
        if (!wrapEl.isConnected) return;
        indexarCatalogoMeta(state.live?.catalogo || [], state.live?.proveedores || []);
        todosClientes = state.live?.clientes || todosClientes;

        const liveNotas = state.live?.notasEntrega || [];
        const liveGastos = state.live?.gastosCaja || [];

        if (archivoCompletoCargado) {
          const mapaN = new Map(todasNotas.map((n) => [n.id, n]));
          for (const n of liveNotas) mapaN.set(n.id, n);
          todasNotas = Array.from(mapaN.values());

          const mapaG = new Map(todosGastos.map((g) => [g.id, g]));
          for (const g of liveGastos) mapaG.set(g.id, g);
          todosGastos = Array.from(mapaG.values());
        } else {
          todasNotas = [...liveNotas];
          todosGastos = [...liveGastos];
        }

        await refrescarTodo();
      })
    : null;

  async function cargarDatos(cargarTodo = false) {
    const hace120Dias = Date.now() - DIAS_120_MS;

    const [listaCat, listaProv, listaCli] = await Promise.all([
      typeof state.obtenerCatalogo === "function"
        ? state.obtenerCatalogo()
        : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerProveedores === "function"
        ? state.obtenerProveedores()
        : getDocs(refs.proveedores()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerClientes === "function"
        ? state.obtenerClientes()
        : getDocs(refs.clientes()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
    ]);

    indexarCatalogoMeta(listaCat, listaProv);
    todosClientes = Array.isArray(listaCli) ? listaCli : [];

    if (cargarTodo && typeof state.buscarHistoricoNube === "function") {
      const [listaNotas, listaGastos] = await Promise.all([
        state.buscarHistoricoNube("notasEntrega", { desdeTs: 0, hastaTs: 0, forzar: false }),
        state.buscarHistoricoNube("gastosCaja", { desdeTs: 0, hastaTs: 0, forzar: false })
      ]);
      todasNotas = listaNotas;
      todosGastos = listaGastos;
      archivoCompletoCargado = true;
    } else if (!cargarTodo && typeof state.obtenerNotas === "function" && typeof state.obtenerGastos === "function") {
      const [listaNotas, listaGastos] = await Promise.all([
        state.obtenerNotas({ forzar: false }),
        state.obtenerGastos({ forzar: false })
      ]);
      todasNotas = listaNotas;
      todosGastos = listaGastos;
    } else if (cargarTodo) {
      const [snapNotas, snapGastos] = await Promise.all([
        getDocs(refs.notasEntrega()),
        getDocs(refs.gastosCaja())
      ]);
      todasNotas = snapNotas.docs.map((d) => ({ id: d.id, ...d.data() }));
      todosGastos = snapGastos.docs.map((d) => ({ id: d.id, ...d.data() }));
      archivoCompletoCargado = true;
    } else {
      const [snapRecientes, snapDeudas, snapGastosRec] = await Promise.all([
        getDocs(query(refs.notasEntrega(), where("creadoTs", ">=", hace120Dias))),
        getDocs(query(refs.notasEntrega(), where("saldoPendienteUsd", ">", 0))),
        getDocs(query(refs.gastosCaja(), where("creadoTs", ">=", hace120Dias)))
      ]);
      const mapaNotas = new Map();
      for (const s of [snapRecientes, snapDeudas]) {
        s.forEach((d) => mapaNotas.set(d.id, { id: d.id, ...d.data() }));
      }
      todasNotas = Array.from(mapaNotas.values());
      todosGastos = snapGastosRec.docs.map((d) => ({ id: d.id, ...d.data() }));
    }

    await refrescarTodo();
  }

  await cargarDatos(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
    if (chartInstance) {
      try { chartInstance.destroy(); } catch {}
      chartInstance = null;
    }
  };
}
