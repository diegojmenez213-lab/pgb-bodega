// venezuela/modules/archivo.js
import {
  db,
  getTenantRefs,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  runTransaction,
  normalizarIdVE,
  serverTimestamp,
  obtenerFechaLocalIso,
  procesarArchivoComprobante
} from "../core/db.js";
import { abrirDocumentoPDF } from "./documentos-pdf.js";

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

function construirClaveVariantePrecio(item = {}) {
  const cod = String(item.codigo || item.prodId || item.id || "").trim().toUpperCase();
  const talla = String(item.talla || "").trim().toUpperCase();
  const color = String(item.colorProducto || "").trim().toUpperCase();
  return [cod, talla, color].filter(Boolean).join("__");
}

function obtenerBaseUsdtCatalogo(prodData = {}, item = {}) {
  const costo = Number(prodData?.costoUsd ?? item?.costoUsd ?? 0);
  const baseUsdt = Number(
    prodData?.precioVentaUsdt ??
    prodData?.precioVentaFijoUsd ??
    item?.precioVentaUsdt ??
    item?.precioVentaFijoUsd ??
    0
  );
  return Number((baseUsdt > 0 ? baseUsdt : costo).toFixed(2));
}

function labelMonedaDeuda(mon = "USDT") {
  if (mon === "USD_BCV") return "USD BCV";
  if (mon === "EUR_BCV") return "EUR BCV";
  return "USDT";
}

function simboloMonedaDeuda(mon = "USDT") {
  return mon === "EUR_BCV" ? "€" : "$";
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

  const lblAlm = usaDobleInventario ? (esModoCalzado ? "Tienda" : "Almacén") : "Inventario";
  const lblPla = esModoCalzado ? "Depósito" : "Planta";

  root.innerHTML = `
    <div class="space-y-4 max-w-6xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Archivo Histórico</h1>
          <p class="text-xs text-slate-500">Filtra ventas, abonos, cierres de caja y gastos por rango Desde / Hasta con sus comprobantes.</p>
        </div>
        <button id="btnRecargarArchivo" type="button" class="px-3 py-2 rounded-xl bg-slate-950 text-white text-xs font-extrabold cursor-pointer">
          ↻ Sincronizar
        </button>
      </div>

      <div class="grid grid-cols-3 gap-1.5 bg-slate-200/70 p-1 rounded-2xl">
        <button type="button" data-tab="ventas" class="btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer">
          🧾 Ventas y Abonos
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
            Todo el historial
          </button>
        </div>

        <div class="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-100">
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
            Todo
          </button>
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
      </div>

      <div id="panelEditarNota" class="hidden ve-card border-2 border-sky-400 bg-sky-50/40 p-4 space-y-3">
        <div class="flex items-center justify-between gap-2 border-b border-sky-200 pb-2">
          <div>
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-sky-900">Edición en Jornada Activa</div>
            <h2 id="titEditarNota" class="text-sm font-extrabold text-slate-950">Editando Nota #---</h2>
          </div>
          <button id="btnCerrarEditarNota" type="button" class="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-xs font-extrabold cursor-pointer">
            ✕ Cancelar
          </button>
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
            <div class="text-[10px] font-extrabold text-slate-500">NUEVO TOTAL USD</div>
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
            ✓ Guardar Cambios en la Nota
          </button>
        </div>
      </div>

      <div id="contenidoArchivo" class="space-y-3">
        <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">Cargando archivo histórico...</div>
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
  let rangoRapidoActivo = "hoy";
  let rangoDesdeIso = hoyLocalIso;
  let rangoHastaIso = hoyLocalIso;
  let calDesdeMes = hoyLocalIso.slice(0, 7);
  let calHastaMes = hoyLocalIso.slice(0, 7);

  let notas = [];
  let catalogo = [];
  let gastos = [];
  let cierres = [];
  let clientes = [];

  let notaEnEdicion = null;
  let itemsEdicion = [];
  let pagosEdicion = [];
  let modoExcedenteEdit = "vuelto";
  let nombreEditadoManualEnModal = false;
  let guardandoEdicion = false;
  let notaEnvioActivo = null;
  let envTipoDraft = "nacional";
  let envAgenciaDraft = "MRW";
  let envModalidadDraft = "cod";
  let envEstadoDraft = "por_despachar";
  let notaCapturesActiva = null;
  const cacheComprobantes = new Map();

  const contEl = root.querySelector("#contenidoArchivo");
  const busqEl = root.querySelector("#busqArchivo");
  const popoverDesde = root.querySelector("#popoverRangoDesde");
  const popoverHasta = root.querySelector("#popoverRangoHasta");
  const modalDesglose = root.querySelector("#modalDesgloseVenta");
  const modalEnvio = root.querySelector("#modalGestionEnvio");
  const modalCaptures = root.querySelector("#modalCapturesNota");
  const modalVisorSimple = root.querySelector("#modalVisorSimple");

  function empUrl(emp) {
    return emp?.logoUrl || "";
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

  const manejarClickPopoverRango = (e) => {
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
    }
  };

  popoverDesde.addEventListener("click", manejarClickPopoverRango);
  popoverHasta.addEventListener("click", manejarClickPopoverRango);

  root.querySelectorAll(".btn-rango-rapido").forEach((btn) => {
    btn.addEventListener("click", () => {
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
    });
  });

  root.querySelector("#btnTodoRangoArchivo").addEventListener("click", () => {
    rangoRapidoActivo = "todo";
    rangoDesdeIso = "";
    rangoHastaIso = "";
    busqEl.value = "";
    popoverDesde.classList.add("hidden");
    popoverHasta.classList.add("hidden");
    actualizarEtiquetasRangoUI();
    render();
  });

  root.addEventListener("click", (e) => {
    if (!e.target.closest("#wrapRangoDesde")) popoverDesde.classList.add("hidden");
    if (!e.target.closest("#wrapRangoHasta")) popoverHasta.classList.add("hidden");
    if (!e.target.closest("#wrapModalEnvAgencia")) root.querySelector("#menuModalEnvAgencia")?.classList.add("hidden");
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
    const env = n.envio || null;
    const montoEnvio = Number(env?.montoEnvioUsd ?? n.montoEnvioUsd ?? 0);
    const descFavor = Number(n.saldoFavorAplicadoUsd || 0);
    const vuelto = Number(n.vueltoEntregadoUsd || 0);
    const sobrepago = Number(n.sobrepagoUsd || 0);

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
                <div class="font-extrabold text-slate-900">${cant} × $${formatearMilesComa(prec)}</div>
                <div class="text-[10px] font-bold text-slate-500">$${formatearMilesComa(cant * prec)}</div>
              </div>
            </div>
          `;
        }).join("")
      : `<div class="text-slate-400 text-center py-3">Sin ítems registrados.</div>`;

    const pagosHtml = pagos.length
      ? pagos.map((p) => {
          const mUsd = Number(p.montoUsd || 0);
          const mBs = Number(p.montoBs || 0);
          const esBs = String(p.metodo || "").toLowerCase().includes("bs");
          return `
            <div class="p-2.5 rounded-xl bg-emerald-50/70 border border-emerald-200 flex items-center justify-between gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="font-extrabold text-slate-950">${escaparHtml(p.metodo || "Pago")}</span>
                  ${p.referencia ? `<span class="font-mono-ve text-[10px] font-bold px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700">Ref: ${escaparHtml(p.referencia)}</span>` : ""}
                </div>
                ${esBs && mBs > 0 ? `<div class="text-[11px] font-mono-ve font-bold text-emerald-900 mt-0.5">Bs. ${formatearMilesComa(mBs)}</div>` : ""}
              </div>
              <div class="font-mono-ve text-sm font-extrabold text-emerald-800 shrink-0">$${formatearMilesComa(mUsd)}</div>
            </div>
          `;
        }).join("")
      : `<div class="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 font-semibold">Sin pagos registrados en esta nota.</div>`;

    root.querySelector("#bodyModalDesglose").innerHTML = `
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Cliente</div>
          <div class="text-xs font-extrabold text-slate-950">${escaparHtml(n.cliente?.nombre || "Consumidor Final")} (${escaparHtml(n.cliente?.documento || "---")})</div>
          <div class="text-[10px] font-mono-ve text-slate-500">${formatearFechaHora(n.creadoTs, n.fechaIso)}${n.anulada ? " • ANULADA" : ""}</div>
        </div>
        <div class="text-right">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Total Nota</div>
          <div class="font-mono-ve text-base font-extrabold text-slate-950">$${formatearMilesComa(n.totalUsd)}</div>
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

      ${(montoEnvio > 0 || descFavor > 0 || vuelto > 0 || sobrepago > 0 || (n.esCredito && Number(n.saldoPendienteUsd || 0) > 0.01)) ? `
        <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1 text-[11px] font-mono-ve font-bold">
          ${montoEnvio > 0 ? `<div class="flex justify-between text-sky-900"><span>Envío / Delivery (${escaparHtml(env?.agencia || "Envío")}):</span><span>+$${formatearMilesComa(montoEnvio)}</span></div>` : ""}
          ${descFavor > 0 ? `<div class="flex justify-between text-emerald-800"><span>Saldo a favor aplicado:</span><span>-$${formatearMilesComa(descFavor)}</span></div>` : ""}
          ${vuelto > 0 ? `<div class="flex justify-between text-sky-800"><span>Vuelto entregado:</span><span>$${formatearMilesComa(vuelto)}</span></div>` : ""}
          ${sobrepago > 0 ? `<div class="flex justify-between text-emerald-800"><span>Sobrepago a favor${n.sobrepagoMetodo ? ` (${escaparHtml(n.sobrepagoMetodo)})` : ""}:</span><span>+$${formatearMilesComa(sobrepago)}</span></div>` : ""}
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
    const subtotalProdUsd = Number(
      itemsEdicion.reduce((acc, it) => acc + Number(it.cantidad || 0) * Number(it.precioUsd || 0), 0).toFixed(2)
    );
    const cargoEnvioFijo = Number(notaEnEdicion?.montoEnvioUsd || 0);
    const totalUsd = Number((subtotalProdUsd + cargoEnvioFijo).toFixed(2));
    const docAnterior = normalizarIdVE(notaEnEdicion?.cliente?.documento || "");
    const docCli = normalizarIdVE(root.querySelector("#editCliDoc")?.value || notaEnEdicion?.cliente?.documento || "");
    const esClienteReal = Boolean(docCli && docCli !== "V-00000000");
    const mismoCliente = Boolean(esClienteReal && docCli === docAnterior);
    const descFavorPrevio = Number(notaEnEdicion?.saldoFavorAplicadoUsd || 0);
    const descFavorNuevo = mismoCliente ? Math.min(descFavorPrevio, totalUsd) : 0;
    const objetivoHoy = Math.max(0, Number((totalUsd - descFavorNuevo).toFixed(2)));
    const pagadoHoy = Number(pagosEdicion.reduce((acc, p) => acc + Number(p.montoUsd || 0), 0).toFixed(2));
    const restante = Math.max(0, Number((objetivoHoy - pagadoHoy).toFixed(2)));
    const excedente = Math.max(0, Number((pagadoHoy - objetivoHoy).toFixed(2)));
    const esCre = root.querySelector("#editCondicion").value === "credito";

    root.querySelector("#editTotalUsd").textContent = `$${formatearMilesComa(totalUsd)}`;
    const partesMeta = [];
    if (cargoEnvioFijo > 0.005) partesMeta.push(`Incluye envío: $${formatearMilesComa(cargoEnvioFijo)}`);
    if (descFavorNuevo > 0.01) partesMeta.push(`Saldo a favor: -$${formatearMilesComa(descFavorNuevo)} • Neto: $${formatearMilesComa(objetivoHoy)}`);
    else if (descFavorPrevio > 0.01 && !mismoCliente) partesMeta.push("Al cambiar de cliente se devuelve el saldo a favor previo al cliente original.");
    root.querySelector("#editNetoMeta").textContent = partesMeta.join(" • ");

    root.querySelector("#editLblRestante").textContent = esCre ? "Quedará a crédito:" : "Restante por cubrir:";
    const valRestEl = root.querySelector("#editValRestante");
    valRestEl.textContent = `$${formatearMilesComa(restante)}`;
    valRestEl.className = esCre
      ? "font-mono-ve text-amber-800"
      : (restante <= 0.01 ? "font-mono-ve text-emerald-700" : "font-mono-ve text-rose-600");

    const panelExc = root.querySelector("#editPanelExcedente");
    const btnExcVuelto = root.querySelector("#btnEditExcVuelto");
    const btnExcFavor = root.querySelector("#btnEditExcFavor");

    if (excedente > 0.01) {
      if (!esClienteReal) modoExcedenteEdit = "vuelto";
      root.querySelector("#editExcedenteUsd").textContent = `$${formatearMilesComa(excedente)}`;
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
          <label class="text-[10px] font-bold text-slate-500">$/u:</label>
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
    nombreEditadoManualEnModal = false;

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
    nombreEditadoManualEnModal = false;
    root.querySelector("#panelEditarNota").classList.add("hidden");
  }

  root.querySelector("#btnCerrarEditarNota").addEventListener("click", cerrarEdicionNota);
  root.querySelector("#editCondicion").addEventListener("change", () => {
    actualizarVisibilidadDiasCreditoEdit();
    calcularResumenEdicion();
  });

  root.querySelector("#editCliNom").addEventListener("input", () => {
    nombreEditadoManualEnModal = true;
  });

  root.querySelector("#editCliDoc").addEventListener("input", (e) => {
    const inpNom = root.querySelector("#editCliNom");
    const cli = buscarClientePorDocumentoFlexible(e.target.value);
    if (cli && cli.nombre) {
      nombreEditadoManualEnModal = false;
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
      pagosEdicion[idx].montoBsManual = false;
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
    const { subtotalProdUsd, totalUsd, descFavorNuevo, restante, excedente, esCre } = res;
    const diasCre = esCre ? Math.max(1, parseInt(root.querySelector("#editDiasCredito").value, 10) || 15) : 0;

    const tarifaNota = notaEnEdicion.tarifaVentaModo || "BCV";
    const tasaBcv = Number(notaEnEdicion.tasaBcvUsada || state.tasas?.bcvHoy || 0);
    const tasaUsdt = Number(notaEnEdicion.tasaUsdtUsada || state.tasas?.usdt || 0);
    const tasaEur = Number(notaEnEdicion.tasaEurUsada || state.tasas?.eur || 0);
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
      return alert(`Faltan $${formatearMilesComa(restante)} por cubrir o cambia la condición a Crédito.`);
    }
    if (esCre && restante > 0.01 && !esClienteRealEdit) {
      return alert("Para dejar saldo a Crédito la nota debe tener una Cédula o RIF real.");
    }

    let pagosLimpios = pagosEdicion
      .filter((p) => Number(p.montoUsd) > 0 || Boolean(p.comprobanteId))
      .map((p) => {
        const usd = Number(Number(p.montoUsd || 0).toFixed(2));
        const tPago = tasaParaPagoEdit(p);
        const bsCalc = tPago > 0 ? Number((usd * tPago).toFixed(2)) : Number(p.montoBs || 0);
        const obj = {
          metodo: p.metodo,
          montoUsd: usd,
          montoBs: bsCalc,
          referencia: String(p.referencia || "").trim(),
          tieneCapture: Boolean(p.tieneCapture || p.comprobanteId),
          comprobanteId: p.comprobanteId || "",
          captureTipo: p.captureTipo || "",
          captureNombre: p.captureNombre || ""
        };
        if (String(p.metodo || "").toLowerCase().includes("bs")) {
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
        pagosLimpios[i].montoUsd = Number((pagosLimpios[i].montoUsd - desc).toFixed(2));
        const tPago = tasaParaPagoEdit(pagosLimpios[i]);
        if (tPago > 0) pagosLimpios[i].montoBs = Number((pagosLimpios[i].montoUsd * tPago).toFixed(2));
        porRestar = Number((porRestar - desc).toFixed(2));
      }
      pagosLimpios = pagosLimpios.filter((p) => p.montoUsd > 0.005 || Boolean(p.comprobanteId));
    }

    let sobrepagoMetodo = "";
    let sobrepagoTasaModo = tarifaNota;
    if (sobrepagoNuevo > 0.01 && pagosLimpios.length) {
      const pagoOrigen = [...pagosLimpios].reverse().find((p) => Number(p.montoUsd || 0) > 0) || pagosLimpios[0];
      sobrepagoMetodo = pagoOrigen?.metodo || "Efectivo USD";
      const metLow = String(sobrepagoMetodo).toLowerCase();
      sobrepagoTasaModo = metLow.includes("bs")
        ? (pagoOrigen?.tasaBsModo || tarifaNota || "BCV")
        : (metLow.includes("usdt") ? "USDT" : (metLow.includes("eur") ? "EUR" : tarifaNota));
    }

    guardandoEdicion = true;
    const btn = root.querySelector("#btnGuardarEdicionNota");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      const notaRef = doc(refs.notasEntrega(), notaEnEdicion.id);
      const itemsFinales = itemsEdicion.map((it) => ({ ...it, cantidad: Math.max(1, Number(it.cantidad || 1)) }));
      const ahoraEdicion = Date.now();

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
        let favorAnteriorCli = 0;
        if (esClienteRealAnterior) {
          cliAnteriorRef = doc(refs.clientes(), docAnterior);
          const cliSnap = await tx.get(cliAnteriorRef);
          favorAnteriorCli = Number(cliSnap.data()?.saldoAFavorUsd || 0);
        }

        let cliNuevoRef = null;
        let favorNuevoCli = 0;
        let preciosNuevoCli = {};
        if (esClienteRealEdit) {
          cliNuevoRef = doc(refs.clientes(), docEditado);
          if (docEditado === docAnterior) {
            const cliSnapAnt = cliAnteriorRef ? await tx.get(cliAnteriorRef) : null;
            const dAnt = cliSnapAnt?.data() || {};
            favorNuevoCli = Number(dAnt.saldoAFavorUsd ?? favorAnteriorCli ?? 0);
            if (dAnt.preciosPorVariante && typeof dAnt.preciosPorVariante === "object") {
              preciosNuevoCli = { ...dAnt.preciosPorVariante };
            }
          } else {
            const cliNuevoSnap = await tx.get(cliNuevoRef);
            const dNew = cliNuevoSnap.data() || {};
            favorNuevoCli = Number(dNew.saldoAFavorUsd || 0);
            if (dNew.preciosPorVariante && typeof dNew.preciosPorVariante === "object") {
              preciosNuevoCli = { ...dNew.preciosPorVariante };
            }
          }
        }

        for (const [pid, r] of resumenProd.entries()) {
          const pData = prodSnaps.get(pid)?.data() || {};
          const curAlm = Number(pData.stockAlmacen || 0);
          const curPla = Number(pData.stockPlanta || 0);
          const curPed = Number(pData.pedidosPlantaCount || 0);
          const payloadProd = {};
          if (r.oldAlm !== r.newAlm) payloadProd.stockAlmacen = Math.max(0, curAlm + r.oldAlm - r.newAlm);
          if (usaDobleInventario && r.oldPla !== r.newPla) {
            const deltaPla = r.oldPla - r.newPla;
            payloadProd.stockPlanta = Math.max(0, curPla + deltaPla);
            payloadProd.pedidosPlantaCount = Math.max(0, curPed - deltaPla);
          }
          if (Object.keys(payloadProd).length) tx.set(doc(refs.catalogo(), pid), payloadProd, { merge: true });
        }

        const descPrev = Number(actualData.saldoFavorAplicadoUsd || 0);
        const sobrePrev = Number(actualData.sobrepagoUsd || 0);

        if (esClienteRealAnterior && docAnterior === docEditado && cliAnteriorRef) {
          const deltaFavor = descPrev - sobrePrev - descFavorNuevo + sobrepagoNuevo;
          const nuevoFavor = Math.max(0, Number((favorAnteriorCli + deltaFavor).toFixed(2)));
          const payloadCli = {
            documento: docEditado,
            nombre: nomEditado,
            saldoAFavorUsd: nuevoFavor,
            actualizadoEn: serverTimestamp()
          };
          if (sobrepagoNuevo > 0.01) {
            payloadCli.saldoFavorMetodo = sobrepagoMetodo;
            payloadCli.saldoFavorTasaModo = sobrepagoTasaModo;
          } else if (nuevoFavor <= 0.01) {
            payloadCli.saldoFavorMetodo = "";
            payloadCli.saldoFavorTasaModo = "";
          }
          tx.set(cliAnteriorRef, payloadCli, { merge: true });
        } else {
          if (esClienteRealAnterior && cliAnteriorRef && (descPrev > 0.01 || sobrePrev > 0.01)) {
            const nuevoFavorAnt = Math.max(0, Number((favorAnteriorCli + descPrev - sobrePrev).toFixed(2)));
            const payloadAnt = {
              saldoAFavorUsd: nuevoFavorAnt,
              actualizadoEn: serverTimestamp()
            };
            if (nuevoFavorAnt <= 0.01) {
              payloadAnt.saldoFavorMetodo = "";
              payloadAnt.saldoFavorTasaModo = "";
            }
            tx.set(cliAnteriorRef, payloadAnt, { merge: true });
          }
          if (esClienteRealEdit && cliNuevoRef) {
            const nuevoFavorNew = Math.max(0, Number((favorNuevoCli - descFavorNuevo + sobrepagoNuevo).toFixed(2)));
            const payloadNew = {
              documento: docEditado,
              nombre: nomEditado,
              saldoAFavorUsd: nuevoFavorNew,
              actualizadoEn: serverTimestamp()
            };
            if (sobrepagoNuevo > 0.01) {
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
            const baseUsdtItem = tarifaNota === "BCV"
              ? Number((precioItem - 10).toFixed(2))
              : (tarifaNota === "EUR" ? Number((precioItem - 5).toFixed(2)) : precioItem);
            const pid = it.prodId || it.id;
            const pData = prodSnaps.get(pid)?.data() || {};
            const baseCat = obtenerBaseUsdtCatalogo(pData, it);
            const prevReg = preciosNuevoCli[claveVar];
            const prevUsdt = Number(prevReg?.precioUsdt ?? prevReg?.precioUsd ?? 0);

            if (baseUsdtItem > baseCat + 0.009 || prevUsdt > 0) {
              const precioFinalMemoria = Number(Math.max(baseUsdtItem, prevUsdt, baseCat).toFixed(2));
              preciosNuevoCli[claveVar] = {
                codigo: it.codigo || "",
                talla: it.talla || "",
                colorProducto: it.colorProducto || "",
                precioUsdt: precioFinalMemoria,
                precioUsd: precioFinalMemoria,
                folio: actualData.folio || notaEnEdicion.folio || notaEnEdicion.id,
                actualizadoTs: ahoraEdicion
              };
            }
          }
          if (Object.keys(preciosNuevoCli).length) {
            tx.set(cliNuevoRef, { preciosPorVariante: preciosNuevoCli }, { merge: true });
          }
        }

        const costoTotalUsd = Number(
          itemsEnriquecidos.reduce((acc, it) => acc + Number(it.cantidad || 0) * Number(it.costoUsd || 0), 0).toFixed(2)
        );
        const utilidadUsd = Number((subtotalProdUsd - costoTotalUsd).toFixed(2));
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
          sobrepagoUsd: sobrepagoNuevo,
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
              <span class="font-mono-ve font-extrabold text-emerald-800">$${formatearMilesComa(p.montoUsd)}</span>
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
      mostrarArchivoEnVisor(primerCap.comprobanteId, `${primerCap.metodo} ($${formatearMilesComa(primerCap.montoUsd)})`);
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
      mostrarArchivoEnVisor(pago.comprobanteId, `${pago.metodo} ($${formatearMilesComa(pago.montoUsd)})`);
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
      await mostrarArchivoEnVisor(compId, `${pago.metodo} ($${formatearMilesComa(pago.montoUsd)})`);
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
            ${logo ? `<img src="${logo}" alt="Logo" />` : ""}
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

  function renderVentasYAbonos() {
    const q = busqEl.value.trim().toLowerCase();
    const porDia = new Map();

    const agregarADia = (fechaIso, tipo, item) => {
      const f = fechaIso || "Sin fecha";
      if (!porDia.has(f)) porDia.set(f, { fechaIso: f, notas: [], abonos: [], totalNotasUsd: 0, totalAbonosUsd: 0 });
      const g = porDia.get(f);
      if (tipo === "nota") {
        g.notas.push(item);
        if (!item.anulada) g.totalNotasUsd = Number((g.totalNotasUsd + Number(item.totalUsd || 0)).toFixed(2));
      } else {
        g.abonos.push(item);
        if (!item.usandoSaldoFavor) g.totalAbonosUsd = Number((g.totalAbonosUsd + Number(item.totalFisicoUsd || 0)).toFixed(2));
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

        if (incluir && q) {
          const refsPagos = (n.pagos || []).map((p) => `${p.metodo || ""} ${p.referencia || ""}`).join(" ");
          const txt = `${n.folio || ""} ${n.cliente?.nombre || ""} ${n.cliente?.documento || ""} ${refsPagos} ${n.envio?.agencia || ""} ${n.envio?.destino || ""} ${n.envio?.guia || ""}`.toLowerCase();
          if (!txt.includes(q)) incluir = false;
        }
        if (incluir) agregarADia(fechaNota, "nota", n);
      }

      if (!n.anulada && filtroRapido !== "anuladas" && Array.isArray(n.abonos) && filtroRapido !== "con_envio" && filtroRapido !== "sin_guia") {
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
            totalFisicoUsd: Number((monto + sobre).toFixed(2)),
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
      contEl.innerHTML = `<div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No hay ventas ni abonos registrados en este rango.</div>`;
      return;
    }

    contEl.innerHTML = diasOrdenados.map((dia, dIdx) => {
      const abierto = dIdx < 2 || Boolean(rangoDesdeIso || rangoHastaIso) || Boolean(q) || filtroRapido === "anuladas";
      const notasHtml = dia.notas.map((n) => {
        const editable = esEditableHoy(n);
        const conAbonos = tieneAbonosRegistrados(n);
        const env = n.envio || null;
        const capInfo = !n.anulada ? clasificarEstadoCaptureNota(n) : null;
        const mostrarSemaforoCap = !n.anulada && (esCapturesActivos || capInfo?.estado === "con_capture");
        const mostrarBtnEnvio = !n.anulada && (esEnviosActivos || Boolean(env));
        const monCred = n.monedaCredito || "USDT";
        const simMon = simboloMonedaDeuda(monCred);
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
                  ${conAbonos && !n.anulada ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-100 text-sky-900">CON ABONOS</span>` : ""}
                  ${n.esCredito && Number(n.saldoPendienteUsd || 0) > 0.01
                    ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">Pendiente: ${simMon}${formatearMilesComa(n.saldoPendienteUsd)} (${escaparHtml(labelMonedaDeuda(monCred))})</span>`
                    : ""}
                  ${env ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-900">${env.tipo === "nacional" ? "🚚" : "🛵"} ${escaparHtml(env.agencia || "Entrega")}${env.guia ? ` • Guía ${escaparHtml(env.guia)}` : ""}${montoEnvioNota > 0 ? ` (+$${formatearMilesComa(montoEnvioNota)})` : ""}</span>` : ""}
                </div>
                <div class="text-xs font-extrabold text-slate-800 mt-0.5">${escaparHtml(n.cliente?.nombre || "Consumidor Final")} (${escaparHtml(n.cliente?.documento || "---")})</div>
              </div>

              <div class="flex flex-wrap items-center gap-1.5">
                <div class="text-right mr-1">
                  <div class="font-mono-ve text-sm font-extrabold text-slate-950">$${formatearMilesComa(n.totalUsd)}</div>
                  <div class="font-mono-ve text-[10px] text-slate-500">${(n.items || []).length} ítem(s)</div>
                </div>
                <button type="button" class="btn-desglose-nota px-2.5 py-1.5 rounded-xl bg-white hover:bg-slate-100 border border-slate-300 text-slate-900 text-[11px] font-extrabold cursor-pointer">🔍 Desglose</button>
                ${mostrarSemaforoCap ? `
                  <button type="button" class="btn-captures-nota px-2.5 py-1.5 rounded-xl ${capInfo.estado === "con_capture" ? "bg-emerald-700 hover:bg-emerald-800 text-white" : "bg-amber-600 hover:bg-amber-700 text-white"} text-[11px] font-extrabold cursor-pointer">
                    ${capInfo.estado === "con_capture" ? "📎 Comprobante" : "+ Comprobante"}
                  </button>
                ` : ""}
                ${mostrarBtnEnvio ? `<button type="button" class="btn-envio-nota px-2.5 py-1.5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-[11px] font-extrabold cursor-pointer">🚚 Datos de entrega</button>` : ""}
                ${editable ? `<button type="button" class="btn-editar-nota px-2.5 py-1.5 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-[11px] font-extrabold cursor-pointer">✎ Editar</button>` : ""}
                <button type="button" class="btn-pdf-nota px-2.5 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-[11px] font-extrabold cursor-pointer">PDF</button>
                ${!n.anulada && !n.cierreId && !conAbonos ? `<button type="button" class="btn-anular-nota px-2 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold cursor-pointer">Anular</button>` : ""}
              </div>
            </div>
          </div>
        `;
      }).join("");

      const abonosHtml = dia.abonos.map((a) => `
        <div class="p-2.5 rounded-xl bg-sky-50/70 border border-sky-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-700 text-white">ABONO</span>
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
      contEl.innerHTML = `<div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No hay cierres de caja archivados en este rango.</div>`;
      return;
    }

    contEl.innerHTML = filtrados.map((ci) => {
      const metodosCierre = ci.desgloseMetodos && typeof ci.desgloseMetodos === "object" ? Object.entries(ci.desgloseMetodos) : [];
      const netoCi = Number(ci.netoCajaUsd ?? ci.totalVentasUsd ?? 0);
      return `
        <details class="ve-card p-3.5 text-xs">
          <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2">
            <div>
              <span class="font-mono-ve font-extrabold text-slate-950">${escaparHtml(ci.id)}</span>
              <span class="text-slate-500 ml-2">${escaparHtml(ci.fechaHoraTxt || ci.fechaIso || "")} • ${ci.cantidadNotas || 0} notas • ${ci.cantidadAbonos || 0} abonos • ${ci.cantidadGastos || 0} salidas</span>
            </div>
            <div class="font-mono-ve font-extrabold text-emerald-800">Neto: $${formatearMilesComa(netoCi)}</div>
          </summary>
          <div class="mt-3 pt-3 border-t border-slate-200 space-y-2.5">
            <div class="flex flex-wrap gap-3 text-[11px] font-mono-ve font-bold text-slate-700">
              <span>Ventas: $${formatearMilesComa(ci.totalVentasUsd)}</span>
              <span class="text-sky-700">Abonos: +$${formatearMilesComa(ci.totalAbonosUsd)}</span>
              <span class="text-rose-700">Salidas: -$${formatearMilesComa(ci.totalGastosUsd)}</span>
              ${Number(ci.totalGastosExternosUsd || 0) > 0 ? `<span class="text-indigo-800">Cap. Externo: $${formatearMilesComa(ci.totalGastosExternosUsd)}</span>` : ""}
              <span class="text-slate-500">Cerró: ${escaparHtml(ci.usuario || "Admin")}</span>
            </div>
            ${metodosCierre.length ? `
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                ${metodosCierre.map(([m, v]) => `
                  <div class="px-2.5 py-1.5 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between gap-1 text-[11px]">
                    <span class="font-bold text-slate-700 truncate">${escaparHtml(m)}</span>
                    <span class="font-mono-ve font-extrabold text-slate-900">$${formatearMilesComa(v)}</span>
                  </div>
                `).join("")}
              </div>
            ` : ""}
          </div>
        </details>
      `;
    }).join("");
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
      if (!porDia.has(fKey)) porDia.set(fKey, { fechaIso: fKey, items: [], totalUsd: 0 });
      const grp = porDia.get(fKey);
      grp.items.push(g);
      grp.totalUsd = Number((grp.totalUsd + Number(g.montoUsd || 0)).toFixed(2));
    }

    const diasOrdenados = Array.from(porDia.values()).sort((a, b) => b.fechaIso.localeCompare(a.fechaIso));
    if (!diasOrdenados.length) {
      contEl.innerHTML = `<div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No hay gastos registrados en este rango.</div>`;
      return;
    }

    contEl.innerHTML = diasOrdenados.map((dia, dIdx) => `
      <details class="ve-card p-3.5" ${dIdx < 2 || rangoDesdeIso || rangoHastaIso ? "open" : ""}>
        <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2">
          <div>
            <div class="text-xs font-extrabold text-slate-950">📅 ${escaparHtml(formatearTituloDia(dia.fechaIso))}</div>
            <div class="text-[11px] text-slate-500 font-bold">${dia.items.length} salida(s) registrada(s)</div>
          </div>
          <div class="font-mono-ve text-sm font-extrabold text-rose-700">-$${formatearMilesComa(dia.totalUsd)}</div>
        </summary>
        <div class="mt-3 pt-3 border-t border-slate-200 space-y-2">
          ${dia.items.map((g) => {
            const montoUsdVal = Number(g.montoUsd || 0);
            const montoUsdtVal = Number(g.montoUsdt || 0) > 0 ? Number(g.montoUsdt) : montoUsdVal;
            const montoBsVal = Number(g.montoBs || 0);
            const esExterno = g.origenFondos === "capital_externo" || g.esCapitalExterno === true;
            return `
              <div class="p-2.5 rounded-xl bg-amber-50/70 border border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div class="min-w-0 flex-1 space-y-0.5">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    ${g.categoriaNombre ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-950">${escaparHtml(g.categoriaNombre)}</span>` : ""}
                    <span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full ${esExterno ? "bg-indigo-100 text-indigo-900" : "bg-emerald-100 text-emerald-900"}">${esExterno ? "Capital Externo" : "Caja Operativa"}</span>
                    <span class="font-extrabold text-slate-900">${escaparHtml(g.motivo || "Salida de caja")}</span>
                    ${g.tieneCapture && g.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(g.comprobanteId)}" data-title="${encodeURIComponent(g.motivo || "Comprobante de Gasto")}" class="btn-ver-comp-simple px-2 py-0.5 rounded-lg bg-white border border-amber-300 text-amber-950 text-[10px] font-extrabold cursor-pointer">👁 Comprobante</button>` : ""}
                  </div>
                  <div class="text-[11px] text-slate-600 font-mono-ve">
                    ${escaparHtml(g.fechaHoraTxt || formatearFechaHora(g.creadoTs, g.fechaIso))} • <strong>${escaparHtml(g.metodo)}</strong>${montoBsVal > 0 && String(g.metodo || "").includes("Bs") ? ` • Bs. ${formatearMilesComa(montoBsVal)}` : ""} • por ${escaparHtml(g.usuario || "Admin")}
                  </div>
                </div>
                <div class="text-right shrink-0">
                  <div class="font-mono-ve text-sm font-extrabold text-rose-700">-$${formatearMilesComa(montoUsdVal)}</div>
                  <div class="font-mono-ve text-[10px] font-bold text-slate-500">-${formatearMilesComa(montoUsdtVal)} USDT</div>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </details>
    `).join("");
  }

  function render() {
    if (!root.isConnected) return;
    actualizarEtiquetasRangoUI();
    root.querySelector("#barraFiltrosRapidos").classList.toggle("hidden", tabActual !== "ventas");
    if (tabActual === "ventas") renderVentasYAbonos();
    else if (tabActual === "cierres") renderCierres();
    else renderGastos();
  }

  root.querySelectorAll(".btn-tab-archivo").forEach((btn) => {
    btn.addEventListener("click", () => {
      tabActual = btn.dataset.tab || "ventas";
      root.querySelectorAll(".btn-tab-archivo").forEach((b) => {
        const act = b.dataset.tab === tabActual;
        b.className = act
          ? "btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer"
          : "btn-tab-archivo py-2.5 px-2 rounded-xl text-xs font-extrabold text-slate-700 cursor-pointer";
      });
      render();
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
    const btnCompSimple = e.target.closest(".btn-ver-comp-simple");
    if (btnCompSimple) {
      abrirVisorSimple(
        decodeURIComponent(btnCompSimple.dataset.compid || ""),
        decodeURIComponent(btnCompSimple.dataset.title || "Comprobante")
      );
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
    else if (e.target.closest(".btn-pdf-nota")) abrirDocumentoPDF("nota", nota, state);
    else if (e.target.closest(".btn-anular-nota")) {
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
          const descFavor = Number(nData.saldoFavorAplicadoUsd || 0);
          const sobrepago = Number(nData.sobrepagoUsd || 0);
          let cliRef = null;
          let cliFavorActual = 0;
          if (esClienteReal && (descFavor > 0.01 || sobrepago > 0.01)) {
            cliRef = doc(refs.clientes(), docCli);
            const cliSnap = await tx.get(cliRef);
            cliFavorActual = Number(cliSnap.data()?.saldoAFavorUsd || 0);
          }

          for (const [pid, rec] of revertPorProd.entries()) {
            const pData = prodSnaps.get(pid)?.data() || {};
            const upd = {};
            if (rec.alm > 0) upd.stockAlmacen = Number(pData.stockAlmacen || 0) + rec.alm;
            if (usaDobleInventario && rec.pla > 0) {
              upd.stockPlanta = Number(pData.stockPlanta || 0) + rec.pla;
              upd.pedidosPlantaCount = Math.max(0, Number(pData.pedidosPlantaCount || 0) - rec.pla);
            }
            if (Object.keys(upd).length) tx.set(doc(refs.catalogo(), pid), upd, { merge: true });
          }

          if (cliRef) {
            const nuevoFavorRev = Math.max(0, Number((cliFavorActual + descFavor - sobrepago).toFixed(2)));
            const payloadRev = {
              saldoAFavorUsd: nuevoFavorRev,
              actualizadoEn: serverTimestamp()
            };
            if (nuevoFavorRev <= 0.01) {
              payloadRev.saldoFavorMetodo = "";
              payloadRev.saldoFavorTasaModo = "";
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

  async function cargarDatos(forzar = false) {
    const [listaNotas, listaCat, listaGastos, listaCierres, listaClientes] = await Promise.all([
      typeof state.obtenerNotas === "function" ? state.obtenerNotas({ forzar }) : getDocs(refs.notasEntrega()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerCatalogo === "function" ? state.obtenerCatalogo({ forzar }) : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerGastos === "function" ? state.obtenerGastos({ forzar }) : getDocs(refs.gastosCaja()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerCierres === "function" ? state.obtenerCierres({ forzar }) : getDocs(refs.cierresCaja()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerClientes === "function" ? state.obtenerClientes({ forzar }) : getDocs(refs.clientes()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
    ]);
    if (!root.isConnected) return;
    notas = [...listaNotas].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
    catalogo = listaCat;
    gastos = [...listaGastos].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
    cierres = [...listaCierres].sort((a, b) => Number(b.cerradoTs || b.creadoTs || 0) - Number(a.cerradoTs || a.creadoTs || 0));
    clientes = Array.isArray(listaClientes) ? listaClientes : [];
    if (notaCapturesActiva) {
      const fresca = notas.find((x) => x.id === notaCapturesActiva.id);
      if (fresca) { notaCapturesActiva = fresca; renderModalCapturesNota(); }
    }
    render();
  }

  root.querySelector("#btnRecargarArchivo").addEventListener("click", () => cargarDatos(true));

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["notasEntrega", "catalogo", "gastosCaja", "cierresCaja", "clientes", "empresa"], () => {
        if (!root.isConnected) return;
        notas = [...(state.live?.notasEntrega || notas)].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
        catalogo = state.live?.catalogo || catalogo;
        gastos = [...(state.live?.gastosCaja || gastos)].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
        cierres = [...(state.live?.cierresCaja || cierres)].sort((a, b) => Number(b.cerradoTs || b.creadoTs || 0) - Number(a.cerradoTs || a.creadoTs || 0));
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
