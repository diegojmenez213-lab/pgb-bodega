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
  normalizarIdVE,
  serverTimestamp,
  obtenerFechaLocalIso,
  procesarArchivoComprobante
} from "../core/db.js";
import { abrirDocumentoPDF } from "./documentos-pdf.js";

const EXPIRACION_COT_MS = 3 * 24 * 60 * 60 * 1000;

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

function normalizarTextoComparacion(str = "") {
  return String(str || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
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

function getTasasActuales(state) {
  const t = state.tasas || {};
  const bcv = state.modoTasaBCV === "manana" && t.bcvManana ? t.bcvManana : t.bcvHoy;
  return {
    bcv: Number(bcv || 0),
    usdt: Number(t.usdt || 0),
    eur: Number(t.eur || 0)
  };
}

function calcularUsdtAlCobroPago({ metodo = "", montoUsd = 0, montoBs = 0, tasaUsdt = 0, tasaEur = 0 }) {
  const usd = redondear2(montoUsd);
  const bs = redondear2(montoBs);
  const tUsdt = Number(tasaUsdt || 0);
  const tEur = Number(tasaEur || 0);

  if (esMetodoDirectoUsdt(metodo)) return usd;
  if (esMetodoBs(metodo)) {
    return bs > 0 && tUsdt > 0 ? redondear2(bs / tUsdt) : usd;
  }
  if (esMetodoEur(metodo)) {
    const bsEur = bs > 0 ? bs : (tEur > 0 ? redondear2(usd * tEur) : 0);
    return bsEur > 0 && tUsdt > 0 ? redondear2(bsEur / tUsdt) : usd;
  }
  return usd;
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
  const texto = String(enteraNum).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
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

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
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
  const puedeAnular = state.permisos?.puedeAnularNotas !== false;
  const fDetal = Number(state.empresa?.precios?.factorDetal) || 2.5;
  const fMayor = Number(state.empresa?.precios?.factorMayor) || 2.0;

  const lblAlm = usaDobleInventario ? (esModoCalzado ? "Tienda" : "Almacén") : "Inventario";
  const lblPla = esModoCalzado ? "Depósito" : "Planta";

  root.innerHTML = `
    <div class="space-y-4 max-w-6xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Archivo Histórico</h1>
          <p class="text-xs text-slate-500">Ventas, cambios/devoluciones, cotizaciones vigentes (3 días), cierres y gastos.</p>
        </div>
        <button id="btnRecargarArchivo" type="button" class="px-3 py-2 rounded-xl bg-slate-950 text-white text-xs font-extrabold cursor-pointer">
          ↻ Sincronizar
        </button>
      </div>

      <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5 bg-slate-200/70 p-1 rounded-2xl">
        <button type="button" data-tab="ventas" class="btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer">
          🧾 Ventas y Abonos
        </button>
        <button type="button" data-tab="cotizaciones" class="btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold text-slate-700 cursor-pointer flex items-center justify-center gap-1.5">
          <span>📄 Cotizaciones</span>
          <span id="badgeCountCotsArchivo" class="hidden px-1.5 py-0.5 rounded-full bg-amber-500 text-white text-[10px] font-extrabold">0</span>
        </button>
        <button type="button" data-tab="cierres" class="btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold text-slate-700 cursor-pointer">
          🔒 Cierres de Caja
        </button>
        <button type="button" data-tab="gastos" class="btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold text-slate-700 cursor-pointer">
          💸 Gastos
        </button>
      </div>

      <div class="ve-card p-3 space-y-2.5">
        <div class="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
          <input id="busqArchivo" type="text" placeholder="Buscar folio, cliente, RIF, ref., guía o concepto..." class="sm:col-span-4 bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />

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
          <button type="button" data-rango="hoy" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer">Hoy</button>
          <button type="button" data-rango="ayer" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">Ayer</button>
          <button type="button" data-rango="7d" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">Últimos 7 días</button>
          <button type="button" data-rango="mes_actual" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">Este mes</button>
          <button type="button" data-rango="mes_anterior" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">Mes pasado</button>
          <button type="button" data-rango="todo" class="btn-rango-rapido px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">☁️ Todo (+4m nube)</button>
          <span id="badgeEstadoNubeArchivo" class="hidden ml-auto text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-100 text-sky-900">☁️ Historial completo cargado</span>
        </div>

        <div id="barraFiltrosRapidos" class="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-100">
          <button type="button" data-frapido="todas" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer">Todo el rango</button>
          <button type="button" data-frapido="solo_abonos" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer">💳 Solo Abonos</button>
          <button type="button" data-frapido="con_cambios" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-violet-300 text-violet-900 cursor-pointer">🔄 Con Cambios</button>
          <button type="button" data-frapido="anuladas" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-rose-300 text-rose-800 cursor-pointer">🚫 Anuladas</button>
          ${esCapturesActivos ? `
            <button type="button" data-frapido="sin_capture" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-amber-300 text-amber-900 cursor-pointer">🟡 Sin comprobante</button>
            <button type="button" data-frapido="con_capture" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-emerald-300 text-emerald-900 cursor-pointer">🟢 Con comprobante</button>
          ` : ""}
          ${esEnviosActivos ? `
            <button type="button" data-frapido="con_envio" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">🚚 Con Envío</button>
            <button type="button" data-frapido="sin_guia" class="btn-filtro-rapido px-3 py-1 rounded-full text-[11px] font-extrabold bg-white border border-indigo-300 text-indigo-900 cursor-pointer">⏳ Pendientes de Guía</button>
          ` : ""}
        </div>
      </div>

      <div id="panelEditarNota" class="hidden ve-card border-2 border-sky-400 bg-sky-50/40 p-4 space-y-3">
        <div class="flex items-center justify-between gap-2 border-b border-sky-200 pb-2">
          <div>
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-sky-900">Edición en Jornada Activa</div>
            <h2 id="titEditarNota" class="text-sm font-extrabold text-slate-950">Editando Nota #---</h2>
          </div>
          <button id="btnCerrarEditarNota" type="button" class="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-xs font-extrabold cursor-pointer">✕ Cancelar</button>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 p-2.5 rounded-xl bg-white border border-sky-200">
          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Cédula / RIF del Cliente</label>
            <input id="editCliDoc" type="text" placeholder="V-12345678" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-mono-ve font-extrabold uppercase outline-none focus:border-slate-950" />
          </div>
          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Nombre / Razón Social</label>
            <input id="editCliNom" type="text" placeholder="Nombre del cliente" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-bold outline-none focus:border-slate-950" />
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
              <button id="btnIgualarPagoEdit" type="button" class="px-2 py-1 rounded-lg bg-white border border-sky-300 text-[10px] font-extrabold text-sky-900 cursor-pointer">Igualar pago al total</button>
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
              <button type="button" id="btnEditExcVuelto" class="py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-sky-700 text-white cursor-pointer">💵 Devolver vuelto (ajustar pago)</button>
              <button type="button" id="btnEditExcFavor" class="py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer">💾 Dejar Saldo a Favor</button>
            </div>
          </div>
        </div>

        <div class="flex justify-end gap-2 pt-2">
          <button id="btnGuardarEdicionNota" type="button" class="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">✓ Guardar Cambios en la Nota</button>
        </div>
      </div>

      <div id="contenidoArchivo" class="space-y-3">
        <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">Cargando archivo histórico...</div>
      </div>
    </div>

    <!-- Modal Cambio de Talla / Producto o Devolución -->
    <div id="modalCambioDevolucion" class="hidden fixed inset-0 z-[76] bg-slate-950/60 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-2 sm:p-4">
      <div class="bg-white w-full max-w-xl max-h-[92vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-violet-700">Postventa • Cambio / Devolución</div>
            <h3 id="titModalCambio" class="text-sm font-extrabold text-slate-950 truncate">Nota #---</h3>
          </div>
          <button type="button" id="btnCerrarModalCambio" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>

        <div class="p-4 space-y-3.5 overflow-y-auto flex-1 text-xs">
          <div class="grid grid-cols-2 gap-1.5 bg-slate-100 p-1 rounded-xl">
            <button type="button" data-cmodo="cambio" class="btn-cmodo py-2 rounded-lg text-xs font-extrabold bg-slate-950 text-white cursor-pointer">🔄 Cambio Talla / Prod.</button>
            <button type="button" data-cmodo="devolucion" class="btn-cmodo py-2 rounded-lg text-xs font-extrabold text-slate-700 cursor-pointer">↩ Devolución</button>
          </div>

          <div class="space-y-1.5">
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block">1. Producto de la nota que devuelve el cliente</label>
            <div id="listaItemsNotaCambio" class="space-y-1.5"></div>
          </div>

          <div class="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200">
            <span class="font-extrabold text-slate-800">Cantidad a cambiar / devolver:</span>
            <div class="flex items-center gap-1.5">
              <button type="button" id="btnCantCambioMenos" class="w-7 h-7 rounded-lg bg-white border border-slate-300 font-extrabold cursor-pointer">−</button>
              <input id="inpCantCambio" type="number" min="1" value="1" class="w-14 h-7 bg-white border border-slate-300 rounded-lg text-center font-mono-ve font-extrabold" />
              <button type="button" id="btnCantCambioMas" class="w-7 h-7 rounded-lg bg-slate-950 text-white font-extrabold cursor-pointer">+</button>
            </div>
          </div>

          <div id="bloqueSeleccionReemplazo" class="space-y-2 pt-1 border-t border-slate-200">
            <label class="text-[10px] font-extrabold uppercase text-violet-800 block">2. Nuevo producto / talla que se lleva el cliente</label>
            <div id="sugerenciasMismoModelo" class="hidden space-y-1">
              <div class="text-[10px] font-bold text-slate-500">Otras tallas / colores disponibles del mismo modelo:</div>
              <div id="chipsMismoModelo" class="flex flex-wrap gap-1.5"></div>
            </div>
            <input id="busqReemplazoCambio" type="text" placeholder="Buscar otro modelo, código, talla o color en inventario..." class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />
            <div id="resReemplazoCambio" class="space-y-1 max-h-40 overflow-y-auto"></div>
            <div id="boxReemplazoElegido" class="hidden p-2.5 rounded-xl bg-violet-50 border border-violet-300 flex items-center justify-between gap-2"></div>
          </div>

          <div id="boxResumenFinancieroCambio" class="p-3 rounded-xl bg-slate-950 text-white space-y-1.5"></div>

          <div id="bloqueAjustePositivo" class="hidden p-3 rounded-xl bg-emerald-50 border border-emerald-300 space-y-2">
            <div class="text-[11px] font-extrabold text-emerald-950">¿Cómo se cubre la diferencia a pagar hoy?</div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <select id="selTipoCobroDif" class="bg-white border border-emerald-300 rounded-xl px-2.5 py-2 text-xs font-bold">
                <option value="cobrar">Cobrar hoy (entra a Caja actual)</option>
                <option value="credito">Sumar a deuda a crédito</option>
              </select>
              <select id="selMetCobroDif" class="bg-white border border-emerald-300 rounded-xl px-2.5 py-2 text-xs font-bold">
                ${METODOS_PAGO.map((m) => `<option value="${m}">${m}</option>`).join("")}
              </select>
            </div>
            <input id="inpRefCobroDif" type="text" placeholder="Referencia (opcional)" class="w-full bg-white border border-emerald-300 rounded-xl px-3 py-1.5 text-xs font-mono-ve font-bold" />
          </div>

          <div id="bloqueAjusteNegativo" class="hidden p-3 rounded-xl bg-amber-50 border border-amber-300 space-y-2">
            <div class="text-[11px] font-extrabold text-amber-950">¿Cómo resuelves el monto a favor del cliente?</div>
            <select id="selTipoReembolso" class="w-full bg-white border border-amber-300 rounded-xl px-2.5 py-2 text-xs font-bold">
              <option value="favor">Dejar como Saldo a Favor del cliente</option>
              <option value="reembolso">Devolver dinero hoy (registra salida en Caja actual)</option>
            </select>
            <div id="wrapMetReembolso" class="hidden">
              <select id="selMetReembolso" class="w-full bg-white border border-amber-300 rounded-xl px-2.5 py-2 text-xs font-bold">
                ${METODOS_PAGO.map((m) => `<option value="${m}">${m}</option>`).join("")}
              </select>
            </div>
            <div id="txtAvisoDeudaCambio" class="hidden text-[10px] font-bold text-amber-900"></div>
          </div>

          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Motivo / Observación (opcional)</label>
            <input id="inpMotivoCambio" type="text" placeholder="Ej: Cambio de talla 38 a 39 por ajuste" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-semibold" />
          </div>
        </div>

        <div class="p-3.5 border-t border-slate-200 flex items-center justify-end gap-2 bg-slate-50">
          <button type="button" id="btnCancelarModalCambio" class="px-3.5 py-2 rounded-xl bg-white border border-slate-300 text-xs font-bold text-slate-700 cursor-pointer">Cancelar</button>
          <button type="button" id="btnConfirmarCambio" class="px-4 py-2 rounded-xl bg-violet-700 hover:bg-violet-800 text-white text-xs font-extrabold cursor-pointer">✓ Confirmar Operación</button>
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
              <button type="button" id="btnGenerarPdfEntrega" class="px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-extrabold cursor-pointer">📄 Generar PDF Entrega</button>
              <button type="button" id="btnCopiarDatosEnvio" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-extrabold cursor-pointer">📋 Copiar</button>
            </div>
            <div class="flex items-center gap-2">
              <button type="button" id="btnCancelarModalEnvio" class="px-3 py-2 rounded-xl bg-white border border-slate-300 text-slate-700 font-bold cursor-pointer">Cerrar</button>
              <button id="btnGuardarEnvio" type="submit" class="px-4 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white font-extrabold cursor-pointer">✓ Guardar</button>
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
              <a id="btnDescargarCapture" href="#" download="comprobante" class="px-2.5 py-1 rounded-lg bg-slate-950 text-white text-[10px] font-extrabold">⬇ Descargar</a>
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
  const nubeCargada = { notasEntrega: false, gastosCaja: false, cierresCaja: false };
  let cargandoNube = false;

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

  let notaCambioActiva = null;
  let modoCambio = "cambio";
  let idxItemCambio = 0;
  let cantCambio = 1;
  let reemplazoProd = null;
  let procesandoCambio = false;

  const contEl = root.querySelector("#contenidoArchivo");
  const busqEl = root.querySelector("#busqArchivo");
  const popoverDesde = root.querySelector("#popoverRangoDesde");
  const popoverHasta = root.querySelector("#popoverRangoHasta");
  const modalCambio = root.querySelector("#modalCambioDevolucion");
  const modalDesglose = root.querySelector("#modalDesgloseVenta");
  const modalEnvio = root.querySelector("#modalGestionEnvio");
  const modalCaptures = root.querySelector("#modalCapturesNota");
  const modalVisorSimple = root.querySelector("#modalVisorSimple");

  function empUrl(emp) {
    return emp?.logoUrl || "";
  }

  function precioProductoParaCanal(p, canal = "USDT") {
    const costo = Number(p?.costoUsd || 0);
    if (esModoCalzado) {
      const baseUsdt = Number(p?.precioVentaUsdt || p?.precioVentaFijoUsd || costo || 0);
      if (baseUsdt <= 0) return 0;
      if (canal === "BCV") return Number(p?.precioVentaBcvUsd || redondear2(baseUsdt + 10));
      if (canal === "EUR") return Number(p?.precioVentaEurBcv || redondear2(baseUsdt + 5));
      return redondear2(baseUsdt);
    }
    if (canal === "MAYOR") return redondear2(costo * fMayor);
    const fijo = Number(p?.precioVentaFijoUsd || 0);
    return fijo > 0 ? redondear2(fijo) : redondear2(costo * fDetal);
  }

  function stockDispCambio(p) {
    const stAlm = Math.max(0, Number(p?.stockAlmacen || 0));
    if (!usaDobleInventario) return stAlm;
    if (stAlm > 0) return stAlm;
    if (p?.plantaSinStock) return 9999;
    return Math.max(0, Number(p?.stockPlanta || 0));
  }

  function claveColeccionTabActual() {
    if (tabActual === "cierres") return "cierresCaja";
    if (tabActual === "gastos") return "gastosCaja";
    if (tabActual === "cotizaciones") return "cotizaciones";
    return "notasEntrega";
  }

  function actualizarBadgeEstadoNubeUI() {
    const badge = root.querySelector("#badgeEstadoNubeArchivo");
    if (!badge) return;
    const clave = claveColeccionTabActual();
    if (clave === "cotizaciones") {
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
    if (!badge) return;
    const ahora = Date.now();
    const count = cotizaciones.filter((c) => !esCotizacionVencida(c, ahora)).length;
    if (count > 0) {
      badge.textContent = String(count);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  }

  async function asegurarHistoricoSiNecesario({ forzar = false, forzarTodo = false } = {}) {
    const clave = claveColeccionTabActual();
    if (clave === "cotizaciones" || typeof state.buscarHistoricoNube !== "function") return;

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
        if (rangoDesdeIso && rangoHastaIso && rangoDesdeIso > rangoHastaIso) rangoHastaIso = rangoDesdeIso;
        popoverDesde.classList.add("hidden");
      } else {
        rangoHastaIso = iso;
        if (rangoDesdeIso && rangoHastaIso && rangoHastaIso < rangoDesdeIso) rangoDesdeIso = rangoHastaIso;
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
      if (tipo === "hoy") { rangoDesdeIso = hoy; rangoHastaIso = hoy; }
      else if (tipo === "ayer") { const ayer = desplazarFechaIso(hoy, -1); rangoDesdeIso = ayer; rangoHastaIso = ayer; }
      else if (tipo === "7d") { rangoDesdeIso = desplazarFechaIso(hoy, -6); rangoHastaIso = hoy; }
      else if (tipo === "mes_actual") { const r = rangoMesCompleto(hoy.slice(0, 7)); rangoDesdeIso = r?.desde || hoy; rangoHastaIso = hoy; }
      else if (tipo === "mes_anterior") {
        const [y, m] = hoy.slice(0, 7).split("-").map(Number);
        const prevYm = new Date(Date.UTC(y, (m || 1) - 2, 1)).toISOString().slice(0, 7);
        const r = rangoMesCompleto(prevYm);
        rangoDesdeIso = r?.desde || "";
        rangoHastaIso = r?.hasta || "";
      } else if (tipo === "todo") { rangoDesdeIso = ""; rangoHastaIso = ""; }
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

  /* ===== MODAL CAMBIO DE TALLA / PRODUCTO Y DEVOLUCIÓN ===== */
  function cerrarModalCambio() {
    notaCambioActiva = null;
    reemplazoProd = null;
    modalCambio.classList.add("hidden");
  }

  root.querySelector("#btnCerrarModalCambio").addEventListener("click", cerrarModalCambio);
  root.querySelector("#btnCancelarModalCambio").addEventListener("click", cerrarModalCambio);
  modalCambio.addEventListener("click", (e) => { if (e.target === modalCambio) cerrarModalCambio(); });

  function renderListaItemsNotaCambio() {
    if (!notaCambioActiva) return;
    const items = Array.isArray(notaCambioActiva.items) ? notaCambioActiva.items : [];
    const sim = simboloCanalNota(notaCambioActiva);
    if (idxItemCambio >= items.length) idxItemCambio = 0;
    const itemSel = items[idxItemCambio];
    const maxCant = Math.max(1, Number(itemSel?.cantidad || 1));
    if (cantCambio > maxCant) cantCambio = maxCant;
    root.querySelector("#inpCantCambio").value = String(cantCambio);
    root.querySelector("#inpCantCambio").max = String(maxCant);

    root.querySelector("#listaItemsNotaCambio").innerHTML = items.map((it, idx) => {
      const sel = idx === idxItemCambio;
      return `
        <button type="button" data-cidx="${idx}" class="btn-pick-citem w-full text-left p-2.5 rounded-xl border-2 flex items-center justify-between gap-2 cursor-pointer transition ${
          sel ? "bg-violet-50 border-violet-600" : "bg-slate-50 border-slate-200 hover:border-slate-400"
        }">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve font-extrabold text-slate-950">${escaparHtml(it.codigo || it.id || "")}</span>
              ${it.talla ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-100 text-violet-900">Talla ${escaparHtml(it.talla)}</span>` : ""}
              ${it.colorProducto ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(it.colorProducto)}</span>` : ""}
            </div>
            <div class="text-[11px] font-semibold text-slate-700 truncate">${escaparHtml(it.descripcion || "")}</div>
          </div>
          <div class="text-right font-mono-ve shrink-0">
            <div class="font-extrabold text-slate-950">${it.cantidad} × ${sim}${formatearMilesComa(it.precioUsd)}</div>
            <div class="text-[10px] text-slate-500">En nota</div>
          </div>
        </button>
      `;
    }).join("");

    renderSugerenciasMismoModelo();
    renderResultadosReemplazoCambio();
    actualizarResumenModalCambio();
  }

  function renderSugerenciasMismoModelo() {
    const wrap = root.querySelector("#sugerenciasMismoModelo");
    const chips = root.querySelector("#chipsMismoModelo");
    if (!notaCambioActiva || modoCambio !== "cambio") {
      wrap.classList.add("hidden");
      return;
    }
    const itemSel = notaCambioActiva.items?.[idxItemCambio];
    if (!itemSel) { wrap.classList.add("hidden"); return; }

    const descNorm = normalizarTextoComparacion(itemSel.descripcion || "");
    const pidActual = itemSel.prodId || itemSel.id;
    const similares = catalogo.filter((p) => {
      if (!p || p.id === pidActual) return false;
      if (stockDispCambio(p) <= 0) return false;
      return descNorm && normalizarTextoComparacion(p.descripcion || "") === descNorm;
    }).slice(0, 12);

    if (!similares.length) {
      wrap.classList.add("hidden");
      return;
    }

    wrap.classList.remove("hidden");
    chips.innerHTML = similares.map((p) => {
      const sel = reemplazoProd?.id === p.id;
      const lbl = [p.talla ? `T${p.talla}` : "", p.colorProducto || "", `(${stockDispCambio(p)})`].filter(Boolean).join(" ");
      return `
        <button type="button" data-rpid="${encodeURIComponent(p.id)}" class="btn-pick-reemplazo px-2.5 py-1 rounded-xl text-[11px] font-extrabold border cursor-pointer ${
          sel ? "bg-violet-700 border-violet-700 text-white" : "bg-white border-violet-200 text-violet-950 hover:bg-violet-50"
        }">${escaparHtml(lbl || p.codigo)}</button>
      `;
    }).join("");
  }

  function renderResultadosReemplazoCambio() {
    const resBox = root.querySelector("#resReemplazoCambio");
    if (!notaCambioActiva || modoCambio !== "cambio") {
      resBox.innerHTML = "";
      return;
    }
    const q = normalizarTextoComparacion(root.querySelector("#busqReemplazoCambio").value);
    if (!q) {
      resBox.innerHTML = "";
      return;
    }
    const canal = notaCambioActiva.tarifaVentaModo || "USDT";
    const sim = simboloCanalNota(notaCambioActiva);
    const matches = catalogo.filter((p) => {
      if (stockDispCambio(p) <= 0) return false;
      const txt = normalizarTextoComparacion(`${p.codigo || ""} ${p.descripcion || ""} ${p.talla || ""} ${p.colorProducto || ""} ${p.marca || ""}`);
      return txt.includes(q);
    }).slice(0, 12);

    if (!matches.length) {
      resBox.innerHTML = `<div class="text-[11px] text-slate-400 text-center py-2">Sin productos disponibles con esa búsqueda.</div>`;
      return;
    }

    resBox.innerHTML = matches.map((p) => {
      const prec = precioProductoParaCanal(p, canal);
      const sel = reemplazoProd?.id === p.id;
      return `
        <button type="button" data-rpid="${encodeURIComponent(p.id)}" class="btn-pick-reemplazo w-full text-left p-2 rounded-xl border flex items-center justify-between gap-2 cursor-pointer ${
          sel ? "bg-violet-50 border-violet-600" : "bg-slate-50 border-slate-200 hover:bg-slate-100"
        }">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve font-extrabold text-slate-900">${escaparHtml(p.codigo || p.id)}</span>
              ${p.talla ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-900">T${escaparHtml(p.talla)}</span>` : ""}
              ${p.colorProducto ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(p.colorProducto)}</span>` : ""}
              <span class="text-[10px] font-bold text-slate-500">Stock: ${stockDispCambio(p)}</span>
            </div>
            <div class="text-[11px] text-slate-700 truncate">${escaparHtml(p.descripcion || "")}</div>
          </div>
          <span class="font-mono-ve text-xs font-extrabold text-emerald-700 shrink-0">${sim}${formatearMilesComa(prec)}</span>
        </button>
      `;
    }).join("");
  }

  function actualizarResumenModalCambio() {
    if (!notaCambioActiva) return;
    const itemSel = notaCambioActiva.items?.[idxItemCambio];
    if (!itemSel) return;

    const canal = notaCambioActiva.tarifaVentaModo || "USDT";
    const sim = simboloCanalNota(notaCambioActiva);
    const docCli = normalizarIdVE(notaCambioActiva.cliente?.documento || "");
    const esCliReal = Boolean(docCli && docCli !== "V-00000000");
    const saldoPendNota = Math.max(0, Number(notaCambioActiva.saldoPendienteUsd || 0));

    root.querySelectorAll(".btn-cmodo").forEach((b) => {
      const act = b.dataset.cmodo === modoCambio;
      b.className = act
        ? "btn-cmodo py-2 rounded-lg text-xs font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-cmodo py-2 rounded-lg text-xs font-extrabold text-slate-700 cursor-pointer";
    });
    root.querySelector("#bloqueSeleccionReemplazo").classList.toggle("hidden", modoCambio !== "cambio");

    const boxElegido = root.querySelector("#boxReemplazoElegido");
    if (modoCambio === "cambio" && reemplazoProd) {
      const precNuevo = precioProductoParaCanal(reemplazoProd, canal);
      boxElegido.classList.remove("hidden");
      boxElegido.innerHTML = `
        <div class="min-w-0">
          <div class="text-[10px] font-extrabold uppercase text-violet-700">Reemplazo seleccionado</div>
          <div class="font-extrabold text-slate-950 truncate">${escaparHtml(reemplazoProd.descripcion || reemplazoProd.codigo)} ${reemplazoProd.talla ? `(T${escaparHtml(reemplazoProd.talla)})` : ""} ${reemplazoProd.colorProducto ? `• ${escaparHtml(reemplazoProd.colorProducto)}` : ""}</div>
          <div class="text-[10px] font-mono-ve text-slate-600">Precio canal: ${sim}${formatearMilesComa(precNuevo)} • Stock: ${stockDispCambio(reemplazoProd)}</div>
        </div>
        <button type="button" id="btnQuitarReemplazo" class="text-xs font-extrabold text-rose-600 px-2 py-1 cursor-pointer shrink-0">✕</button>
      `;
      boxElegido.querySelector("#btnQuitarReemplazo")?.addEventListener("click", () => {
        reemplazoProd = null;
        renderSugerenciasMismoModelo();
        renderResultadosReemplazoCambio();
        actualizarResumenModalCambio();
      });
    } else {
      boxElegido.classList.add("hidden");
    }

    const precioOrig = Number(itemSel.precioUsd || 0);
    const montoDevuelto = redondear2(precioOrig * cantCambio);
    const precioNuevo = modoCambio === "cambio" && reemplazoProd ? precioProductoParaCanal(reemplazoProd, canal) : 0;
    const montoNuevo = modoCambio === "cambio" ? redondear2(precioNuevo * cantCambio) : 0;
    const diferencia = redondear2(montoNuevo - montoDevuelto);

    const boxRes = root.querySelector("#boxResumenFinancieroCambio");
    const bloquePos = root.querySelector("#bloqueAjustePositivo");
    const bloqueNeg = root.querySelector("#bloqueAjusteNegativo");
    const selTipoCobro = root.querySelector("#selTipoCobroDif");
    const selTipoReemb = root.querySelector("#selTipoReembolso");
    const avisoDeuda = root.querySelector("#txtAvisoDeudaCambio");

    if (selTipoCobro) {
      const optCre = selTipoCobro.querySelector('option[value="credito"]');
      if (optCre) optCre.disabled = !esCliReal;
      if (!esCliReal && selTipoCobro.value === "credito") selTipoCobro.value = "cobrar";
    }
    if (selTipoReemb) {
      const optFav = selTipoReemb.querySelector('option[value="favor"]');
      if (optFav) optFav.disabled = !esCliReal;
      if (!esCliReal && selTipoReemb.value === "favor") selTipoReemb.value = "reembolso";
    }
    root.querySelector("#wrapMetReembolso").classList.toggle("hidden", selTipoReemb.value !== "reembolso");

    if (modoCambio === "cambio" && !reemplazoProd) {
      boxRes.innerHTML = `<div class="text-xs font-bold text-amber-300">Selecciona arriba la talla o producto nuevo para calcular la diferencia.</div>`;
      bloquePos.classList.add("hidden");
      bloqueNeg.classList.add("hidden");
      return;
    }

    if (Math.abs(diferencia) < 0.01) {
      boxRes.innerHTML = `
        <div class="flex justify-between"><span>Devuelve (${cantCambio} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(montoDevuelto)}</span></div>
        <div class="flex justify-between"><span>Se lleva (${cantCambio} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(montoNuevo)}</span></div>
        <div class="pt-1 border-t border-white/15 font-extrabold text-emerald-400">✓ Cambio directo ($0 diferencia) — solo ajusta inventario</div>
      `;
      bloquePos.classList.add("hidden");
      bloqueNeg.classList.add("hidden");
    } else if (diferencia > 0) {
      boxRes.innerHTML = `
        <div class="flex justify-between"><span>Devuelve (${cantCambio} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(montoDevuelto)}</span></div>
        <div class="flex justify-between"><span>Se lleva (${cantCambio} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(montoNuevo)}</span></div>
        <div class="pt-1 border-t border-white/15 flex justify-between font-extrabold text-emerald-400">
          <span>Diferencia a cobrar:</span>
          <span class="font-mono-ve">+${sim}${formatearMilesComa(diferencia)}</span>
        </div>
      `;
      bloquePos.classList.remove("hidden");
      bloqueNeg.classList.add("hidden");
      root.querySelector("#selMetCobroDif").classList.toggle("hidden", selTipoCobro.value !== "cobrar");
      root.querySelector("#inpRefCobroDif").classList.toggle("hidden", selTipoCobro.value !== "cobrar");
    } else {
      const aFavorTotal = Math.abs(diferencia);
      const descDeuda = Math.min(saldoPendNota, aFavorTotal);
      const remanente = redondear2(aFavorTotal - descDeuda);
      boxRes.innerHTML = `
        <div class="flex justify-between"><span>Devuelve (${cantCambio} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(montoDevuelto)}</span></div>
        ${modoCambio === "cambio" ? `<div class="flex justify-between"><span>Se lleva (${cantCambio} und):</span><span class="font-mono-ve">${sim}${formatearMilesComa(montoNuevo)}</span></div>` : ""}
        <div class="pt-1 border-t border-white/15 flex justify-between font-extrabold text-amber-300">
          <span>Monto a favor del cliente:</span>
          <span class="font-mono-ve">${sim}${formatearMilesComa(aFavorTotal)}</span>
        </div>
        ${descDeuda > 0.01 ? `<div class="text-[11px] text-sky-300">• Se descuentan ${sim}${formatearMilesComa(descDeuda)} del saldo pendiente a crédito.</div>` : ""}
      `;
      bloquePos.classList.add("hidden");
      if (remanente > 0.01) {
        bloqueNeg.classList.remove("hidden");
        if (descDeuda > 0.01) {
          avisoDeuda.classList.remove("hidden");
          avisoDeuda.textContent = `Remanente tras descontar deuda: ${sim}${formatearMilesComa(remanente)}.`;
        } else {
          avisoDeuda.classList.add("hidden");
        }
      } else {
        bloqueNeg.classList.add("hidden");
      }
    }
  }

  function abrirModalCambio(n) {
    if (!n || n.anulada) return alert("No se pueden hacer cambios sobre una nota anulada.");
    if (!Array.isArray(n.items) || !n.items.length) return alert("Esta nota no tiene productos activos para cambiar o devolver.");
    notaCambioActiva = n;
    modoCambio = "cambio";
    idxItemCambio = 0;
    cantCambio = 1;
    reemplazoProd = null;
    root.querySelector("#titModalCambio").textContent = `Nota #${n.folio || n.id} • ${n.cliente?.nombre || "Consumidor Final"}${n.cierreId ? " (CERRADA)" : ""}`;
    root.querySelector("#busqReemplazoCambio").value = "";
    root.querySelector("#inpRefCobroDif").value = "";
    root.querySelector("#inpMotivoCambio").value = "";
    root.querySelector("#selTipoCobroDif").value = "cobrar";
    root.querySelector("#selTipoReembolso").value = "favor";
    renderListaItemsNotaCambio();
    modalCambio.classList.remove("hidden");
  }

  modalCambio.addEventListener("click", (e) => {
    const btnModo = e.target.closest(".btn-cmodo");
    if (btnModo) {
      modoCambio = btnModo.dataset.cmodo || "cambio";
      if (modoCambio === "devolucion") reemplazoProd = null;
      renderSugerenciasMismoModelo();
      renderResultadosReemplazoCambio();
      actualizarResumenModalCambio();
      return;
    }
    const btnItem = e.target.closest(".btn-pick-citem");
    if (btnItem) {
      idxItemCambio = Number(btnItem.dataset.cidx || 0);
      cantCambio = 1;
      reemplazoProd = null;
      renderListaItemsNotaCambio();
      return;
    }
    const btnRep = e.target.closest(".btn-pick-reemplazo");
    if (btnRep) {
      const pid = decodeURIComponent(btnRep.dataset.rpid || "");
      reemplazoProd = catalogo.find((p) => p.id === pid) || null;
      renderSugerenciasMismoModelo();
      renderResultadosReemplazoCambio();
      actualizarResumenModalCambio();
    }
  });

  root.querySelector("#btnCantCambioMenos").addEventListener("click", () => {
    cantCambio = Math.max(1, cantCambio - 1);
    root.querySelector("#inpCantCambio").value = String(cantCambio);
    actualizarResumenModalCambio();
  });
  root.querySelector("#btnCantCambioMas").addEventListener("click", () => {
    const maxC = Math.max(1, Number(notaCambioActiva?.items?.[idxItemCambio]?.cantidad || 1));
    cantCambio = Math.min(maxC, cantCambio + 1);
    root.querySelector("#inpCantCambio").value = String(cantCambio);
    actualizarResumenModalCambio();
  });
  root.querySelector("#inpCantCambio").addEventListener("input", (e) => {
    const maxC = Math.max(1, Number(notaCambioActiva?.items?.[idxItemCambio]?.cantidad || 1));
    cantCambio = Math.min(maxC, Math.max(1, parseInt(e.target.value, 10) || 1));
    actualizarResumenModalCambio();
  });
  root.querySelector("#busqReemplazoCambio").addEventListener("input", renderResultadosReemplazoCambio);
  root.querySelector("#selTipoCobroDif").addEventListener("change", actualizarResumenModalCambio);
  root.querySelector("#selTipoReembolso").addEventListener("change", actualizarResumenModalCambio);

  root.querySelector("#btnConfirmarCambio").addEventListener("click", async () => {
    if (procesandoCambio || !notaCambioActiva) return;
    const itemOrig = notaCambioActiva.items?.[idxItemCambio];
    if (!itemOrig) return;

    if (modoCambio === "cambio" && !reemplazoProd) {
      return alert("Selecciona el producto o talla de reemplazo.");
    }
    if (modoCambio === "cambio" && stockDispCambio(reemplazoProd) < cantCambio) {
      return alert(`Stock insuficiente para el reemplazo (disponible: ${stockDispCambio(reemplazoProd)}).`);
    }

    const canal = notaCambioActiva.tarifaVentaModo || "USDT";
    const tasasAct = getTasasActuales(state);
    const precioOrig = Number(itemOrig.precioUsd || 0);
    const precioNuevo = modoCambio === "cambio" ? precioProductoParaCanal(reemplazoProd, canal) : 0;
    const difTotal = redondear2((precioNuevo - precioOrig) * cantCambio);
    const tipoCobroDif = root.querySelector("#selTipoCobroDif").value;
    const metCobroDif = root.querySelector("#selMetCobroDif").value;
    const refCobroDif = root.querySelector("#inpRefCobroDif").value.trim();
    const tipoReemb = root.querySelector("#selTipoReembolso").value;
    const metReemb = root.querySelector("#selMetReembolso").value;
    const motivo = root.querySelector("#inpMotivoCambio").value.trim();

    if (difTotal > 0.01 && tipoCobroDif === "cobrar") {
      if (esMetodoBs(metCobroDif) && (tasasAct.bcv <= 0 || tasasAct.usdt <= 0)) {
        return alert("Las tasas BCV/USDT no están cargadas (0). Pulsa ↻ Tasas antes de cobrar en Bs.");
      }
      if (esMetodoEur(metCobroDif) && (tasasAct.eur <= 0 || tasasAct.usdt <= 0)) {
        return alert("Las tasas EUR/USDT no están cargadas (0). Pulsa ↻ Tasas antes de cobrar en EUR.");
      }
    }
    if (difTotal < -0.01 && tipoReemb === "reembolso") {
      if (esMetodoBs(metReemb) && (tasasAct.bcv <= 0 || tasasAct.usdt <= 0)) {
        return alert("Las tasas BCV/USDT no están cargadas (0). Pulsa ↻ Tasas antes de reembolsar en Bs.");
      }
    }

    procesandoCambio = true;
    const btn = root.querySelector("#btnConfirmarCambio");
    btn.disabled = true;
    btn.textContent = "Procesando...";

    try {
      const now = Date.now();
      const fechaHoy = obtenerFechaLocalIso(now);
      const fechaHoraTxt = formatearFechaHora(now, fechaHoy);
      const usuario = state.sesion?.usuario || "Administrador";
      const notaRef = doc(refs.notasEntrega(), notaCambioActiva.id);

      const stockParches = [];

      await runTransaction(db, async (tx) => {
        const snapNota = await tx.get(notaRef);
        if (!snapNota.exists()) throw new Error("La nota ya no existe.");
        const nData = snapNota.data();
        if (nData.anulada) throw new Error("La nota está anulada.");

        const itemsActuales = Array.isArray(nData.items) ? nData.items.map((x) => ({ ...x })) : [];
        const itReal = itemsActuales[idxItemCambio];
        if (!itReal || Number(itReal.cantidad || 0) < cantCambio) {
          throw new Error("La cantidad del ítem en la nota cambió; recarga e intenta de nuevo.");
        }

        const pidOrig = itReal.prodId || itReal.id;
        const origRef = doc(refs.catalogo(), pidOrig);
        const origSnap = await tx.get(origRef);

        let repRef = null;
        let repSnap = null;
        if (modoCambio === "cambio" && reemplazoProd) {
          repRef = doc(refs.catalogo(), reemplazoProd.id);
          repSnap = pidOrig === reemplazoProd.id ? origSnap : await tx.get(repRef);
        }

        const docCli = normalizarIdVE(nData.cliente?.documento || "");
        const esCliReal = Boolean(docCli && docCli !== "V-00000000");
        let cliRef = null;
        let cliData = {};
        if (esCliReal) {
          cliRef = doc(refs.clientes(), docCli);
          const cliSnap = await tx.get(cliRef);
          cliData = cliSnap.data() || {};
        }

        // 1. Devolver stock del producto devuelto
        const origData = origSnap.exists() ? origSnap.data() : {};
        let origAlm = Number(origData.stockAlmacen || 0);
        let origPed = Number(origData.pedidosPlantaCount || 0);
        if (!usaDobleInventario || itReal.origen === "almacen" || !itReal.origen) {
          origAlm += cantCambio;
        } else {
          origPed = Math.max(0, origPed - cantCambio);
        }

        // 2. Descontar stock del reemplazo (si aplica)
        let repOrigenUsado = "almacen";
        if (modoCambio === "cambio" && repRef && repSnap) {
          if (!repSnap.exists()) throw new Error("El producto de reemplazo ya no existe.");
          const repData = repSnap.data();
          let repAlm = pidOrig === reemplazoProd.id ? origAlm : Number(repData.stockAlmacen || 0);
          let repPla = Number(repData.stockPlanta || 0);
          const sinStockPla = Boolean(repData.plantaSinStock);

          if (!usaDobleInventario) {
            if (repAlm < cantCambio) throw new Error(`Stock insuficiente para ${repData.codigo || reemplazoProd.id} (disp: ${repAlm}).`);
            repAlm -= cantCambio;
          } else if (repAlm >= cantCambio) {
            repAlm -= cantCambio;
            repOrigenUsado = "almacen";
          } else if (sinStockPla) {
            repOrigenUsado = "planta";
          } else if (repPla >= cantCambio) {
            repPla -= cantCambio;
            repOrigenUsado = "planta";
          } else {
            throw new Error(`Stock insuficiente para ${repData.codigo || reemplazoProd.id}.`);
          }

          if (pidOrig === reemplazoProd.id) {
            origAlm = repAlm;
            tx.set(origRef, { stockAlmacen: origAlm, pedidosPlantaCount: origPed, actualizadoEn: serverTimestamp() }, { merge: true });
            stockParches.push({ id: pidOrig, stockAlmacen: origAlm });
          } else {
            tx.set(origRef, { stockAlmacen: origAlm, pedidosPlantaCount: origPed, actualizadoEn: serverTimestamp() }, { merge: true });
            tx.set(repRef, { stockAlmacen: repAlm, stockPlanta: repPla, actualizadoEn: serverTimestamp() }, { merge: true });
            stockParches.push({ id: pidOrig, stockAlmacen: origAlm });
            stockParches.push({ id: reemplazoProd.id, stockAlmacen: repAlm, stockPlanta: repPla });
          }
        } else if (origSnap.exists()) {
          tx.set(origRef, { stockAlmacen: origAlm, pedidosPlantaCount: origPed, actualizadoEn: serverTimestamp() }, { merge: true });
          stockParches.push({ id: pidOrig, stockAlmacen: origAlm });
        }

        // 3. Actualizar items de la nota
        if (Number(itReal.cantidad) > cantCambio) {
          itReal.cantidad = Number(itReal.cantidad) - cantCambio;
        } else {
          itemsActuales.splice(idxItemCambio, 1);
        }

        if (modoCambio === "cambio" && reemplazoProd) {
          const repData = repSnap.data();
          itemsActuales.push({
            prodId: reemplazoProd.id,
            codigo: repData.codigo || reemplazoProd.id,
            descripcion: repData.descripcion || "",
            talla: repData.talla || "",
            colorProducto: repData.colorProducto || "",
            cantidad: cantCambio,
            precioUsd: precioNuevo,
            costoUsd: Number(repData.costoUsd || 0),
            origen: repOrigenUsado
          });
        }

        // 4. Resolver diferencia financiera sin tocar cierres históricos
        let saldoPendNuevo = Math.max(0, Number(nData.saldoPendienteUsd || 0));
        let esCreditoNuevo = Boolean(nData.esCredito);
        const abonosActuales = Array.isArray(nData.abonos) ? [...nData.abonos] : [];
        let tieneAbonosSinCerrar = Boolean(nData.tieneAbonosSinCerrar);
        let resolucionTxt = "Cambio mano a mano ($0)";

        if (difTotal > 0.01) {
          if (tipoCobroDif === "credito" && esCliReal) {
            saldoPendNuevo = redondear2(saldoPendNuevo + difTotal);
            esCreditoNuevo = true;
            resolucionTxt = `Diferencia +$${formatearMilesComa(difTotal)} sumada a crédito`;
          } else {
            const tasaRefBs = canal === "EUR"
              ? (tasasAct.eur || tasasAct.bcv)
              : (canal === "USDT" ? (tasasAct.usdt || tasasAct.bcv) : (tasasAct.bcv || tasasAct.usdt));
            const montoBsCobro = esMetodoBs(metCobroDif) && tasaRefBs > 0 ? redondear2(difTotal * tasaRefBs) : 0;
            const usdtAlCobro = calcularUsdtAlCobroPago({
              metodo: metCobroDif,
              montoUsd: difTotal,
              montoBs: montoBsCobro,
              tasaUsdt: tasasAct.usdt,
              tasaEur: tasasAct.eur
            });
            abonosActuales.push({
              id: `AB-CAMB-${now}`,
              ts: now,
              fechaIso: fechaHoy,
              fechaHoraTxt,
              metodo: metCobroDif,
              montoUsd: difTotal,
              montoUsdEquivalente: difTotal,
              montoBs: montoBsCobro,
              usdtAlCobro,
              tasaUsdtAlCobro: tasasAct.usdt,
              tasaBcvUsada: tasasAct.bcv,
              tasaUsdtUsada: tasasAct.usdt,
              tasaEurUsada: tasasAct.eur,
              referencia: refCobroDif || `CAMBIO-${nData.folio || nData.id}`,
              esDiferenciaCambio: true,
              cierreId: null,
              usuario
            });
            tieneAbonosSinCerrar = true;
            resolucionTxt = `Diferencia +$${formatearMilesComa(difTotal)} cobrada hoy (${metCobroDif})`;
          }
        } else if (difTotal < -0.01) {
          const montoFavorTotal = Math.abs(difTotal);
          const descDeuda = Math.min(saldoPendNuevo, montoFavorTotal);
          saldoPendNuevo = Math.max(0, redondear2(saldoPendNuevo - descDeuda));
          if (saldoPendNuevo <= 0.01) esCreditoNuevo = false;
          const remanente = redondear2(montoFavorTotal - descDeuda);

          const partesRes = [];
          if (descDeuda > 0.01) partesRes.push(`-$${formatearMilesComa(descDeuda)} descontado de deuda`);

          if (remanente > 0.01) {
            if (tipoReemb === "favor" && esCliReal && cliRef) {
              const favorPrev = Number(cliData.saldoAFavorUsd ?? cliData.saldoFavorUsd ?? 0);
              const nuevoFavor = redondear2(favorPrev + remanente);
              tx.set(cliRef, {
                saldoAFavorUsd: nuevoFavor,
                saldoFavorUsd: nuevoFavor,
                saldoFavorTasaModo: canal,
                actualizadoEn: serverTimestamp()
              }, { merge: true });
              partesRes.push(`+$${formatearMilesComa(remanente)} a Saldo a Favor`);
            } else {
              const gastoId = `G-DEV-${now}`;
              const tasaRefBs = canal === "EUR"
                ? (tasasAct.eur || tasasAct.bcv)
                : (canal === "USDT" ? (tasasAct.usdt || tasasAct.bcv) : (tasasAct.bcv || tasasAct.usdt));
              const montoBsReemb = esMetodoBs(metReemb) && tasaRefBs > 0 ? redondear2(remanente * tasaRefBs) : 0;
              const montoUsdtReemb = calcularUsdtAlCobroPago({
                metodo: metReemb,
                montoUsd: remanente,
                montoBs: montoBsReemb,
                tasaUsdt: tasasAct.usdt,
                tasaEur: tasasAct.eur
              });
              tx.set(doc(refs.gastosCaja(), gastoId), {
                id: gastoId,
                fechaIso: fechaHoy,
                fechaHoraTxt,
                creadoTs: now,
                cierreId: null,
                origenFondos: "caja_operativa",
                esCapitalExterno: false,
                tipoGasto: "directo",
                categoriaNombre: "Devolución / Cambio",
                motivo: `${modoCambio === "cambio" ? "Dif. cambio" : "Devolución"} Nota #${nData.folio || nData.id} (${nData.cliente?.nombre || "Cliente"})${motivo ? ` — ${motivo}` : ""}`,
                metodo: metReemb,
                montoOriginal: esMetodoBs(metReemb) ? montoBsReemb : remanente,
                montoUsd: remanente,
                montoUsdt: montoUsdtReemb,
                montoBs: montoBsReemb,
                tasaBcvUsada: tasasAct.bcv,
                tasaUsdtUsada: tasasAct.usdt,
                tasaEurUsada: tasasAct.eur,
                usuario,
                creadoEn: serverTimestamp()
              });
              partesRes.push(`Reembolso -$${formatearMilesComa(remanente)} en Caja (${metReemb})`);
            }
          }
          resolucionTxt = partesRes.join(" • ") || "Ajustado";
        }

        const historialPrev = Array.isArray(nData.cambiosDevoluciones) ? [...nData.cambiosDevoluciones] : [];
        historialPrev.push({
          id: `CD-${now}`,
          ts: now,
          fechaIso: fechaHoy,
          fechaHoraTxt,
          tipo: modoCambio,
          cantidad: cantCambio,
          devuelto: {
            codigo: itemOrig.codigo || itemOrig.id || "",
            descripcion: itemOrig.descripcion || "",
            talla: itemOrig.talla || "",
            colorProducto: itemOrig.colorProducto || "",
            precioUsd: precioOrig
          },
          reemplazo: modoCambio === "cambio" && reemplazoProd
            ? {
                codigo: reemplazoProd.codigo || reemplazoProd.id || "",
                descripcion: reemplazoProd.descripcion || "",
                talla: reemplazoProd.talla || "",
                colorProducto: reemplazoProd.colorProducto || "",
                precioUsd: precioNuevo
              }
            : null,
          diferenciaUsd: difTotal,
          resolucion: resolucionTxt,
          motivo,
          usuario
        });

        const payloadNota = {
          items: itemsActuales,
          abonos: abonosActuales,
          tieneAbonosSinCerrar,
          saldoPendienteUsd: saldoPendNuevo,
          esCredito: esCreditoNuevo,
          cambiosDevoluciones: historialPrev,
          ultimoCambioTs: now,
          actualizadoEn: serverTimestamp()
        };

        // Si la nota aún está abierta (no cerrada), actualizamos sus totales directamente
        if (!nData.cierreId) {
          const nuevoSubProd = redondear2(
            itemsActuales.reduce((acc, x) => acc + Number(x.cantidad || 0) * Number(x.precioUsd || 0), 0)
          );
          const nuevoCosto = redondear2(
            itemsActuales.reduce((acc, x) => acc + Number(x.cantidad || 0) * Number(x.costoUsd || 0), 0)
          );
          const envioFijo = redondear2(Number(nData.montoEnvioUsd || 0));
          payloadNota.subtotalProductosUsd = nuevoSubProd;
          payloadNota.totalUsd = redondear2(nuevoSubProd + envioFijo);
          payloadNota.costoTotalUsd = nuevoCosto;
          payloadNota.utilidadUsd = redondear2(nuevoSubProd - nuevoCosto);
        }

        tx.update(notaRef, payloadNota);
      });

      if (stockParches.length) state.parchearStockCatalogo?.(stockParches);
      cerrarModalCambio();
      if (typeof window.NEXUS_VE_REFRESH_ALERTAS === "function") window.NEXUS_VE_REFRESH_ALERTAS();
      alert(`✓ ${modoCambio === "cambio" ? "Cambio registrado" : "Devolución registrada"} correctamente. Stock e historial actualizados.`);
    } catch (err) {
      alert("No se pudo completar la operación: " + err.message);
    } finally {
      procesandoCambio = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "✓ Confirmar Operación";
      }
    }
  });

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
    const montoEnvio = Number(env?.montoEnvioUsd ?? n.montoEnvioUsd ?? 0);
    const descFavor = Number(n.saldoFavorAplicadoUsd || 0);
    const vuelto = Number(n.vueltoEntregadoUsd || 0);
    const sobrepago = Number(n.sobrepagoUsd || 0);
    const sim = simboloCanalNota(n);

    root.querySelector("#titModalDesglose").textContent = `Nota #${n.folio || n.id} • ${n.cliente?.nombre || "Consumidor Final"}`;

    const itemsHtml = items.length
      ? items.map((it) => {
          const cant = Number(it.cantidad || 1);
          const prec = Number(it.precioUsd || 0);
          return `
            <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="font-mono-ve font-extrabold text-slate-900">${escaparHtml(it.codigo || it.id || "")}</span>
                  ${it.talla ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-900">Talla: ${escaparHtml(it.talla)}</span>` : ""}
                  ${it.colorProducto ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(it.colorProducto)}</span>` : ""}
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
      : `<div class="text-slate-400 text-center py-3">Sin ítems activos (todos fueron devueltos).</div>`;

    const pagosHtml = pagos.length
      ? pagos.map((p) => {
          const mUsd = Number(p.montoUsd || 0);
          const mBs = Number(p.montoBs || 0);
          const usdtCobro = Number(p.usdtAlCobro || 0);
          const esBs = esMetodoBs(p.metodo);
          return `
            <div class="p-2.5 rounded-xl bg-emerald-50/70 border border-emerald-200 flex items-center justify-between gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="font-extrabold text-slate-950">${escaparHtml(p.metodo || "Pago")}</span>
                  ${p.referencia ? `<span class="font-mono-ve text-[10px] font-bold px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700">Ref: ${escaparHtml(p.referencia)}</span>` : ""}
                </div>
                ${esBs && mBs > 0 ? `<div class="text-[11px] font-mono-ve font-bold text-emerald-900 mt-0.5">Bs. ${formatearMilesComa(mBs)}${usdtCobro > 0 ? ` • Al cobro: ${formatearMilesComa(usdtCobro)} USDT` : ""}</div>` : ""}
              </div>
              <div class="font-mono-ve text-sm font-extrabold text-emerald-800 shrink-0">${sim}${formatearMilesComa(mUsd)}</div>
            </div>
          `;
        }).join("")
      : `<div class="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 font-semibold">Sin pagos registrados en esta nota.</div>`;

    const cambiosHtml = cambios.length
      ? `
        <div class="space-y-1.5">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-violet-700">Historial de Cambios / Devoluciones (${cambios.length})</div>
          <div class="space-y-1.5">
            ${cambios.map((c) => `
              <div class="p-2.5 rounded-xl bg-violet-50/70 border border-violet-200 space-y-0.5 text-[11px]">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-extrabold text-violet-950">${c.tipo === "cambio" ? "🔄 Cambio" : "↩ Devolución"} (${c.cantidad} und)</span>
                  <span class="font-mono-ve text-[10px] text-slate-500">${escaparHtml(c.fechaHoraTxt || c.fechaIso || "")}</span>
                </div>
                <div class="text-slate-700">Devuelto: <strong>${escaparHtml(c.devuelto?.descripcion || c.devuelto?.codigo || "")}</strong>${c.devuelto?.talla ? ` T${escaparHtml(c.devuelto.talla)}` : ""}</div>
                ${c.reemplazo ? `<div class="text-slate-700">Entregado: <strong>${escaparHtml(c.reemplazo.descripcion || c.reemplazo.codigo || "")}</strong>${c.reemplazo.talla ? ` T${escaparHtml(c.reemplazo.talla)}` : ""}</div>` : ""}
                <div class="font-bold text-violet-900">${escaparHtml(c.resolucion || "")}${c.motivo ? ` • ${escaparHtml(c.motivo)}` : ""}</div>
              </div>
            `).join("")}
          </div>
        </div>
      `
      : "";

    root.querySelector("#bodyModalDesglose").innerHTML = `
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Cliente</div>
          <div class="text-xs font-extrabold text-slate-950">${escaparHtml(n.cliente?.nombre || "Consumidor Final")} (${escaparHtml(n.cliente?.documento || "---")})</div>
          <div class="text-[10px] font-mono-ve text-slate-500">${formatearFechaHora(n.creadoTs, n.fechaIso)}${n.anulada ? " • ANULADA" : ""}</div>
        </div>
        <div class="text-right">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Total Nota</div>
          <div class="font-mono-ve text-base font-extrabold text-slate-950">${sim}${formatearMilesComa(n.totalUsd)}</div>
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
          ${vuelto > 0 ? `<div class="flex justify-between text-sky-800"><span>Vuelto entregado:</span><span>${sim}${formatearMilesComa(vuelto)}</span></div>` : ""}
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
    const totalPagado = pagos.reduce((acc, p) => acc + Number(p.montoUsd || 0), 0);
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
    const cargoEnvioFijo = redondear2(Number(notaEnEdicion?.montoEnvioUsd || 0));
    const totalUsd = redondear2(subtotalProdUsd + cargoEnvioFijo);
    const docAnterior = normalizarIdVE(notaEnEdicion?.cliente?.documento || "");
    const docCli = normalizarIdVE(root.querySelector("#editCliDoc")?.value || notaEnEdicion?.cliente?.documento || "");
    const esClienteReal = Boolean(docCli && docCli !== "V-00000000");
    const mismoCliente = Boolean(esClienteReal && docCli === docAnterior);
    const descFavorPrevio = redondear2(Number(notaEnEdicion?.saldoFavorAplicadoUsd || 0));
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
            ${it.talla ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-900">Talla: ${escaparHtml(it.talla)}</span>` : ""}
            ${it.colorProducto ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(it.colorProducto)}</span>` : ""}
          </div>
          <div class="text-[11px] font-semibold text-slate-600 truncate">${escaparHtml(it.descripcion || "")}</div>
        </div>
        <div class="flex items-center gap-1.5">
          <label class="text-[10px] font-bold text-slate-500">Cant:</label>
          <input type="number" min="1" value="${it.cantidad}" class="inp-ecant w-16 bg-slate-50 border border-slate-300 rounded-lg px-1.5 py-1 text-xs font-mono-ve font-extrabold text-center" />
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
        <input type="text" inputmode="decimal" value="${formatearMilesComa(p.montoUsd)}" class="inp-epmonto w-28 bg-white border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-mono-ve font-bold text-right" />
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
      return { ...it, costoUsd: costoRef };
    });
    pagosEdicion = (n.pagos && n.pagos.length)
      ? n.pagos.map((p) => ({ ...p }))
      : [{ metodo: "Efectivo USD", montoUsd: 0, referencia: "" }];
    modoExcedenteEdit = Number(n.sobrepagoUsd || 0) > 0.01 ? "favor" : "vuelto";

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
    if (cli && cli.nombre) inpNom.value = cli.nombre;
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

    const tarifaNota = notaEnEdicion.tarifaVentaModo || "USDT";
    const tasaBcv = Number(notaEnEdicion.tasaBcvUsada || state.tasas?.bcvHoy || 0);
    const tasaUsdt = Number(notaEnEdicion.tasaUsdtUsada || state.tasas?.usdt || 0);
    const tasaEur = Number(notaEnEdicion.tasaEurUsada || state.tasas?.eur || 0);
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
      return alert(`Faltan ${simboloCanalNota(notaEnEdicion)}${formatearMilesComa(restante)} por cubrir o cambia la condición a Crédito.`);
    }
    if (esCre && restante > 0.01 && !esClienteRealEdit) {
      return alert("Para dejar saldo a Crédito la nota debe tener una Cédula o RIF real.");
    }

    const ahoraEdicion = Date.now();
    let pagosLimpios = pagosEdicion
      .filter((p) => Number(p.montoUsd) > 0 || Boolean(p.comprobanteId))
      .map((p) => {
        const usd = redondear2(Number(p.montoUsd || 0));
        const tPago = tasaParaPagoEdit(p);
        const bsCalc = esMetodoBs(p.metodo) || esMetodoEur(p.metodo)
          ? (tPago > 0 ? redondear2(usd * tPago) : redondear2(Number(p.montoBs || 0)))
          : 0;
        const tUsdtCobro = Number(p.tasaUsdtAlCobro || tasaUsdt || 0);
        const usdtAlCobro = calcularUsdtAlCobroPago({
          metodo: p.metodo,
          montoUsd: usd,
          montoBs: bsCalc,
          tasaUsdt: tUsdtCobro,
          tasaEur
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
        if (esMetodoBs(p.metodo)) obj.tasaBsModo = p.tasaBsModo || tarifaNota;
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
          tasaUsdt: pagosLimpios[i].tasaUsdtAlCobro,
          tasaEur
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

    guardandoEdicion = true;
    const btn = root.querySelector("#btnGuardarEdicionNota");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      const notaRef = doc(refs.notasEntrega(), notaEnEdicion.id);
      const itemsFinales = itemsEdicion.map((it) => ({ ...it, cantidad: Math.max(1, Number(it.cantidad || 1)) }));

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
            const payloadAnt = { saldoAFavorUsd: nuevoFavorAnt, saldoFavorUsd: nuevoFavorAnt, actualizadoEn: serverTimestamp() };
            if (nuevoFavorAnt <= 0.01) { payloadAnt.saldoFavorMetodo = ""; payloadAnt.saldoFavorTasaModo = ""; }
            else if (!cliAnteriorData.saldoFavorTasaModo && actualData.saldoFavorOrigenModoUsado) {
              payloadAnt.saldoFavorTasaModo = actualData.saldoFavorOrigenModoUsado;
            }
            tx.set(cliAnteriorRef, payloadAnt, { merge: true });
          }
          if (esClienteRealEdit && cliNuevoRef) {
            const nuevoFavorNew = Math.max(0, redondear2(favorNuevoCli - descFavorNuevoOrig + sobrepagoNuevoOrig));
            const payloadNew = { documento: docEditado, nombre: nomEditado, saldoAFavorUsd: nuevoFavorNew, saldoFavorUsd: nuevoFavorNew, actualizadoEn: serverTimestamp() };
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
            const precioItem = Number(it.precioUsd || 0);
            if (precioItem <= 0) continue;
            const baseUsdtItem = extraerBaseUsdtDesdePrecioYCanal(precioItem, tarifaNota);
            if (baseUsdtItem <= 0) continue;
            preciosNuevoCli[claveVar] = {
              codigo: it.codigo || "",
              talla: it.talla || "",
              colorProducto: it.colorProducto || "",
              precioUsdt: baseUsdtItem,
              precioUsd: baseUsdtItem,
              folio: actualData.folio || notaEnEdicion.folio || notaEnEdicion.id,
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
          vueltoEntregadoUsd,
          subtotalProductosUsd: subtotalProdUsd,
          totalUsd,
          costoTotalUsd,
          utilidadUsd,
          saldoFavorAplicadoUsd: descFavorNuevo,
          saldoFavorDescontadoOriginal: descFavorNuevoOrig,
          sobrepagoUsd: sobrepagoNuevo,
          sobrepagoAcreditadoOriginal: sobrepagoNuevoOrig,
          sobrepagoMetodo,
          sobrepagoTasaModo,
          esCredito: esCreditoFinal,
          diasCredito: esCreditoFinal ? diasCre : 0,
          venceTs,
          saldoPendienteUsd,
          editadaEn: serverTimestamp(),
          editadaPor: state.sesion.usuario || "Administrador"
        });
      });

      cerrarEdicionNota();
      if (typeof window.NEXUS_VE_REFRESH_ALERTAS === "function") window.NEXUS_VE_REFRESH_ALERTAS();
      alert("✓ Nota actualizada correctamente.");
    } catch (err) {
      alert("No se pudo editar la nota: " + err.message);
    } finally {
      guardandoEdicion = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "✓ Guardar Cambios en la Nota";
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
      return `
        <div class="p-3 rounded-xl border ${tieneCap ? "bg-emerald-50/70 border-emerald-300" : "bg-amber-50/70 border-amber-300"} flex flex-wrap items-center justify-between gap-2" data-cap-pidx="${idx}">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-extrabold text-slate-900">${escaparHtml(p.metodo || "Pago")}</span>
              <span class="font-mono-ve font-extrabold text-emerald-800">${simboloCanalNota(n)}${formatearMilesComa(p.montoUsd)}</span>
              ${p.montoBs > 0 && esMetodoBs(p.metodo) ? `<span class="font-mono-ve text-[10px] font-bold text-slate-600">(Bs. ${formatearMilesComa(p.montoBs)})</span>` : ""}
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
      mostrarArchivoEnVisor(primerCap.comprobanteId, `${primerCap.metodo} (${simboloCanalNota(n)}${formatearMilesComa(primerCap.montoUsd)})`);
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
      mostrarArchivoEnVisor(pago.comprobanteId, `${pago.metodo} (${simboloCanalNota(notaCapturesActiva)}${formatearMilesComa(pago.montoUsd)})`);
    } else if (e.target.closest(".btn-subir-cap-modal")) {
      row.querySelector(".inp-dif-cap")?.click();
    }
  });

  root.querySelector("#listaPagosCaptures").addEventListener("change", async (e) => {
    if (!e.target.classList.contains("inp-dif-cap") || !notaCapturesActiva) return;
    const file = e.target.files?.[0];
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
        montoUsd: Number(pago.montoUsd || 0),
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
      await mostrarArchivoEnVisor(compId, `${pago.metodo} (${simboloCanalNota(n)}${formatearMilesComa(pago.montoUsd)})`);
    } catch (err) {
      e.target.value = "";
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
      slot.innerHTML = `<img src="${logo}" alt="Logo" class="w-full h-full object-contain" />`;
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
    const montoEnv = Number(notaEnvioActivo?.envio?.montoEnvioUsd ?? notaEnvioActivo?.montoEnvioUsd ?? 0);

    return {
      empNombre, empRif,
      folio: notaEnvioActivo?.folio || notaEnvioActivo?.id || "---",
      cliente: notaEnvioActivo?.cliente?.nombre || "Cliente",
      agencia,
      destino: destino || "---",
      destinatario: dest || "---",
      cedula: ced || "---",
      telefono: tel || "---",
      modTxt, estTxt,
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
      <!DOCTYPE html><html lang="es"><head><meta charset="UTF-8" />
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
      </style></head><body>
      <div class="no-print" style="margin-bottom:14px;text-align:right;">
        <button onclick="window.print()" style="padding:8px 14px;border-radius:8px;border:0;background:#0f172a;color:#fff;font-weight:700;cursor:pointer;">Imprimir / Guardar PDF</button>
      </div>
      <div class="hdr">
        <div class="brand">${logo ? `<img src="${logo}" alt="Logo" />` : ""}<div><div class="title">${escaparHtml(d.empNombre)}</div><div class="sub">${escaparHtml(d.empRif)}</div></div></div>
        <div style="text-align:right;"><div style="font-size:11px;font-weight:800;color:#4338ca;text-transform:uppercase;">Registro de Entrega</div><div style="font-size:16px;font-weight:800;">Nota #${escaparHtml(d.folio)}</div></div>
      </div>
      <div class="grid">
        <div class="box"><div class="lbl">Agencia / Tipo</div><div class="val">${escaparHtml(d.agencia)} (${escaparHtml(d.estTxt)})</div></div>
        <div class="box"><div class="lbl">Modalidad Flete</div><div class="val">${escaparHtml(d.modTxt)}${d.montoEnv > 0 ? ` — $${formatearMilesComa(d.montoEnv)}` : ""}</div></div>
        <div class="box"><div class="lbl">Quien Recibe</div><div class="val">${escaparHtml(d.destinatario)}</div></div>
        <div class="box"><div class="lbl">Cédula / RIF y Teléfono</div><div class="val">${escaparHtml(d.cedula)} • ${escaparHtml(d.telefono)}</div></div>
      </div>
      <div class="box"><div class="lbl">Destino / Oficina / Dirección</div><div class="val">${escaparHtml(d.destino)}</div></div>
      <div class="guia">GUÍA / TRACKING: ${escaparHtml(d.guia)}</div>
      </body></html>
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
      btn.disabled = false;
      btn.textContent = "✓ Guardar";
    }
  });

  function botonBuscarNubeHtml() {
    const clave = claveColeccionTabActual();
    if (clave === "cotizaciones" || nubeCargada[clave]) return "";
    return `
      <div class="ve-card p-3 bg-sky-50/70 border-sky-200 flex flex-wrap items-center justify-between gap-2 text-xs">
        <span class="font-bold text-sky-950">¿Buscas registros de hace más de 4 meses?</span>
        <button type="button" class="btn-buscar-nube-archivo px-3 py-1.5 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-xs font-extrabold cursor-pointer">
          ☁️ Buscar en historial completo
        </button>
      </div>
    `;
  }

  function renderVentasYAbonos() {
    const q = busqEl.value.trim().toLowerCase();
    const porDia = new Map();

    const agregarADia = (fechaIso, tipo, item) => {
      const f = fechaIso || "Sin fecha";
      if (!porDia.has(f)) porDia.set(f, { fechaIso: f, notas: [], abonos: [], totalNotasUsd: 0, totalAbonosUsd: 0 });
      const g = porDia.get(f);
      if (tipo === "nota") {
        g.notas.push(item);
        if (!item.anulada) g.totalNotasUsd = redondear2(g.totalNotasUsd + Number(item.totalUsd || 0));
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
        } else if (filtroRapido === "con_cambios") {
          incluir = Array.isArray(n.cambiosDevoluciones) && n.cambiosDevoluciones.length > 0;
        } else if (filtroRapido === "sin_capture") {
          incluir = !n.anulada && clasificarEstadoCaptureNota(n).estado === "sin_capture";
        } else if (filtroRapido === "con_capture") {
          incluir = !n.anulada && clasificarEstadoCaptureNota(n).estado === "con_capture";
        } else if (filtroRapido === "con_envio") {
          incluir = Boolean(n.envio);
        } else if (filtroRapido === "sin_guia") {
          incluir = Boolean(n.envio) && !n.anulada && !n.envio.guia && n.envio.estadoEnvio !== "entregado";
        }

        if (incluir && q) {
          const refsPagos = (n.pagos || []).map((p) => `${p.metodo || ""} ${p.referencia || ""}`).join(" ");
          const txt = `${n.folio || ""} ${n.cliente?.nombre || ""} ${n.cliente?.documento || ""} ${refsPagos} ${n.envio?.agencia || ""} ${n.envio?.destino || ""} ${n.envio?.guia || ""}`.toLowerCase();
          if (!txt.includes(q)) incluir = false;
        }
        if (incluir) agregarADia(fechaNota, "nota", n);
      }

      if (!n.anulada && filtroRapido !== "anuladas" && filtroRapido !== "con_cambios" && Array.isArray(n.abonos) && filtroRapido !== "con_envio" && filtroRapido !== "sin_guia") {
        for (const ab of n.abonos) {
          const fechaAb = ab.fechaIso || (ab.ts ? obtenerFechaLocalIso(ab.ts) : fechaNota);
          if (!cumpleFiltroFecha(fechaAb)) continue;
          if (filtroRapido === "con_capture" && !ab.comprobanteId) continue;
          if (filtroRapido === "sin_capture" && Boolean(ab.comprobanteId)) continue;

          if (q) {
            const txtAb = `${n.folio || ""} ${n.cliente?.nombre || ""} ${n.cliente?.documento || ""} ${ab.metodo || ""} ${ab.referencia || ""} abono`.toLowerCase();
            if (!txtAb.includes(q)) continue;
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
            montoUsd: monto,
            sobrepagoUsd: sobre,
            totalFisicoUsd: redondear2(monto + sobre),
            montoBs: Number(ab.montoBs || 0),
            metodo: ab.metodo || "Efectivo USD",
            referencia: ab.referencia || "",
            comprobanteId: ab.comprobanteId || "",
            usandoSaldoFavor: Boolean(ab.usandoSaldoFavor),
            esDiferenciaCambio: Boolean(ab.esDiferenciaCambio),
            fechaHoraTxt: ab.fechaHoraTxt || formatearFechaHora(ab.ts, fechaAb),
            ts: Number(ab.ts || 0)
          });
        }
      }
    }

    const diasOrdenados = Array.from(porDia.values()).sort((a, b) => b.fechaIso.localeCompare(a.fechaIso));
    if (!diasOrdenados.length) {
      contEl.innerHTML = `
        <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No hay ventas ni abonos registrados en este rango.</div>
        ${botonBuscarNubeHtml()}
      `;
      return;
    }

    contEl.innerHTML = diasOrdenados.map((dia, dIdx) => {
      const abierto = dIdx < 2 || Boolean(rangoDesdeIso || rangoHastaIso) || Boolean(q) || filtroRapido === "anuladas" || filtroRapido === "con_cambios";
      const notasHtml = dia.notas.map((n) => {
        const editable = esEditableHoy(n);
        const conAbonos = tieneAbonosRegistrados(n);
        const cambiosCnt = Array.isArray(n.cambiosDevoluciones) ? n.cambiosDevoluciones.length : 0;
        const puedeCambio = !n.anulada && Array.isArray(n.items) && n.items.length > 0;
        const env = n.envio || null;
        const capInfo = !n.anulada ? clasificarEstadoCaptureNota(n) : null;
        const mostrarSemaforoCap = !n.anulada && (esCapturesActivos || capInfo?.estado === "con_capture");
        const mostrarBtnEnvio = !n.anulada && (esEnviosActivos || Boolean(env));
        const monCred = n.monedaCredito || "USDT";
        const simMon = simboloMonedaDeuda(monCred);
        const simNota = simboloCanalNota(n);
        const montoEnvioNota = Number(env?.montoEnvioUsd ?? n.montoEnvioUsd ?? 0);

        return `
          <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2 ${n.anulada ? "opacity-75" : ""}" data-nid="${n.id}">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="font-mono-ve text-xs font-extrabold text-slate-950">#${escaparHtml(n.folio || n.id)}</span>
                  <span class="text-[10px] font-mono-ve text-slate-500">${formatearFechaHora(n.creadoTs, n.fechaIso)}</span>
                  ${n.anulada ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">ANULADA</span>` : ""}
                  ${mostrarSemaforoCap ? capInfo.badgeHtml : ""}
                  ${n.cierreId ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">CERRADA</span>` : ""}
                  ${cambiosCnt > 0 ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-100 text-violet-900">🔄 ${cambiosCnt} cambio(s)</span>` : ""}
                  ${conAbonos && !n.anulada ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-100 text-sky-900">CON ABONOS</span>` : ""}
                  ${n.esCredito && Number(n.saldoPendienteUsd || 0) > 0.01
                    ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">Pendiente: ${simMon}${formatearMilesComa(n.saldoPendienteUsd)} (${escaparHtml(labelMonedaDeuda(monCred))})</span>`
                    : ""}
                  ${env ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-900">${env.tipo === "nacional" ? "🚚" : "🛵"} ${escaparHtml(env.agencia || "Entrega")}${env.guia ? ` • Guía ${escaparHtml(env.guia)}` : ""}${montoEnvioNota > 0 ? ` (+${simNota}${formatearMilesComa(montoEnvioNota)})` : ""}</span>` : ""}
                </div>
                <div class="text-xs font-extrabold text-slate-800 mt-0.5">${escaparHtml(n.cliente?.nombre || "Consumidor Final")} (${escaparHtml(n.cliente?.documento || "---")})</div>
              </div>

              <div class="flex flex-wrap items-center gap-1.5">
                <div class="text-right mr-1">
                  <div class="font-mono-ve text-sm font-extrabold text-slate-950">${simNota}${formatearMilesComa(n.totalUsd)}</div>
                  <div class="font-mono-ve text-[10px] text-slate-500">${(n.items || []).length} ítem(s)</div>
                </div>
                <button type="button" class="btn-desglose-nota px-2.5 py-1.5 rounded-xl bg-white hover:bg-slate-100 border border-slate-300 text-slate-900 text-[11px] font-extrabold cursor-pointer">🔍 Desglose</button>
                ${puedeCambio ? `<button type="button" class="btn-cambio-nota px-2.5 py-1.5 rounded-xl bg-violet-700 hover:bg-violet-800 text-white text-[11px] font-extrabold cursor-pointer">🔄 Cambio / Dev.</button>` : ""}
                ${mostrarSemaforoCap ? `
                  <button type="button" class="btn-captures-nota px-2.5 py-1.5 rounded-xl ${capInfo.estado === "con_capture" ? "bg-emerald-700 hover:bg-emerald-800 text-white" : "bg-amber-600 hover:bg-amber-700 text-white"} text-[11px] font-extrabold cursor-pointer">
                    ${capInfo.estado === "con_capture" ? "📎 Comprobante" : "+ Comprobante"}
                  </button>
                ` : ""}
                ${mostrarBtnEnvio ? `<button type="button" class="btn-envio-nota px-2.5 py-1.5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-[11px] font-extrabold cursor-pointer">🚚 Datos de entrega</button>` : ""}
                ${editable ? `<button type="button" class="btn-editar-nota px-2.5 py-1.5 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-[11px] font-extrabold cursor-pointer">✎ Editar</button>` : ""}
                <button type="button" class="btn-pdf-nota px-2.5 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-[11px] font-extrabold cursor-pointer">PDF</button>
                ${puedeAnular && !n.anulada && !n.cierreId && !conAbonos ? `<button type="button" class="btn-anular-nota px-2 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold cursor-pointer">Anular</button>` : ""}
              </div>
            </div>
          </div>
        `;
      }).join("");

      const abonosHtml = dia.abonos.map((a) => `
        <div class="p-2.5 rounded-xl bg-sky-50/70 border border-sky-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full ${a.esDiferenciaCambio ? "bg-violet-700" : "bg-sky-700"} text-white">${a.esDiferenciaCambio ? "DIF. CAMBIO" : "ABONO"}</span>
              <span class="font-extrabold text-slate-900">${escaparHtml(a.clienteNombre)}</span>
              <span class="font-mono-ve text-sky-900 font-bold">Nota #${escaparHtml(a.folio)}</span>
              ${a.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(a.comprobanteId)}" data-title="${encodeURIComponent(`Abono Nota #${a.folio} - ${a.clienteNombre}`)}" class="btn-ver-comp-simple px-2 py-0.5 rounded-lg bg-white border border-sky-300 text-sky-900 text-[10px] font-extrabold cursor-pointer">👁 Comprobante</button>` : ""}
            </div>
            <div class="text-[11px] text-slate-600 font-mono-ve mt-0.5">
              ${escaparHtml(a.fechaHoraTxt)} • <strong>${escaparHtml(a.metodo)}</strong>${a.referencia ? ` (Ref: ${escaparHtml(a.referencia)})` : ""}${a.montoBs > 0 && esMetodoBs(a.metodo) ? ` • Bs. ${formatearMilesComa(a.montoBs)}` : ""}
            </div>
          </div>
          <div class="font-mono-ve text-sm font-extrabold text-emerald-700 shrink-0">+$${formatearMilesComa(a.totalFisicoUsd)}</div>
        </div>
      `).join("");

      return `
        <details class="ve-card p-3.5" ${abierto ? "open" : ""}>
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
    }).join("") + (q ? botonBuscarNubeHtml() : "");
  }

  function renderCotizacionesTab() {
    const ahora = Date.now();
    const q = busqEl.value.trim().toLowerCase();
    const vigentes = cotizaciones.filter((c) => !esCotizacionVencida(c, ahora));

    if (vigentes.length < cotizaciones.length) {
      state.purgarCotizacionesVencidas?.(cotizaciones);
    }

    const filtradas = vigentes.filter((c) => {
      if (!q) return true;
      return `${c.folio || ""} ${c.cliente?.nombre || ""} ${c.cliente?.documento || ""}`.toLowerCase().includes(q);
    });

    if (!filtradas.length) {
      contEl.innerHTML = `<div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No hay cotizaciones vigentes. Las cotizaciones no confirmadas se borran automáticamente a los 3 días.</div>`;
      return;
    }

    contEl.innerHTML = filtradas.map((c) => {
      const canalCot = c.tarifaVentaModo || "USDT";
      const sim = canalCot === "EUR" ? "€" : "$";
      const vigenciaTxt = textoVigenciaCotizacion(c, ahora);
      const mons = Array.isArray(c.monedas) && c.monedas.length ? c.monedas : ["USD", "BS"];

      return `
        <div class="ve-card p-3.5 flex flex-wrap items-center justify-between gap-2" data-cotid="${escaparHtml(c.id)}">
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

          <div class="flex flex-wrap items-center gap-1.5 shrink-0">
            <div class="text-right mr-1">
              <div class="font-mono-ve text-sm font-extrabold text-slate-950">${sim}${formatearMilesComa(c.totalUsd)}</div>
              <div class="font-mono-ve text-[10px] text-slate-500">${(c.items || []).length} ítem(s)</div>
            </div>
            <button type="button" class="btn-generar-venta-cot px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-extrabold cursor-pointer">🧾 Generar Venta →</button>
            <button type="button" class="btn-pdf-cot-archivo px-2.5 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-[11px] font-extrabold cursor-pointer">PDF</button>
            <button type="button" class="btn-del-cot-archivo px-2 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold cursor-pointer">✕</button>
          </div>
        </div>
      `;
    }).join("");
  }

  function renderCierres() {
    const q = busqEl.value.trim().toLowerCase();
    const filtrados = cierres.filter((ci) => {
      const f = ci.fechaIso || (ci.cerradoTs ? obtenerFechaLocalIso(ci.cerradoTs) : "");
      if (!cumpleFiltroFecha(f)) return false;
      if (q) {
        const txt = `${ci.id || ""} ${ci.fechaIso || ""} ${ci.usuario || ""}`.toLowerCase();
        if (!txt.includes(q)) return false;
      }
      return true;
    });

    if (!filtrados.length) {
      contEl.innerHTML = `
        <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No hay cierres de caja archivados en este rango.</div>
        ${botonBuscarNubeHtml()}
      `;
      return;
    }

    contEl.innerHTML = filtrados.map((ci) => {
      const metodosCierre = ci.desgloseMetodos && typeof ci.desgloseMetodos === "object" ? Object.entries(ci.desgloseMetodos) : [];
      const netoCierre = Number(ci.netoCierreUsdt ?? ci.totalNetoUsdtDia ?? ci.netoCajaUsd ?? ci.totalVentasUsd ?? 0);
      const netoAlCobro = Number(ci.netoAlCobroUsdt ?? ci.netoCajaUsd ?? netoCierre);
      const varTasa = Number(ci.variacionTotalUsdt ?? redondear2(netoCierre - netoAlCobro));
      const totalBs = Number(ci.totalNetoBs ?? ci.cuentaBancoBs ?? 0);

      return `
        <details class="ve-card p-3.5 text-xs">
          <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2">
            <div>
              <span class="font-mono-ve font-extrabold text-slate-950">${escaparHtml(ci.id)}</span>
              <span class="text-slate-500 ml-2">${escaparHtml(ci.fechaHoraTxt || ci.fechaIso || "")} • ${ci.cantidadNotas || 0} notas • ${ci.cantidadAbonos || 0} abonos • ${ci.cantidadGastos || 0} salidas</span>
            </div>
            <div class="text-right font-mono-ve">
              <div class="font-extrabold text-emerald-800">Cierre: ${formatearMilesComa(netoCierre)} USDT</div>
              ${Math.abs(varTasa) >= 0.01 ? `<div class="text-[10px] font-bold ${varTasa < 0 ? "text-rose-700" : "text-emerald-700"}">Al cobro: ${formatearMilesComa(netoAlCobro)} • Var.: ${varTasa > 0 ? "+" : ""}${formatearMilesComa(varTasa)}</div>` : ""}
            </div>
          </summary>
          <div class="mt-3 pt-3 border-t border-slate-200 space-y-2.5">
            <div class="flex flex-wrap gap-3 text-[11px] font-mono-ve font-bold text-slate-700">
              <span>Ventas: ${formatearMilesComa(ci.totalVentasUsd)} USDT</span>
              <span class="text-sky-700">Abonos: +${formatearMilesComa(ci.totalAbonosUsd)} USDT</span>
              <span class="text-rose-700">Salidas: -${formatearMilesComa(ci.totalGastosUsd)} USDT</span>
              ${totalBs > 0 ? `<span class="text-sky-900">En cuenta Bs.: Bs. ${formatearMilesComa(totalBs)}</span>` : ""}
              ${Number(ci.tasaUsdtCierre || 0) > 0 ? `<span class="text-slate-600">Tasa cierre: ${Number(ci.tasaUsdtCierre).toFixed(2)} Bs</span>` : ""}
              ${Number(ci.totalGastosExternosUsd || 0) > 0 ? `<span class="text-indigo-800">Cap. Externo: ${formatearMilesComa(ci.totalGastosExternosUsd)} USDT</span>` : ""}
              <span class="text-slate-500">Cerró: ${escaparHtml(ci.usuario || "Admin")}</span>
            </div>
            ${metodosCierre.length ? `
              <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-1.5">
                ${metodosCierre.map(([m, v]) => {
                  const esObj = v && typeof v === "object";
                  const valCobro = esObj ? Number(v.netoAlCobroUsdt || 0) : Number(v || 0);
                  const valCierre = esObj ? Number(v.netoCierreUsdt ?? valCobro) : valCobro;
                  const valBs = esObj ? Number(v.netoBs || 0) : 0;
                  return `
                    <div class="px-2.5 py-1.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] space-y-0.5">
                      <div class="flex items-center justify-between gap-1">
                        <span class="font-bold text-slate-700 truncate">${escaparHtml(m)}</span>
                        <span class="font-mono-ve font-extrabold text-slate-900">${formatearMilesComa(valCierre)} USDT</span>
                      </div>
                      ${esObj && (Math.abs(valCierre - valCobro) >= 0.01 || valBs > 0) ? `
                        <div class="font-mono-ve text-[10px] text-slate-500 flex justify-between gap-1">
                          <span>Cobro: ${formatearMilesComa(valCobro)}</span>
                          ${valBs > 0 ? `<span>Bs. ${formatearMilesComa(valBs)}</span>` : ""}
                        </div>
                      ` : ""}
                    </div>
                  `;
                }).join("")}
              </div>
            ` : ""}
          </div>
        </details>
      `;
    }).join("") + (q ? botonBuscarNubeHtml() : "");
  }

  function renderGastos() {
    const q = busqEl.value.trim().toLowerCase();
    const porDia = new Map();

    for (const g of gastos) {
      const fIso = g.fechaIso || (g.creadoTs ? obtenerFechaLocalIso(g.creadoTs) : "");
      if (!cumpleFiltroFecha(fIso)) continue;
      if (q) {
        const txt = `${g.motivo || ""} ${g.categoriaNombre || ""} ${g.metodo || ""} ${g.usuario || ""} ${g.montoUsd || ""} ${g.montoUsdt || ""}`.toLowerCase();
        if (!txt.includes(q)) continue;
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
        <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No hay gastos registrados en este rango.</div>
        ${botonBuscarNubeHtml()}
      `;
      return;
    }

    contEl.innerHTML = diasOrdenados.map((dia, dIdx) => `
      <details class="ve-card p-3.5" ${dIdx < 2 || rangoDesdeIso || rangoHastaIso ? "open" : ""}>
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
                    ${escaparHtml(g.fechaHoraTxt || formatearFechaHora(g.creadoTs, g.fechaIso))} • <strong>${escaparHtml(g.metodo)}</strong>${montoBsVal > 0 && esMetodoBs(g.metodo) ? ` • Bs. ${formatearMilesComa(montoBsVal)}` : ""}${Number(g.tasaUsdtUsada || 0) > 0 ? ` • Tasa USDT día: ${formatearMilesComa(g.tasaUsdtUsada)}` : ""} • por ${escaparHtml(g.usuario || "Admin")}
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
    `).join("") + (q ? botonBuscarNubeHtml() : "");
  }

  function render() {
    if (!root.isConnected) return;
    actualizarEtiquetasRangoUI();
    actualizarBadgeCotizacionesUI();

    const esTabCots = tabActual === "cotizaciones";
    root.querySelector("#barraFiltrosRapidos").classList.toggle("hidden", tabActual !== "ventas");
    root.querySelector("#barraRangosFechaArchivo").classList.toggle("hidden", esTabCots);
    root.querySelector("#wrapRangoDesde").classList.toggle("hidden", esTabCots);
    root.querySelector("#wrapRangoHasta").classList.toggle("hidden", esTabCots);
    root.querySelector("#btnTodoRangoArchivo").classList.toggle("hidden", esTabCots);

    if (tabActual === "ventas") renderVentasYAbonos();
    else if (tabActual === "cotizaciones") renderCotizacionesTab();
    else if (tabActual === "cierres") renderCierres();
    else renderGastos();
  }

  root.querySelectorAll(".btn-tab-archivo").forEach((btn) => {
    btn.addEventListener("click", async () => {
      tabActual = btn.dataset.tab || "ventas";
      root.querySelectorAll(".btn-tab-archivo").forEach((b) => {
        const act = b.dataset.tab === tabActual;
        const extraFlex = b.dataset.tab === "cotizaciones" ? " flex items-center justify-center gap-1.5" : "";
        b.className = act
          ? `btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer${extraFlex}`
          : `btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold text-slate-700 cursor-pointer${extraFlex}`;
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

  busqEl.addEventListener("input", render);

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
        state.cotizacionPendiente = cot;
        if (typeof window.NEXUS_VE_NAV === "function") window.NEXUS_VE_NAV("caja-pos");
      } else if (e.target.closest(".btn-pdf-cot-archivo")) {
        abrirDocumentoPDF("cotizacion", cot, state);
      } else if (e.target.closest(".btn-del-cot-archivo")) {
        if (!confirm(`¿Eliminar la cotización #${cot.folio || cot.id}?`)) return;
        await deleteDoc(doc(refs.cotizaciones(), cot.id));
      }
      return;
    }

    const card = e.target.closest("[data-nid]");
    if (!card) return;
    const nota = notas.find((x) => x.id === card.dataset.nid);
    if (!nota) return;

    if (e.target.closest(".btn-desglose-nota")) abrirModalDesglose(nota);
    else if (e.target.closest(".btn-cambio-nota")) abrirModalCambio(nota);
    else if (e.target.closest(".btn-captures-nota")) abrirModalCaptures(nota);
    else if (e.target.closest(".btn-envio-nota")) abrirModalEnvio(nota);
    else if (e.target.closest(".btn-editar-nota")) abrirEdicionNota(nota);
    else if (e.target.closest(".btn-pdf-nota")) abrirDocumentoPDF("nota", nota, state);
    else if (e.target.closest(".btn-anular-nota")) {
      if (!puedeAnular) return alert("Tu rol no tiene permiso para anular notas.");
      if (tieneAbonosRegistrados(nota)) {
        return alert("No se puede anular una nota que ya tiene abonos registrados.");
      }
      const msgAnular = usaDobleInventario
        ? `¿Anular la Nota #${nota.folio || nota.id}? Se revertirá el stock de ${lblAlm}/${lblPla} y los saldos a favor aplicados.`
        : `¿Anular la Nota #${nota.folio || nota.id}? Se revertirá el stock al inventario y los saldos a favor aplicados.`;
      if (!confirm(msgAnular)) return;

      try {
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
            anuladaEn: serverTimestamp(),
            anuladaPor: state.sesion.usuario || "Administrador"
          });
        });

        if (notaEnEdicion?.id === nota.id) cerrarEdicionNota();
        if (typeof window.NEXUS_VE_REFRESH_ALERTAS === "function") window.NEXUS_VE_REFRESH_ALERTAS();
      } catch (err) {
        alert("No se pudo anular la nota: " + err.message);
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
    const [listaNotas, listaCots, listaCat, listaGastos, listaCierres, listaClientes] = await Promise.all([
      typeof state.obtenerNotas === "function" ? state.obtenerNotas({ forzar }) : getDocs(refs.notasEntrega()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerCotizaciones === "function" ? state.obtenerCotizaciones({ forzar }) : getDocs(refs.cotizaciones()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerCatalogo === "function" ? state.obtenerCatalogo({ forzar }) : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerGastos === "function" ? state.obtenerGastos({ forzar }) : getDocs(refs.gastosCaja()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerCierres === "function" ? state.obtenerCierres({ forzar }) : getDocs(refs.cierresCaja()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerClientes === "function" ? state.obtenerClientes({ forzar }) : getDocs(refs.clientes()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
    ]);
    if (!root.isConnected) return;
    notas = [...listaNotas].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
    cotizaciones = [...listaCots].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
    catalogo = listaCat;
    gastos = [...listaGastos].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
    cierres = [...listaCierres].sort((a, b) => Number(b.cerradoTs || b.creadoTs || 0) - Number(a.cerradoTs || a.creadoTs || 0));
    clientes = Array.isArray(listaClientes) ? listaClientes : [];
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
  }

  root.querySelector("#btnRecargarArchivo").addEventListener("click", () => cargarDatos(true));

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
  };
}
