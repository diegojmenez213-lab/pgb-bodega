// venezuela/modules/archivo.js
import {
  db,
  getTenantRefs,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  runTransaction,
  onSnapshot,
  normalizarIdVE,
  serverTimestamp,
  obtenerFechaLocalIso,
  procesarArchivoComprobante
} from "../core/db.js";
import { abrirDocumentoPDF } from "./documentos-pdf.js";
import {
  obtenerColAuditoria,
  obtenerEstiloColorFirmante,
  obtenerFirmantesActivos,
  solicitarAutorizacionPin,
  registrarEventoAuditoria
} from "../core/pin-audit.js";

const EXPIRACION_COT_MS = 3 * 24 * 60 * 60 * 1000; // 3 días exactos

const METODOS_PAGO = [
  "Efectivo USD",
  "Efectivo EUR",
  "Pago Móvil Bs.",
  "Transferencia Bs.",
  "Zelle",
  "Binance USDT",
  "Punto de Venta Bs.",
  "Efectivo Bs."
];

const AGENCIAS_ENVIO = [
  "MRW",
  "Zoom",
  "Tealca",
  "Delivery Local"
];

const CATEGORIAS_AUDITORIA = [
  { id: "todas", label: "Todos" },
  { id: "precios", label: "🏷️ Precios" },
  { id: "inventario", label: "📦 Inventario" },
  { id: "ventas", label: "🧾 Ventas / Anulaciones" },
  { id: "caja", label: "🔒 Caja / USDT" },
  { id: "clientes", label: "👤 Clientes" },
  { id: "seguridad", label: "🔐 Seguridad" }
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

function esMetodoBs(metodo = "") {
  return String(metodo || "").toLowerCase().includes("bs");
}

function esMetodoEur(metodo = "") {
  return String(metodo || "").toLowerCase().includes("eur");
}

function esMetodoDirectoUsdt(metodo = "") {
  const m = String(metodo || "").toLowerCase();
  return m.includes("binance") || m.includes("usdt");
}

function obtenerTasasActivasArchivo(state) {
  const t = state.tasas || {};
  const bcv = state.modoTasaBCV === "manana" && t.bcvManana ? t.bcvManana : t.bcvHoy;
  return {
    bcv: Number(bcv || 0),
    usdt: Number(t.usdt || 0),
    eur: Number(t.eur || 0)
  };
}

function calcularUsdtAlCobroPago({ metodo = "", montoUsd = 0, montoBs = 0, tasaUsdt = 0 }) {
  const mUsd = Number(montoUsd || 0);
  const mBs = Number(montoBs || 0);
  const tU = Number(tasaUsdt || 0);
  if (esMetodoDirectoUsdt(metodo)) return redondear2(mUsd);
  if ((esMetodoBs(metodo) || esMetodoEur(metodo)) && mBs > 0 && tU > 0) {
    return redondear2(mBs / tU);
  }
  return redondear2(mUsd);
}

function normalizarTextoComparacion(str = "") {
  return String(str || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function coincideBusqueda(texto = "", terminos = []) {
  if (!terminos.length) return true;
  const norm = normalizarTextoComparacion(texto);
  return terminos.every((t) => norm.includes(t));
}

function construirClaveVariantePrecio(item = {}) {
  const cod = String(item.codigo || item.prodId || item.id || "").trim().toUpperCase();
  const talla = String(item.talla || "").trim().toUpperCase();
  const color = String(item.colorProducto || "").trim().toUpperCase();
  return [cod, talla, color].filter(Boolean).join("__");
}

function extraerBaseUsdtDesdePrecioYCanal(precio, canal = "USDT") {
  const p = Number(precio || 0);
  if (p <= 0) return 0;
  if (canal === "BCV") return Math.max(0, redondear2(p - 10));
  if (canal === "EUR") return Math.max(0, redondear2(p - 5));
  return redondear2(p);
}

function convertirEntreModosTasa(monto, modoOrigen, modoDestino, tasas = {}) {
  const val = Math.max(0, Number(monto || 0));
  if (val <= 0 || modoOrigen === modoDestino) return redondear2(val);
  const bcv = Number(tasas.bcv || 0);
  const usdt = Number(tasas.usdt || 0);
  const eur = Number(tasas.eur || 0);
  const tasaDe = (m) => {
    if (m === "USDT") return usdt > 0 ? usdt : bcv;
    if (m === "EUR") return eur > 0 ? eur : bcv;
    return bcv > 0 ? bcv : usdt;
  };
  const tOrig = tasaDe(modoOrigen);
  const tDest = tasaDe(modoDestino);
  if (tOrig > 0 && tDest > 0) return redondear2((val * tOrig) / tDest);
  return redondear2(val);
}

function esCotizacionVencida(cot, ahora = Date.now()) {
  const creado = Number(cot?.creadoTs || 0);
  const expira = Number(cot?.expiraTs || (creado > 0 ? creado + EXPIRACION_COT_MS : 0));
  return expira > 0 && ahora > expira;
}

function textoVigenciaCotizacion(cot, ahora = Date.now()) {
  const creado = Number(cot?.creadoTs || 0);
  const expira = Number(cot?.expiraTs || (creado > 0 ? creado + EXPIRACION_COT_MS : 0));
  if (!expira) return "Vigente 3 días";
  const restMs = Math.max(0, expira - ahora);
  const horas = Math.ceil(restMs / 3600000);
  if (horas <= 0) return "Vencida";
  if (horas < 24) return `Vence en ${horas}h`;
  const dias = Math.floor(horas / 24);
  const hRem = horas % 24;
  return hRem > 0 ? `Vence en ${dias}d ${hRem}h` : `Vence en ${dias}d`;
}

function labelMonedaDeuda(mon = "USDT") {
  if (mon === "USD_BCV") return "USD BCV";
  if (mon === "EUR_BCV") return "EUR BCV";
  return "USDT";
}

function simboloMonedaDeuda(mon = "USDT") {
  return mon === "EUR_BCV" ? "€" : "$";
}

function simboloCanalNota(n) {
  if (n?.tarifaVentaModo === "BS") return "Bs. ";
  return n?.tarifaVentaModo === "EUR" ? "€" : "$";
}

function parseFechaLocalInicioTs(isoStr) {
  if (!isoStr || !/^\d{4}-\d{2}-\d{2}$/.test(isoStr)) return 0;
  return new Date(`${isoStr}T00:00:00-04:00`).getTime();
}

function parseFechaLocalFinTs(isoStr) {
  if (!isoStr || !/^\d{4}-\d{2}-\d{2}$/.test(isoStr)) return 0;
  return new Date(`${isoStr}T23:59:59.999-04:00`).getTime();
}

function parsearNumeroConComa(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  let s = String(raw ?? "").trim().replace(/\s+/g, "");
  if (!s) return 0;
  if (s.includes(",")) {
    const partes = s.split(",");
    const entera = partes[0].replace(/[^0-9-]/g, "");
    const dec = (partes[1] || "").replace(/[^0-9]/g, "");
    const n = parseFloat(`${entera || "0"}.${dec}`);
    return Number.isFinite(n) ? n : 0;
  }
  const entera = s.replace(/[^0-9-]/g, "");
  const n = parseFloat(entera || "0");
  return Number.isFinite(n) ? n : 0;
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

function formatearTextoEnInputConComa(inputEl) {
  const raw = String(inputEl.value || "").replace(/[^0-9,]/g, "");
  const primeraComa = raw.indexOf(",");
  if (primeraComa >= 0) {
    const parteEntera = raw.slice(0, primeraComa);
    const parteDecimal = raw.slice(primeraComa + 1).replace(/,/g, "").slice(0, 2);
    const enteraNum = parseInt(parteEntera || "0", 10) || 0;
    const enteraFmt = String(enteraNum).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
    const texto = `${enteraFmt},${parteDecimal}`;
    inputEl.value = texto;
    const num = parsearNumeroConComa(texto);
    return { valor: num, tieneComa: true, texto };
  }

  const enteraNum = parseInt(raw || "0", 10) || 0;
  const texto = raw ? String(enteraNum).replace(/\B(?=(\d{3})+(?!\d))/g, ".") : "";
  inputEl.value = texto;
  return { valor: enteraNum, tieneComa: false, texto };
}

function fijarCursorAlFinal(inputEl) {
  requestAnimationFrame(() => {
    try {
      const len = inputEl.value.length;
      inputEl.setSelectionRange(len, len);
    } catch {}
  });
}

function formatearFechaHora(ts, fechaIso = "") {
  if (!ts) return fechaIso || "---";
  try {
    return new Intl.DateTimeFormat("es-VE", {
      timeZone: "America/Caracas",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true
    }).format(new Date(Number(ts)));
  } catch {
    return fechaIso || "---";
  }
}

function formatearTituloDia(fechaIso = "") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaIso)) return fechaIso || "Sin fecha";
  try {
    const dt = new Date(`${fechaIso}T12:00:00-04:00`);
    const texto = new Intl.DateTimeFormat("es-VE", {
      timeZone: "America/Caracas",
      weekday: "long",
      day: "2-digit",
      month: "long",
      year: "numeric"
    }).format(dt);
    return texto.charAt(0).toUpperCase() + texto.slice(1);
  } catch {
    return fechaIso;
  }
}

function formatearCortaFecha(fechaIso = "") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaIso)) return "---";
  const [y, m, d] = fechaIso.split("-");
  return `${d}/${m}/${y}`;
}

function desplazarFechaIso(baseIso, deltaDias) {
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(baseIso) ? baseIso : obtenerFechaLocalIso();
  const dt = new Date(`${iso}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + Number(deltaDias || 0));
  return dt.toISOString().slice(0, 10);
}

function rangoMesCompleto(ym = "") {
  if (!/^\d{4}-\d{2}$/.test(ym)) return null;
  const [y, m] = ym.split("-").map(Number);
  const ultimoDia = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const desde = `${y}-${String(m).padStart(2, "0")}-01`;
  const hasta = `${y}-${String(m).padStart(2, "0")}-${String(ultimoDia).padStart(2, "0")}`;
  return { desde, hasta };
}

function tieneAbonosRegistrados(n) {
  return (Array.isArray(n?.abonos) && n.abonos.length > 0) || Number(n?.totalAbonadoUsd || 0) > 0.01;
}

function calcularYaDevueltosPorIndice(nota) {
  const mapa = new Map();
  for (const reg of nota?.cambiosDevoluciones || []) {
    const idx = Number(reg?.itemIndex);
    const cant = Math.max(0, Number(reg?.cantidad || 0));
    if (Number.isInteger(idx) && idx >= 0 && cant > 0) {
      mapa.set(idx, (mapa.get(idx) || 0) + cant);
    }
  }
  return mapa;
}

function badgeCategoriaAuditoria(cat = "") {
  const c = String(cat || "").toLowerCase();
  if (c === "precios") return `<span class="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-950">PRECIOS</span>`;
  if (c === "inventario") return `<span class="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-violet-100 text-violet-950">INVENTARIO</span>`;
  if (c === "ventas") return `<span class="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-900">VENTAS</span>`;
  if (c === "caja") return `<span class="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-950">CAJA / USDT</span>`;
  if (c === "clientes") return `<span class="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-sky-100 text-sky-900">CLIENTES</span>`;
  if (c === "seguridad") return `<span class="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-slate-200 text-slate-900">SEGURIDAD</span>`;
  return `<span class="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">${escaparHtml((cat || "GENERAL").toUpperCase())}</span>`;
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const colAuditoria = obtenerColAuditoria(refs);
  const usaDobleInventario = state.empresa?.modulos?.dobleInventario !== false;
  const esModoCalzado = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );
  const esEnviosActivos = Boolean(
    state.empresa?.enviosNacionales || state.empresa?.modulos?.enviosNacionales
  );
  const esCapturesActivos = Boolean(
    state.empresa?.capturesPagos || state.empresa?.modulos?.capturesPagos || esModoCalzado
  );
  const puedeAnularNotas = state.permisos?.puedeAnularNotas !== false;
  const fDetal = Number(state.empresa?.precios?.factorDetal) || 2.5;
  const fMayor = Number(state.empresa?.precios?.factorMayor) || 2.0;

  const lblAlm = usaDobleInventario ? (esModoCalzado ? "Tienda" : "Almacén") : "Inventario";
  const lblPla = esModoCalzado ? "Depósito" : "Planta";

  root.innerHTML = `
    <div class="space-y-4 max-w-6xl mx-auto pb-8">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Archivo Histórico y Bitácora</h1>
          <p class="text-xs text-slate-500">Ventas, cotizaciones vigentes (3 días), cierres con compras USDT, gastos y auditoría firmada por PIN.</p>
        </div>
        <button id="btnRecargarArchivo" type="button" class="px-3 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
          ↻ Sincronizar
        </button>
      </div>

      <div class="grid grid-cols-2 sm:grid-cols-5 gap-1.5 bg-slate-200/70 p-1 rounded-2xl">
        <button type="button" data-tab="ventas" class="btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer">
          🧾 Ventas
        </button>
        <button type="button" data-tab="cotizaciones" class="btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold text-slate-700 cursor-pointer flex items-center justify-center gap-1.5">
          <span>📄 Cotizaciones</span>
          <span id="badgeCountCotsArchivo" class="hidden px-1.5 py-0.5 rounded-full bg-amber-500 text-white text-[10px] font-extrabold">0</span>
        </button>
        <button type="button" data-tab="cierres" class="btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold text-slate-700 cursor-pointer">
          🔒 Cierres
        </button>
        <button type="button" data-tab="gastos" class="btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold text-slate-700 cursor-pointer">
          💸 Gastos
        </button>
        <button type="button" data-tab="bitacora" class="btn-tab-archivo col-span-2 sm:col-span-1 py-2.5 px-2 rounded-xl text-xs font-extrabold text-slate-700 cursor-pointer flex items-center justify-center gap-1.5">
          <span>🛡️ Bitácora</span>
          <span id="badgeCountAudHoy" class="hidden px-1.5 py-0.5 rounded-full bg-slate-900 text-white text-[10px] font-mono-ve font-extrabold">0</span>
        </button>
      </div>

      <div class="ve-card p-3 bg-white space-y-2.5">
        <div class="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
          <div class="sm:col-span-4 flex items-center gap-1.5">
            <input id="busqArchivo" type="text" autocomplete="off" placeholder="Buscar folio, cliente, producto, firmante, ref., guía..." class="flex-1 min-w-0 bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />
            <button type="button" id="btnLimpiarBusqArchivo" class="hidden px-2 py-2 rounded-xl text-[11px] font-extrabold text-rose-600 hover:bg-rose-50 cursor-pointer shrink-0">✕</button>
          </div>

          <div id="wrapRangoDesde" class="sm:col-span-3 relative">
            <button type="button" id="btnToggleDesde" class="w-full bg-slate-50 hover:bg-slate-100 border border-slate-300 rounded-xl px-3 py-2 text-xs font-extrabold text-slate-900 flex items-center justify-between gap-1.5 cursor-pointer">
              <span class="truncate">Desde: <span id="lblRangoDesde" class="font-mono-ve">---</span></span>
              <span class="text-[10px] text-slate-500 shrink-0">▾</span>
            </button>
            <div id="popoverRangoDesde" class="hidden absolute left-0 right-0 mt-1.5 p-3 rounded-2xl bg-white border border-slate-200 shadow-2xl z-40 space-y-2 min-w-[240px]"></div>
          </div>

          <div id="wrapRangoHasta" class="sm:col-span-3 relative">
            <button type="button" id="btnToggleHasta" class="w-full bg-slate-50 hover:bg-slate-100 border border-slate-300 rounded-xl px-3 py-2 text-xs font-extrabold text-slate-900 flex items-center justify-between gap-1.5 cursor-pointer">
              <span class="truncate">Hasta: <span id="lblRangoHasta" class="font-mono-ve">Hoy</span></span>
              <span class="text-[10px] text-slate-500 shrink-0">▾</span>
            </button>
            <div id="popoverRangoHasta" class="hidden absolute left-0 right-0 mt-1.5 p-3 rounded-2xl bg-white border border-slate-200 shadow-2xl z-40 space-y-2 min-w-[240px]"></div>
          </div>

          <button id="btnTodoRangoArchivo" type="button" class="sm:col-span-2 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer">
            ☁️ Todo historial
          </button>
        </div>

        <div id="barraRangosFechaArchivo" class="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-100">
          <span class="text-[10px] font-extrabold uppercase text-slate-400 mr-1">Rango:</span>
          <button type="button" data-rango="hoy" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer">
            Hoy
          </button>
          <button type="button" data-rango="ayer" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">
            Ayer
          </button>
          <button type="button" data-rango="7d" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">
            Últimos 7 días
          </button>
          <button type="button" data-rango="mes_actual" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">
            Este mes
          </button>
          <button type="button" data-rango="mes_anterior" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">
            Mes pasado
          </button>
          <button type="button" data-rango="todo" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">
            ☁️ Todo (+4m nube)
          </button>
          <span id="badgeEstadoNubeArchivo" class="hidden ml-auto text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-100 text-sky-900">☁️ Historial completo cargado</span>
        </div>

        <div id="barraFiltrosRapidos" class="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-100">
          <button type="button" data-frapido="todas" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer">
            Todo el rango
          </button>
          <button type="button" data-frapido="solo_abonos" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer">
            💳 Solo Abonos
          </button>
          <button type="button" data-frapido="anuladas" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-rose-300 text-rose-800 cursor-pointer">
            🚫 Anuladas
          </button>
          ${esCapturesActivos ? `
            <button type="button" data-frapido="sin_capture" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-amber-300 text-amber-900 cursor-pointer">
              🟡 Sin comprobante
            </button>
            <button type="button" data-frapido="con_capture" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-emerald-300 text-emerald-900 cursor-pointer">
              🟢 Con comprobante
            </button>
          ` : ""}
          ${esEnviosActivos ? `
            <button type="button" data-frapido="con_envio" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">
              🚚 Con Envío
            </button>
            <button type="button" data-frapido="sin_guia" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-indigo-300 text-indigo-900 cursor-pointer">
              ⏳ Pendientes de Guía
            </button>
          ` : ""}
        </div>

        <!-- Filtros exclusivos de la pestaña Bitácora -->
        <div id="barraFiltrosBitacora" class="hidden space-y-2 pt-1.5 border-t border-slate-100">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-[10px] font-extrabold uppercase text-slate-400 mr-0.5">Persona:</span>
            <div id="chipsAudPersonas" class="flex flex-wrap items-center gap-1.5"></div>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-[10px] font-extrabold uppercase text-slate-400 mr-0.5">Tipo:</span>
            <div id="chipsAudCategorias" class="flex flex-wrap items-center gap-1.5">
              ${CATEGORIAS_AUDITORIA.map((c) => `
                <button type="button" data-audcat="${c.id}" class="btn-aud-cat px-2.5 py-1 rounded-full text-[11px] font-extrabold ${c.id === "todas" ? "bg-slate-950 text-white" : "bg-white border border-slate-300 text-slate-700"} cursor-pointer">
                  ${c.label}
                </button>
              `).join("")}
            </div>
          </div>
        </div>
      </div>

      <div id="panelEditarNota" class="hidden ve-card border-2 border-sky-400 bg-sky-50/40 p-4 space-y-3">
        <div class="flex items-center justify-between gap-2 border-b border-sky-200 pb-2">
          <div>
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-sky-900">Edición en Jornada Activa (Protegida por PIN)</div>
            <h2 id="titEditarNota" class="text-sm font-extrabold text-slate-950">Editando Nota #---</h2>
          </div>
          <button id="btnCerrarEditarNota" type="button" class="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-xs font-extrabold cursor-pointer">
            ✕ Cancelar
          </button>
        </div>

        <div class="grid grid-cols-12 gap-2 p-2.5 rounded-xl bg-white border border-sky-200">
          <div class="col-span-7">
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Nombre / Razón Social</label>
            <input id="editCliNom" type="text" placeholder="Nombre del cliente" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-bold outline-none focus:border-slate-950" />
          </div>
          <div class="col-span-5">
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Cédula / RIF</label>
            <input id="editCliDoc" type="text" placeholder="V-12345678" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-mono-ve font-extrabold uppercase outline-none focus:border-slate-950" />
          </div>
        </div>

        <div id="listaItemsEditar" class="space-y-2 max-h-72 overflow-y-auto"></div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-sky-200 items-start">
          <div>
            <label class="text-[10px] font-extrabold text-slate-600 block mb-1">Condición</label>
            <select id="editCondicion" class="w-full bg-white border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-bold">
              <option value="contado">Contado</option>
              <option value="credito">Crédito</option>
            </select>
          </div>
          <div id="wrapEditDiasCredito" class="hidden">
            <label class="text-[10px] font-extrabold text-slate-600 block mb-1">Días Crédito</label>
            <input id="editDiasCredito" type="number" min="1" max="365" value="15" class="w-full bg-white border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-mono-ve font-bold" />
          </div>
          <div class="text-right sm:col-start-3">
            <div class="text-[10px] font-extrabold text-slate-500">NUEVO TOTAL</div>
            <div id="editTotalUsd" class="text-base font-mono-ve font-extrabold text-slate-950">$0</div>
            <div id="editNetoMeta" class="text-[10px] font-mono-ve font-bold text-slate-600"></div>
          </div>
        </div>

        <div class="space-y-1.5 pt-2 border-t border-sky-200">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-[11px] font-extrabold text-slate-700">Pagos / Abonos</span>
            <div class="flex items-center gap-2">
              <button id="btnIgualarPagoEdit" type="button" class="px-2 py-1 rounded-lg bg-white border border-sky-300 text-[10px] font-extrabold text-sky-900 cursor-pointer">
                Igualar pago al total
              </button>
              <button id="btnAddPagoEdit" type="button" class="text-[11px] font-extrabold text-sky-900 hover:underline cursor-pointer">+ Agregar pago</button>
            </div>
          </div>
          <div id="editPagosLista" class="space-y-1.5"></div>
          <div id="editEstadoPagos" class="flex justify-between text-[11px] font-bold pt-1">
            <span id="editLblRestante" class="text-slate-600">Restante por cubrir:</span>
            <span id="editValRestante" class="font-mono-ve text-emerald-700">$0</span>
          </div>

          <div id="editPanelExcedente" class="hidden p-2.5 rounded-xl bg-amber-50 border border-amber-300 space-y-2">
            <div class="flex items-center justify-between text-[11px]">
              <span class="font-extrabold text-amber-950">Excedente en pagos:</span>
              <span id="editExcedenteUsd" class="font-mono-ve font-extrabold text-amber-900">$0</span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              <button type="button" id="btnEditExcVuelto" class="py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-sky-700 text-white cursor-pointer">
                💵 Devolver vuelto (ajustar pago)
              </button>
              <button type="button" id="btnEditExcFavor" class="py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer">
                💾 Dejar Saldo a Favor
              </button>
            </div>
          </div>
        </div>

        <div class="flex justify-end gap-2 pt-2">
          <button id="btnGuardarEdicionNota" type="button" class="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">
            🔐 Guardar Cambios en la Nota
          </button>
        </div>
      </div>

      <div id="contenidoArchivo" class="space-y-3">
        <div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">Cargando archivo histórico...</div>
      </div>
    </div>

    <!-- Modal Cambio de Producto / Variante o Devolución en Notas Cerradas -->
    <div id="modalCambioDevolucion" class="hidden fixed inset-0 z-[76] bg-slate-950/60 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-2 sm:p-4">
      <div class="bg-white w-full max-w-xl max-h-[92vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-violet-700">Postventa Segura • Sin Alterar Cierres Anteriores</div>
            <h3 id="titModalCambioDev" class="text-sm font-extrabold text-slate-950 truncate">Cambio / Devolución</h3>
          </div>
          <button type="button" id="btnCerrarModalCambioDev" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>

        <div class="p-4 space-y-3 overflow-y-auto flex-1 text-xs">
          <div class="grid grid-cols-2 gap-1.5 bg-slate-100 p-1 rounded-xl">
            <button type="button" id="btnModoCambioProd" class="py-2 rounded-lg text-xs font-extrabold bg-slate-950 text-white cursor-pointer">
              ⇄ Cambio de Producto / Variante
            </button>
            <button type="button" id="btnModoDevolucionProd" class="py-2 rounded-lg text-xs font-extrabold text-slate-700 cursor-pointer">
              ↩ Devolución
            </button>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-12 gap-2">
            <div class="sm:col-span-9">
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">1. Producto de la nota que devuelve el cliente</label>
              <select id="selItemDevolver" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold"></select>
            </div>
            <div class="sm:col-span-3">
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Cantidad</label>
              <input id="inpCantDevolver" type="number" min="1" value="1" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-mono-ve font-extrabold text-center" />
            </div>
          </div>

          <div id="bloqueProdReemplazo" class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <label class="text-[10px] font-extrabold uppercase text-slate-600">2. Nuevo producto / variante que se lleva el cliente</label>
              <span id="lblStockReemplazoHint" class="text-[10px] font-bold text-slate-400">Solo con stock &gt; 0</span>
            </div>
            <input id="busqProdReemplazo" type="text" placeholder="Buscar por código, descripción, marca, medida o color..." class="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />
            <div id="listaProdReemplazo" class="space-y-1 max-h-40 overflow-y-auto"></div>
            <div id="prodReemplazoSeleccionado" class="hidden p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 flex flex-wrap items-center justify-between gap-2">
              <div id="txtProdReemplazoSel" class="min-w-0 flex-1 font-bold text-emerald-950"></div>
              <div class="flex items-center gap-1.5 shrink-0">
                <label class="text-[10px] font-extrabold text-emerald-900">Precio/u:</label>
                <input id="inpPrecioReemplazo" type="text" inputmode="decimal" class="w-20 bg-white border border-emerald-400 rounded-lg px-2 py-1 text-xs font-mono-ve font-extrabold text-right" />
              </div>
            </div>
          </div>

          <div id="resumenDiferenciaCambio" class="p-3 rounded-xl bg-slate-950 text-white space-y-1"></div>

          <div id="bloqueCobroDiferencia" class="hidden p-3 rounded-xl bg-emerald-50 border border-emerald-300 space-y-2">
            <div class="text-[11px] font-extrabold text-emerald-950">Diferencia a pagar hoy (ingresa a la jornada actual)</div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label class="text-[10px] font-extrabold uppercase text-emerald-900 block mb-1">Método de pago</label>
                <select id="selMetodoDiffCobro" class="w-full bg-white border border-emerald-300 rounded-xl px-2.5 py-1.5 text-xs font-bold">
                  ${METODOS_PAGO.map((m) => `<option value="${m}">${m}</option>`).join("")}
                </select>
              </div>
              <div>
                <label class="text-[10px] font-extrabold uppercase text-emerald-900 block mb-1">Referencia (opcional)</label>
                <input id="inpRefDiffCobro" type="text" placeholder="Ref. pago" class="w-full bg-white border border-emerald-300 rounded-xl px-2.5 py-1.5 text-xs font-mono-ve font-bold" />
              </div>
            </div>
            <div id="txtInfoDiffCobro" class="text-[11px] font-mono-ve font-bold text-emerald-900"></div>
          </div>

          <div id="bloqueReembolsoCambio" class="hidden p-3 rounded-xl bg-amber-50 border border-amber-300 space-y-2">
            <div class="text-[11px] font-extrabold text-amber-950">¿Cómo resuelves el monto a favor del cliente?</div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label class="text-[10px] font-extrabold uppercase text-amber-900 block mb-1">Destino</label>
                <select id="selDestinoReembolso" class="w-full bg-white border border-amber-300 rounded-xl px-2.5 py-1.5 text-xs font-bold">
                  <option value="saldo_favor">Acreditar a Saldo a Favor del cliente</option>
                  <option value="caja_actual">Devolver dinero desde Caja Actual</option>
                </select>
              </div>
              <div id="wrapMetodoReembolsoCaja" class="hidden">
                <label class="text-[10px] font-extrabold uppercase text-amber-900 block mb-1">Método de devolución</label>
                <select id="selMetodoReembolsoCaja" class="w-full bg-white border border-amber-300 rounded-xl px-2.5 py-1.5 text-xs font-bold">
                  ${METODOS_PAGO.map((m) => `<option value="${m}">${m}</option>`).join("")}
                </select>
              </div>
            </div>
            <div id="txtInfoReembolso" class="text-[11px] font-semibold text-amber-950"></div>
          </div>

          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Motivo / Nota interna</label>
            <input id="inpMotivoCambioDev" type="text" placeholder="Ej: Cambio de variante o devolución por defecto" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-semibold" />
          </div>

          <div class="flex justify-end gap-2 pt-2 border-t border-slate-200">
            <button type="button" id="btnCancelarCambioDev" class="px-3.5 py-2 rounded-xl bg-white border border-slate-300 text-slate-700 font-bold cursor-pointer">
              Cancelar
            </button>
            <button type="button" id="btnConfirmarCambioDev" class="px-4 py-2 rounded-xl bg-violet-700 hover:bg-violet-800 text-white font-extrabold cursor-pointer">
              🔐 Confirmar Operación
            </button>
          </div>
        </div>
      </div>
    </div>

    <div id="modalDesgloseVenta" class="hidden fixed inset-0 z-[74] bg-slate-950/55 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-2 sm:p-4">
      <div class="bg-white w-full max-w-xl max-h-[90vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Vista Rápida • Desglose de Venta</div>
            <h3 id="titModalDesglose" class="text-sm font-extrabold text-slate-950 truncate">Nota #---</h3>
          </div>
          <button type="button" id="btnCerrarModalDesglose" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>
        <div id="bodyModalDesglose" class="p-4 space-y-3.5 overflow-y-auto flex-1 text-xs"></div>
      </div>
    </div>

    <div id="modalGestionEnvio" class="hidden fixed inset-0 z-[75] bg-slate-950/55 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-2 sm:p-4">
      <div class="bg-white w-full max-w-lg max-h-[90vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2.5 min-w-0">
            <div id="logoFichaEntrega" class="w-9 h-9 rounded-xl bg-slate-900 text-white font-extrabold text-xs flex items-center justify-center shrink-0 overflow-hidden">VE</div>
            <div class="min-w-0">
              <div class="text-[10px] font-extrabold uppercase tracking-wider text-indigo-700">Datos de Entrega (Registro Interno)</div>
              <h3 id="titModalEnvio" class="text-sm font-extrabold text-slate-950 truncate">Envío Nota #---</h3>
            </div>
          </div>
          <button type="button" id="btnCerrarModalEnvio" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>

        <form id="formGestionEnvio" class="p-4 space-y-3 overflow-y-auto flex-1 text-xs">
          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Tipo de Entrega</label>
              <div class="grid grid-cols-2 gap-1 bg-slate-100 p-1 rounded-xl">
                <button type="button" data-envtipo="nacional" class="btn-pick-envtipo py-1.5 rounded-lg text-[11px] font-extrabold bg-indigo-700 text-white cursor-pointer">Nacional</button>
                <button type="button" data-envtipo="delivery" class="btn-pick-envtipo py-1.5 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer">Delivery</button>
              </div>
            </div>
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Agencia / Courier</label>
              <div id="wrapModalEnvAgencia" class="relative">
                <button type="button" id="btnToggleModalEnvAgencia" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-extrabold text-slate-900 flex items-center justify-between gap-1 cursor-pointer">
                  <span id="lblModalEnvAgencia">MRW</span>
                  <span class="text-[10px] text-slate-500">▾</span>
                </button>
                <div id="menuModalEnvAgencia" class="hidden absolute left-0 right-0 mt-1 bg-white border border-slate-200 rounded-xl shadow-lg z-30 overflow-hidden divide-y divide-slate-100">
                  ${AGENCIAS_ENVIO.map((ag) => `
                    <button type="button" data-envag="${ag}" class="btn-pick-modal-envag w-full text-left px-3 py-2 text-xs font-extrabold text-slate-800 hover:bg-indigo-50 cursor-pointer">${ag}</button>
                  `).join("")}
                </div>
              </div>
            </div>
          </div>

          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Estado / Ciudad / Oficina o Zona *</label>
            <input id="envDestino" type="text" required placeholder="Ej: Valencia, Carabobo - Oficina MRW El Viñedo" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 font-bold" />
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Quien Recibe *</label>
              <input id="envDestinatario" type="text" required placeholder="Nombre completo" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 font-bold" />
            </div>
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Cédula / RIF</label>
              <input id="envCedula" type="text" placeholder="V-12345678" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 font-bold uppercase" />
            </div>
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Teléfono</label>
              <input id="envTelefono" type="text" placeholder="0414-0000000" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 font-bold" />
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Modalidad Flete</label>
              <div class="grid grid-cols-3 gap-1 bg-slate-100 p-1 rounded-xl">
                <button type="button" data-envmod="cod" class="btn-pick-envmod py-1 rounded-lg text-[10px] font-extrabold bg-slate-900 text-white cursor-pointer">COD</button>
                <button type="button" data-envmod="prepagado" class="btn-pick-envmod py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer">Prepagado</button>
                <button type="button" data-envmod="incluido" class="btn-pick-envmod py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer">Incluido</button>
              </div>
            </div>
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Estado del Despacho</label>
              <div class="grid grid-cols-3 gap-1 bg-slate-100 p-1 rounded-xl">
                <button type="button" data-envest="por_despachar" class="btn-pick-envest py-1 rounded-lg text-[10px] font-extrabold bg-amber-600 text-white cursor-pointer">Pendiente</button>
                <button type="button" data-envest="enviado" class="btn-pick-envest py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer">Enviado</button>
                <button type="button" data-envest="entregado" class="btn-pick-envest py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer">Entregado</button>
              </div>
            </div>
          </div>

          <div class="p-3 rounded-xl bg-indigo-50/70 border border-indigo-200 space-y-1.5">
            <label class="text-[10px] font-extrabold uppercase text-indigo-950 block">N° de Guía / Tracking</label>
            <input id="envGuia" type="text" placeholder="Ej: 080012345678" class="w-full bg-white border border-indigo-300 rounded-xl px-3 py-2 font-mono-ve text-sm font-extrabold uppercase tracking-wider" />
            <p class="text-[10px] text-indigo-800 font-semibold">Al guardar un número de guía, el estado pasa automáticamente a "Enviado" si estaba pendiente.</p>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200">
            <div class="flex items-center gap-1.5 flex-wrap">
              <button type="button" id="btnGenerarPdfEntrega" class="px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-extrabold cursor-pointer">
                📄 Generar PDF Entrega
              </button>
              <button type="button" id="btnCopiarDatosEnvio" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-extrabold cursor-pointer">
                📋 Copiar
              </button>
            </div>
            <div class="flex items-center gap-2">
              <button type="button" id="btnCancelarModalEnvio" class="px-3 py-2 rounded-xl bg-white border border-slate-300 text-slate-700 font-bold cursor-pointer">
                Cerrar
              </button>
              <button id="btnGuardarEnvio" type="submit" class="px-4 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white font-extrabold cursor-pointer">
                ✓ Guardar
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>

    <div id="modalCapturesNota" class="hidden fixed inset-0 z-[80] bg-slate-950/65 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-2 sm:p-4">
      <div class="bg-white w-full max-w-2xl max-h-[92vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700">Comprobantes de Pago</div>
            <h3 id="titModalCaptures" class="text-sm font-extrabold text-slate-950 truncate">Nota #---</h3>
          </div>
          <button type="button" id="btnCerrarModalCaptures" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>

        <div class="p-4 space-y-3 overflow-y-auto flex-1 text-xs">
          <div id="listaPagosCaptures" class="space-y-2"></div>

          <div id="visorArchivoCapture" class="hidden p-3 rounded-2xl bg-slate-100 border border-slate-300 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <span id="lblVisorCaptureNombre" class="text-[11px] font-extrabold text-slate-800 truncate">Comprobante</span>
              <a id="btnDescargarCapture" href="#" download="comprobante" class="px-2.5 py-1 rounded-lg bg-slate-950 text-white text-[10px] font-extrabold">
                ⬇ Descargar
              </a>
            </div>
            <div id="contVisorCaptureMedia" class="flex items-center justify-center"></div>
          </div>
        </div>
      </div>
    </div>

    <div id="modalVisorSimple" class="hidden fixed inset-0 z-[85] bg-slate-950/65 backdrop-blur-[1px] flex items-center justify-center p-3">
      <div class="bg-white w-full max-w-lg max-h-[90vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-3.5 border-b border-slate-200 flex items-center justify-between gap-2">
          <div id="titVisorSimple" class="text-xs font-extrabold text-slate-900 truncate">Comprobante</div>
          <div class="flex items-center gap-2 shrink-0">
            <a id="btnDescargarVisorSimple" href="#" download="comprobante" class="px-2.5 py-1 rounded-lg bg-slate-950 text-white text-[10px] font-extrabold">⬇ Descargar</a>
            <button type="button" id="btnCerrarVisorSimple" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer">✕</button>
          </div>
        </div>
        <div id="bodyVisorSimple" class="p-3 overflow-y-auto flex-1 flex items-center justify-center bg-slate-100"></div>
      </div>
    </div>
  `;

  const hoyLocalIso = obtenerFechaLocalIso();
  let tabActual = "ventas";
  let filtroRapido = "todas";
  let filtroAudPersona = "todas";
  let filtroAudCategoria = "todas";
  let rangoRapidoActivo = "hoy";
  let rangoDesdeIso = hoyLocalIso;
  let rangoHastaIso = hoyLocalIso;
  let calDesdeMes = hoyLocalIso.slice(0, 7);
  let calHastaMes = hoyLocalIso.slice(0, 7);

  let notas = [];
  let cotizaciones = [];
  let catalogo = [];
  let gastos = [];
  let cierres = [];
  let clientes = [];
  let auditoria = [];
  const nubeCargada = { notasEntrega: false, gastosCaja: false, cierresCaja: false };
  let cargandoNube = false;
  let cargandoDatos = false;

  let notaEnEdicion = null;
  let itemsEdicion = [];
  let pagosEdicion = [];
  let modoExcedenteEdit = "vuelto";
  let guardandoEdicion = false;
  let notaEnvioActivo = null;
  let envTipoDraft = "nacional";
  let envAgenciaDraft = "MRW";
  let envModalidadDraft = "cod";
  let envEstadoDraft = "por_despachar";
  let notaCapturesActiva = null;
  const cacheComprobantes = new Map();
  const procesandoIds = new Set();

  let notaCambioActiva = null;
  let modoCambioDev = "cambio";
  let prodReemplazoSel = null;
  let procesandoCambioDev = false;

  const contEl = root.querySelector("#contenidoArchivo");
  const busqEl = root.querySelector("#busqArchivo");
  const btnLimpiarBusqEl = root.querySelector("#btnLimpiarBusqArchivo");
  const popoverDesde = root.querySelector("#popoverRangoDesde");
  const popoverHasta = root.querySelector("#popoverRangoHasta");
  const modalCambioDev = root.querySelector("#modalCambioDevolucion");
  const modalDesglose = root.querySelector("#modalDesgloseVenta");
  const modalEnvio = root.querySelector("#modalGestionEnvio");
  const modalCaptures = root.querySelector("#modalCapturesNota");
  const modalVisorSimple = root.querySelector("#modalVisorSimple");

  function empUrl(emp) {
    return emp?.logoUrl || "";
  }

  function claveColeccionTabActual() {
    if (tabActual === "cierres") return "cierresCaja";
    if (tabActual === "gastos") return "gastosCaja";
    if (tabActual === "cotizaciones") return "cotizaciones";
    if (tabActual === "bitacora") return "auditoria";
    return "notasEntrega";
  }

  function actualizarBadgeEstadoNubeUI() {
    const badge = root.querySelector("#badgeEstadoNubeArchivo");
    if (!badge) return;
    const clave = claveColeccionTabActual();
    if (clave === "cotizaciones" || clave === "auditoria") {
      badge.classList.add("hidden");
      return;
    }
    if (cargandoNube) {
      badge.textContent = "☁️ Consultando nube...";
      badge.classList.remove("hidden");
    } else if (nubeCargada[clave]) {
      badge.textContent = "☁️ Historial > 4m activo";
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  }

  function actualizarBadgeCotizacionesUI() {
    const badge = root.querySelector("#badgeCountCotsArchivo");
    if (badge) {
      const ahora = Date.now();
      const count = cotizaciones.filter((c) => !esCotizacionVencida(c, ahora)).length;
      if (count > 0) {
        badge.textContent = String(count);
        badge.classList.remove("hidden");
      } else {
        badge.classList.add("hidden");
      }
    }

    const badgeAud = root.querySelector("#badgeCountAudHoy");
    if (badgeAud) {
      const hoy = obtenerFechaLocalIso();
      const countHoy = auditoria.filter((ev) => (ev.fechaIso || "") === hoy).length;
      if (countHoy > 0) {
        badgeAud.textContent = String(countHoy);
        badgeAud.classList.remove("hidden");
      } else {
        badgeAud.classList.add("hidden");
      }
    }
  }

  async function asegurarHistoricoSiNecesario({ forzar = false, forzarTodo = false } = {}) {
    const clave = claveColeccionTabActual();
    if (clave === "cotizaciones" || clave === "auditoria" || typeof state.buscarHistoricoNube !== "function") return;

    const limiteLive = Number(state.limiteVentanaLiveTs || 0);
    const desdeTs = forzarTodo ? 0 : parseFechaLocalInicioTs(rangoDesdeIso);
    const hastaTs = forzarTodo ? 0 : parseFechaLocalFinTs(rangoHastaIso);
    const necesitaNube = Boolean(forzarTodo || !rangoDesdeIso || (limiteLive > 0 && desdeTs > 0 && desdeTs < limiteLive));

    if (!necesitaNube && !forzar) return;
    if (!forzar && nubeCargada[clave] && !necesitaNube) return;

    cargandoNube = true;
    actualizarBadgeEstadoNubeUI();
    try {
      const lista = await state.buscarHistoricoNube(clave, {
        desdeTs: necesitaNube ? desdeTs : 0,
        hastaTs: necesitaNube ? hastaTs : 0,
        forzar
      });
      if (!root.isConnected) return;
      if (clave === "notasEntrega") notas = lista;
      else if (clave === "gastosCaja") gastos = lista;
      else if (clave === "cierresCaja") cierres = lista;
      if (necesitaNube || forzarTodo) nubeCargada[clave] = true;
    } catch (err) {
      console.warn("Error consultando historial en nube:", err);
    } finally {
      cargandoNube = false;
      if (root.isConnected) {
        actualizarBadgeEstadoNubeUI();
        render();
      }
    }
  }

  function actualizarBotonesRangoRapidoUI() {
    root.querySelectorAll(".btn-rango-rapido").forEach((btn) => {
      const act = rangoRapidoActivo && btn.dataset.rango === rangoRapidoActivo;
      btn.className = act
        ? "btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer";
    });
  }

  function actualizarVisibilidadDiasCreditoEdit() {
    const esCre = root.querySelector("#editCondicion").value === "credito";
    const wrapDias = root.querySelector("#wrapEditDiasCredito");
    if (wrapDias) wrapDias.classList.toggle("hidden", !esCre);
  }

  function buscarClientePorDocumentoFlexible(rawDoc) {
    const limpio = String(rawDoc || "").trim().toUpperCase();
    if (!limpio) return null;
    const norm = normalizarIdVE(limpio);
    const soloDigitos = limpio.replace(/\D/g, "");

    return (
      clientes.find((c) => {
        const cid = String(c.id || "").trim().toUpperCase();
        const cdoc = String(c.documento || "").trim().toUpperCase();
        const cNorm = normalizarIdVE(cid || cdoc);
        if (norm && (cid === norm || cdoc === norm || cNorm === norm)) return true;
        if (soloDigitos.length >= 6 && (cid.replace(/\D/g, "") === soloDigitos || cdoc.replace(/\D/g, "") === soloDigitos)) {
          return true;
        }
        return false;
      }) || null
    );
  }

  function actualizarEtiquetasRangoUI() {
    const lblD = root.querySelector("#lblRangoDesde");
    const lblH = root.querySelector("#lblRangoHasta");
    const hoy = obtenerFechaLocalIso();
    if (lblD) lblD.textContent = rangoDesdeIso ? formatearCortaFecha(rangoDesdeIso) : "Inicio";
    if (lblH) {
      if (!rangoHastaIso) lblH.textContent = "Fin";
      else if (rangoHastaIso === hoy) lblH.textContent = `Hoy (${formatearCortaFecha(hoy)})`;
      else lblH.textContent = formatearCortaFecha(rangoHastaIso);
    }
    actualizarBotonesRangoRapidoUI();
    actualizarBadgeEstadoNubeUI();
  }

  function construirHtmlSelectorRango(tipoExtremo, mesCursor, valorActual) {
    const [anioStr, mesStr] = mesCursor.split("-");
    const anio = Number(anioStr) || 2026;
    const mesIdx = (Number(mesStr) || 1) - 1;
    const mesesLargos = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
    const primerDia = new Date(Date.UTC(anio, mesIdx, 1));
    const offsetLunes = (primerDia.getUTCDay() + 6) % 7;
    const diasEnMes = new Date(Date.UTC(anio, mesIdx + 1, 0)).getUTCDate();
    const hoy = obtenerFechaLocalIso();

    const celdas = [];
    for (let i = 0; i < offsetLunes; i++) celdas.push(`<span></span>`);
    for (let d = 1; d <= diasEnMes; d++) {
      const iso = `${anio}-${String(mesIdx + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const esSel = valorActual === iso;
      const esHoy = hoy === iso;
      const cls = esSel
        ? "bg-slate-950 text-white font-extrabold"
        : (esHoy ? "bg-emerald-50 border border-emerald-400 text-emerald-900 font-extrabold" : "hover:bg-slate-100 text-slate-800 font-bold");
      celdas.push(`<button type="button" data-ext="${tipoExtremo}" data-iso="${iso}" class="btn-pick-rango-dia h-7 rounded-lg text-[11px] font-mono-ve cursor-pointer ${cls}">${d}</button>`);
    }

    return `
      <div class="flex items-center justify-between gap-1">
        <button type="button" data-ext="${tipoExtremo}" data-dir="-1" class="btn-rango-mes-nav w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-extrabold cursor-pointer">‹</button>
        <span class="text-xs font-extrabold text-slate-900">${mesesLargos[mesIdx]} ${anio}</span>
        <button type="button" data-ext="${tipoExtremo}" data-dir="1" class="btn-rango-mes-nav w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-extrabold cursor-pointer">›</button>
      </div>
      <div class="grid grid-cols-7 gap-1 text-center text-[10px] font-extrabold text-slate-400">
        <span>L</span><span>M</span><span>M</span><span>J</span><span>V</span><span>S</span><span>D</span>
      </div>
      <div class="grid grid-cols-7 gap-1 text-center">${celdas.join("")}</div>
      <div class="flex items-center justify-between gap-1 pt-1 border-t border-slate-100">
        <button type="button" data-ext="${tipoExtremo}" data-iso="${hoy}" class="btn-pick-rango-dia px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-[10px] font-extrabold text-slate-800 cursor-pointer">Hoy</button>
        <button type="button" data-ext="${tipoExtremo}" data-iso="" class="btn-pick-rango-dia px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-[10px] font-bold text-slate-600 cursor-pointer">Sin límite</button>
      </div>
    `;
  }

  function renderPopoversRango() {
    popoverDesde.innerHTML = construirHtmlSelectorRango("desde", calDesdeMes, rangoDesdeIso);
    popoverHasta.innerHTML = construirHtmlSelectorRango("hasta", calHastaMes, rangoHastaIso);
  }

  root.querySelector("#btnToggleDesde").addEventListener("click", (e) => {
    e.stopPropagation();
    const abrir = popoverDesde.classList.contains("hidden");
    popoverHasta.classList.add("hidden");
    popoverDesde.classList.toggle("hidden", !abrir);
    if (abrir) {
      calDesdeMes = (rangoDesdeIso || obtenerFechaLocalIso()).slice(0, 7);
      renderPopoversRango();
    }
  });

  root.querySelector("#btnToggleHasta").addEventListener("click", (e) => {
    e.stopPropagation();
    const abrir = popoverHasta.classList.contains("hidden");
    popoverDesde.classList.add("hidden");
    popoverHasta.classList.toggle("hidden", !abrir);
    if (abrir) {
      calHastaMes = (rangoHastaIso || obtenerFechaLocalIso()).slice(0, 7);
      renderPopoversRango();
    }
  });

  const manejarClickPopoverRango = async (e) => {
    const btnNav = e.target.closest(".btn-rango-mes-nav");
    if (btnNav) {
      e.stopPropagation();
      const ext = btnNav.dataset.ext;
      const dir = Number(btnNav.dataset.dir || 0);
      const base = ext === "desde" ? calDesdeMes : calHastaMes;
      const [y, m] = base.split("-").map(Number);
      const sigMes = new Date(Date.UTC(y, (m || 1) - 1 + dir, 1)).toISOString().slice(0, 7);
      if (ext === "desde") calDesdeMes = sigMes;
      else calHastaMes = sigMes;
      renderPopoversRango();
      return;
    }

    const btnDia = e.target.closest(".btn-pick-rango-dia");
    if (btnDia) {
      const ext = btnDia.dataset.ext;
      const iso = btnDia.dataset.iso || "";
      rangoRapidoActivo = "";
      if (ext === "desde") {
        rangoDesdeIso = iso;
        if (!rangoHastaIso) rangoHastaIso = obtenerFechaLocalIso();
        if (rangoDesdeIso && rangoHastaIso && rangoDesdeIso > rangoHastaIso) {
          rangoHastaIso = rangoDesdeIso;
        }
        popoverDesde.classList.add("hidden");
      } else {
        rangoHastaIso = iso;
        if (rangoDesdeIso && rangoHastaIso && rangoHastaIso < rangoDesdeIso) {
          rangoDesdeIso = rangoHastaIso;
        }
        popoverHasta.classList.add("hidden");
      }
      actualizarEtiquetasRangoUI();
      render();
      await asegurarHistoricoSiNecesario();
    }
  };

  popoverDesde.addEventListener("click", manejarClickPopoverRango);
  popoverHasta.addEventListener("click", manejarClickPopoverRango);

  root.querySelectorAll(".btn-rango-rapido").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const tipo = btn.dataset.rango;
      const hoy = obtenerFechaLocalIso();
      rangoRapidoActivo = tipo || "";
      if (tipo === "hoy") {
        rangoDesdeIso = hoy;
        rangoHastaIso = hoy;
      } else if (tipo === "ayer") {
        const ayer = desplazarFechaIso(hoy, -1);
        rangoDesdeIso = ayer;
        rangoHastaIso = ayer;
      } else if (tipo === "7d") {
        rangoDesdeIso = desplazarFechaIso(hoy, -6);
        rangoHastaIso = hoy;
      } else if (tipo === "mes_actual") {
        const r = rangoMesCompleto(hoy.slice(0, 7));
        rangoDesdeIso = r?.desde || hoy;
        rangoHastaIso = hoy;
      } else if (tipo === "mes_anterior") {
        const [y, m] = hoy.slice(0, 7).split("-").map(Number);
        const prevYm = new Date(Date.UTC(y, (m || 1) - 2, 1)).toISOString().slice(0, 7);
        const r = rangoMesCompleto(prevYm);
        rangoDesdeIso = r?.desde || "";
        rangoHastaIso = r?.hasta || "";
      } else if (tipo === "todo") {
        rangoDesdeIso = "";
        rangoHastaIso = "";
      }
      popoverDesde.classList.add("hidden");
      popoverHasta.classList.add("hidden");
      actualizarEtiquetasRangoUI();
      render();
      await asegurarHistoricoSiNecesario({ forzarTodo: tipo === "todo" });
    });
  });

  root.querySelector("#btnTodoRangoArchivo").addEventListener("click", async () => {
    rangoRapidoActivo = "todo";
    rangoDesdeIso = "";
    rangoHastaIso = "";
    busqEl.value = "";
    popoverDesde.classList.add("hidden");
    popoverHasta.classList.add("hidden");
    actualizarEtiquetasRangoUI();
    render();
    await asegurarHistoricoSiNecesario({ forzarTodo: true });
  });

  root.addEventListener("click", (e) => {
    if (!e.target.closest("#wrapRangoDesde")) popoverDesde.classList.add("hidden");
    if (!e.target.closest("#wrapRangoHasta")) popoverHasta.classList.add("hidden");
    if (!e.target.closest("#wrapModalEnvAgencia")) root.querySelector("#menuModalEnvAgencia")?.classList.add("hidden");
  });

  /* ===== MODAL CAMBIO DE PRODUCTO / VARIANTE O DEVOLUCIÓN ===== */
  const selItemDevEl = root.querySelector("#selItemDevolver");
  const inpCantDevEl = root.querySelector("#inpCantDevolver");
  const busqReempEl = root.querySelector("#busqProdReemplazo");
  const listaReempEl = root.querySelector("#listaProdReemplazo");
  const boxReempSelEl = root.querySelector("#prodReemplazoSeleccionado");
  const inpPrecioReempEl = root.querySelector("#inpPrecioReemplazo");
  const selMetDiffEl = root.querySelector("#selMetodoDiffCobro");
  const inpRefDiffEl = root.querySelector("#inpRefDiffCobro");
  const selDestReembEl = root.querySelector("#selDestinoReembolso");
  const selMetReembEl = root.querySelector("#selMetodoReembolsoCaja");

  inpPrecioReempEl.addEventListener("focus", () => fijarCursorAlFinal(inpPrecioReempEl));
  inpPrecioReempEl.addEventListener("click", () => fijarCursorAlFinal(inpPrecioReempEl));
  inpPrecioReempEl.addEventListener("input", () => {
    formatearTextoEnInputConComa(inpPrecioReempEl);
    actualizarResumenCambioDev();
  });

  function precioSugeridoReemplazo(prod, nota) {
    const canal = nota?.tarifaVentaModo || (esModoCalzado ? "USDT" : "BCV");
    const costo = Number(prod.costoUsd || 0);
    if (esModoCalzado) {
      const baseUsdt = Number(prod.precioVentaUsdt || prod.precioVentaFijoUsd || costo || 0);
      if (baseUsdt <= 0) return 0;
      if (canal === "BCV") return Number(prod.precioVentaBcvUsd || redondear2(baseUsdt + 10));
      if (canal === "EUR") return Number(prod.precioVentaEurBcv || redondear2(baseUsdt + 5));
      return redondear2(baseUsdt);
    }
    if (canal === "MAYOR") return redondear2(costo * fMayor);
    const fijo = Number(prod.precioVentaFijoUsd || 0);
    return fijo > 0 ? redondear2(fijo) : redondear2(costo * fDetal);
  }

  function obtenerItemDevueltoActual() {
    if (!notaCambioActiva) return null;
    const idx = parseInt(selItemDevEl.value, 10);
    const items = Array.isArray(notaCambioActiva.items) ? notaCambioActiva.items : [];
    const it = items[idx];
    if (!it) return null;
    const yaDev = calcularYaDevueltosPorIndice(notaCambioActiva).get(idx) || 0;
    const disp = Math.max(0, Number(it.cantidad || 0) - yaDev);
    return { idx, it, disp };
  }

  function renderListaReemplazos() {
    if (!notaCambioActiva || modoCambioDev !== "cambio") {
      listaReempEl.innerHTML = "";
      return;
    }
    const selInfo = obtenerItemDevueltoActual();
    const pidActual = selInfo?.it?.prodId || selInfo?.it?.id || "";
    const q = normalizarTextoComparacion(busqReempEl.value);
    const terminos = q ? q.split(/\s+/).filter(Boolean) : [];
    const modeloOrig = normalizarTextoComparacion(selInfo?.it?.descripcion || "");

    const candidatos = catalogo
      .filter((p) => {
        if (p.id === pidActual) return false;
        if (Number(p.stockAlmacen || 0) <= 0) return false;
        if (!terminos.length) {
          if (modeloOrig) {
            return normalizarTextoComparacion(p.descripcion || "").includes(modeloOrig);
          }
          return true;
        }
        return coincideBusqueda(
          `${p.codigo || ""} ${p.descripcion || ""} ${p.talla || ""} ${p.colorProducto || ""} ${p.marca || ""}`,
          terminos
        );
      })
      .slice(0, 15);

    if (!candidatos.length) {
      listaReempEl.innerHTML = `<div class="text-[11px] text-slate-400 text-center py-2">${q ? "Sin productos disponibles con esa búsqueda." : "Escribe arriba para buscar otro modelo o variante con stock."}</div>`;
      return;
    }

    const sim = simboloCanalNota(notaCambioActiva);
    listaReempEl.innerHTML = candidatos.map((p) => {
      const pSug = precioSugeridoReemplazo(p, notaCambioActiva);
      const activo = prodReemplazoSel?.id === p.id;
      return `
        <button type="button" data-reempid="${encodeURIComponent(p.id)}" class="btn-pick-reemp w-full text-left p-2 rounded-xl border transition flex items-center justify-between gap-2 cursor-pointer ${
          activo ? "bg-emerald-50 border-emerald-400" : "bg-white border-slate-200 hover:bg-slate-50"
        }">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve text-[11px] font-extrabold text-slate-900">${escaparHtml(p.codigo || p.id)}</span>
              ${p.talla ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-900">${escaparHtml(p.talla)}</span>` : ""}
              ${p.colorProducto ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(p.colorProducto)}</span>` : ""}
              <span class="text-[10px] font-bold text-emerald-700">Stock: ${Number(p.stockAlmacen || 0)}</span>
            </div>
            <div class="text-[11px] text-slate-600 truncate">${escaparHtml(p.descripcion || "")}</div>
          </div>
          <span class="font-mono-ve text-xs font-extrabold text-slate-950 shrink-0">${sim}${formatearMilesComa(pSug)}</span>
        </button>
      `;
    }).join("");
  }

  function actualizarResumenCambioDev() {
    if (!notaCambioActiva) return;
    const sim = simboloCanalNota(notaCambioActiva);
    const tasas = obtenerTasasActivasArchivo(state);
    const selInfo = obtenerItemDevueltoActual();

    const bloqueReemp = root.querySelector("#bloqueProdReemplazo");
    const bloqueCobro = root.querySelector("#bloqueCobroDiferencia");
    const bloqueReemb = root.querySelector("#bloqueReembolsoCambio");
    const resBox = root.querySelector("#resumenDiferenciaCambio");
    const btnOk = root.querySelector("#btnConfirmarCambioDev");

    bloqueReemp.classList.toggle("hidden", modoCambioDev !== "cambio");

    if (!selInfo || selInfo.disp <= 0) {
      resBox.innerHTML = `<div class="text-xs font-bold text-amber-300">Este producto ya fue cambiado/devuelto en su totalidad.</div>`;
      bloqueCobro.classList.add("hidden");
      bloqueReemb.classList.add("hidden");
      btnOk.disabled = true;
      return;
    }

    inpCantDevEl.max = String(selInfo.disp);
    const cant = Math.max(1, Math.min(selInfo.disp, parseInt(inpCantDevEl.value, 10) || 1));
    const valorDevuelto = redondear2(cant * Number(selInfo.it.precioCanal ?? selInfo.it.precioUsd ?? 0));

    let valorNuevo = 0;
    let diff = redondear2(-valorDevuelto);

    if (modoCambioDev === "cambio") {
      if (!prodReemplazoSel) {
        boxReempSelEl.classList.add("hidden");
        resBox.innerHTML = `
          <div class="flex justify-between text-[11px] text-slate-300">
            <span>Devuelve (${cant} und):</span>
            <span class="font-mono-ve font-bold">${sim}${formatearMilesComa(valorDevuelto)}</span>
          </div>
          <div class="text-[11px] font-bold text-amber-300">Selecciona arriba el nuevo producto o variante de reemplazo.</div>
        `;
        bloqueCobro.classList.add("hidden");
        bloqueReemb.classList.add("hidden");
        btnOk.disabled = true;
        return;
      }

      boxReempSelEl.classList.remove("hidden");
      const varTxt = [prodReemplazoSel.talla || "", prodReemplazoSel.colorProducto || ""].filter(Boolean).join(" • ");
      root.querySelector("#txtProdReemplazoSel").textContent =
        `${prodReemplazoSel.codigo || prodReemplazoSel.id} — ${prodReemplazoSel.descripcion || ""}${varTxt ? ` (${varTxt})` : ""}`;

      const precioNuevoUnit = Math.max(0, parsearNumeroConComa(inpPrecioReempEl.value));
      valorNuevo = redondear2(cant * precioNuevoUnit);
      diff = redondear2(valorNuevo - valorDevuelto);
    }

    btnOk.disabled = false;

    if (Math.abs(diff) <= 0.01) {
      resBox.innerHTML = `
        <div class="flex justify-between text-[11px] text-slate-300"><span>Devuelve (${cant} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(valorDevuelto)}</span></div>
        <div class="flex justify-between text-[11px] text-slate-300"><span>Lleva (${cant} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(valorNuevo)}</span></div>
        <div class="pt-1 border-t border-white/15 flex justify-between text-xs font-extrabold text-emerald-400">
          <span>Cambio parejo (sin diferencia):</span><span>${sim}0</span>
        </div>
      `;
      bloqueCobro.classList.add("hidden");
      bloqueReemb.classList.add("hidden");
    } else if (diff > 0.01) {
      resBox.innerHTML = `
        <div class="flex justify-between text-[11px] text-slate-300"><span>Devuelve (${cant} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(valorDevuelto)}</span></div>
        <div class="flex justify-between text-[11px] text-slate-300"><span>Lleva (${cant} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(valorNuevo)}</span></div>
        <div class="pt-1 border-t border-white/15 flex justify-between text-xs font-extrabold text-emerald-400">
          <span>Cliente paga diferencia hoy:</span><span class="font-mono-ve">+${sim}${formatearMilesComa(diff)}</span>
        </div>
      `;
      bloqueCobro.classList.remove("hidden");
      bloqueReemb.classList.add("hidden");

      const met = selMetDiffEl.value;
      const canal = notaCambioActiva.tarifaVentaModo || "USDT";
      const tRefBs = canal === "EUR" ? (tasas.eur || tasas.bcv) : (canal === "BCV" ? tasas.bcv : (tasas.usdt || tasas.bcv));
      const eqBs = esMetodoBs(met) && tRefBs > 0 ? redondear2(diff * tRefBs) : 0;
      const usdtCobro = calcularUsdtAlCobroPago({ metodo: met, montoUsd: diff, montoBs: eqBs, tasaUsdt: tasas.usdt });
      root.querySelector("#txtInfoDiffCobro").textContent = esMetodoBs(met)
        ? (eqBs > 0 ? `Equiv. Bs.: Bs. ${formatearMilesComa(eqBs)} • Al cobro: ${formatearMilesComa(usdtCobro)} USDT` : "⚠️ Sin tasa Bs./USDT cargada")
        : `Valor en caja hoy: ${formatearMilesComa(usdtCobro)} USDT`;
    } else {
      const montoFav = Math.abs(diff);
      resBox.innerHTML = `
        <div class="flex justify-between text-[11px] text-slate-300"><span>Devuelve (${cant} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(valorDevuelto)}</span></div>
        ${modoCambioDev === "cambio" ? `<div class="flex justify-between text-[11px] text-slate-300"><span>Lleva (${cant} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(valorNuevo)}</span></div>` : ""}
        <div class="pt-1 border-t border-white/15 flex justify-between text-xs font-extrabold text-amber-300">
          <span>Monto a favor del cliente:</span><span class="font-mono-ve">${sim}${formatearMilesComa(montoFav)}</span>
        </div>
      `;
      bloqueCobro.classList.add("hidden");
      bloqueReemb.classList.remove("hidden");

      const docCli = normalizarIdVE(notaCambioActiva.cliente?.documento || "");
      const esCliReal = Boolean(docCli && docCli !== "V-00000000");
      if (!esCliReal && selDestReembEl.value === "saldo_favor") {
        selDestReembEl.value = "caja_actual";
      }
      const esCaja = selDestReembEl.value === "caja_actual";
      root.querySelector("#wrapMetodoReembolsoCaja").classList.toggle("hidden", !esCaja);
      root.querySelector("#txtInfoReembolso").textContent = esCaja
        ? `Se registrará una salida en la caja operativa de hoy por ${sim}${formatearMilesComa(montoFav)} (sin alterar cierres pasados).`
        : (esCliReal
            ? `Se sumarán ${sim}${formatearMilesComa(montoFav)} al Saldo a Favor de ${notaCambioActiva.cliente?.nombre || docCli} para futuras compras.`
            : "Esta nota es Consumidor Final sin cédula/RIF; usa 'Devolver dinero desde Caja Actual'.");
    }
  }

  function actualizarBotonesModoCambioUI() {
    const bC = root.querySelector("#btnModoCambioProd");
    const bD = root.querySelector("#btnModoDevolucionProd");
    bC.className = modoCambioDev === "cambio"
      ? "py-2 rounded-lg text-xs font-extrabold bg-slate-950 text-white cursor-pointer"
      : "py-2 rounded-lg text-xs font-extrabold text-slate-700 cursor-pointer";
    bD.className = modoCambioDev === "devolucion"
      ? "py-2 rounded-lg text-xs font-extrabold bg-rose-700 text-white cursor-pointer"
      : "py-2 rounded-lg text-xs font-extrabold text-slate-700 cursor-pointer";
  }

  function abrirModalCambioDevolucion(nota) {
    if (!nota || nota.anulada) return;
    const items = Array.isArray(nota.items) ? nota.items : [];
    if (!items.length) return alert("Esta nota no tiene productos para cambiar o devolver.");

    const yaDevMap = calcularYaDevueltosPorIndice(nota);
    const opciones = items
      .map((it, idx) => {
        const disp = Math.max(0, Number(it.cantidad || 0) - (yaDevMap.get(idx) || 0));
        const varTxt = [it.talla || "", it.colorProducto || ""].filter(Boolean).join(" • ");
        const pShow = Number(it.precioCanal ?? it.precioUsd ?? 0);
        return {
          idx,
          disp,
          label: `${it.codigo || it.id} — ${it.descripcion || ""}${varTxt ? ` (${varTxt})` : ""} [Disp: ${disp}/${it.cantidad} • ${simboloCanalNota(nota)}${formatearMilesComa(pShow)}]`
        };
      })
      .filter((x) => x.disp > 0);

    if (!opciones.length) {
      return alert("Todos los productos de esta nota ya fueron cambiados o devueltos.");
    }

    notaCambioActiva = nota;
    modoCambioDev = "cambio";
    prodReemplazoSel = null;

    root.querySelector("#titModalCambioDev").textContent = `Nota #${nota.folio || nota.id} • ${nota.cliente?.nombre || "Consumidor Final"}`;
    selItemDevEl.innerHTML = opciones.map((o) => `<option value="${o.idx}">${escaparHtml(o.label)}</option>`).join("");
    inpCantDevEl.value = "1";
    busqReempEl.value = "";
    inpRefDiffEl.value = "";
    root.querySelector("#inpMotivoCambioDev").value = "";

    const docCli = normalizarIdVE(nota.cliente?.documento || "");
    selDestReembEl.value = (docCli && docCli !== "V-00000000") ? "saldo_favor" : "caja_actual";

    actualizarBotonesModoCambioUI();
    renderListaReemplazos();
    actualizarResumenCambioDev();
    modalCambioDev.classList.remove("hidden");
  }

  function cerrarModalCambioDevolucion() {
    notaCambioActiva = null;
    prodReemplazoSel = null;
    modalCambioDev.classList.add("hidden");
  }

  root.querySelector("#btnCerrarModalCambioDev").addEventListener("click", cerrarModalCambioDevolucion);
  root.querySelector("#btnCancelarCambioDev").addEventListener("click", cerrarModalCambioDevolucion);
  modalCambioDev.addEventListener("click", (e) => { if (e.target === modalCambioDev) cerrarModalCambioDevolucion(); });

  root.querySelector("#btnModoCambioProd").addEventListener("click", () => {
    modoCambioDev = "cambio";
    actualizarBotonesModoCambioUI();
    renderListaReemplazos();
    actualizarResumenCambioDev();
  });

  root.querySelector("#btnModoDevolucionProd").addEventListener("click", () => {
    modoCambioDev = "devolucion";
    actualizarBotonesModoCambioUI();
    actualizarResumenCambioDev();
  });

  selItemDevEl.addEventListener("change", () => {
    prodReemplazoSel = null;
    inpCantDevEl.value = "1";
    renderListaReemplazos();
    actualizarResumenCambioDev();
  });
  inpCantDevEl.addEventListener("input", actualizarResumenCambioDev);
  busqReempEl.addEventListener("input", renderListaReemplazos);
  selMetDiffEl.addEventListener("change", actualizarResumenCambioDev);
  selDestReembEl.addEventListener("change", actualizarResumenCambioDev);
  selMetReembEl.addEventListener("change", actualizarResumenCambioDev);

  listaReempEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-pick-reemp");
    if (!btn || !notaCambioActiva) return;
    const pid = decodeURIComponent(btn.dataset.reempid || "");
    const p = catalogo.find((x) => x.id === pid);
    if (!p) return;
    prodReemplazoSel = p;
    const selInfo = obtenerItemDevueltoActual();
    const pSug = precioSugeridoReemplazo(p, notaCambioActiva);
    const mismoModelo = selInfo && normalizarTextoComparacion(p.descripcion || "") === normalizarTextoComparacion(selInfo.it.descripcion || "");
    const pOrig = Number(selInfo?.it?.precioCanal ?? selInfo?.it?.precioUsd ?? 0);
    const precioInit = mismoModelo && pOrig > 0 ? pOrig : pSug;
    inpPrecioReempEl.value = formatearMilesComa(precioInit);
    renderListaReemplazos();
    actualizarResumenCambioDev();
  });

  root.querySelector("#btnConfirmarCambioDev").addEventListener("click", async () => {
    if (procesandoCambioDev || !notaCambioActiva) return;
    const selInfo = obtenerItemDevueltoActual();
    if (!selInfo || selInfo.disp <= 0) return alert("No hay unidades disponibles para cambiar o devolver.");

    const cant = Math.max(1, Math.min(selInfo.disp, parseInt(inpCantDevEl.value, 10) || 1));
    if (modoCambioDev === "cambio") {
      if (!prodReemplazoSel) return alert("Selecciona el nuevo producto o variante de reemplazo.");
      if (Number(prodReemplazoSel.stockAlmacen || 0) < cant) {
        return alert(`Stock insuficiente para el reemplazo (disponible: ${Number(prodReemplazoSel.stockAlmacen || 0)}).`);
      }
    }

    const tasas = obtenerTasasActivasArchivo(state);
    const canal = notaCambioActiva.tarifaVentaModo || (esModoCalzado ? "USDT" : "BCV");
    const sim = simboloCanalNota(notaCambioActiva);
    const valorDevuelto = redondear2(cant * Number(selInfo.it.precioCanal ?? selInfo.it.precioUsd ?? 0));
    const precioNuevoUnit = modoCambioDev === "cambio" ? Math.max(0, parsearNumeroConComa(inpPrecioReempEl.value)) : 0;
    const valorNuevo = modoCambioDev === "cambio" ? redondear2(cant * precioNuevoUnit) : 0;
    const diff = redondear2(valorNuevo - valorDevuelto);

    const docCli = normalizarIdVE(notaCambioActiva.cliente?.documento || "");
    const esCliReal = Boolean(docCli && docCli !== "V-00000000");
    const destinoReemb = selDestReembEl.value === "saldo_favor" && esCliReal ? "saldo_favor" : "caja_actual";

    if (diff > 0.01) {
      const met = selMetDiffEl.value;
      if (esMetodoBs(met) && (tasas.bcv <= 0 || tasas.usdt <= 0)) {
        return alert("No hay tasa Bs./USDT válida cargada (en 0). Pulsa ↻ Tasas antes de cobrar la diferencia.");
      }
      if (esMetodoEur(met) && (tasas.eur <= 0 || tasas.usdt <= 0)) {
        return alert("No hay tasa EUR/USDT válida cargada (en 0). Pulsa ↻ Tasas antes de cobrar en EUR.");
      }
    } else if (diff < -0.01 && destinoReemb === "caja_actual") {
      const met = selMetReembEl.value;
      if (esMetodoBs(met) && (tasas.bcv <= 0 || tasas.usdt <= 0)) {
        return alert("No hay tasa Bs./USDT válida cargada (en 0). Pulsa ↻ Tasas antes de reembolsar en Bs.");
      }
      if (esMetodoEur(met) && (tasas.eur <= 0 || tasas.usdt <= 0)) {
        return alert("No hay tasa EUR/USDT válida cargada (en 0). Pulsa ↻ Tasas antes de reembolsar en EUR.");
      }
    }

    const motivo = root.querySelector("#inpMotivoCambioDev").value.trim() ||
      (modoCambioDev === "cambio" ? "Cambio de producto / variante" : "Devolución de producto");

    const auth = await solicitarAutorizacionPin(state, {
      modulo: "archivo",
      accion: modoCambioDev === "cambio"
        ? `Autorizar Cambio en Nota #${notaCambioActiva.folio || notaCambioActiva.id}`
        : `Autorizar Devolución en Nota #${notaCambioActiva.folio || notaCambioActiva.id}`,
      detalle: `${cant}× ${selInfo.it.codigo || selInfo.it.descripcion}${prodReemplazoSel ? ` → ${prodReemplazoSel.codigo || prodReemplazoSel.descripcion}` : ""} (${motivo})`,
      permitirLote: false
    });
    if (!auth.autorizado) return;

    procesandoCambioDev = true;
    const btn = root.querySelector("#btnConfirmarCambioDev");
    btn.disabled = true;
    btn.textContent = "Procesando...";

    try {
      const now = Date.now();
      const fechaIso = obtenerFechaLocalIso(now);
      const fechaHoraTxt = formatearFechaHora(now, fechaIso);
      const usuario = auth.firmante?.nombre || state.sesion?.usuario || "Administrador";
      const prodDevId = selInfo.it.prodId || selInfo.it.id || "";
      const prodNewId = modoCambioDev === "cambio" ? prodReemplazoSel.id : "";
      const folioRef = notaCambioActiva.folio || notaCambioActiva.id;
      const clienteNom = notaCambioActiva.cliente?.nombre || "Consumidor Final";
      const stockPatch = [];
      let resolucionFinalTxt = "Cambio parejo ($0)";

      await runTransaction(db, async (tx) => {
        const notaRef = doc(refs.notasEntrega(), notaCambioActiva.id);
        const notaSnap = await tx.get(notaRef);
        if (!notaSnap.exists()) throw new Error("La nota no existe.");
        const nData = notaSnap.data();
        if (nData.anulada) throw new Error("La nota está anulada.");

        const yaDevTx = calcularYaDevueltosPorIndice(nData).get(selInfo.idx) || 0;
        const itTx = (nData.items || [])[selInfo.idx];
        if (!itTx || Number(itTx.cantidad || 0) - yaDevTx < cant) {
          throw new Error("Cantidad ya cambiada o devuelta anteriormente.");
        }

        const prodDevRef = prodDevId ? doc(refs.catalogo(), prodDevId) : null;
        const prodDevSnap = prodDevRef ? await tx.get(prodDevRef) : null;

        const prodNewRef = prodNewId ? doc(refs.catalogo(), prodNewId) : null;
        const prodNewSnap = prodNewRef ? await tx.get(prodNewRef) : null;
        if (prodNewRef) {
          if (!prodNewSnap.exists()) throw new Error("El producto de reemplazo ya no existe en el catálogo.");
          const stNew = Math.max(0, Number(prodNewSnap.data()?.stockAlmacen || 0));
          if (stNew < cant) throw new Error(`Stock insuficiente para el reemplazo (disponible: ${stNew}).`);
        }

        let cliRef = null;
        let cliData = {};
        if (diff < -0.01 && destinoReemb === "saldo_favor" && esCliReal) {
          cliRef = doc(refs.clientes(), docCli);
          const cliSnap = await tx.get(cliRef);
          cliData = cliSnap.data() || {};
        }

        if (prodDevRef && prodDevSnap?.exists()) {
          const dDev = prodDevSnap.data() || {};
          if (!usaDobleInventario || itTx.origen !== "planta") {
            const nuevoAlm = Math.max(0, Number(dDev.stockAlmacen || 0)) + cant;
            tx.set(prodDevRef, { stockAlmacen: nuevoAlm, actualizadoEn: serverTimestamp() }, { merge: true });
            stockPatch.push({ id: prodDevId, stockAlmacen: nuevoAlm });
          } else {
            const nuevoPed = Math.max(0, Number(dDev.pedidosPlantaCount || 0) - cant);
            tx.set(prodDevRef, { pedidosPlantaCount: nuevoPed, actualizadoEn: serverTimestamp() }, { merge: true });
          }
        }

        if (prodNewRef && prodNewSnap?.exists()) {
          const dNew = prodNewSnap.data() || {};
          const nuevoAlmNew = Math.max(0, Number(dNew.stockAlmacen || 0) - cant);
          tx.set(prodNewRef, { stockAlmacen: nuevoAlmNew, actualizadoEn: serverTimestamp() }, { merge: true });
          stockPatch.push({ id: prodNewId, stockAlmacen: nuevoAlmNew });
        }

        let resolucionFinanciera = "Cambio parejo ($0)";
        const nuevosAbonos = Array.isArray(nData.abonos) ? [...nData.abonos] : [];
        let marcarAbonosSinCerrar = Boolean(nData.tieneAbonosSinCerrar);

        if (diff > 0.01) {
          const met = selMetDiffEl.value;
          const refCob = inpRefDiffEl.value.trim();
          const tRefBs = canal === "EUR" ? (tasas.eur || tasas.bcv) : (canal === "BCV" ? tasas.bcv : (tasas.usdt || tasas.bcv));
          const montoBs = esMetodoBs(met) && tRefBs > 0
            ? redondear2(diff * tRefBs)
            : (esMetodoEur(met) && tasas.eur > 0 ? redondear2(diff * tasas.eur) : 0);
          const usdtAlCobro = calcularUsdtAlCobroPago({ metodo: met, montoUsd: diff, montoBs, tasaUsdt: tasas.usdt });

          nuevosAbonos.push({
            id: `DIF-${now}`,
            tipo: "diferencia_cambio",
            ts: now,
            fechaIso,
            fechaHoraTxt,
            metodo: met,
            referencia: refCob,
            montoUsd: diff,
            montoCanal: diff,
            montoUsdEquivalente: diff,
            montoBs,
            usdtAlCobro,
            tasaUsdtAlCobro: tasas.usdt,
            tasaBcvUsada: tasas.bcv,
            tasaUsdtUsada: tasas.usdt,
            tasaEurUsada: tasas.eur,
            cierreId: null,
            usuario,
            nota: `Diferencia cambio: ${motivo}`
          });
          marcarAbonosSinCerrar = true;
          resolucionFinanciera = `Diferencia cobrada hoy: +${sim}${formatearMilesComa(diff)} (${met})`;
        } else if (diff < -0.01) {
          const montoFav = Math.abs(diff);
          if (destinoReemb === "saldo_favor" && cliRef) {
            const prevFav = Number(cliData.saldoAFavorUsd ?? cliData.saldoFavorUsd ?? 0);
            const nuevoFavCli = redondear2(prevFav + montoFav);
            tx.set(cliRef, {
              documento: docCli,
              nombre: nData.cliente?.nombre || cliData.nombre || "Cliente",
              saldoAFavorUsd: nuevoFavCli,
              saldoFavorUsd: nuevoFavCli,
              saldoFavorTasaModo: canal,
              actualizadoEn: serverTimestamp()
            }, { merge: true });
            resolucionFinanciera = `Acreditado a Saldo a Favor: +${sim}${formatearMilesComa(montoFav)}`;
          } else {
            const met = selMetReembEl.value;
            const tRefBs = canal === "EUR" ? (tasas.eur || tasas.bcv) : (canal === "BCV" ? tasas.bcv : (tasas.usdt || tasas.bcv));
            const montoBs = esMetodoBs(met) && tRefBs > 0
              ? redondear2(montoFav * tRefBs)
              : (esMetodoEur(met) && tasas.eur > 0 ? redondear2(montoFav * tasas.eur) : 0);
            const montoUsdt = calcularUsdtAlCobroPago({ metodo: met, montoUsd: montoFav, montoBs, tasaUsdt: tasas.usdt });
            const gastoId = `DEV-${nData.folio || notaCambioActiva.id}-${now}`;

            tx.set(doc(refs.gastosCaja(), gastoId), {
              id: gastoId,
              tipoGasto: "directo",
              origenFondos: "caja_operativa",
              categoriaNombre: "DEVOLUCIÓN",
              motivo: `Nota #${nData.folio || notaCambioActiva.id}: ${motivo}`,
              metodo: met,
              montoOriginal: esMetodoBs(met) ? montoBs : montoFav,
              montoUsd: montoFav,
              montoUsdt,
              montoBs,
              tasaBcvUsada: tasas.bcv,
              tasaUsdtUsada: tasas.usdt,
              tasaEurUsada: tasas.eur,
              fechaIso,
              fechaHoraTxt,
              creadoTs: now,
              cierreId: null,
              notaOrigenId: notaCambioActiva.id,
              usuario,
              creadoEn: serverTimestamp()
            });
            resolucionFinanciera = `Reembolsado desde Caja Actual: -${sim}${formatearMilesComa(montoFav)} (${met})`;
          }
        }

        resolucionFinalTxt = resolucionFinanciera;
        const historialPrev = Array.isArray(nData.cambiosDevoluciones) ? [...nData.cambiosDevoluciones] : [];
        historialPrev.push({
          id: `CMB-${now}`,
          tipo: modoCambioDev,
          ts: now,
          fechaIso,
          fechaHoraTxt,
          usuario,
          firmanteId: auth.firmante?.id || "sesion",
          firmanteColor: auth.firmante?.color || "slate",
          itemIndex: selInfo.idx,
          cantidad: cant,
          devuelto: {
            prodId: prodDevId,
            codigo: itTx.codigo || "",
            descripcion: itTx.descripcion || "",
            talla: itTx.talla || "",
            colorProducto: itTx.colorProducto || "",
            precioUnit: Number(itTx.precioCanal ?? itTx.precioUsd ?? 0),
            subtotal: valorDevuelto
          },
          reemplazo: prodReemplazoSel ? {
            prodId: prodReemplazoSel.id,
            codigo: prodReemplazoSel.codigo || "",
            descripcion: prodReemplazoSel.descripcion || "",
            talla: prodReemplazoSel.talla || "",
            colorProducto: prodReemplazoSel.colorProducto || "",
            precioUnit: precioNuevoUnit,
            subtotal: valorNuevo
          } : null,
          diferencia: diff,
          resolucionFinanciera,
          motivo
        });

        tx.update(notaRef, {
          cambiosDevoluciones: historialPrev,
          abonos: nuevosAbonos,
          tieneAbonosSinCerrar: marcarAbonosSinCerrar,
          ultimoCambioTs: now
        });
      });

      const varDevTxt = [selInfo.it.talla || "", selInfo.it.colorProducto || ""].filter(Boolean).join(" • ");
      const varNewTxt = prodReemplazoSel
        ? [prodReemplazoSel.talla || "", prodReemplazoSel.colorProducto || ""].filter(Boolean).join(" • ")
        : "";
      const cambiosAud = [
        {
          campo: modoCambioDev === "cambio" ? "Producto cambiado" : "Producto devuelto",
          antes: `${cant}× ${selInfo.it.codigo || selInfo.it.descripcion}${varDevTxt ? ` (${varDevTxt})` : ""} (${sim}${formatearMilesComa(valorDevuelto)})`,
          despues: prodReemplazoSel
            ? `${cant}× ${prodReemplazoSel.codigo || prodReemplazoSel.descripcion}${varNewTxt ? ` (${varNewTxt})` : ""} (${sim}${formatearMilesComa(valorNuevo)})`
            : "Reingresado a inventario"
        },
        {
          campo: "Resolución financiera",
          antes: "Nota cerrada",
          despues: resolucionFinalTxt
        }
      ];

      await registrarEventoAuditoria(state, {
        modulo: "archivo",
        categoria: "ventas",
        accion: modoCambioDev === "cambio"
          ? `Cambio de producto en Nota #${folioRef}`
          : `Devolución en Nota #${folioRef}`,
        resumen: `Cliente: ${clienteNom} • ${motivo} • ${resolucionFinalTxt}.`,
        entidadId: notaCambioActiva.id,
        entidadCodigo: `#${folioRef}`,
        entidadNombre: clienteNom,
        cambios: cambiosAud,
        firmante: auth.firmante
      });

      if (stockPatch.length) state.parchearStockCatalogo?.(stockPatch);
      cerrarModalCambioDevolucion();
      alert(`✓ ${modoCambioDev === "cambio" ? "Cambio registrado" : "Devolución registrada"} y firmado por ${usuario}.`);
    } catch (err) {
      alert("No se pudo completar la operación: " + err.message);
    } finally {
      procesandoCambioDev = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "🔐 Confirmar Operación";
      }
    }
  });

// === FIN PARTE 1 DE 2 — PEGA LA PARTE 2 JUSTO DEBAJO ===
  /* ===== MODAL DESGLOSE DE VENTA ===== */
  root.querySelector("#btnCerrarModalDesglose").addEventListener("click", () => {
    modalDesglose.classList.add("hidden");
  });
  modalDesglose.addEventListener("click", (e) => {
    if (e.target === modalDesglose) modalDesglose.classList.add("hidden");
  });

  function abrirModalDesglose(n) {
    const items = Array.isArray(n.items) ? n.items : [];
    const pagos = Array.isArray(n.pagos) ? n.pagos : [];
    const cambios = Array.isArray(n.cambiosDevoluciones) ? n.cambiosDevoluciones : [];
    const env = n.envio || null;
    const montoEnvio = Number(env?.montoEnvioCanal ?? env?.montoEnvioUsd ?? n.montoEnvioCanal ?? n.montoEnvioUsd ?? 0);
    const descFavor = Number(n.saldoFavorAplicadoCanal ?? n.saldoFavorAplicadoUsd ?? 0);
    const vuelto = Number(n.vueltoEntregadoCanal ?? n.vueltoEntregadoUsd ?? 0);
    const vueltoBs = Number(n.vueltoEntregadoBs || 0);
    const sobrepago = Number(n.sobrepagoCanal ?? n.sobrepagoUsd ?? 0);
    const totalNota = Number(n.totalCanal ?? n.totalUsd ?? 0);
    const sim = simboloCanalNota(n);
    const estFirm = obtenerEstiloColorFirmante(n.firmanteColor || "slate");

    root.querySelector("#titModalDesglose").textContent = `Nota #${n.folio || n.id} • ${n.cliente?.nombre || "Consumidor Final"}`;

    const itemsHtml = items.length
      ? items.map((it) => {
          const cant = Number(it.cantidad || 1);
          const prec = Number(it.precioCanal ?? it.precioUsd ?? 0);
          const pLista = Number(it.precioListaCanal || 0);
          const modPrecio = Boolean(it.precioModificado && pLista > 0 && Math.abs(pLista - prec) > 0.005);
          return `
            <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="font-mono-ve font-extrabold text-slate-900">${escaparHtml(it.codigo || it.id || "")}</span>
                  ${it.talla ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-900">${escaparHtml(it.talla)}</span>` : ""}
                  ${it.colorProducto ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(it.colorProducto)}</span>` : ""}
                  ${modPrecio ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-950">Lista ${sim}${formatearMilesComa(pLista)} → ${sim}${formatearMilesComa(prec)}</span>` : ""}
                </div>
                <div class="text-[11px] text-slate-600 truncate">${escaparHtml(it.descripcion || "")}</div>
              </div>
              <div class="text-right font-mono-ve shrink-0">
                <div class="font-extrabold text-slate-900">${cant} × ${sim}${formatearMilesComa(prec)}</div>
                <div class="text-[10px] font-bold text-slate-500">${sim}${formatearMilesComa(cant * prec)}</div>
              </div>
            </div>
          `;
        }).join("")
      : `<div class="text-slate-400 text-center py-3">Sin ítems registrados.</div>`;

    const pagosHtml = pagos.length
      ? pagos.map((p) => {
          const mUsd = Number(p.montoCanal ?? p.montoUsd ?? 0);
          const mBs = Number(p.montoBs || 0);
          const usdtCob = Number(p.usdtAlCobro || 0);
          const esBs = esMetodoBs(p.metodo);
          return `
            <div class="p-2.5 rounded-xl bg-emerald-50/70 border border-emerald-200 flex items-center justify-between gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="font-extrabold text-slate-950">${escaparHtml(p.metodo || "Pago")}</span>
                  ${p.referencia ? `<span class="font-mono-ve text-[10px] font-bold px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700">Ref: ${escaparHtml(p.referencia)}</span>` : ""}
                </div>
                ${esBs && mBs > 0 ? `<div class="text-[11px] font-mono-ve font-bold text-emerald-900 mt-0.5">Bs. ${formatearMilesComa(mBs)}${usdtCob > 0 ? ` • Al cobro: ${formatearMilesComa(usdtCob)} USDT` : ""}</div>` : ""}
              </div>
              <div class="font-mono-ve text-sm font-extrabold text-emerald-800 shrink-0">${sim}${formatearMilesComa(mUsd)}</div>
            </div>
          `;
        }).join("")
      : `<div class="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 font-semibold">Sin pagos registrados en esta nota.</div>`;

    const cambiosHtml = cambios.length
      ? `
        <div class="space-y-1.5">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-violet-700">Cambios y Devoluciones (${cambios.length})</div>
          <div class="space-y-1.5">
            ${cambios.map((c) => {
              const varDev = [c.devuelto?.talla || "", c.devuelto?.colorProducto || ""].filter(Boolean).join(" • ");
              const varNew = [c.reemplazo?.talla || "", c.reemplazo?.colorProducto || ""].filter(Boolean).join(" • ");
              return `
                <div class="p-2.5 rounded-xl bg-violet-50/80 border border-violet-200 space-y-1 text-[11px]">
                  <div class="flex items-center justify-between gap-2">
                    <span class="font-extrabold text-violet-950">${c.tipo === "cambio" ? "⇄ CAMBIO" : "↩ DEVOLUCIÓN"} (${c.cantidad} und)${c.usuario ? ` • ${escaparHtml(c.usuario)}` : ""}</span>
                    <span class="font-mono-ve text-[10px] text-slate-500">${escaparHtml(c.fechaHoraTxt || c.fechaIso || "")}</span>
                  </div>
                  <div class="text-slate-700">
                    <strong>Devuelto:</strong> ${escaparHtml(c.devuelto?.codigo || "")} ${escaparHtml(c.devuelto?.descripcion || "")}${varDev ? ` (${escaparHtml(varDev)})` : ""}
                    ${c.reemplazo ? `<br/><strong>Reemplazo:</strong> ${escaparHtml(c.reemplazo.codigo || "")} ${escaparHtml(c.reemplazo.descripcion || "")}${varNew ? ` (${escaparHtml(varNew)})` : ""}` : ""}
                  </div>
                  <div class="font-mono-ve font-bold text-violet-900">${escaparHtml(c.resolucionFinanciera || "")}${c.motivo ? ` • ${escaparHtml(c.motivo)}` : ""}</div>
                </div>
              `;
            }).join("")}
          </div>
        </div>
      `
      : "";

    root.querySelector("#bodyModalDesglose").innerHTML = `
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Cliente</div>
          <div class="text-xs font-extrabold text-slate-950">${escaparHtml(n.cliente?.nombre || "Consumidor Final")} (${escaparHtml(n.cliente?.documento || "---")})</div>
          <div class="text-[10px] font-mono-ve text-slate-500 flex items-center gap-1.5 flex-wrap mt-0.5">
            <span>${formatearFechaHora(n.creadoTs, n.fechaIso)}${n.anulada ? ` • ANULADA${n.anuladaPor ? ` (${escaparHtml(n.anuladaPor)})` : ""}` : ""}</span>
            ${n.autorizadoPorPin && n.firmanteNombre ? `<span class="px-2 py-0.5 rounded-full border text-[9px] font-extrabold ${estFirm.badge}">🔐 Aprobó: ${escaparHtml(n.firmanteNombre)}</span>` : ""}
          </div>
        </div>
        <div class="text-right">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Total Nota</div>
          <div class="font-mono-ve text-base font-extrabold text-slate-950">${sim}${formatearMilesComa(totalNota)}</div>
        </div>
      </div>

      <div class="space-y-1.5">
        <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Productos (${items.length})</div>
        <div class="space-y-1.5">${itemsHtml}</div>
      </div>

      <div class="space-y-1.5">
        <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Desglose de Pago</div>
        <div class="space-y-1.5">${pagosHtml}</div>
      </div>

      ${cambiosHtml}

      ${(montoEnvio > 0 || descFavor > 0 || vuelto > 0 || sobrepago > 0 || (n.esCredito && Number(n.saldoPendienteUsd || 0) > 0.01)) ? `
        <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1 text-[11px] font-mono-ve font-bold">
          ${montoEnvio > 0 ? `<div class="flex justify-between text-sky-900"><span>Envío / Delivery (${escaparHtml(env?.agencia || "Envío")}):</span><span>+${sim}${formatearMilesComa(montoEnvio)}</span></div>` : ""}
          ${descFavor > 0 ? `<div class="flex justify-between text-emerald-800"><span>Saldo a favor aplicado:</span><span>-${sim}${formatearMilesComa(descFavor)}</span></div>` : ""}
          ${vuelto > 0 ? `<div class="flex justify-between text-sky-800"><span>Vuelto entregado${n.metodoVuelto ? ` (${escaparHtml(n.metodoVuelto)})` : ""}:</span><span>${sim}${formatearMilesComa(vuelto)}${vueltoBs > 0 ? ` (Bs. ${formatearMilesComa(vueltoBs)})` : ""}</span></div>` : ""}
          ${sobrepago > 0 ? `<div class="flex justify-between text-emerald-800"><span>Sobrepago a favor${n.sobrepagoMetodo ? ` (${escaparHtml(n.sobrepagoMetodo)})` : ""}:</span><span>+${sim}${formatearMilesComa(sobrepago)}</span></div>` : ""}
          ${n.esCredito && Number(n.saldoPendienteUsd || 0) > 0.01 ? `<div class="flex justify-between text-amber-900"><span>Pendiente a crédito (${escaparHtml(labelMonedaDeuda(n.monedaCredito))}):</span><span>${simboloMonedaDeuda(n.monedaCredito)}${formatearMilesComa(n.saldoPendienteUsd)}</span></div>` : ""}
        </div>
      ` : ""}
    `;

    modalDesglose.classList.remove("hidden");
  }

  root.querySelector("#btnCerrarVisorSimple").addEventListener("click", () => {
    modalVisorSimple.classList.add("hidden");
  });
  modalVisorSimple.addEventListener("click", (e) => {
    if (e.target === modalVisorSimple) modalVisorSimple.classList.add("hidden");
  });

  async function abrirVisorSimple(compId, titulo = "Comprobante") {
    const body = root.querySelector("#bodyVisorSimple");
    const btnDesc = root.querySelector("#btnDescargarVisorSimple");
    root.querySelector("#titVisorSimple").textContent = titulo;
    body.innerHTML = `<div class="py-8 text-xs font-bold text-slate-500">Cargando comprobante...</div>`;
    modalVisorSimple.classList.remove("hidden");

    try {
      let data = cacheComprobantes.get(compId);
      if (!data) {
        const snap = await getDoc(doc(refs.comprobantes(), compId));
        if (!snap.exists()) {
          body.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">Comprobante no encontrado.</div>`;
          return;
        }
        data = snap.data();
        cacheComprobantes.set(compId, data);
      }
      btnDesc.href = data.dataUrl;
      btnDesc.download = data.nombreArchivo || `${compId}.${data.tipoArchivo === "pdf" ? "pdf" : "jpg"}`;
      if (data.tipoArchivo === "pdf" || data.tipo === "pdf") {
        body.innerHTML = `<iframe src="${data.dataUrl}" class="w-full h-[60vh] rounded-xl border border-slate-300 bg-white"></iframe>`;
      } else {
        body.innerHTML = `<img src="${data.dataUrl}" alt="Comprobante" class="max-h-[65vh] w-auto object-contain rounded-xl shadow" />`;
      }
    } catch (err) {
      body.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">${escaparHtml(err.message)}</div>`;
    }
  }

  function cumpleFiltroFecha(fechaIso = "") {
    if (!fechaIso) return !rangoDesdeIso && !rangoHastaIso;
    if (rangoDesdeIso && fechaIso < rangoDesdeIso) return false;
    if (rangoHastaIso && fechaIso > rangoHastaIso) return false;
    return true;
  }

  function esEditableHoy(n) {
    if (!n || n.anulada || n.cierreId || tieneAbonosRegistrados(n)) return false;
    const hoyLocal = obtenerFechaLocalIso();
    const jornadaActiva = state.empresa?.jornadaActivaId || hoyLocal;
    if (n.jornadaId && jornadaActiva) return n.jornadaId === jornadaActiva;
    return (n.fechaIso || "") === hoyLocal;
  }

  function clasificarEstadoCaptureNota(n) {
    const pagos = Array.isArray(n?.pagos) ? n.pagos : [];
    const totalPagado = pagos.reduce((acc, p) => acc + Number(p.montoCanal ?? p.montoUsd ?? 0), 0);
    const saldoPend = Number(n?.saldoPendienteUsd || 0);
    const conCap = pagos.filter((p) => Boolean(p.comprobanteId || p.tieneCapture)).length;

    if (conCap > 0) {
      return {
        estado: "con_capture",
        conCap,
        badgeHtml: `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900">🟢 Con comprobante (${conCap})</span>`
      };
    }
    if (totalPagado > 0.01 || saldoPend <= 0.01) {
      return {
        estado: "sin_capture",
        conCap: 0,
        badgeHtml: `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">🟡 Sin comprobante</span>`
      };
    }
    return {
      estado: "sin_pago",
      conCap: 0,
      badgeHtml: `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">🔴 Sin pago adjunto</span>`
    };
  }

  function calcularResumenEdicion() {
    const sim = simboloCanalNota(notaEnEdicion);
    const subtotalProdUsd = redondear2(
      itemsEdicion.reduce((acc, it) => acc + Number(it.cantidad || 0) * Number(it.precioUsd || 0), 0)
    );
    const cargoEnvioFijo = redondear2(Number(notaEnEdicion?.montoEnvioCanal ?? notaEnEdicion?.montoEnvioUsd ?? 0));
    const totalUsd = redondear2(subtotalProdUsd + cargoEnvioFijo);
    const docAnterior = normalizarIdVE(notaEnEdicion?.cliente?.documento || "");
    const docCli = normalizarIdVE(root.querySelector("#editCliDoc")?.value || notaEnEdicion?.cliente?.documento || "");
    const esClienteReal = Boolean(docCli && docCli !== "V-00000000");
    const mismoCliente = Boolean(esClienteReal && docCli === docAnterior);
    const descFavorPrevio = redondear2(Number(notaEnEdicion?.saldoFavorAplicadoCanal ?? notaEnEdicion?.saldoFavorAplicadoUsd ?? 0));
    const descFavorNuevo = mismoCliente ? redondear2(Math.min(descFavorPrevio, totalUsd)) : 0;
    const objetivoHoy = Math.max(0, redondear2(totalUsd - descFavorNuevo));
    const pagadoHoy = redondear2(pagosEdicion.reduce((acc, p) => acc + Number(p.montoUsd || 0), 0));
    const restante = Math.max(0, redondear2(objetivoHoy - pagadoHoy));
    const excedente = Math.max(0, redondear2(pagadoHoy - objetivoHoy));
    const esCre = root.querySelector("#editCondicion").value === "credito";

    root.querySelector("#editTotalUsd").textContent = `${sim}${formatearMilesComa(totalUsd)}`;
    const partesMeta = [];
    if (cargoEnvioFijo > 0.005) partesMeta.push(`Incluye envío: ${sim}${formatearMilesComa(cargoEnvioFijo)}`);
    if (descFavorNuevo > 0.01) partesMeta.push(`Saldo a favor: -${sim}${formatearMilesComa(descFavorNuevo)} • Neto: ${sim}${formatearMilesComa(objetivoHoy)}`);
    else if (descFavorPrevio > 0.01 && !mismoCliente) partesMeta.push("Al cambiar de cliente se devuelve el saldo a favor previo al cliente original.");
    root.querySelector("#editNetoMeta").textContent = partesMeta.join(" • ");

    root.querySelector("#editLblRestante").textContent = esCre ? "Quedará a crédito:" : "Restante por cubrir:";
    const valRestEl = root.querySelector("#editValRestante");
    valRestEl.textContent = `${sim}${formatearMilesComa(restante)}`;
    valRestEl.className = esCre
      ? "font-mono-ve text-amber-800"
      : (restante <= 0.01 ? "font-mono-ve text-emerald-700" : "font-mono-ve text-rose-600");

    const panelExc = root.querySelector("#editPanelExcedente");
    const btnExcVuelto = root.querySelector("#btnEditExcVuelto");
    const btnExcFavor = root.querySelector("#btnEditExcFavor");

    if (excedente > 0.01) {
      if (!esClienteReal) modoExcedenteEdit = "vuelto";
      root.querySelector("#editExcedenteUsd").textContent = `${sim}${formatearMilesComa(excedente)}`;
      btnExcFavor.classList.toggle("hidden", !esClienteReal);
      if (modoExcedenteEdit === "vuelto") {
        btnExcVuelto.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-sky-700 text-white cursor-pointer";
        btnExcFavor.className = `${esClienteReal ? "" : "hidden "}py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer`;
      } else {
        btnExcFavor.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-emerald-700 text-white cursor-pointer";
        btnExcVuelto.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer";
      }
      panelExc.classList.remove("hidden");
    } else {
      panelExc.classList.add("hidden");
    }

    return {
      subtotalProdUsd,
      cargoEnvioFijo,
      totalUsd,
      docCli,
      esClienteReal,
      descFavorPrevio,
      descFavorNuevo,
      objetivoHoy,
      pagadoHoy,
      restante,
      excedente,
      esCre
    };
  }

  root.querySelector("#btnEditExcVuelto").addEventListener("click", () => {
    modoExcedenteEdit = "vuelto";
    calcularResumenEdicion();
  });

  root.querySelector("#btnEditExcFavor").addEventListener("click", () => {
    modoExcedenteEdit = "favor";
    calcularResumenEdicion();
  });

  root.querySelector("#btnIgualarPagoEdit").addEventListener("click", () => {
    const res = calcularResumenEdicion();
    if (!pagosEdicion.length) {
      pagosEdicion = [{ metodo: "Efectivo USD", montoUsd: res.objetivoHoy, referencia: "" }];
    } else {
      pagosEdicion = [{ ...pagosEdicion[0], montoUsd: res.objetivoHoy }];
    }
    renderPagosEdicion();
  });

  function renderItemsEdicion() {
    const cont = root.querySelector("#listaItemsEditar");
    const sim = simboloCanalNota(notaEnEdicion);
    if (!itemsEdicion.length) {
      cont.innerHTML = `<div class="text-xs text-rose-700 font-bold py-3 text-center">La nota debe tener al menos 1 ítem.</div>`;
      calcularResumenEdicion();
      return;
    }

    cont.innerHTML = itemsEdicion.map((it, idx) => `
      <div class="p-2.5 rounded-xl bg-white border border-slate-200 flex flex-wrap items-center justify-between gap-2" data-eidx="${idx}">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5 flex-wrap">
            <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(it.codigo || it.id)}</span>
            ${it.talla ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-900">${escaparHtml(it.talla)}</span>` : ""}
            ${it.colorProducto ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(it.colorProducto)}</span>` : ""}
          </div>
          <div class="text-[11px] font-semibold text-slate-600 truncate">${escaparHtml(it.descripcion || "")}</div>
        </div>
        <div class="flex items-center gap-1.5">
          <label class="text-[10px] font-bold text-slate-500">Cant:</label>
          <input type="number" min="1" value="${it.cantidad}" class="inp-ecant w-14 bg-slate-50 border border-slate-300 rounded-lg px-1.5 py-1 text-xs font-mono-ve font-extrabold text-center" />
          <label class="text-[10px] font-bold text-slate-500">${sim}/u:</label>
          <input type="text" inputmode="decimal" value="${formatearMilesComa(it.precioUsd)}" class="inp-eprec w-24 bg-slate-50 border border-slate-300 rounded-lg px-1.5 py-1 text-xs font-mono-ve font-bold text-right" />
          <button type="button" class="btn-erm-item text-xs font-bold text-rose-600 px-1.5 cursor-pointer">✕</button>
        </div>
      </div>
    `).join("");
    calcularResumenEdicion();
  }

  function renderPagosEdicion() {
    const cont = root.querySelector("#editPagosLista");
    cont.innerHTML = pagosEdicion.map((p, idx) => `
      <div class="flex items-center gap-1.5" data-epidx="${idx}">
        <select class="sel-emet flex-1 min-w-0 bg-white border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-bold">
          ${METODOS_PAGO.map((m) => `<option value="${m}" ${p.metodo === m ? "selected" : ""}>${m}</option>`).join("")}
        </select>
        <input type="text" value="${escaparHtml(p.referencia || "")}" placeholder="Ref." class="inp-epref w-20 bg-white border border-slate-300 rounded-lg px-1.5 py-1.5 text-[11px] font-mono-ve font-bold" />
        <input type="text" inputmode="decimal" value="${formatearMilesComa(p.montoUsd)}" class="inp-epmonto w-24 sm:w-28 bg-white border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-mono-ve font-bold text-right" />
        ${pagosEdicion.length > 1 ? `<button type="button" class="btn-erm-pago text-xs font-bold text-rose-600 px-1 cursor-pointer">✕</button>` : ""}
      </div>
    `).join("");
    calcularResumenEdicion();
  }

  function abrirEdicionNota(n) {
    if (!esEditableHoy(n)) {
      return alert("Solo se pueden editar notas de la jornada activa sin cerrar, sin anular y sin abonos registrados.");
    }
    notaEnEdicion = n;
    itemsEdicion = (n.items || []).map((it) => {
      const pid = it.prodId || it.id;
      const prodCat = catalogo.find((c) => c.id === pid);
      const costoRef = Number(it.costoUsd || 0) > 0 ? Number(it.costoUsd) : Number(prodCat?.costoUsd || 0);
      return { ...it, precioUsd: Number(it.precioCanal ?? it.precioUsd ?? 0), costoUsd: costoRef };
    });
    pagosEdicion = (n.pagos && n.pagos.length)
      ? n.pagos.map((p) => ({ ...p, montoUsd: Number(p.montoCanal ?? p.montoUsd ?? 0) }))
      : [{ metodo: "Efectivo USD", montoUsd: 0, referencia: "" }];
    modoExcedenteEdit = Number(n.sobrepagoCanal ?? n.sobrepagoUsd ?? 0) > 0.01 ? "favor" : "vuelto";

    const docActual = n.cliente?.documento && n.cliente.documento !== "V-00000000" ? n.cliente.documento : "";
    const nomActual = n.cliente?.nombre && n.cliente.nombre !== "Consumidor Final" ? n.cliente.nombre : "";
    root.querySelector("#editCliDoc").value = docActual;
    root.querySelector("#editCliNom").value = nomActual;

    root.querySelector("#titEditarNota").textContent = `Editando Nota #${n.folio || n.id} (${n.cliente?.nombre || "Consumidor Final"})`;
    root.querySelector("#editCondicion").value = n.esCredito ? "credito" : "contado";
    root.querySelector("#editDiasCredito").value = Number(n.diasCredito || 15);
    actualizarVisibilidadDiasCreditoEdit();
    root.querySelector("#panelEditarNota").classList.remove("hidden");
    renderItemsEdicion();
    renderPagosEdicion();
    root.querySelector("#panelEditarNota").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function cerrarEdicionNota() {
    notaEnEdicion = null;
    itemsEdicion = [];
    pagosEdicion = [];
    modoExcedenteEdit = "vuelto";
    root.querySelector("#panelEditarNota").classList.add("hidden");
  }

  root.querySelector("#btnCerrarEditarNota").addEventListener("click", cerrarEdicionNota);
  root.querySelector("#editCondicion").addEventListener("change", () => {
    actualizarVisibilidadDiasCreditoEdit();
    calcularResumenEdicion();
  });

  root.querySelector("#editCliDoc").addEventListener("input", (e) => {
    const inpNom = root.querySelector("#editCliNom");
    const cli = buscarClientePorDocumentoFlexible(e.target.value);
    if (cli && cli.nombre) {
      inpNom.value = cli.nombre;
    }
    calcularResumenEdicion();
  });

  root.querySelector("#listaItemsEditar").addEventListener("focusin", (e) => {
    if (e.target.classList.contains("inp-eprec")) fijarCursorAlFinal(e.target);
  });
  root.querySelector("#listaItemsEditar").addEventListener("input", (e) => {
    const row = e.target.closest("[data-eidx]");
    if (!row) return;
    const idx = Number(row.dataset.eidx);
    if (e.target.classList.contains("inp-ecant")) {
      itemsEdicion[idx].cantidad = Math.max(1, parseInt(e.target.value, 10) || 1);
    } else if (e.target.classList.contains("inp-eprec")) {
      const res = formatearTextoEnInputConComa(e.target);
      itemsEdicion[idx].precioUsd = res.valor;
    }
    calcularResumenEdicion();
  });
  root.querySelector("#listaItemsEditar").addEventListener("click", (e) => {
    if (e.target.classList.contains("inp-eprec")) { fijarCursorAlFinal(e.target); return; }
    if (!e.target.closest(".btn-erm-item")) return;
    const row = e.target.closest("[data-eidx]");
    if (!row) return;
    itemsEdicion.splice(Number(row.dataset.eidx), 1);
    renderItemsEdicion();
  });

  root.querySelector("#editPagosLista").addEventListener("focusin", (e) => {
    if (e.target.classList.contains("inp-epmonto")) fijarCursorAlFinal(e.target);
  });
  root.querySelector("#editPagosLista").addEventListener("change", (e) => {
    const row = e.target.closest("[data-epidx]");
    if (!row) return;
    if (e.target.classList.contains("sel-emet")) pagosEdicion[Number(row.dataset.epidx)].metodo = e.target.value;
  });
  root.querySelector("#editPagosLista").addEventListener("input", (e) => {
    const row = e.target.closest("[data-epidx]");
    if (!row) return;
    const idx = Number(row.dataset.epidx);
    if (e.target.classList.contains("inp-epmonto")) {
      const res = formatearTextoEnInputConComa(e.target);
      pagosEdicion[idx].montoUsd = res.valor;
      calcularResumenEdicion();
    } else if (e.target.classList.contains("inp-epref")) {
      pagosEdicion[idx].referencia = e.target.value.trim();
    }
  });
  root.querySelector("#editPagosLista").addEventListener("click", (e) => {
    if (e.target.classList.contains("inp-epmonto")) { fijarCursorAlFinal(e.target); return; }
    if (!e.target.closest(".btn-erm-pago")) return;
    const row = e.target.closest("[data-epidx]");
    if (!row) return;
    pagosEdicion.splice(Number(row.dataset.epidx), 1);
    renderPagosEdicion();
  });
  root.querySelector("#btnAddPagoEdit").addEventListener("click", () => {
    if (pagosEdicion.length >= 4) return alert("Máximo 4 formas de pago.");
    const res = calcularResumenEdicion();
    pagosEdicion.push({ metodo: "Pago Móvil Bs.", montoUsd: res.restante, referencia: "" });
    renderPagosEdicion();
  });

  root.querySelector("#btnGuardarEdicionNota").addEventListener("click", async () => {
    if (guardandoEdicion || !notaEnEdicion) return;
    if (!itemsEdicion.length) return alert("Agrega al menos un producto a la nota.");
    if (!esEditableHoy(notaEnEdicion)) {
      return alert("Esta nota ya no pertenece a la jornada activa, está cerrada o ya tiene abonos.");
    }

    const docEditado = normalizarIdVE(root.querySelector("#editCliDoc").value) || "V-00000000";
    const nomEditado = root.querySelector("#editCliNom").value.trim() || "Consumidor Final";
    const esClienteRealEdit = Boolean(docEditado && docEditado !== "V-00000000");

    const cliRegistrado = esClienteRealEdit ? buscarClientePorDocumentoFlexible(docEditado) : null;
    if (cliRegistrado && cliRegistrado.nombre) {
      if (normalizarTextoComparacion(nomEditado) !== normalizarTextoComparacion(cliRegistrado.nombre)) {
        return alert(
          `El nombre del cliente no corresponde a la cédula registrada.\n\n` +
          `• Cédula / RIF: ${cliRegistrado.id || docEditado}\n` +
          `• Nombre registrado: ${cliRegistrado.nombre}`
        );
      }
    }

    const res = calcularResumenEdicion();
    const { subtotalProdUsd, totalUsd, descFavorPrevio, descFavorNuevo, restante, excedente, esCre } = res;
    const diasCre = esCre ? Math.max(1, parseInt(root.querySelector("#editDiasCredito").value, 10) || 15) : 0;
    const sim = simboloCanalNota(notaEnEdicion);

    const tarifaNota = notaEnEdicion.tarifaVentaModo || "USDT";
    const tasasLive = obtenerTasasActivasArchivo(state);
    const tasaBcv = Number(notaEnEdicion.tasaBcvUsada || tasasLive.bcv || 0);
    const tasaUsdt = Number(notaEnEdicion.tasaUsdtUsada || tasasLive.usdt || 0);
    const tasaEur = Number(notaEnEdicion.tasaEurUsada || tasasLive.eur || 0);
    const tasasNotaObj = { bcv: tasaBcv, usdt: tasaUsdt, eur: tasaEur };
    const tasaCanal = tarifaNota === "EUR"
      ? (tasaEur > 0 ? tasaEur : tasaBcv)
      : (tarifaNota === "USDT" ? (tasaUsdt > 0 ? tasaUsdt : tasaBcv) : (tasaBcv > 0 ? tasaBcv : tasaUsdt));

    const tasaParaPagoEdit = (p) => {
      const m = String(p.metodo || "").toLowerCase();
      if (m.includes("eur")) return tasaEur > 0 ? tasaEur : tasaCanal;
      if (m.includes("bs")) {
        const modoBs = p.tasaBsModo || tarifaNota || "BCV";
        if (modoBs === "EUR") return tasaEur > 0 ? tasaEur : tasaBcv;
        if (modoBs === "USDT") return tasaUsdt > 0 ? tasaUsdt : tasaBcv;
        return tasaBcv > 0 ? tasaBcv : tasaUsdt;
      }
      return tasaCanal;
    };

    if (!esCre && restante > 0.01) {
      return alert(`Faltan ${sim}${formatearMilesComa(restante)} por cubrir o cambia la condición a Crédito.`);
    }
    if (esCre && restante > 0.01 && !esClienteRealEdit) {
      return alert("Para dejar saldo a Crédito la nota debe tener una Cédula o RIF real.");
    }

    const folioEdit = notaEnEdicion.folio || notaEnEdicion.id;
    const totalPrevio = Number(notaEnEdicion.totalCanal ?? notaEnEdicion.totalUsd ?? 0);

    const auth = await solicitarAutorizacionPin(state, {
      modulo: "archivo",
      accion: `Autorizar edición de Nota #${folioEdit}`,
      detalle: `Total: ${sim}${formatearMilesComa(totalPrevio)} → ${sim}${formatearMilesComa(totalUsd)} • Cliente: ${nomEditado}`,
      permitirLote: false
    });
    if (!auth.autorizado) return;

    const ahoraEdicion = Date.now();
    let pagosLimpios = pagosEdicion
      .filter((p) => Number(p.montoUsd) > 0 || Boolean(p.comprobanteId))
      .map((p) => {
        const usd = redondear2(Number(p.montoUsd || 0));
        const tPago = tasaParaPagoEdit(p);
        const bsCalc = (esMetodoBs(p.metodo) || esMetodoEur(p.metodo))
          ? (tPago > 0 ? redondear2(usd * tPago) : redondear2(Number(p.montoBs || 0)))
          : 0;
        const tUsdtCobro = Number(p.tasaUsdtAlCobro || tasaUsdt || 0);
        const usdtAlCobro = calcularUsdtAlCobroPago({
          metodo: p.metodo,
          montoUsd: usd,
          montoBs: bsCalc,
          tasaUsdt: tUsdtCobro
        });

        const obj = {
          metodo: p.metodo,
          montoCanal: usd,
          montoUsd: usd,
          montoBs: bsCalc,
          usdtAlCobro,
          tasaUsdtAlCobro: tUsdtCobro,
          tsCobro: Number(p.tsCobro || notaEnEdicion.creadoTs || ahoraEdicion),
          referencia: String(p.referencia || "").trim(),
          tieneCapture: Boolean(p.tieneCapture || p.comprobanteId),
          comprobanteId: p.comprobanteId || "",
          captureTipo: p.captureTipo || "",
          captureNombre: p.captureNombre || ""
        };
        if (esMetodoBs(p.metodo)) {
          obj.tasaBsModo = p.tasaBsModo || tarifaNota;
        }
        return obj;
      });

    const vueltoEntregadoUsd = excedente > 0.01 && modoExcedenteEdit === "vuelto" ? excedente : 0;
    const sobrepagoNuevo = excedente > 0.01 && modoExcedenteEdit === "favor" && esClienteRealEdit ? excedente : 0;

    if (vueltoEntregadoUsd > 0.01 && pagosLimpios.length) {
      let porRestar = vueltoEntregadoUsd;
      const ordenIndices = pagosLimpios
        .map((p, idx) => ({ idx, esEfectivo: p.metodo.toLowerCase().includes("efectivo") }))
        .sort((a, b) => Number(b.esEfectivo) - Number(a.esEfectivo))
        .map((x) => x.idx);

      for (const i of ordenIndices) {
        if (porRestar <= 0.005) break;
        const desc = Math.min(pagosLimpios[i].montoUsd, porRestar);
        pagosLimpios[i].recibidoUsd = pagosLimpios[i].montoUsd;
        pagosLimpios[i].montoUsd = redondear2(pagosLimpios[i].montoUsd - desc);
        pagosLimpios[i].montoCanal = pagosLimpios[i].montoUsd;
        const tPago = tasaParaPagoEdit(pagosLimpios[i]);
        if ((esMetodoBs(pagosLimpios[i].metodo) || esMetodoEur(pagosLimpios[i].metodo)) && tPago > 0) {
          pagosLimpios[i].montoBs = redondear2(pagosLimpios[i].montoUsd * tPago);
        }
        pagosLimpios[i].usdtAlCobro = calcularUsdtAlCobroPago({
          metodo: pagosLimpios[i].metodo,
          montoUsd: pagosLimpios[i].montoUsd,
          montoBs: pagosLimpios[i].montoBs,
          tasaUsdt: pagosLimpios[i].tasaUsdtAlCobro
        });
        porRestar = redondear2(porRestar - desc);
      }
      pagosLimpios = pagosLimpios.filter((p) => p.montoUsd > 0.005 || Boolean(p.comprobanteId));
    }

    let sobrepagoMetodo = "";
    let sobrepagoTasaModo = tarifaNota;
    let sobrepagoNuevoOrig = 0;
    if (sobrepagoNuevo > 0.01 && pagosLimpios.length) {
      const pagoOrigen = [...pagosLimpios].reverse().find((p) => Number(p.montoUsd || 0) > 0) || pagosLimpios[0];
      sobrepagoMetodo = pagoOrigen?.metodo || "Efectivo USD";
      const metLow = String(sobrepagoMetodo).toLowerCase();
      sobrepagoTasaModo = metLow.includes("bs")
        ? (pagoOrigen?.tasaBsModo || tarifaNota || "BCV")
        : (metLow.includes("usdt") ? "USDT" : (metLow.includes("eur") ? "EUR" : tarifaNota));
      sobrepagoNuevoOrig = convertirEntreModosTasa(sobrepagoNuevo, tarifaNota, sobrepagoTasaModo, tasasNotaObj);
    }

    const cambiosAud = [];
    let huboCambioPrecio = false;
    if (Math.abs(totalPrevio - totalUsd) > 0.005) {
      cambiosAud.push({
        campo: "Total Nota",
        antes: `${sim}${formatearMilesComa(totalPrevio)}`,
        despues: `${sim}${formatearMilesComa(totalUsd)}`
      });
    }
    if ((notaEnEdicion.cliente?.nombre || "Consumidor Final") !== nomEditado) {
      cambiosAud.push({
        campo: "Cliente",
        antes: notaEnEdicion.cliente?.nombre || "Consumidor Final",
        despues: `${nomEditado} (${docEditado})`
      });
    }
    const itemsOrig = Array.isArray(notaEnEdicion.items) ? notaEnEdicion.items : [];
    const mapaOrig = new Map(itemsOrig.map((it) => [it.prodId || it.id || it.codigo, it]));
    for (const itNew of itemsEdicion) {
      const key = itNew.prodId || itNew.id || itNew.codigo;
      const itOld = mapaOrig.get(key);
      if (itOld) {
        const pOld = Number(itOld.precioCanal ?? itOld.precioUsd ?? 0);
        if (Math.abs(pOld - Number(itNew.precioUsd || 0)) > 0.005) {
          huboCambioPrecio = true;
          cambiosAud.push({
            campo: `Precio ${itNew.codigo || itNew.descripcion}`,
            antes: `${sim}${formatearMilesComa(pOld)}`,
            despues: `${sim}${formatearMilesComa(itNew.precioUsd)}`
          });
        }
        if (Number(itOld.cantidad || 0) !== Number(itNew.cantidad || 0)) {
          cambiosAud.push({
            campo: `Cant. ${itNew.codigo || itNew.descripcion}`,
            antes: `${itOld.cantidad} und`,
            despues: `${itNew.cantidad} und`
          });
        }
      }
    }
    if (Boolean(notaEnEdicion.esCredito) !== Boolean(esCre && restante > 0.01)) {
      cambiosAud.push({
        campo: "Condición",
        antes: notaEnEdicion.esCredito ? "Crédito" : "Contado",
        despues: (esCre && restante > 0.01) ? `Crédito (${diasCre}d)` : "Contado"
      });
    }

    guardandoEdicion = true;
    const btn = root.querySelector("#btnGuardarEdicionNota");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      const notaRef = doc(refs.notasEntrega(), notaEnEdicion.id);
      const notaIdEdit = notaEnEdicion.id;
      const itemsFinales = itemsEdicion.map((it) => ({
        ...it,
        cantidad: Math.max(1, Number(it.cantidad || 1)),
        precioCanal: redondear2(it.precioUsd),
        precioUsd: redondear2(it.precioUsd)
      }));
      const nombreEditor = auth.firmante?.nombre || state.sesion.usuario || "Administrador";

      await runTransaction(db, async (tx) => {
        const snap = await tx.get(notaRef);
        if (!snap.exists()) throw new Error("La nota no existe.");
        const actualData = snap.data();
        if (actualData.anulada || actualData.cierreId) throw new Error("La nota ya fue anulada o cerrada.");
        if (tieneAbonosRegistrados(actualData)) throw new Error("La nota ya tiene abonos registrados y no puede editarse.");

        const resumenProd = new Map();
        const acumular = (lista, campo) => {
          for (const it of lista) {
            const pid = it.prodId || it.id;
            const cant = Number(it.cantidad || 0);
            if (!pid || cant <= 0) continue;
            const rec = resumenProd.get(pid) || { oldAlm: 0, newAlm: 0, oldPla: 0, newPla: 0 };
            if (!usaDobleInventario || it.origen === "almacen") rec[`${campo}Alm`] += cant;
            else rec[`${campo}Pla`] += cant;
            resumenProd.set(pid, rec);
          }
        };
        acumular(actualData.items || [], "old");
        acumular(itemsFinales, "new");

        const prodSnaps = new Map();
        for (const pid of resumenProd.keys()) {
          prodSnaps.set(pid, await tx.get(doc(refs.catalogo(), pid)));
        }

        const docAnterior = normalizarIdVE(actualData.cliente?.documento || "");
        const esClienteRealAnterior = Boolean(docAnterior && docAnterior !== "V-00000000");

        let cliAnteriorRef = null;
        let cliAnteriorData = {};
        if (esClienteRealAnterior) {
          cliAnteriorRef = doc(refs.clientes(), docAnterior);
          const cliSnap = await tx.get(cliAnteriorRef);
          cliAnteriorData = cliSnap.data() || {};
        }

        let cliNuevoRef = null;
        let cliNuevoData = {};
        if (esClienteRealEdit) {
          if (docEditado === docAnterior && cliAnteriorRef) {
            cliNuevoRef = cliAnteriorRef;
            cliNuevoData = cliAnteriorData;
          } else {
            cliNuevoRef = doc(refs.clientes(), docEditado);
            const cliNuevoSnap = await tx.get(cliNuevoRef);
            cliNuevoData = cliNuevoSnap.data() || {};
          }
        }

        const favorAnteriorCli = Number(cliAnteriorData.saldoAFavorUsd ?? cliAnteriorData.saldoFavorUsd ?? 0);
        const favorNuevoCli = Number(cliNuevoData.saldoAFavorUsd ?? cliNuevoData.saldoFavorUsd ?? 0);
        const preciosNuevoCli = (cliNuevoData.preciosPorVariante && typeof cliNuevoData.preciosPorVariante === "object")
          ? { ...cliNuevoData.preciosPorVariante }
          : {};

        for (const [pid, r] of resumenProd.entries()) {
          const pData = prodSnaps.get(pid)?.data() || {};
          const curAlm = Number(pData.stockAlmacen || 0);
          const curPed = Number(pData.pedidosPlantaCount || 0);
          const payloadProd = {};
          if (r.oldAlm !== r.newAlm) payloadProd.stockAlmacen = Math.max(0, curAlm + r.oldAlm - r.newAlm);
          if (usaDobleInventario && r.oldPla !== r.newPla) {
            payloadProd.pedidosPlantaCount = Math.max(0, curPed - r.oldPla + r.newPla);
          }
          if (Object.keys(payloadProd).length) tx.set(doc(refs.catalogo(), pid), payloadProd, { merge: true });
        }

        const descPrevOrig = Number(actualData.saldoFavorDescontadoOriginal ?? actualData.saldoFavorAplicadoUsd ?? 0);
        const sobrePrevOrig = Number(actualData.sobrepagoAcreditadoOriginal ?? actualData.sobrepagoUsd ?? 0);
        const descFavorNuevoOrig = (descFavorPrevio > 0.01 && descFavorNuevo > 0.01)
          ? redondear2(descPrevOrig * Math.min(1, descFavorNuevo / descFavorPrevio))
          : 0;

        if (esClienteRealAnterior && docAnterior === docEditado && cliAnteriorRef) {
          const deltaFavor = descPrevOrig - sobrePrevOrig - descFavorNuevoOrig + sobrepagoNuevoOrig;
          const nuevoFavor = Math.max(0, redondear2(favorAnteriorCli + deltaFavor));
          const payloadCli = {
            documento: docEditado,
            nombre: nomEditado,
            saldoAFavorUsd: nuevoFavor,
            saldoFavorUsd: nuevoFavor,
            actualizadoEn: serverTimestamp()
          };
          if (sobrepagoNuevoOrig > 0.01) {
            payloadCli.saldoFavorMetodo = sobrepagoMetodo;
            payloadCli.saldoFavorTasaModo = sobrepagoTasaModo;
          } else if (nuevoFavor <= 0.01) {
            payloadCli.saldoFavorMetodo = "";
            payloadCli.saldoFavorTasaModo = "";
          } else if (!cliAnteriorData.saldoFavorTasaModo && actualData.saldoFavorOrigenModoUsado) {
            payloadCli.saldoFavorTasaModo = actualData.saldoFavorOrigenModoUsado;
          }
          tx.set(cliAnteriorRef, payloadCli, { merge: true });
        } else {
          if (esClienteRealAnterior && cliAnteriorRef && (descPrevOrig > 0.01 || sobrePrevOrig > 0.01)) {
            const nuevoFavorAnt = Math.max(0, redondear2(favorAnteriorCli + descPrevOrig - sobrePrevOrig));
            const payloadAnt = {
              saldoAFavorUsd: nuevoFavorAnt,
              saldoFavorUsd: nuevoFavorAnt,
              actualizadoEn: serverTimestamp()
            };
            if (nuevoFavorAnt <= 0.01) {
              payloadAnt.saldoFavorMetodo = "";
              payloadAnt.saldoFavorTasaModo = "";
            } else if (!cliAnteriorData.saldoFavorTasaModo && actualData.saldoFavorOrigenModoUsado) {
              payloadAnt.saldoFavorTasaModo = actualData.saldoFavorOrigenModoUsado;
            }
            tx.set(cliAnteriorRef, payloadAnt, { merge: true });
          }
          if (esClienteRealEdit && cliNuevoRef) {
            const nuevoFavorNew = Math.max(0, redondear2(favorNuevoCli - descFavorNuevoOrig + sobrepagoNuevoOrig));
            const payloadNew = {
              documento: docEditado,
              nombre: nomEditado,
              saldoAFavorUsd: nuevoFavorNew,
              saldoFavorUsd: nuevoFavorNew,
              actualizadoEn: serverTimestamp()
            };
            if (sobrepagoNuevoOrig > 0.01) {
              payloadNew.saldoFavorMetodo = sobrepagoMetodo;
              payloadNew.saldoFavorTasaModo = sobrepagoTasaModo;
            } else if (nuevoFavorNew <= 0.01) {
              payloadNew.saldoFavorMetodo = "";
              payloadNew.saldoFavorTasaModo = "";
            }
            tx.set(cliNuevoRef, payloadNew, { merge: true });
          }
        }

        const itemsEnriquecidos = itemsFinales.map((it) => {
          const pid = it.prodId || it.id;
          const pData = prodSnaps.get(pid)?.data() || {};
          const costoDef = Number(it.costoUsd || 0) > 0 ? Number(it.costoUsd) : Number(pData.costoUsd || 0);
          return { ...it, costoUsd: costoDef };
        });

        if (esModoCalzado && esClienteRealEdit && cliNuevoRef) {
          for (const it of itemsEnriquecidos) {
            const claveVar = construirClaveVariantePrecio(it);
            if (!claveVar) continue;
            const precioItem = Number(it.precioCanal ?? it.precioUsd ?? 0);
            if (precioItem <= 0) continue;
            const baseUsdtItem = extraerBaseUsdtDesdePrecioYCanal(precioItem, tarifaNota);
            if (baseUsdtItem <= 0) continue;

            preciosNuevoCli[claveVar] = {
              codigo: it.codigo || "",
              talla: it.talla || "",
              colorProducto: it.colorProducto || "",
              precioUsdt: baseUsdtItem,
              precioUsd: baseUsdtItem,
              folio: actualData.folio || folioEdit,
              actualizadoTs: ahoraEdicion
            };
          }
          if (Object.keys(preciosNuevoCli).length) {
            tx.set(cliNuevoRef, { preciosPorVariante: preciosNuevoCli }, { merge: true });
          }
        }

        const costoTotalUsd = redondear2(
          itemsEnriquecidos.reduce((acc, it) => acc + Number(it.cantidad || 0) * Number(it.costoUsd || 0), 0)
        );
        const utilidadUsd = redondear2(subtotalProdUsd - costoTotalUsd);
        const saldoPendienteUsd = esCre ? restante : 0;
        const esCreditoFinal = esCre && saldoPendienteUsd > 0.01;
        const baseTs = Number(actualData.creadoTs || Date.now());
        const venceTs = esCreditoFinal ? baseTs + diasCre * 86400000 : baseTs;
        const capCount = pagosLimpios.filter((p) => Boolean(p.comprobanteId)).length;

        tx.update(notaRef, {
          cliente: { documento: docEditado, nombre: nomEditado },
          items: itemsEnriquecidos,
          pagos: pagosLimpios,
          tieneCapturePago: capCount > 0,
          pagosConCaptureCount: capCount,
          vueltoEntregadoUsd: 0,
          vueltoEntregadoCanal: 0,
          vueltoEntregadoBs: 0,
          subtotalProductosUsd: subtotalProdUsd,
          subtotalProductosCanal: subtotalProdUsd,
          totalUsd,
          totalCanal: totalUsd,
          costoTotalUsd,
          utilidadUsd,
          saldoFavorAplicadoUsd: descFavorNuevo,
          saldoFavorAplicadoCanal: descFavorNuevo,
          saldoFavorDescontadoOriginal: descFavorNuevoOrig,
          sobrepagoUsd: sobrepagoNuevo,
          sobrepagoCanal: sobrepagoNuevo,
          sobrepagoAcreditadoOriginal: sobrepagoNuevoOrig,
          sobrepagoMetodo,
          sobrepagoTasaModo,
          esCredito: esCreditoFinal,
          diasCredito: esCreditoFinal ? diasCre : 0,
          venceTs,
          saldoPendienteUsd,
          saldoPendienteCanal: saldoPendienteUsd,
          editadaEn: serverTimestamp(),
          editadaPor: nombreEditor
        });
      });

      await registrarEventoAuditoria(state, {
        modulo: "archivo",
        categoria: huboCambioPrecio ? "precios" : "ventas",
        accion: `Nota #${folioEdit} editada`,
        resumen: `Cliente: ${nomEditado} • Total: ${sim}${formatearMilesComa(totalPrevio)} → ${sim}${formatearMilesComa(totalUsd)}.`,
        entidadId: notaIdEdit,
        entidadCodigo: `#${folioEdit}`,
        entidadNombre: nomEditado,
        cambios: cambiosAud,
        firmante: auth.firmante
      });

      cerrarEdicionNota();
      if (typeof window.NEXUS_VE_REFRESH_ALERTAS === "function") window.NEXUS_VE_REFRESH_ALERTAS();
      alert(`✓ Nota #${folioEdit} actualizada y firmada por ${nombreEditor}.`);
    } catch (err) {
      alert("No se pudo editar la nota: " + err.message);
    } finally {
      guardandoEdicion = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "🔐 Guardar Cambios en la Nota";
      }
    }
  });

  async function mostrarArchivoEnVisor(compId, titulo = "Comprobante") {
    const visorBox = root.querySelector("#visorArchivoCapture");
    const contMedia = root.querySelector("#contVisorCaptureMedia");
    const btnDesc = root.querySelector("#btnDescargarCapture");
    root.querySelector("#lblVisorCaptureNombre").textContent = titulo;
    visorBox.classList.remove("hidden");
    contMedia.innerHTML = `<div class="py-8 text-xs font-bold text-slate-500">Cargando comprobante...</div>`;

    try {
      let data = cacheComprobantes.get(compId);
      if (!data) {
        const snap = await getDoc(doc(refs.comprobantes(), compId));
        if (!snap.exists()) {
          contMedia.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">No se encontró el archivo adjunto.</div>`;
          return;
        }
        data = snap.data();
        cacheComprobantes.set(compId, data);
      }

      btnDesc.href = data.dataUrl;
      btnDesc.download = data.nombreArchivo || `${compId}.${data.tipoArchivo === "pdf" ? "pdf" : "jpg"}`;
      if (data.tipoArchivo === "pdf" || data.tipo === "pdf") {
        contMedia.innerHTML = `<iframe src="${data.dataUrl}" class="w-full h-[55vh] rounded-xl border border-slate-300 bg-white"></iframe>`;
      } else {
        contMedia.innerHTML = `<img src="${data.dataUrl}" alt="Comprobante" class="max-h-[58vh] w-auto object-contain rounded-xl shadow" />`;
      }
    } catch (err) {
      contMedia.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">Error: ${escaparHtml(err.message)}</div>`;
    }
  }

  function renderModalCapturesNota() {
    if (!notaCapturesActiva || !root.isConnected) return;
    const n = notaCapturesActiva;
    const pagos = Array.isArray(n.pagos) ? n.pagos : [];
    const cont = root.querySelector("#listaPagosCaptures");

    if (!pagos.length) {
      cont.innerHTML = `<div class="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950 font-semibold">Esta nota fue emitida a crédito sin abono inicial.</div>`;
      return;
    }

    cont.innerHTML = pagos.map((p, idx) => {
      const tieneCap = Boolean(p.comprobanteId);
      const montoPago = Number(p.montoCanal ?? p.montoUsd ?? 0);
      return `
        <div class="p-3 rounded-xl border ${tieneCap ? "bg-emerald-50/70 border-emerald-300" : "bg-amber-50/70 border-amber-300"} flex flex-wrap items-center justify-between gap-2" data-cap-pidx="${idx}">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-extrabold text-slate-900">${escaparHtml(p.metodo || "Pago")}</span>
              <span class="font-mono-ve font-extrabold text-emerald-800">${simboloCanalNota(n)}${formatearMilesComa(montoPago)}</span>
              ${p.montoBs > 0 && String(p.metodo || "").includes("Bs") ? `<span class="font-mono-ve text-[10px] font-bold text-slate-600">(Bs. ${formatearMilesComa(p.montoBs)})</span>` : ""}
              ${p.referencia ? `<span class="font-mono-ve text-[10px] font-bold px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700">Ref: ${escaparHtml(p.referencia)}</span>` : ""}
            </div>
            <div class="text-[11px] font-bold mt-0.5 ${tieneCap ? "text-emerald-800" : "text-amber-900"}">
              ${tieneCap ? `✓ Comprobante adjunto: ${escaparHtml(p.captureNombre || "Soporte")}` : "⚠️ Sin comprobante adjunto todavía"}
            </div>
          </div>

          <div class="flex items-center gap-1.5 shrink-0">
            <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" class="inp-dif-cap hidden" />
            ${tieneCap ? `
              <button type="button" class="btn-ver-cap-modal px-3 py-1.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-extrabold cursor-pointer">👁 Ver</button>
              <button type="button" class="btn-subir-cap-modal px-2.5 py-1.5 rounded-xl bg-white border border-slate-300 text-slate-700 text-[11px] font-bold cursor-pointer">↻ Cambiar</button>
            ` : `
              <button type="button" class="btn-subir-cap-modal px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-extrabold cursor-pointer">📎 Adjuntar</button>
            `}
          </div>
        </div>
      `;
    }).join("");
  }

  function abrirModalCaptures(n) {
    notaCapturesActiva = n;
    root.querySelector("#titModalCaptures").textContent = `Nota #${n.folio || n.id} • ${n.cliente?.nombre || "Cliente"}`;
    root.querySelector("#visorArchivoCapture").classList.add("hidden");
    renderModalCapturesNota();
    modalCaptures.classList.remove("hidden");

    const primerCap = (n.pagos || []).find((p) => Boolean(p.comprobanteId));
    if (primerCap?.comprobanteId) {
      mostrarArchivoEnVisor(primerCap.comprobanteId, `${primerCap.metodo} (${simboloCanalNota(n)}${formatearMilesComa(primerCap.montoCanal ?? primerCap.montoUsd)})`);
    }
  }

  root.querySelector("#btnCerrarModalCaptures").addEventListener("click", () => {
    notaCapturesActiva = null;
    modalCaptures.classList.add("hidden");
  });
  modalCaptures.addEventListener("click", (e) => {
    if (e.target === modalCaptures) { notaCapturesActiva = null; modalCaptures.classList.add("hidden"); }
  });

  root.querySelector("#listaPagosCaptures").addEventListener("click", (e) => {
    const row = e.target.closest("[data-cap-pidx]");
    if (!row || !notaCapturesActiva) return;
    const pago = notaCapturesActiva.pagos?.[Number(row.dataset.capPidx)];
    if (!pago) return;
    if (e.target.closest(".btn-ver-cap-modal") && pago.comprobanteId) {
      mostrarArchivoEnVisor(pago.comprobanteId, `${pago.metodo} (${simboloCanalNota(notaCapturesActiva)}${formatearMilesComa(pago.montoCanal ?? pago.montoUsd)})`);
    } else if (e.target.closest(".btn-subir-cap-modal")) {
      row.querySelector(".inp-dif-cap")?.click();
    }
  });

  root.querySelector("#listaPagosCaptures").addEventListener("change", async (e) => {
    if (!e.target.classList.contains("inp-dif-cap") || !notaCapturesActiva) return;
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const row = e.target.closest("[data-cap-pidx]");
    const idx = Number(row.dataset.capPidx);
    const n = notaCapturesActiva;
    const pago = n.pagos?.[idx];
    if (!pago) return;

    try {
      const res = await procesarArchivoComprobante(file);
      const now = Date.now();
      const compId = `COMP-${n.folio || n.id}-P${idx + 1}-${now}`;

      await setDoc(doc(refs.comprobantes(), compId), {
        id: compId,
        origenTipo: "nota_entrega",
        notaId: n.id,
        folio: n.folio || n.id,
        pagoIndex: idx,
        metodo: pago.metodo || "Pago",
        montoUsd: Number(pago.montoCanal ?? pago.montoUsd ?? 0),
        referencia: pago.referencia || "",
        tipoArchivo: res.tipo,
        nombreArchivo: res.nombreArchivo,
        kb: res.kb,
        dataUrl: res.dataUrl,
        clienteNombre: n.cliente?.nombre || "Cliente",
        clienteDoc: n.cliente?.documento || "",
        creadoTs: now,
        fechaIso: obtenerFechaLocalIso(now),
        usuario: state.sesion?.usuario || "Administrador",
        creadoEn: serverTimestamp()
      });

      const nuevosPagos = n.pagos.map((p, i) => (
        i === idx ? { ...p, tieneCapture: true, comprobanteId: compId, captureTipo: res.tipo, captureNombre: res.nombreArchivo } : p
      ));
      const capCount = nuevosPagos.filter((p) => Boolean(p.comprobanteId)).length;

      await updateDoc(doc(refs.notasEntrega(), n.id), {
        pagos: nuevosPagos,
        tieneCapturePago: capCount > 0,
        pagosConCaptureCount: capCount
      });

      n.pagos = nuevosPagos;
      n.tieneCapturePago = capCount > 0;
      n.pagosConCaptureCount = capCount;
      cacheComprobantes.set(compId, { tipoArchivo: res.tipo, nombreArchivo: res.nombreArchivo, dataUrl: res.dataUrl });

      renderModalCapturesNota();
      render();
      await mostrarArchivoEnVisor(compId, `${pago.metodo} (${simboloCanalNota(n)}${formatearMilesComa(pago.montoCanal ?? pago.montoUsd)})`);
    } catch (err) {
      alert(err.message);
    }
  });

  function actualizarControlesModalEnvioUI() {
    root.querySelectorAll(".btn-pick-envtipo").forEach((b) => {
      const act = b.dataset.envtipo === envTipoDraft;
      b.className = act
        ? "btn-pick-envtipo py-1.5 rounded-lg text-[11px] font-extrabold bg-indigo-700 text-white cursor-pointer"
        : "btn-pick-envtipo py-1.5 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer";
    });
    const lblAg = root.querySelector("#lblModalEnvAgencia");
    if (lblAg) lblAg.textContent = envAgenciaDraft;

    root.querySelectorAll(".btn-pick-envmod").forEach((b) => {
      const act = b.dataset.envmod === envModalidadDraft;
      b.className = act
        ? "btn-pick-envmod py-1 rounded-lg text-[10px] font-extrabold bg-slate-900 text-white cursor-pointer"
        : "btn-pick-envmod py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer";
    });

    root.querySelectorAll(".btn-pick-envest").forEach((b) => {
      const act = b.dataset.envest === envEstadoDraft;
      const clsAct = envEstadoDraft === "entregado"
        ? "bg-emerald-700 text-white"
        : (envEstadoDraft === "enviado" ? "bg-indigo-700 text-white" : "bg-amber-600 text-white");
      b.className = act
        ? `btn-pick-envest py-1 rounded-lg text-[10px] font-extrabold ${clsAct} cursor-pointer`
        : "btn-pick-envest py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer";
    });
  }

  function pintarLogoFichaEntrega() {
    const emp = state.empresa || {};
    const nombre = emp.nombre || state.sesion?.nombreEmpresa || "VE";
    const logo = emp.logoPlataformaBase64 || emp.logoBase64 || empUrl(emp) || "";
    const slot = root.querySelector("#logoFichaEntrega");
    if (!slot) return;
    if (logo) {
      slot.className = "w-9 h-9 rounded-xl bg-white border border-slate-200 flex items-center justify-center shrink-0 overflow-hidden";
      slot.innerHTML = `<img src="${escaparHtml(logo)}" alt="Logo" class="w-full h-full object-contain" />`;
    } else {
      slot.className = "w-9 h-9 rounded-xl bg-slate-900 text-white font-extrabold text-xs flex items-center justify-center shrink-0";
      slot.textContent = String(nombre).trim().slice(0, 2).toUpperCase() || "VE";
    }
  }

  function abrirModalEnvio(n) {
    notaEnvioActivo = n;
    const env = n.envio || {};
    pintarLogoFichaEntrega();
    root.querySelector("#titModalEnvio").textContent = `Nota #${n.folio || n.id} • ${n.cliente?.nombre || "Cliente"}`;
    envTipoDraft = env.tipo === "delivery" ? "delivery" : "nacional";
    envAgenciaDraft = env.agencia && AGENCIAS_ENVIO.includes(env.agencia)
      ? env.agencia
      : (envTipoDraft === "delivery" ? "Delivery Local" : "MRW");
    envModalidadDraft = env.modalidadPagoEnvio || "cod";
    envEstadoDraft = env.estadoEnvio || (env.guia ? "enviado" : "por_despachar");

    root.querySelector("#envDestino").value = env.destino || "";
    root.querySelector("#envDestinatario").value = env.destinatario || n.cliente?.nombre || "";
    root.querySelector("#envCedula").value = env.cedulaDestinatario || (n.cliente?.documento !== "V-00000000" ? n.cliente?.documento || "" : "");
    root.querySelector("#envTelefono").value = env.telefono || "";
    root.querySelector("#envGuia").value = env.guia || "";
    actualizarControlesModalEnvioUI();
    modalEnvio.classList.remove("hidden");
  }

  function cerrarModalEnvio() {
    notaEnvioActivo = null;
    root.querySelector("#menuModalEnvAgencia")?.classList.add("hidden");
    modalEnvio.classList.add("hidden");
  }

  root.querySelector("#btnCerrarModalEnvio").addEventListener("click", cerrarModalEnvio);
  root.querySelector("#btnCancelarModalEnvio").addEventListener("click", cerrarModalEnvio);
  modalEnvio.addEventListener("click", (e) => { if (e.target === modalEnvio) cerrarModalEnvio(); });

  root.querySelectorAll(".btn-pick-envtipo").forEach((b) => {
    b.addEventListener("click", () => {
      envTipoDraft = b.dataset.envtipo || "nacional";
      if (envTipoDraft === "delivery") envAgenciaDraft = "Delivery Local";
      else if (envAgenciaDraft === "Delivery Local") envAgenciaDraft = "MRW";
      actualizarControlesModalEnvioUI();
    });
  });

  root.querySelector("#btnToggleModalEnvAgencia").addEventListener("click", (e) => {
    e.stopPropagation();
    root.querySelector("#menuModalEnvAgencia")?.classList.toggle("hidden");
  });

  root.querySelector("#menuModalEnvAgencia").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-pick-modal-envag");
    if (!btn) return;
    envAgenciaDraft = btn.dataset.envag || "MRW";
    if (envAgenciaDraft === "Delivery Local") envTipoDraft = "delivery";
    else envTipoDraft = "nacional";
    root.querySelector("#menuModalEnvAgencia")?.classList.add("hidden");
    actualizarControlesModalEnvioUI();
  });

  root.querySelectorAll(".btn-pick-envmod").forEach((b) => {
    b.addEventListener("click", () => {
      envModalidadDraft = b.dataset.envmod || "cod";
      actualizarControlesModalEnvioUI();
    });
  });

  root.querySelectorAll(".btn-pick-envest").forEach((b) => {
    b.addEventListener("click", () => {
      envEstadoDraft = b.dataset.envest || "por_despachar";
      actualizarControlesModalEnvioUI();
    });
  });

  function construirTextoFichaEntrega() {
    const empNombre = state.empresa?.nombre || state.sesion?.nombreEmpresa || "Empresa";
    const empRif = state.empresa?.rif || "";
    const agencia = envAgenciaDraft;
    const destino = root.querySelector("#envDestino").value.trim();
    const dest = root.querySelector("#envDestinatario").value.trim();
    const ced = root.querySelector("#envCedula").value.trim().toUpperCase();
    const tel = root.querySelector("#envTelefono").value.trim();
    const guia = root.querySelector("#envGuia").value.trim().toUpperCase();
    const modTxt = envModalidadDraft === "cod" ? "Cobro a Destino (COD)" : (envModalidadDraft === "prepagado" ? "Flete Prepagado" : "Incluido");
    const estTxt = envEstadoDraft === "entregado" ? "Entregado" : (envEstadoDraft === "enviado" ? "Enviado" : "Por despachar");
    const montoEnv = Number(notaEnvioActivo?.envio?.montoEnvioCanal ?? notaEnvioActivo?.envio?.montoEnvioUsd ?? notaEnvioActivo?.montoEnvioCanal ?? notaEnvioActivo?.montoEnvioUsd ?? 0);

    return {
      empNombre,
      empRif,
      folio: notaEnvioActivo?.folio || notaEnvioActivo?.id || "---",
      cliente: notaEnvioActivo?.cliente?.nombre || "Cliente",
      agencia,
      destino: destino || "---",
      destinatario: dest || "---",
      cedula: ced || "---",
      telefono: tel || "---",
      modTxt,
      estTxt,
      guia: guia || "Pendiente",
      montoEnv
    };
  }

  root.querySelector("#btnGenerarPdfEntrega").addEventListener("click", () => {
    if (!notaEnvioActivo) return;
    const d = construirTextoFichaEntrega();
    const logo = state.empresa?.logoPlataformaBase64 || state.empresa?.logoBase64 || empUrl(state.empresa) || "";
    const win = window.open("", "_blank", "width=760,height=640");
    if (!win) return alert("Permite las ventanas emergentes para generar el PDF de entrega.");

    win.document.write(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="UTF-8" />
        <title>Ficha de Entrega • Nota #${escaparHtml(d.folio)}</title>
        <style>
          body { font-family: Arial, sans-serif; color: #0f172a; padding: 28px; max-width: 680px; margin: 0 auto; }
          .hdr { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #0f172a; padding-bottom: 14px; margin-bottom: 20px; }
          .brand { display: flex; align-items: center; gap: 12px; }
          .brand img { height: 48px; width: auto; object-fit: contain; }
          .title { font-size: 18px; font-weight: 800; }
          .sub { font-size: 12px; color: #475569; }
          .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 16px; }
          .box { border: 1px solid #cbd5e1; border-radius: 10px; padding: 12px; background: #f8fafc; }
          .lbl { font-size: 10px; font-weight: 800; text-transform: uppercase; color: #64748b; margin-bottom: 4px; }
          .val { font-size: 13px; font-weight: 700; color: #0f172a; }
          .guia { border: 2px solid #0f172a; border-radius: 10px; padding: 12px; text-align: center; font-family: monospace; font-size: 16px; font-weight: 800; margin-top: 10px; }
          @media print { .no-print { display: none; } }
        </style>
      </head>
      <body>
        <div class="no-print" style="margin-bottom:14px;text-align:right;">
          <button onclick="window.print()" style="padding:8px 14px;border-radius:8px;border:0;background:#0f172a;color:#fff;font-weight:700;cursor:pointer;">Imprimir / Guardar PDF</button>
        </div>
        <div class="hdr">
          <div class="brand">
            ${logo ? `<img src="${escaparHtml(logo)}" alt="Logo" />` : ""}
            <div>
              <div class="title">${escaparHtml(d.empNombre)}</div>
              <div class="sub">${escaparHtml(d.empRif)}</div>
            </div>
          </div>
          <div style="text-align:right;">
            <div style="font-size:11px;font-weight:800;color:#4338ca;text-transform:uppercase;">Registro de Entrega</div>
            <div style="font-size:16px;font-weight:800;">Nota #${escaparHtml(d.folio)}</div>
          </div>
        </div>
        <div class="grid">
          <div class="box"><div class="lbl">Agencia / Tipo</div><div class="val">${escaparHtml(d.agencia)} (${escaparHtml(d.estTxt)})</div></div>
          <div class="box"><div class="lbl">Modalidad Flete</div><div class="val">${escaparHtml(d.modTxt)}${d.montoEnv > 0 ? ` — $${formatearMilesComa(d.montoEnv)}` : ""}</div></div>
          <div class="box"><div class="lbl">Quien Recibe</div><div class="val">${escaparHtml(d.destinatario)}</div></div>
          <div class="box"><div class="lbl">Cédula / RIF y Teléfono</div><div class="val">${escaparHtml(d.cedula)} • ${escaparHtml(d.telefono)}</div></div>
        </div>
        <div class="box"><div class="lbl">Destino / Oficina / Dirección</div><div class="val">${escaparHtml(d.destino)}</div></div>
        <div class="guia">GUÍA / TRACKING: ${escaparHtml(d.guia)}</div>
      </body>
      </html>
    `);
    win.document.close();
  });

  root.querySelector("#btnCopiarDatosEnvio").addEventListener("click", async () => {
    if (!notaEnvioActivo) return;
    const d = construirTextoFichaEntrega();
    const texto = [
      `*${d.empNombre} • Entrega Nota #${d.folio}*`,
      `• Agencia: ${d.agencia}`,
      `• Destino: ${d.destino}`,
      `• Recibe: ${d.destinatario} (${d.cedula})`,
      `• Teléfono: ${d.telefono}`,
      `• Modalidad: ${d.modTxt}`,
      `• N° de Guía: ${d.guia}`
    ].join("\n");
    try { await navigator.clipboard.writeText(texto); alert("✓ Datos de entrega copiados."); }
    catch { prompt("Copia los datos de entrega:", texto); }
  });

  root.querySelector("#formGestionEnvio").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!notaEnvioActivo) return;
    const btn = root.querySelector("#btnGuardarEnvio");
    const guia = root.querySelector("#envGuia").value.trim().toUpperCase();
    let estadoEnvio = envEstadoDraft;
    if (guia && estadoEnvio === "por_despachar") estadoEnvio = "enviado";

    const nuevoEnvio = {
      tipo: envTipoDraft,
      agencia: envAgenciaDraft,
      destino: root.querySelector("#envDestino").value.trim(),
      destinatario: root.querySelector("#envDestinatario").value.trim(),
      cedulaDestinatario: root.querySelector("#envCedula").value.trim().toUpperCase(),
      telefono: root.querySelector("#envTelefono").value.trim(),
      modalidadPagoEnvio: envModalidadDraft,
      montoEnvioUsd: Number(notaEnvioActivo.envio?.montoEnvioUsd ?? notaEnvioActivo.montoEnvioUsd ?? 0),
      montoEnvioCanal: Number(notaEnvioActivo.envio?.montoEnvioCanal ?? notaEnvioActivo.montoEnvioCanal ?? 0),
      guia,
      estadoEnvio,
      actualizadoTs: Date.now()
    };

    btn.disabled = true;
    btn.textContent = "Guardando...";
    try {
      await updateDoc(doc(refs.notasEntrega(), notaEnvioActivo.id), {
        envio: nuevoEnvio,
        envioActualizadoEn: serverTimestamp()
      });
      cerrarModalEnvio();
    } catch (err) {
      alert("Error guardando envío: " + err.message);
    } finally {
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "✓ Guardar";
      }
    }
  });

  function botonBuscarNubeHtml() {
    const clave = claveColeccionTabActual();
    if (clave === "cotizaciones" || clave === "auditoria" || nubeCargada[clave]) return "";
    return `
      <div class="ve-card p-3 bg-sky-50/70 border-sky-200 flex flex-wrap items-center justify-between gap-2 text-xs">
        <span class="font-bold text-sky-950">¿Buscas registros de hace más de 4 meses?</span>
        <button type="button" class="btn-buscar-nube-archivo px-3 py-1.5 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-xs font-extrabold cursor-pointer">
          ☁️ Buscar en historial completo
        </button>
      </div>
    `;
  }

  function obtenerTerminosBusqueda() {
    const qNorm = normalizarTextoComparacion(busqEl.value);
    btnLimpiarBusqEl?.classList.toggle("hidden", !qNorm);
    return qNorm ? qNorm.split(/\s+/).filter(Boolean) : [];
  }

  function renderVentasYAbonos() {
    const terminos = obtenerTerminosBusqueda();
    const porDia = new Map();

    const agregarADia = (fechaIso, tipo, item) => {
      const f = fechaIso || "Sin fecha";
      if (!porDia.has(f)) porDia.set(f, { fechaIso: f, notas: [], abonos: [], totalNotasUsd: 0, totalAbonosUsd: 0 });
      const g = porDia.get(f);
      if (tipo === "nota") {
        g.notas.push(item);
        if (!item.anulada) g.totalNotasUsd = redondear2(g.totalNotasUsd + Number(item.totalCanal ?? item.totalUsd ?? 0));
      } else {
        g.abonos.push(item);
        if (!item.usandoSaldoFavor) g.totalAbonosUsd = redondear2(g.totalAbonosUsd + Number(item.totalFisicoUsd || 0));
      }
    };

    for (const n of notas) {
      const fechaNota = n.fechaIso || (n.creadoTs ? obtenerFechaLocalIso(n.creadoTs) : "");

      if (filtroRapido !== "solo_abonos" && cumpleFiltroFecha(fechaNota)) {
        let incluir = true;
        if (filtroRapido === "anuladas") {
          incluir = Boolean(n.anulada);
        } else if (filtroRapido === "sin_capture") {
          incluir = !n.anulada && clasificarEstadoCaptureNota(n).estado === "sin_capture";
        } else if (filtroRapido === "con_capture") {
          incluir = !n.anulada && clasificarEstadoCaptureNota(n).estado === "con_capture";
        } else if (filtroRapido === "con_envio") {
          incluir = Boolean(n.envio);
        } else if (filtroRapido === "sin_guia") {
          incluir = Boolean(n.envio) && !n.anulada && !n.envio.guia && n.envio.estadoEnvio !== "entregado";
        }

        if (incluir && terminos.length) {
          const refsPagos = (n.pagos || []).map((p) => `${p.metodo || ""} ${p.referencia || ""}`).join(" ");
          const itemsTxt = (n.items || []).map((it) => `${it.codigo || ""} ${it.descripcion || ""}`).join(" ");
          const txt = `${n.folio || ""} ${n.cliente?.nombre || ""} ${n.cliente?.documento || ""} ${n.firmanteNombre || ""} ${refsPagos} ${itemsTxt} ${n.envio?.agencia || ""} ${n.envio?.destino || ""} ${n.envio?.guia || ""}`;
          if (!coincideBusqueda(txt, terminos)) incluir = false;
        }
        if (incluir) agregarADia(fechaNota, "nota", n);
      }

      if (!n.anulada && filtroRapido !== "anuladas" && Array.isArray(n.abonos) && filtroRapido !== "con_envio" && filtroRapido !== "sin_guia") {
        for (const ab of n.abonos) {
          const fechaAb = ab.fechaIso || (ab.ts ? obtenerFechaLocalIso(ab.ts) : fechaNota);
          if (!cumpleFiltroFecha(fechaAb)) continue;
          if (filtroRapido === "con_capture" && !ab.comprobanteId) continue;
          if (filtroRapido === "sin_capture" && Boolean(ab.comprobanteId)) continue;

          if (terminos.length) {
            const txtAb = `${n.folio || ""} ${n.cliente?.nombre || ""} ${n.cliente?.documento || ""} ${ab.metodo || ""} ${ab.referencia || ""} abono cambio`;
            if (!coincideBusqueda(txtAb, terminos)) continue;
          }

          const monto = ab.montoUsdEquivalente !== undefined && Number(ab.montoUsdEquivalente) > 0
            ? Number(ab.montoUsdEquivalente)
            : Number(ab.montoUsd || 0);
          const sobre = Number(ab.sobrepagoUsd || 0);
          agregarADia(fechaAb, "abono", {
            notaId: n.id,
            folio: n.folio || n.id,
            clienteNombre: n.cliente?.nombre || "Consumidor Final",
            clienteDoc: n.cliente?.documento || "",
            tipo: ab.tipo || "abono",
            montoUsd: monto,
            sobrepagoUsd: sobre,
            totalFisicoUsd: redondear2(monto + sobre),
            montoBs: Number(ab.montoBs || 0),
            metodo: ab.metodo || "Efectivo USD",
            referencia: ab.referencia || "",
            comprobanteId: ab.comprobanteId || "",
            usandoSaldoFavor: Boolean(ab.usandoSaldoFavor),
            fechaHoraTxt: ab.fechaHoraTxt || formatearFechaHora(ab.ts, fechaAb),
            ts: Number(ab.ts || 0)
          });
        }
      }
    }

    const diasOrdenados = Array.from(porDia.values()).sort((a, b) => b.fechaIso.localeCompare(a.fechaIso));
    if (!diasOrdenados.length) {
      contEl.innerHTML = `
        <div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">No hay ventas ni abonos registrados en este rango.</div>
        ${botonBuscarNubeHtml()}
      `;
      return;
    }

    contEl.innerHTML = diasOrdenados.map((dia, dIdx) => {
      const abierto = dIdx < 2 || Boolean(rangoDesdeIso || rangoHastaIso) || terminos.length > 0 || filtroRapido === "anuladas";
      const notasHtml = dia.notas.map((n) => {
        const editable = esEditableHoy(n);
        const conAbonos = tieneAbonosRegistrados(n);
        const env = n.envio || null;
        const capInfo = !n.anulada ? clasificarEstadoCaptureNota(n) : null;
        const mostrarSemaforoCap = !n.anulada && (esCapturesActivos || capInfo?.estado === "con_capture");
        const mostrarBtnEnvio = !n.anulada && (esEnviosActivos || Boolean(env));
        const tieneCambios = Array.isArray(n.cambiosDevoluciones) && n.cambiosDevoluciones.length > 0;
        const mostrarCambioDev = !n.anulada && !editable && Array.isArray(n.items) && n.items.length > 0;
        const monCred = n.monedaCredito || "USDT";
        const simMon = simboloMonedaDeuda(monCred);
        const simNota = simboloCanalNota(n);
        const totalNota = Number(n.totalCanal ?? n.totalUsd ?? 0);
        const montoEnvioNota = Number(env?.montoEnvioCanal ?? env?.montoEnvioUsd ?? n.montoEnvioCanal ?? n.montoEnvioUsd ?? 0);
        const estFirm = obtenerEstiloColorFirmante(n.firmanteColor || "slate");

        return `
          <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2 ${n.anulada ? "opacity-75" : ""}" data-nid="${escaparHtml(n.id)}">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="font-mono-ve text-xs font-extrabold text-slate-950">#${escaparHtml(n.folio || n.id)}</span>
                  <span class="text-[10px] font-mono-ve text-slate-500">${formatearFechaHora(n.creadoTs, n.fechaIso)}</span>
                  ${n.anulada ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">ANULADA</span>` : ""}
                  ${mostrarSemaforoCap ? capInfo.badgeHtml : ""}
                  ${n.cierreId ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">CERRADA</span>` : ""}
                  ${n.autorizadoPorPin && n.firmanteNombre ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full border ${estFirm.badge}">🔐 ${escaparHtml(n.firmanteNombre)}</span>` : ""}
                  ${tieneCambios ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-100 text-violet-900">⇄ ${n.cambiosDevoluciones.length} cambio/dev.</span>` : ""}
                  ${conAbonos && !n.anulada ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-100 text-sky-900">CON ABONOS</span>` : ""}
                  ${n.esCredito && Number(n.saldoPendienteUsd || 0) > 0.01
                    ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">Pendiente: ${simMon}${formatearMilesComa(n.saldoPendienteUsd)} (${escaparHtml(labelMonedaDeuda(monCred))})</span>`
                    : ""}
                  ${env ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-900">${env.tipo === "nacional" ? "🚚" : "🛵"} ${escaparHtml(env.agencia || "Entrega")}${env.guia ? ` • Guía ${escaparHtml(env.guia)}` : ""}${montoEnvioNota > 0 ? ` (+${simNota}${formatearMilesComa(montoEnvioNota)})` : ""}</span>` : ""}
                </div>
                <div class="text-xs font-extrabold text-slate-800 mt-0.5 truncate">${escaparHtml(n.cliente?.nombre || "Consumidor Final")} (${escaparHtml(n.cliente?.documento || "---")})</div>
              </div>

              <div class="flex flex-wrap items-center gap-1.5">
                <div class="text-right mr-1">
                  <div class="font-mono-ve text-sm font-extrabold text-slate-950">${simNota}${formatearMilesComa(totalNota)}</div>
                  <div class="font-mono-ve text-[10px] text-slate-500">${(n.items || []).length} ítem(s)</div>
                </div>
                <button type="button" class="btn-desglose-nota px-2.5 py-1.5 rounded-xl bg-white hover:bg-slate-100 border border-slate-300 text-slate-900 text-[11px] font-extrabold cursor-pointer">🔍 Desglose</button>
                ${mostrarSemaforoCap ? `
                  <button type="button" class="btn-captures-nota px-2.5 py-1.5 rounded-xl ${capInfo.estado === "con_capture" ? "bg-emerald-700 hover:bg-emerald-800 text-white" : "bg-amber-600 hover:bg-amber-700 text-white"} text-[11px] font-extrabold cursor-pointer">
                    ${capInfo.estado === "con_capture" ? "📎 Comprobante" : "+ Comprobante"}
                  </button>
                ` : ""}
                ${mostrarBtnEnvio ? `<button type="button" class="btn-envio-nota px-2.5 py-1.5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-[11px] font-extrabold cursor-pointer">🚚 Entrega</button>` : ""}
                ${editable ? `<button type="button" class="btn-editar-nota px-2.5 py-1.5 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-[11px] font-extrabold cursor-pointer">✎ Editar</button>` : ""}
                ${mostrarCambioDev ? `<button type="button" class="btn-cambio-dev-nota px-2.5 py-1.5 rounded-xl bg-violet-700 hover:bg-violet-800 text-white text-[11px] font-extrabold cursor-pointer">⇄ Cambio / Dev.</button>` : ""}
                <button type="button" class="btn-pdf-nota px-2.5 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-[11px] font-extrabold cursor-pointer">PDF</button>
                ${puedeAnularNotas && !n.anulada && !n.cierreId && !conAbonos ? `<button type="button" class="btn-anular-nota px-2 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold cursor-pointer">Anular</button>` : ""}
              </div>
            </div>
          </div>
        `;
      }).join("");

      const abonosHtml = dia.abonos.map((a) => `
        <div class="p-2.5 rounded-xl bg-sky-50/70 border border-sky-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full ${a.tipo === "diferencia_cambio" ? "bg-violet-700 text-white" : "bg-sky-700 text-white"}">${a.tipo === "diferencia_cambio" ? "DIF. CAMBIO" : "ABONO"}</span>
              <span class="font-extrabold text-slate-900">${escaparHtml(a.clienteNombre)}</span>
              <span class="font-mono-ve text-sky-900 font-bold">Nota #${escaparHtml(a.folio)}</span>
              ${a.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(a.comprobanteId)}" data-title="${encodeURIComponent(`Abono Nota #${a.folio} - ${a.clienteNombre}`)}" class="btn-ver-comp-simple px-2 py-0.5 rounded-lg bg-white border border-sky-300 text-sky-900 text-[10px] font-extrabold cursor-pointer">👁 Comprobante</button>` : ""}
            </div>
            <div class="text-[11px] text-slate-600 font-mono-ve mt-0.5">
              ${escaparHtml(a.fechaHoraTxt)} • <strong>${escaparHtml(a.metodo)}</strong>${a.referencia ? ` (Ref: ${escaparHtml(a.referencia)})` : ""}${a.montoBs > 0 && String(a.metodo || "").includes("Bs") ? ` • Bs. ${formatearMilesComa(a.montoBs)}` : ""}
            </div>
          </div>
          <div class="font-mono-ve text-sm font-extrabold text-emerald-700 shrink-0">+$${formatearMilesComa(a.totalFisicoUsd)}</div>
        </div>
      `).join("");

      return `
        <details class="ve-card p-3.5 bg-white" ${abierto ? "open" : ""}>
          <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2">
            <div>
              <div class="text-xs font-extrabold text-slate-950">📅 ${escaparHtml(formatearTituloDia(dia.fechaIso))}</div>
              <div class="text-[11px] text-slate-500 font-bold">${dia.notas.length} nota(s) • ${dia.abonos.length} abono(s)</div>
            </div>
            <div class="flex items-center gap-3 font-mono-ve text-xs font-extrabold">
              <span class="text-slate-900">Ventas: $${formatearMilesComa(dia.totalNotasUsd)}</span>
              ${dia.totalAbonosUsd > 0 ? `<span class="text-sky-700">Abonos: +$${formatearMilesComa(dia.totalAbonosUsd)}</span>` : ""}
            </div>
          </summary>
          <div class="mt-3 pt-3 border-t border-slate-200 space-y-2">
            ${notasHtml}
            ${abonosHtml}
          </div>
        </details>
      `;
    }).join("") + (terminos.length ? botonBuscarNubeHtml() : "");
  }

  function renderCotizacionesTab() {
    const ahora = Date.now();
    const terminos = obtenerTerminosBusqueda();
    const vigentes = cotizaciones.filter((c) => !esCotizacionVencida(c, ahora));

    if (vigentes.length < cotizaciones.length) {
      state.purgarCotizacionesVencidas?.(cotizaciones);
    }

    const filtradas = vigentes.filter((c) => {
      if (!terminos.length) return true;
      return coincideBusqueda(`${c.folio || ""} ${c.cliente?.nombre || ""} ${c.cliente?.documento || ""}`, terminos);
    });

    if (!filtradas.length) {
      contEl.innerHTML = `<div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">No hay cotizaciones vigentes. Las cotizaciones no confirmadas se borran automáticamente a los 3 días.</div>`;
      return;
    }

    contEl.innerHTML = filtradas.map((c) => {
      const canalCot = c.tarifaVentaModo || (esModoCalzado ? "USDT" : "BCV");
      const sim = canalCot === "EUR" ? "€" : "$";
      const vigenciaTxt = textoVigenciaCotizacion(c, ahora);
      const mons = Array.isArray(c.monedas) && c.monedas.length ? c.monedas : ["USD", "BS"];

      return `
        <div class="ve-card p-3.5 bg-white flex flex-col sm:flex-row sm:items-center justify-between gap-2.5" data-cotid="${escaparHtml(c.id)}">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve text-xs font-extrabold text-slate-950">COT #${escaparHtml(c.folio || c.id)}</span>
              <span class="text-[10px] font-mono-ve text-slate-500">${formatearFechaHora(c.creadoTs, c.fechaIso)}</span>
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">⏳ ${escaparHtml(vigenciaTxt)}</span>
              <span class="text-[10px] font-mono-ve font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">${escaparHtml(canalCot)}</span>
              <span class="text-[10px] font-mono-ve font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">${escaparHtml(mons.join(" · "))}</span>
            </div>
            <div class="text-xs font-extrabold text-slate-800 mt-0.5">${escaparHtml(c.cliente?.nombre || "Consumidor Final")} (${escaparHtml(c.cliente?.documento || "---")})</div>
            <div class="text-[11px] text-slate-500 mt-0.5 truncate">
              ${(c.items || []).map((it) => `${it.cantidad}× ${it.codigo || it.descripcion}`).join(" • ")}
            </div>
          </div>

          <div class="flex items-center justify-between sm:justify-end gap-2 pt-2 sm:pt-0 border-t sm:border-t-0 border-slate-100 shrink-0">
            <div class="text-left sm:text-right mr-1">
              <div class="font-mono-ve text-sm font-extrabold text-slate-950">${sim}${formatearMilesComa(c.totalUsd)}</div>
              <div class="font-mono-ve text-[10px] text-slate-500">${(c.items || []).length} ítem(s)</div>
            </div>
            <div class="flex items-center gap-1.5">
              <button type="button" class="btn-generar-venta-cot px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-extrabold cursor-pointer whitespace-nowrap">
                🧾 Generar Venta →
              </button>
              <button type="button" class="btn-pdf-cot-archivo px-2.5 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-[11px] font-extrabold cursor-pointer">
                PDF
              </button>
              <button type="button" class="btn-del-cot-archivo px-2 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold cursor-pointer">
                ✕
              </button>
            </div>
          </div>
        </div>
      `;
    }).join("");
  }

  function renderCierres() {
    const terminos = obtenerTerminosBusqueda();
    const filtrados = cierres.filter((ci) => {
      const f = ci.fechaIso || (ci.cerradoTs ? obtenerFechaLocalIso(ci.cerradoTs) : "");
      if (!cumpleFiltroFecha(f)) return false;
      if (terminos.length) {
        const txt = `${ci.id || ""} ${ci.fechaIso || ""} ${ci.usuario || ""} ${ci.firmanteNombre || ""}`;
        if (!coincideBusqueda(txt, terminos)) return false;
      }
      return true;
    });

    if (!filtrados.length) {
      contEl.innerHTML = `
        <div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">No hay cierres de caja archivados en este rango.</div>
        ${botonBuscarNubeHtml()}
      `;
      return;
    }

    contEl.innerHTML = filtrados.map((ci) => {
      const metodosCierre = ci.desgloseMetodos && typeof ci.desgloseMetodos === "object"
        ? Object.entries(ci.desgloseMetodos)
        : [];
      const esNuevoFormato = ci.netoCierreUsdt !== undefined || ci.netoAlCobroUsdt !== undefined;
      const netoCierre = Number(ci.netoCierreUsdt ?? ci.totalNetoUsdtDia ?? ci.netoCajaUsd ?? ci.totalVentasUsd ?? 0);
      const netoAlCobro = Number(ci.netoAlCobroUsdt ?? ci.netoCajaUsd ?? netoCierre);
      const variacion = Number(ci.variacionTotalUsdt ?? (esNuevoFormato ? redondear2(netoCierre - netoAlCobro) : 0));
      const totalBs = Number(ci.totalNetoBs ?? ci.cuentaBancoBs ?? 0);
      const bsAntesCompras = Number(ci.totalBsAntesCompras ?? totalBs);
      const comprasUsdtLista = Array.isArray(ci.comprasUsdt) ? ci.comprasUsdt : [];
      const totalComprasBs = Number(ci.totalComprasBsGastados || 0);
      const totalComprasUsdt = Number(ci.totalComprasUsdtRecibidos || 0);
      const tasaPromReal = Number(ci.tasaPromedioRealComprasUsdt || 0);
      const tasaCierre = Number(ci.tasaUsdtCierre || 0);
      const estFirm = obtenerEstiloColorFirmante(ci.firmanteColor || "slate");
      const quienCerro = ci.firmanteNombre || ci.usuario || "Admin";

      const bloqueComprasHtml = comprasUsdtLista.length
        ? `
          <div class="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="text-[11px] font-extrabold text-emerald-950">
                💱 Compras Reales de USDT (${comprasUsdtLista.length}): +${formatearMilesComa(totalComprasUsdt)} USDT
              </div>
              <div class="font-mono-ve text-[10px] font-bold text-emerald-900">
                Bs. iniciales: Bs. ${formatearMilesComa(bsAntesCompras)} • Gastado P2P: −Bs. ${formatearMilesComa(totalComprasBs)} (Prom.: ${formatearMilesComa(tasaPromReal)} Bs) • Restante: Bs. ${formatearMilesComa(totalBs)}
              </div>
            </div>
            <div class="space-y-1.5">
              ${comprasUsdtLista.map((cp) => `
                <div class="p-2 rounded-lg bg-white border border-emerald-200 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <div class="min-w-0 flex-1">
                    <span class="font-mono-ve font-extrabold text-emerald-800">+${formatearMilesComa(cp.usdtComprados)} USDT</span>
                    <span class="font-mono-ve text-slate-600 ml-1">por Bs. ${formatearMilesComa(cp.montoBs)} (@ ${formatearMilesComa(cp.tasaReal)} Bs)</span>
                    <span class="text-[10px] text-slate-500 ml-1">• ${escaparHtml(cp.metodoOrigenBs || "Pago Móvil Bs.")}${cp.referencia ? ` • ${escaparHtml(cp.referencia)}` : ""}${cp.firmanteNombre ? ` • ${escaparHtml(cp.firmanteNombre)}` : ""}</span>
                  </div>
                  ${cp.comprobanteId ? `
                    <button type="button" data-compid="${encodeURIComponent(cp.comprobanteId)}" data-title="${encodeURIComponent(`Compra ${formatearMilesComa(cp.usdtComprados)} USDT • ${ci.id}`)}" class="btn-ver-comp-simple px-2 py-0.5 rounded-lg bg-emerald-50 border border-emerald-300 text-emerald-900 text-[10px] font-extrabold cursor-pointer shrink-0">
                      👁 Capture
                    </button>
                  ` : ""}
                </div>
              `).join("")}
            </div>
          </div>
        `
        : "";

      return `
        <details class="ve-card p-3.5 bg-white text-xs">
          <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve font-extrabold text-slate-950">${escaparHtml(ci.id)}</span>
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full border ${estFirm.badge}">🔐 ${escaparHtml(quienCerro)}</span>
              ${comprasUsdtLista.length ? `<span class="text-[10px] font-mono-ve font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900">💱 +${formatearMilesComa(totalComprasUsdt)} USDT P2P</span>` : ""}
              <span class="text-slate-500">${escaparHtml(ci.fechaHoraTxt || ci.fechaIso || "")} • ${ci.cantidadNotas || 0} notas • ${ci.cantidadAbonos || 0} abonos • ${ci.cantidadGastos || 0} salidas</span>
            </div>
            <div class="font-mono-ve font-extrabold text-emerald-800">
              ${esNuevoFormato || Number(ci.totalNetoUsdtDia || 0) > 0 ? `${formatearMilesComa(netoCierre)} USDT` : `Neto: $${formatearMilesComa(netoCierre)}`}
            </div>
          </summary>
          <div class="mt-3 pt-3 border-t border-slate-200 space-y-2.5">
            <div class="flex flex-wrap gap-3 text-[11px] font-mono-ve font-bold text-slate-700">
              <span>Ventas: ${formatearMilesComa(ci.totalVentasUsd)} ${esNuevoFormato ? "USDT" : "$"}</span>
              <span class="text-sky-700">Abonos: +${formatearMilesComa(ci.totalAbonosUsd)} ${esNuevoFormato ? "USDT" : "$"}</span>
              <span class="text-rose-700">Salidas: -${formatearMilesComa(ci.totalGastosUsd)} ${esNuevoFormato ? "USDT" : "$"}</span>
              ${Number(ci.totalVueltosAlCobroUsdt || 0) > 0.009 ? `<span class="text-orange-800">Vueltos: −${formatearMilesComa(ci.totalVueltosAlCobroUsdt)} USDT</span>` : ""}
              ${esNuevoFormato ? `<span class="text-slate-900">Al cobro: ${formatearMilesComa(netoAlCobro)} USDT</span>` : ""}
              ${esNuevoFormato && Math.abs(variacion) >= 0.01 ? `<span class="${variacion < 0 ? "text-rose-700" : "text-emerald-700"}">Var. real: ${variacion > 0 ? "+" : ""}${formatearMilesComa(variacion)} USDT</span>` : ""}
              <span class="text-sky-900">Bs. restantes: Bs. ${formatearMilesComa(totalBs)}</span>
              ${tasaCierre > 0 ? `<span class="text-slate-500">USDT cierre: ${tasaCierre.toFixed(2)} Bs</span>` : ""}
              ${Number(ci.totalGastosExternosUsd || 0) > 0 ? `<span class="text-indigo-800">Cap. Externo: ${formatearMilesComa(ci.totalGastosExternosUsd)}</span>` : ""}
            </div>

            ${bloqueComprasHtml}

            ${metodosCierre.length ? `
              <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-1.5">
                ${metodosCierre.map(([m, v]) => {
                  if (v && typeof v === "object") {
                    const mCob = Number(v.netoAlCobroUsdt || 0);
                    const mCie = Number(v.netoCierreUsdt ?? mCob);
                    const mBs = Number(v.netoBs || 0);
                    const mCompBs = Number(v.compraBsGastados || 0);
                    const mCompUsdt = Number(v.compraUsdtRecibidos || 0);
                    const esBsMet = esMetodoBs(m);
                    return `
                      <div class="px-2.5 py-2 rounded-lg bg-slate-50 border border-slate-200 space-y-0.5 text-[11px]">
                        <div class="flex items-center justify-between gap-1">
                          <span class="font-bold text-slate-700 truncate">${escaparHtml(m)}</span>
                          <span class="font-mono-ve font-extrabold text-slate-950">${esBsMet ? `Bs. ${formatearMilesComa(mBs)}` : `${formatearMilesComa(mCie)} USDT`}</span>
                        </div>
                        <div class="font-mono-ve text-[10px] font-bold text-emerald-800">
                          ${esBsMet ? `Quedan: ${formatearMilesComa(mCie)} USDT` : `Al cobro: ${formatearMilesComa(mCob)} USDT`}
                        </div>
                        ${mCompBs > 0 ? `<div class="font-mono-ve text-[10px] text-amber-800">P2P: −Bs. ${formatearMilesComa(mCompBs)}</div>` : ""}
                        ${mCompUsdt > 0 ? `<div class="font-mono-ve text-[10px] text-emerald-700">P2P: +${formatearMilesComa(mCompUsdt)} USDT</div>` : ""}
                      </div>
                    `;
                  }
                  return `
                    <div class="px-2.5 py-1.5 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between gap-1 text-[11px]">
                      <span class="font-bold text-slate-700 truncate">${escaparHtml(m)}</span>
                      <span class="font-mono-ve font-extrabold text-slate-900">$${formatearMilesComa(v)}</span>
                    </div>
                  `;
                }).join("")}
              </div>
            ` : ""}
          </div>
        </details>
      `;
    }).join("") + (terminos.length ? botonBuscarNubeHtml() : "");
  }

  function renderGastos() {
    const terminos = obtenerTerminosBusqueda();
    const porDia = new Map();

    for (const g of gastos) {
      const fIso = g.fechaIso || (g.creadoTs ? obtenerFechaLocalIso(g.creadoTs) : "");
      if (!cumpleFiltroFecha(fIso)) continue;
      if (terminos.length) {
        const txt = `${g.motivo || ""} ${g.categoriaNombre || ""} ${g.metodo || ""} ${g.usuario || ""} ${g.montoUsd || ""} ${g.montoUsdt || ""}`;
        if (!coincideBusqueda(txt, terminos)) continue;
      }
      const fKey = fIso || "Sin fecha";
      if (!porDia.has(fKey)) porDia.set(fKey, { fechaIso: fKey, items: [], totalUsdt: 0 });
      const grp = porDia.get(fKey);
      const valUsdt = Number(g.montoUsdt || 0) > 0 ? Number(g.montoUsdt) : Number(g.montoUsd || 0);
      grp.items.push({ ...g, _valUsdt: valUsdt });
      grp.totalUsdt = redondear2(grp.totalUsdt + valUsdt);
    }

    const diasOrdenados = Array.from(porDia.values()).sort((a, b) => b.fechaIso.localeCompare(a.fechaIso));
    if (!diasOrdenados.length) {
      contEl.innerHTML = `
        <div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">No hay gastos registrados en este rango.</div>
        ${botonBuscarNubeHtml()}
      `;
      return;
    }

    contEl.innerHTML = diasOrdenados.map((dia, dIdx) => `
      <details class="ve-card p-3.5 bg-white" ${dIdx < 2 || rangoDesdeIso || rangoHastaIso ? "open" : ""}>
        <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2">
          <div>
            <div class="text-xs font-extrabold text-slate-950">📅 ${escaparHtml(formatearTituloDia(dia.fechaIso))}</div>
            <div class="text-[11px] text-slate-500 font-bold">${dia.items.length} salida(s) registrada(s)</div>
          </div>
          <div class="font-mono-ve text-sm font-extrabold text-rose-700">-${formatearMilesComa(dia.totalUsdt)} USDT</div>
        </summary>
        <div class="mt-3 pt-3 border-t border-slate-200 space-y-2">
          ${dia.items.map((g) => {
            const montoUsdtVal = g._valUsdt;
            const montoBsVal = Number(g.montoBs || 0);
            const esExterno = g.origenFondos === "capital_externo" || g.esCapitalExterno === true;
            const esOperativo = g.tipoGasto === "operativo";
            return `
              <div class="p-2.5 rounded-xl bg-amber-50/70 border border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div class="min-w-0 flex-1 space-y-0.5">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    ${g.categoriaNombre ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-950">${escaparHtml(g.categoriaNombre)}</span>` : ""}
                    <span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full ${esOperativo ? "bg-amber-200 text-amber-950" : "bg-slate-200 text-slate-800"}">${esOperativo ? "Gasto Operativo" : "Gasto Directo"}</span>
                    <span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full ${esExterno ? "bg-indigo-100 text-indigo-900" : "bg-emerald-100 text-emerald-900"}">${esExterno ? "Capital Externo" : "Caja Operativa"}</span>
                    <span class="font-extrabold text-slate-900">${escaparHtml(g.motivo || "Salida de caja")}</span>
                    ${g.tieneCapture && g.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(g.comprobanteId)}" data-title="${encodeURIComponent(g.motivo || "Comprobante de Gasto")}" class="btn-ver-comp-simple px-2 py-0.5 rounded-lg bg-white border border-amber-300 text-amber-950 text-[10px] font-extrabold cursor-pointer">👁 Comprobante</button>` : ""}
                  </div>
                  <div class="text-[11px] text-slate-600 font-mono-ve">
                    ${escaparHtml(g.fechaHoraTxt || formatearFechaHora(g.creadoTs, g.fechaIso))} • <strong>${escaparHtml(g.metodo)}</strong>${montoBsVal > 0 && String(g.metodo || "").includes("Bs") ? ` • Bs. ${formatearMilesComa(montoBsVal)}` : ""}${Number(g.tasaUsdtUsada || 0) > 0 ? ` • Tasa USDT día: ${formatearMilesComa(g.tasaUsdtUsada)}` : ""} • por ${escaparHtml(g.usuario || "Admin")}
                  </div>
                </div>
                <div class="text-right shrink-0">
                  <div class="font-mono-ve text-sm font-extrabold text-rose-700">-${formatearMilesComa(montoUsdtVal)} USDT</div>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </details>
    `).join("") + (terminos.length ? botonBuscarNubeHtml() : "");
  }

  /* ===== PESTAÑA BITÁCORA GERENCIAL ===== */
  function renderChipsPersonasBitacora() {
    const cont = root.querySelector("#chipsAudPersonas");
    if (!cont) return;

    const personasMap = new Map();
    for (const f of obtenerFirmantesActivos(state)) {
      personasMap.set(f.nombre, { nombre: f.nombre, color: f.color || "slate" });
    }
    for (const ev of auditoria) {
      const nom = String(ev.firmanteNombre || "").trim();
      if (nom && !personasMap.has(nom)) {
        personasMap.set(nom, { nombre: nom, color: ev.firmanteColor || "slate" });
      }
    }

    const lista = Array.from(personasMap.values());
    const chipCls = (act) => act
      ? "btn-aud-persona px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white flex items-center gap-1.5 cursor-pointer"
      : "btn-aud-persona px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 flex items-center gap-1.5 cursor-pointer";

    cont.innerHTML =
      `<button type="button" data-audpers="todas" class="${chipCls(filtroAudPersona === "todas")}">Todas</button>` +
      lista.map((p) => {
        const est = obtenerEstiloColorFirmante(p.color);
        return `
          <button type="button" data-audpers="${encodeURIComponent(p.nombre)}" class="${chipCls(filtroAudPersona === p.nombre)}">
            <span class="w-2 h-2 rounded-full ${est.dot}"></span>
            <span>${escaparHtml(p.nombre)}</span>
          </button>
        `;
      }).join("");
  }

  function renderTarjetaEventoBitacora(ev) {
    const est = obtenerEstiloColorFirmante(ev.firmanteColor || "slate");
    const nomFirm = ev.firmanteNombre || ev.usuarioSesion || "Administrador";
    const iniciales = String(nomFirm).trim().slice(0, 2).toUpperCase();
    const cambios = Array.isArray(ev.cambios) ? ev.cambios : [];

    return `
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2 text-xs">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="flex items-start gap-2.5 min-w-0 flex-1">
            <div class="w-8 h-8 rounded-xl ${est.avatar} font-extrabold text-[11px] flex items-center justify-center shrink-0 mt-0.5">
              ${escaparHtml(iniciales)}
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="font-extrabold text-slate-950">${escaparHtml(nomFirm)}</span>
                ${badgeCategoriaAuditoria(ev.categoria)}
                ${ev.entidadCodigo ? `<span class="font-mono-ve text-[10px] font-extrabold px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-800">${escaparHtml(ev.entidadCodigo)}</span>` : ""}
              </div>
              <div class="text-xs font-extrabold text-slate-900 mt-0.5">${escaparHtml(ev.accion || "Movimiento")}</div>
              ${ev.resumen ? `<div class="text-[11px] text-slate-600 mt-0.5 leading-snug">${escaparHtml(ev.resumen)}</div>` : ""}
            </div>
          </div>
          <div class="text-[10px] font-mono-ve font-bold text-slate-400 shrink-0">
            ${escaparHtml(ev.fechaHoraTxt || formatearFechaHora(ev.ts, ev.fechaIso))}
          </div>
        </div>

        ${cambios.length ? `
          <div class="flex flex-wrap gap-1.5 pl-10">
            ${cambios.map((c) => `
              <div class="px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-[11px] font-mono-ve flex items-center gap-1.5 flex-wrap">
                <span class="font-sans font-extrabold text-slate-500">${escaparHtml(c.campo)}:</span>
                ${c.antes ? `<span class="line-through text-slate-400">${escaparHtml(c.antes)}</span><span class="text-slate-400">→</span>` : ""}
                <strong class="text-slate-950">${escaparHtml(c.despues)}</strong>
              </div>
            `).join("")}
          </div>
        ` : ""}
      </div>
    `;
  }

  function renderBitacora() {
    renderChipsPersonasBitacora();
    const terminos = obtenerTerminosBusqueda();

    const filtrados = auditoria.filter((ev) => {
      const fIso = ev.fechaIso || (ev.ts ? obtenerFechaLocalIso(ev.ts) : "");
      if (!cumpleFiltroFecha(fIso)) return false;
      if (filtroAudPersona !== "todas" && String(ev.firmanteNombre || "") !== filtroAudPersona) return false;
      if (filtroAudCategoria !== "todas" && String(ev.categoria || "") !== filtroAudCategoria) return false;
      if (terminos.length) {
        const cambiosTxt = (ev.cambios || []).map((c) => `${c.campo} ${c.antes} ${c.despues}`).join(" ");
        const txt = `${ev.accion || ""} ${ev.resumen || ""} ${ev.firmanteNombre || ""} ${ev.entidadCodigo || ""} ${ev.entidadNombre || ""} ${ev.modulo || ""} ${cambiosTxt}`;
        if (!coincideBusqueda(txt, terminos)) return false;
      }
      return true;
    });

    if (!filtrados.length) {
      contEl.innerHTML = `
        <div class="ve-card bg-white text-center py-10 space-y-1.5">
          <div class="text-sm font-extrabold text-slate-700">Sin movimientos en Bitácora para este filtro</div>
          <p class="text-xs text-slate-500">Cada cambio de precio, ajuste de stock, venta con precio modificado, crédito, anulación, compra USDT o cierre quedará registrado aquí con el nombre del dueño que lo firmó.</p>
        </div>
      `;
      return;
    }

    const conteoPersonas = new Map();
    let countPrecios = 0;
    let countInv = 0;
    let countVentas = 0;
    let countCaja = 0;

    for (const ev of filtrados) {
      const nom = ev.firmanteNombre || "Administrador";
      const prev = conteoPersonas.get(nom) || { count: 0, color: ev.firmanteColor || "slate" };
      prev.count += 1;
      conteoPersonas.set(nom, prev);

      if (ev.categoria === "precios") countPrecios += 1;
      else if (ev.categoria === "inventario") countInv += 1;
      else if (ev.categoria === "ventas") countVentas += 1;
      else if (ev.categoria === "caja") countCaja += 1;
    }

    const resumenHtml = `
      <div class="ve-card p-3.5 bg-white flex flex-wrap items-center justify-between gap-2 text-xs">
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-extrabold text-slate-950">Actividad en rango: ${filtrados.length} mov.</span>
          ${Array.from(conteoPersonas.entries()).map(([nom, info]) => {
            const est = obtenerEstiloColorFirmante(info.color);
            return `<span class="px-2.5 py-0.5 rounded-full border text-[11px] font-extrabold ${est.badge}">${escaparHtml(nom)}: ${info.count}</span>`;
          }).join("")}
        </div>
        <div class="flex flex-wrap items-center gap-2 text-[11px] font-mono-ve font-bold text-slate-500">
          ${countPrecios ? `<span class="text-amber-800">Precios: ${countPrecios}</span>` : ""}
          ${countInv ? `<span class="text-violet-800">Inventario: ${countInv}</span>` : ""}
          ${countVentas ? `<span class="text-rose-800">Ventas/Anul.: ${countVentas}</span>` : ""}
          ${countCaja ? `<span class="text-emerald-800">Caja/USDT: ${countCaja}</span>` : ""}
        </div>
      </div>
    `;

    const porDia = new Map();
    for (const ev of filtrados) {
      const f = ev.fechaIso || (ev.ts ? obtenerFechaLocalIso(ev.ts) : "Sin fecha");
      if (!porDia.has(f)) porDia.set(f, []);
      porDia.get(f).push(ev);
    }

    const diasOrd = Array.from(porDia.entries()).sort((a, b) => b[0].localeCompare(a[0]));

    contEl.innerHTML = resumenHtml + diasOrd.map(([fechaIso, eventosDia], dIdx) => {
      const bloques = [];
      const lotesMap = new Map();
      for (const ev of eventosDia) {
        if (ev.loteId) {
          if (!lotesMap.has(ev.loteId)) {
            const grp = { esLote: true, loteId: ev.loteId, items: [] };
            lotesMap.set(ev.loteId, grp);
            bloques.push(grp);
          }
          lotesMap.get(ev.loteId).items.push(ev);
        } else {
          bloques.push({ esLote: false, item: ev });
        }
      }

      const cuerpoHtml = bloques.map((b) => {
        if (b.esLote && b.items.length > 1) {
          const primero = b.items[0];
          const est = obtenerEstiloColorFirmante(primero.firmanteColor || "slate");
          return `
            <details class="p-3 rounded-xl bg-violet-50/50 border border-violet-200 space-y-2 text-xs">
              <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="px-2 py-0.5 rounded-full border text-[10px] font-extrabold ${est.badge}">${escaparHtml(primero.firmanteNombre || "Dueño")}</span>
                  <span class="font-extrabold text-violet-950">Actualización por lote (${b.items.length} registros)</span>
                  <span class="text-[11px] text-slate-600">${escaparHtml(primero.accion || "")}</span>
                </div>
                <span class="font-mono-ve text-[10px] font-bold text-slate-500">${escaparHtml(primero.fechaHoraTxt || "")}</span>
              </summary>
              <div class="mt-2 pt-2 border-t border-violet-200/80 space-y-1.5">
                ${b.items.map(renderTarjetaEventoBitacora).join("")}
              </div>
            </details>
          `;
        }
        return renderTarjetaEventoBitacora(b.esLote ? b.items[0] : b.item);
      }).join("");

      return `
        <details class="ve-card p-3.5 bg-white" ${dIdx < 2 || rangoDesdeIso || rangoHastaIso ? "open" : ""}>
          <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2">
            <div>
              <div class="text-xs font-extrabold text-slate-950">📅 ${escaparHtml(formatearTituloDia(fechaIso))}</div>
              <div class="text-[11px] text-slate-500 font-bold">${eventosDia.length} registro(s) auditado(s)</div>
            </div>
          </summary>
          <div class="mt-3 pt-3 border-t border-slate-200 space-y-2">
            ${cuerpoHtml}
          </div>
        </details>
      `;
    }).join("");
  }

  function render() {
    if (!root.isConnected) return;
    actualizarEtiquetasRangoUI();
    actualizarBadgeCotizacionesUI();

    const esTabCots = tabActual === "cotizaciones";
    root.querySelector("#barraFiltrosRapidos").classList.toggle("hidden", tabActual !== "ventas");
    root.querySelector("#barraFiltrosBitacora").classList.toggle("hidden", tabActual !== "bitacora");
    root.querySelector("#barraRangosFechaArchivo").classList.toggle("hidden", esTabCots);
    root.querySelector("#wrapRangoDesde").classList.toggle("hidden", esTabCots);
    root.querySelector("#wrapRangoHasta").classList.toggle("hidden", esTabCots);
    root.querySelector("#btnTodoRangoArchivo").classList.toggle("hidden", esTabCots);

    if (tabActual === "ventas") renderVentasYAbonos();
    else if (tabActual === "cotizaciones") renderCotizacionesTab();
    else if (tabActual === "cierres") renderCierres();
    else if (tabActual === "gastos") renderGastos();
    else renderBitacora();
  }

  root.querySelectorAll(".btn-tab-archivo").forEach((btn) => {
    btn.addEventListener("click", async () => {
      tabActual = btn.dataset.tab || "ventas";
      root.querySelectorAll(".btn-tab-archivo").forEach((b) => {
        const act = b.dataset.tab === tabActual;
        const esBadgeTab = b.dataset.tab === "cotizaciones" || b.dataset.tab === "bitacora";
        const extraFlex = esBadgeTab ? " flex items-center justify-center gap-1.5" : "";
        const extraSpan = b.dataset.tab === "bitacora" ? " col-span-2 sm:col-span-1" : "";
        b.className = act
          ? `btn-tab-archivo${extraSpan} py-2.5 px-2 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer${extraFlex}`
          : `btn-tab-archivo${extraSpan} py-2.5 px-2 rounded-xl text-xs font-extrabold text-slate-700 cursor-pointer${extraFlex}`;
      });
      render();
      await asegurarHistoricoSiNecesario();
    });
  });

  root.querySelector("#barraFiltrosRapidos").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-filtro-rapido");
    if (!btn) return;
    filtroRapido = btn.dataset.frapido || "todas";
    root.querySelectorAll(".btn-filtro-rapido").forEach((b) => {
      const act = b.dataset.frapido === filtroRapido;
      b.className = act
        ? "btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer";
    });
    render();
  });

  root.querySelector("#chipsAudPersonas").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-aud-persona");
    if (!btn) return;
    const raw = btn.dataset.audpers || "todas";
    filtroAudPersona = raw === "todas" ? "todas" : decodeURIComponent(raw);
    renderBitacora();
  });

  root.querySelector("#chipsAudCategorias").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-aud-cat");
    if (!btn) return;
    filtroAudCategoria = btn.dataset.audcat || "todas";
    root.querySelectorAll(".btn-aud-cat").forEach((b) => {
      const act = b.dataset.audcat === filtroAudCategoria;
      b.className = act
        ? "btn-aud-cat px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-aud-cat px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer";
    });
    renderBitacora();
  });

  busqEl.addEventListener("input", render);
  btnLimpiarBusqEl.addEventListener("click", () => {
    busqEl.value = "";
    render();
  });

  contEl.addEventListener("click", async (e) => {
    if (e.target.closest(".btn-buscar-nube-archivo")) {
      rangoRapidoActivo = "todo";
      rangoDesdeIso = "";
      rangoHastaIso = "";
      actualizarEtiquetasRangoUI();
      await asegurarHistoricoSiNecesario({ forzarTodo: true });
      return;
    }

    const btnCompSimple = e.target.closest(".btn-ver-comp-simple");
    if (btnCompSimple) {
      abrirVisorSimple(
        decodeURIComponent(btnCompSimple.dataset.compid || ""),
        decodeURIComponent(btnCompSimple.dataset.title || "Comprobante")
      );
      return;
    }

    const cotCard = e.target.closest("[data-cotid]");
    if (cotCard) {
      const cot = cotizaciones.find((x) => x.id === cotCard.dataset.cotid);
      if (!cot) return;
      if (e.target.closest(".btn-generar-venta-cot")) {
        if (esCotizacionVencida(cot)) {
          renderCotizacionesTab();
          return alert("Esta cotización ya superó su vigencia de 3 días.");
        }
        state.cotizacionPendiente = cot;
        if (typeof window.NEXUS_VE_NAV === "function") window.NEXUS_VE_NAV("caja-pos");
      } else if (e.target.closest(".btn-pdf-cot-archivo")) {
        abrirDocumentoPDF("cotizacion", cot, state);
      } else if (e.target.closest(".btn-del-cot-archivo")) {
        const btnDel = e.target.closest(".btn-del-cot-archivo");
        const keyLock = `cot::${cot.id}`;
        if (procesandoIds.has(keyLock)) return;
        if (!confirm(`¿Eliminar la cotización #${cot.folio || cot.id}?`)) return;

        const auth = await solicitarAutorizacionPin(state, {
          modulo: "archivo",
          accion: `Eliminar cotización #${cot.folio || cot.id}`,
          detalle: `${cot.cliente?.nombre || "Consumidor Final"} • $${formatearMilesComa(cot.totalUsd)}`,
          permitirLote: true
        });
        if (!auth.autorizado) return;

        procesandoIds.add(keyLock);
        btnDel.disabled = true;
        btnDel.textContent = "...";
        try {
          await deleteDoc(doc(refs.cotizaciones(), cot.id));
          await registrarEventoAuditoria(state, {
            modulo: "archivo",
            categoria: "ventas",
            accion: `Cotización #${cot.folio || cot.id} eliminada`,
            resumen: `Cliente: ${cot.cliente?.nombre || "Consumidor Final"} • Total: $${formatearMilesComa(cot.totalUsd)}.`,
            entidadId: cot.id,
            entidadCodigo: `#${cot.folio || cot.id}`,
            entidadNombre: cot.cliente?.nombre || "Consumidor Final",
            firmante: auth.firmante
          });
        } catch (err) {
          alert("No se pudo eliminar la cotización: " + err.message);
          if (root.isConnected) {
            btnDel.disabled = false;
            btnDel.textContent = "✕";
          }
        } finally {
          procesandoIds.delete(keyLock);
        }
      }
      return;
    }

    const card = e.target.closest("[data-nid]");
    if (!card) return;
    const nota = notas.find((x) => x.id === card.dataset.nid);
    if (!nota) return;

    if (e.target.closest(".btn-desglose-nota")) abrirModalDesglose(nota);
    else if (e.target.closest(".btn-captures-nota")) abrirModalCaptures(nota);
    else if (e.target.closest(".btn-envio-nota")) abrirModalEnvio(nota);
    else if (e.target.closest(".btn-editar-nota")) abrirEdicionNota(nota);
    else if (e.target.closest(".btn-cambio-dev-nota")) abrirModalCambioDevolucion(nota);
    else if (e.target.closest(".btn-pdf-nota")) abrirDocumentoPDF("nota", nota, state);
    else if (e.target.closest(".btn-anular-nota")) {
      const btnAnul = e.target.closest(".btn-anular-nota");
      const keyLock = `anul::${nota.id}`;
      if (procesandoIds.has(keyLock)) return;

      if (!puedeAnularNotas) {
        return alert("Tu usuario no tiene permisos para anular notas.");
      }
      if (tieneAbonosRegistrados(nota)) {
        return alert("No se puede anular una nota que ya tiene abonos registrados.");
      }
      const msgAnular = usaDobleInventario
        ? `¿Anular la Nota #${nota.folio || nota.id}? Se revertirá el stock de ${lblAlm}/${lblPla} y los saldos a favor aplicados.`
        : `¿Anular la Nota #${nota.folio || nota.id}? Se revertirá el stock al inventario y los saldos a favor aplicados.`;
      if (!confirm(msgAnular)) return;

      const simAnul = simboloCanalNota(nota);
      const totalAnul = Number(nota.totalCanal ?? nota.totalUsd ?? 0);
      const auth = await solicitarAutorizacionPin(state, {
        modulo: "archivo",
        accion: `Anular Nota #${nota.folio || nota.id}`,
        detalle: `Cliente: ${nota.cliente?.nombre || "Consumidor Final"} • Total: ${simAnul}${formatearMilesComa(totalAnul)}`,
        permitirLote: false
      });
      if (!auth.autorizado) return;

      procesandoIds.add(keyLock);
      btnAnul.disabled = true;
      btnAnul.textContent = "...";

      try {
        const anuladorNombre = auth.firmante?.nombre || state.sesion.usuario || "Administrador";
        await runTransaction(db, async (tx) => {
          const nRef = doc(refs.notasEntrega(), nota.id);
          const snap = await tx.get(nRef);
          if (!snap.exists()) return;
          const nData = snap.data();
          if (nData.anulada || nData.cierreId) return;
          if (tieneAbonosRegistrados(nData)) {
            throw new Error("La nota ya tiene abonos registrados y no puede anularse.");
          }

          const revertPorProd = new Map();
          for (const it of nData.items || []) {
            const pid = it.prodId || it.id;
            const cant = Number(it.cantidad || 0);
            if (!pid || cant <= 0) continue;
            const rec = revertPorProd.get(pid) || { alm: 0, pla: 0 };
            if (!usaDobleInventario || it.origen === "almacen") rec.alm += cant;
            else rec.pla += cant;
            revertPorProd.set(pid, rec);
          }

          const prodSnaps = new Map();
          for (const pid of revertPorProd.keys()) {
            prodSnaps.set(pid, await tx.get(doc(refs.catalogo(), pid)));
          }

          const docCli = normalizarIdVE(nData.cliente?.documento || "");
          const esClienteReal = Boolean(docCli && docCli !== "V-00000000");
          const descFavorOrig = Number(nData.saldoFavorDescontadoOriginal ?? nData.saldoFavorAplicadoUsd ?? 0);
          const sobrepagoOrig = Number(nData.sobrepagoAcreditadoOriginal ?? nData.sobrepagoUsd ?? 0);
          let cliRef = null;
          let cliDataActual = {};
          if (esClienteReal && (descFavorOrig > 0.01 || sobrepagoOrig > 0.01)) {
            cliRef = doc(refs.clientes(), docCli);
            const cliSnap = await tx.get(cliRef);
            cliDataActual = cliSnap.data() || {};
          }

          for (const [pid, rec] of revertPorProd.entries()) {
            const pData = prodSnaps.get(pid)?.data() || {};
            const upd = {};
            if (rec.alm > 0) upd.stockAlmacen = Number(pData.stockAlmacen || 0) + rec.alm;
            if (usaDobleInventario && rec.pla > 0) {
              upd.pedidosPlantaCount = Math.max(0, Number(pData.pedidosPlantaCount || 0) - rec.pla);
            }
            if (Object.keys(upd).length) tx.set(doc(refs.catalogo(), pid), upd, { merge: true });
          }

          if (cliRef) {
            const cliFavorActual = Number(cliDataActual.saldoAFavorUsd ?? cliDataActual.saldoFavorUsd ?? 0);
            const nuevoFavorRev = Math.max(0, redondear2(cliFavorActual + descFavorOrig - sobrepagoOrig));
            const payloadRev = {
              saldoAFavorUsd: nuevoFavorRev,
              saldoFavorUsd: nuevoFavorRev,
              actualizadoEn: serverTimestamp()
            };
            if (nuevoFavorRev <= 0.01) {
              payloadRev.saldoFavorMetodo = "";
              payloadRev.saldoFavorTasaModo = "";
            } else if (!cliDataActual.saldoFavorTasaModo) {
              payloadRev.saldoFavorTasaModo = nData.saldoFavorOrigenModoUsado || nData.sobrepagoTasaModo || "USDT";
            }
            tx.set(cliRef, payloadRev, { merge: true });
          }

          tx.update(nRef, {
            anulada: true,
            saldoPendienteUsd: 0,
            saldoPendienteCanal: 0,
            anuladaEn: serverTimestamp(),
            anuladaPor: anuladorNombre,
            anuladaFirmanteId: auth.firmante?.id || "sesion"
          });
        });

        await registrarEventoAuditoria(state, {
          modulo: "archivo",
          categoria: "ventas",
          accion: `Nota #${nota.folio || nota.id} ANULADA`,
          resumen: `Cliente: ${nota.cliente?.nombre || "Consumidor Final"} • Total anulado: ${simAnul}${formatearMilesComa(totalAnul)} • Stock revertido.`,
          entidadId: nota.id,
          entidadCodigo: `#${nota.folio || nota.id}`,
          entidadNombre: nota.cliente?.nombre || "Consumidor Final",
          cambios: [
            { campo: "Estado Nota", antes: "Activa", despues: "ANULADA" },
            { campo: "Monto revertido", antes: `${simAnul}${formatearMilesComa(totalAnul)}`, despues: `${simAnul}0` },
            ...(nota.items || []).slice(0, 6).map((it) => ({
              campo: `Stock ${it.codigo || it.descripcion}`,
              antes: "Vendido",
              despues: `+${it.cantidad} und devueltas`
            }))
          ],
          firmante: auth.firmante
        });

        if (notaEnEdicion?.id === nota.id) cerrarEdicionNota();
        if (typeof window.NEXUS_VE_REFRESH_ALERTAS === "function") window.NEXUS_VE_REFRESH_ALERTAS();
        alert(`✓ Nota #${nota.folio || nota.id} anulada y firmada por ${anuladorNombre}.`);
      } catch (err) {
        alert("No se pudo anular la nota: " + err.message);
        if (root.isConnected) {
          btnAnul.disabled = false;
          btnAnul.textContent = "Anular";
        }
      } finally {
        procesandoIds.delete(keyLock);
      }
    }
  });

  function mezclarConLive(actuales = [], liveArr = [], sortFn) {
    const mapa = new Map();
    for (const item of actuales) mapa.set(item.id, item);
    for (const item of liveArr) mapa.set(item.id, item);
    return Array.from(mapa.values()).sort(sortFn);
  }

  async function cargarDatos(forzar = false) {
    if (cargandoDatos) return;
    cargandoDatos = true;
    const btnRec = root.querySelector("#btnRecargarArchivo");
    if (btnRec) {
      btnRec.disabled = true;
      btnRec.textContent = "↻ ...";
    }
    try {
      const [listaNotas, listaCots, listaCat, listaGastos, listaCierres, listaClientes, snapAud] = await Promise.all([
        typeof state.obtenerNotas === "function" ? state.obtenerNotas({ forzar }) : getDocs(refs.notasEntrega()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerCotizaciones === "function" ? state.obtenerCotizaciones({ forzar }) : getDocs(refs.cotizaciones()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerCatalogo === "function" ? state.obtenerCatalogo({ forzar }) : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerGastos === "function" ? state.obtenerGastos({ forzar }) : getDocs(refs.gastosCaja()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerCierres === "function" ? state.obtenerCierres({ forzar }) : getDocs(refs.cierresCaja()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerClientes === "function" ? state.obtenerClientes({ forzar }) : getDocs(refs.clientes()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        getDocs(colAuditoria).catch(() => null)
      ]);
      if (!root.isConnected) return;
      notas = [...listaNotas].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
      cotizaciones = [...listaCots].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
      catalogo = listaCat;
      gastos = [...listaGastos].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
      cierres = [...listaCierres].sort((a, b) => Number(b.cerradoTs || b.creadoTs || 0) - Number(a.cerradoTs || a.creadoTs || 0));
      clientes = Array.isArray(listaClientes) ? listaClientes : [];
      if (snapAud) {
        auditoria = snapAud.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
      }
      state.purgarCotizacionesVencidas?.(cotizaciones);
      if (forzar) {
        nubeCargada.notasEntrega = true;
        nubeCargada.gastosCaja = true;
        nubeCargada.cierresCaja = true;
      }
      if (notaCapturesActiva) {
        const fresca = notas.find((x) => x.id === notaCapturesActiva.id);
        if (fresca) { notaCapturesActiva = fresca; renderModalCapturesNota(); }
      }
      render();
    } catch (err) {
      if (root.isConnected) {
        alert("No se pudo sincronizar Archivo: " + (err?.message || err));
      }
    } finally {
      cargandoDatos = false;
      if (btnRec && root.isConnected) {
        btnRec.disabled = false;
        btnRec.textContent = "↻ Sincronizar";
      }
    }
  }

  root.querySelector("#btnRecargarArchivo").addEventListener("click", () => cargarDatos(true));

  const unsubAuditoria = onSnapshot(
    colAuditoria,
    (snap) => {
      if (!root.isConnected) return;
      auditoria = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
      actualizarBadgeCotizacionesUI();
      if (tabActual === "bitacora") renderBitacora();
    },
    (err) => console.warn("onSnapshot auditoria:", err)
  );

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["notasEntrega", "cotizaciones", "catalogo", "gastosCaja", "cierresCaja", "clientes", "empresa"], () => {
        if (!root.isConnected) return;
        const liveNotas = state.live?.notasEntrega || [];
        const liveGastos = state.live?.gastosCaja || [];
        const liveCierres = state.live?.cierresCaja || [];

        notas = nubeCargada.notasEntrega
          ? mezclarConLive(notas, liveNotas, (a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0))
          : [...liveNotas].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));

        gastos = nubeCargada.gastosCaja
          ? mezclarConLive(gastos, liveGastos, (a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0))
          : [...liveGastos].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));

        cierres = nubeCargada.cierresCaja
          ? mezclarConLive(cierres, liveCierres, (a, b) => Number(b.cerradoTs || b.creadoTs || 0) - Number(a.cerradoTs || a.creadoTs || 0))
          : [...liveCierres].sort((a, b) => Number(b.cerradoTs || b.creadoTs || 0) - Number(a.cerradoTs || a.creadoTs || 0));

        cotizaciones = [...(state.live?.cotizaciones || [])].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
        catalogo = state.live?.catalogo || catalogo;
        clientes = state.live?.clientes || clientes;

        if (notaCapturesActiva) {
          const fresca = notas.find((x) => x.id === notaCapturesActiva.id);
          if (fresca) { notaCapturesActiva = fresca; renderModalCapturesNota(); }
        }
        render();
      })
    : null;

  actualizarEtiquetasRangoUI();
  await cargarDatos(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
    if (typeof unsubAuditoria === "function") unsubAuditoria();
  };
}
