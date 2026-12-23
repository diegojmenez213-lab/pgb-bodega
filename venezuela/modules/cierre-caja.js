// venezuela/modules/cierre-caja.js
import {
  db,
  getTenantRefs,
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  writeBatch,
  query,
  where,
  onSnapshot,
  serverTimestamp,
  obtenerFechaLocalIso,
  procesarArchivoComprobante
} from "../core/db.js";
import {
  obtenerColComprasUsdt,
  obtenerEstiloColorFirmante,
  solicitarAutorizacionPin,
  registrarEventoAuditoria
} from "../core/pin-audit.js";

const LOTE_BATCH_MAX = 400;

const METODOS_PAGO = [
  "Efectivo USD",
  "Pago Móvil Bs.",
  "Transferencia Bs.",
  "Zelle",
  "Binance USDT",
  "Punto de Venta Bs.",
  "Efectivo EUR",
  "Efectivo Bs."
];

const METODOS_ORIGEN_BS = [
  { id: "Pago Móvil Bs.", label: "Pago Móvil", icono: "📱" },
  { id: "Transferencia Bs.", label: "Transferencia", icono: "🏛️" },
  { id: "Punto de Venta Bs.", label: "Punto de Venta", icono: "💳" },
  { id: "Efectivo Bs.", label: "Efectivo Bs.", icono: "🪙" }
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

function esGastoCajaOperativa(g) {
  if (!g) return true;
  if (g.origenFondos === "capital_externo" || g.esCapitalExterno === true) return false;
  return true;
}

function esAbonoCajaAbierto(a) {
  return Boolean(a && !a.cierreId && !a.usandoSaldoFavor && a.metodo !== "Saldo a Favor");
}

function claveFirmaAbono(a = {}) {
  return `${Number(a.ts || 0)}::${String(a.metodo || "")}::${Number(a.montoUsd || 0)}::${String(a.referencia || "")}`;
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
    return parsearNumeroConComa(texto);
  }
  const enteraNum = parseInt(raw || "0", 10) || 0;
  inputEl.value = raw ? String(enteraNum).replace(/\B(?=(\d{3})+(?!\d))/g, ".") : "";
  return enteraNum;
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

function valorarCobroEnUsdt(mov, docContexto, tasasActuales) {
  const met = mov?.metodo || "Efectivo USD";
  const tBcvActual = Number(tasasActuales.bcvActiva || tasasActuales.bcvHoy || 0);
  const tUsdtActual = Number(tasasActuales.usdtActiva || tasasActuales.usdt || 0);
  const tEurActual = Number(tasasActuales.eurActiva || tasasActuales.eur || 0);

  const tBcvHist = Number(mov?.tasaBcvUsada || docContexto?.tasaBcvUsada || tBcvActual || 0);
  const tUsdtHist = Number(mov?.tasaUsdtAlCobro || mov?.tasaUsdtUsada || docContexto?.tasaUsdtUsada || tUsdtActual || 0);
  const tEurHist = Number(mov?.tasaEurUsada || docContexto?.tasaEurUsada || tEurActual || 0);

  const montoUsdDoc = Number(mov?.montoUsd || 0);
  const montoCanalDoc = Number(mov?.montoCanal ?? montoUsdDoc ?? 0);
  const montoEurDoc = Number(mov?.montoEur || 0);
  const montoOrigDoc = Number(mov?.montoOriginal || 0);
  let montoBs = (esMetodoBs(met) || esMetodoEur(met)) ? Number(mov?.montoBs || 0) : 0;

  let eurVal = 0;
  if (esMetodoBs(met)) {
    if (montoBs <= 0) {
      const modoBs = mov?.tasaBsModo || docContexto?.tasaBsModo || docContexto?.tarifaVentaModo || "BCV";
      const tRefBs = modoBs === "EUR"
        ? (tEurHist || tEurActual || tBcvHist || tBcvActual)
        : (modoBs === "USDT"
            ? (tUsdtHist || tUsdtActual || tBcvHist || tBcvActual)
            : (tBcvHist || tBcvActual || tUsdtHist || tUsdtActual));
      const baseCalc = montoCanalDoc > 0 ? montoCanalDoc : montoUsdDoc;
      if (baseCalc > 0 && tRefBs > 0) montoBs = redondear2(baseCalc * tRefBs);
    }
  } else if (esMetodoEur(met)) {
    eurVal = montoEurDoc > 0
      ? montoEurDoc
      : (montoOrigDoc > 0 ? montoOrigDoc : (montoCanalDoc > 0 ? montoCanalDoc : montoUsdDoc));
    const tEurRef = tEurHist || tEurActual || 0;
    if (montoBs <= 0 && eurVal > 0 && tEurRef > 0) {
      montoBs = redondear2(eurVal * tEurRef);
    }
  }

  let usdtAlCobro = 0;
  if (Number(mov?.usdtAlCobro || 0) > 0) {
    usdtAlCobro = redondear2(mov.usdtAlCobro);
  } else if (esMetodoDirectoUsdt(met)) {
    usdtAlCobro = redondear2(montoCanalDoc > 0 ? montoCanalDoc : montoUsdDoc);
  } else if (esMetodoBs(met) || esMetodoEur(met)) {
    if (montoBs > 0 && tUsdtHist > 0) {
      usdtAlCobro = redondear2(montoBs / tUsdtHist);
    } else if (esMetodoEur(met) && montoUsdDoc > 0 && tBcvHist > 0 && tUsdtHist > 0) {
      usdtAlCobro = redondear2((montoUsdDoc * tBcvHist) / tUsdtHist);
    } else {
      usdtAlCobro = redondear2(montoUsdDoc > 0 ? montoUsdDoc : montoCanalDoc);
    }
  } else {
    usdtAlCobro = redondear2(montoCanalDoc > 0 ? montoCanalDoc : montoUsdDoc);
  }

  let usdtCierre = usdtAlCobro;
  if (esMetodoBs(met) && montoBs > 0 && tUsdtActual > 0) {
    usdtCierre = redondear2(montoBs / tUsdtActual);
  } else if (esMetodoEur(met) && tUsdtActual > 0) {
    if (eurVal > 0 && tEurActual > 0) {
      usdtCierre = redondear2((eurVal * tEurActual) / tUsdtActual);
    } else if (montoBs > 0) {
      usdtCierre = redondear2(montoBs / tUsdtActual);
    }
  }

  return {
    usdtAlCobro,
    usdtCierre,
    montoBs: (esMetodoBs(met) || esMetodoEur(met)) ? redondear2(montoBs) : 0
  };
}

function calcularEquivalentesGasto(g, tasas) {
  const bcvHist = Number(g.tasaBcvUsada || tasas.bcvActiva || 0);
  const usdtHist = Number(g.tasaUsdtUsada || tasas.usdtActiva || 0);
  const eurHist = Number(g.tasaEurUsada || tasas.eurActiva || 0);
  const metodo = g.metodo || "Efectivo USD";

  let montoOriginal = Number(g.montoOriginal || 0);
  let montoBs = Number(g.montoBs || 0);
  let montoUsd = Number(g.montoUsd || 0);
  let montoUsdt = Number(g.montoUsdt || 0);

  if (esMetodoBs(metodo)) {
    if (montoBs <= 0 && montoOriginal > 0) montoBs = montoOriginal;
    if (montoBs <= 0 && montoUsd > 0 && bcvHist > 0) montoBs = redondear2(montoUsd * bcvHist);
    if (montoOriginal <= 0 && montoBs > 0) montoOriginal = montoBs;
    if (montoUsd <= 0 && bcvHist > 0 && montoBs > 0) montoUsd = redondear2(montoBs / bcvHist);
    if (montoUsdt <= 0) {
      montoUsdt = usdtHist > 0 && montoBs > 0 ? redondear2(montoBs / usdtHist) : montoUsd;
    }
  } else if (esMetodoEur(metodo)) {
    if (montoOriginal <= 0 && montoUsd > 0) montoOriginal = montoUsd;
    if (montoBs <= 0 && montoOriginal > 0 && eurHist > 0) montoBs = redondear2(montoOriginal * eurHist);
    if (montoUsd <= 0 && montoBs > 0 && bcvHist > 0) montoUsd = redondear2(montoBs / bcvHist);
    if (montoUsdt <= 0) montoUsdt = (montoBs > 0 && usdtHist > 0) ? redondear2(montoBs / usdtHist) : montoUsd;
  } else if (esMetodoDirectoUsdt(metodo)) {
    if (montoUsdt <= 0 && montoOriginal > 0) montoUsdt = montoOriginal;
    if (montoUsdt <= 0 && montoUsd > 0) montoUsdt = montoUsd;
    if (montoUsd <= 0) montoUsd = montoUsdt;
    montoBs = 0;
  } else {
    if (montoUsd <= 0 && montoOriginal > 0) montoUsd = montoOriginal;
    if (montoUsdt <= 0) montoUsdt = montoUsd;
    montoBs = 0;
  }

  return {
    montoOriginal: redondear2(montoOriginal),
    montoUsd: redondear2(montoUsd),
    montoUsdt: redondear2(montoUsdt),
    montoBs: redondear2(montoBs)
  };
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const colComprasUsdt = obtenerColComprasUsdt(refs);
  const esLegacyModa = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );
  const usaComprasUsdtP2p = state.empresa?.modulos?.comprasUsdtP2p !== undefined
    ? Boolean(state.empresa.modulos.comprasUsdtP2p)
    : esLegacyModa;

  root.innerHTML = `
    <div id="cierreCajaWrap" class="space-y-4 max-w-6xl mx-auto pb-8">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">${usaComprasUsdtP2p ? "Arqueo, Compras USDT y Cierre de Caja" : "Arqueo y Cierre de Caja"}</h1>
          <p class="text-xs text-slate-500">${usaComprasUsdtP2p ? "Valoración al cobro, descuento de vueltos, conversión real de bolívares a Binance USDT y saldo final exacto." : "Valoración al cobro, descuento de vueltos y saldo final exacto por método de pago."}</p>
        </div>
        <button id="btnRecargarCierre" type="button" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold cursor-pointer">
          ↻ Sincronizar
        </button>
      </div>

      <!-- KPIs Ejecutivos -->
      <div class="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div class="ve-card p-3.5 bg-white">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Ventas Netas</div>
          <div id="ccVentasUsd" class="font-mono-ve text-lg font-extrabold text-slate-950 mt-1">0 USDT</div>
          <div id="ccNotasCount" class="text-[11px] text-slate-500 font-bold mt-0.5">0 notas</div>
        </div>
        <div class="ve-card p-3.5 bg-white">
          <div class="text-[10px] font-extrabold uppercase text-sky-700">Abonos al Cobro</div>
          <div id="ccAbonosUsd" class="font-mono-ve text-lg font-extrabold text-sky-700 mt-1">+0 USDT</div>
          <div id="ccAbonosCount" class="text-[11px] text-slate-500 font-bold mt-0.5">0 abonos</div>
        </div>
        <div class="ve-card p-3.5 bg-white">
          <div class="text-[10px] font-extrabold uppercase text-rose-700">Salidas Caja Op.</div>
          <div id="ccGastosUsd" class="font-mono-ve text-lg font-extrabold text-rose-700 mt-1">-0 USDT</div>
          <div id="ccGastosCount" class="text-[11px] text-slate-500 font-bold mt-0.5">0 salidas</div>
        </div>
        <div class="ve-card p-3.5 border-emerald-300 bg-emerald-50/50 col-span-2 lg:col-span-1">
          <div class="text-[10px] font-extrabold uppercase text-emerald-900">Neto Real al Cierre</div>
          <div id="ccNetoUsdtDia" class="font-mono-ve text-lg font-extrabold text-emerald-700 mt-1">0 USDT</div>
          <div id="ccNetoAlCobroInfo" class="font-mono-ve text-[10px] text-slate-700 font-bold mt-0.5">Al cobro: 0 USDT</div>
          <div id="ccNetoBs" class="font-mono-ve text-[10px] text-slate-600 font-bold">Var. real: 0 USDT</div>
        </div>
        <div class="ve-card p-3.5 border-indigo-200 bg-indigo-50/40 col-span-2 lg:col-span-1">
          <div class="text-[10px] font-extrabold uppercase text-indigo-800">Cap. Externo (Info)</div>
          <div id="ccGastosExternosUsd" class="font-mono-ve text-lg font-extrabold text-indigo-900 mt-1">0 USDT</div>
          <div id="ccGastosExternosCount" class="text-[11px] text-indigo-800/80 font-bold mt-0.5">No resta de caja</div>
        </div>
      </div>

      <!-- MÓDULO DE TESORERÍA: COMPRAS REALES DE USDT / BINANCE P2P (solo si VE-7 está encendido) -->
      <div class="${usaComprasUsdtP2p ? "" : "hidden "}ve-card p-4 sm:p-5 bg-white border-emerald-200 space-y-4">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="space-y-0.5">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="w-6 h-6 rounded-lg bg-emerald-700 text-white text-xs flex items-center justify-center font-extrabold">💱</span>
              <h2 class="text-sm font-extrabold text-slate-950">Conversión de Bolívares a USDT (Binance P2P)</h2>
              <span id="badgeComprasCount" class="text-[10px] font-mono-ve font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900">0 compras</span>
            </div>
            <p class="text-[11px] text-slate-500">
              Registra tus compras reales de USDT antes de cerrar caja. Los bolívares gastados se descuentan automáticamente de la cuenta origen y los USDT asegurados se suman a Binance.
            </p>
          </div>
          <button type="button" id="btnToggleFormCompraUsdt" class="px-3.5 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer shrink-0">
            + Registrar Compra USDT
          </button>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          <div class="p-3 rounded-2xl bg-slate-50 border border-slate-200 space-y-0.5">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">1. Bs. Netos del Día</div>
            <div id="puenteBsInicial" class="font-mono-ve text-base font-extrabold text-slate-950">Bs. 0</div>
            <div id="puenteBsInicialSub" class="text-[10px] font-mono-ve font-bold text-slate-500">Antes de compras USDT</div>
          </div>

          <div class="p-3 rounded-2xl bg-emerald-50/70 border border-emerald-200 space-y-0.5">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-800">2. Comprado en Binance (Real)</div>
            <div id="puenteUsdtComprados" class="font-mono-ve text-base font-extrabold text-emerald-700">+0 USDT</div>
            <div id="puenteBsGastados" class="text-[10px] font-mono-ve font-bold text-emerald-900/80">−Bs. 0 • Tasa prom.: ---</div>
          </div>

          <div class="p-3 rounded-2xl bg-slate-950 text-white space-y-0.5">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-300">3. Bs. Reales Restantes en Cuenta</div>
            <div id="puenteBsRestantes" class="font-mono-ve text-base font-extrabold text-amber-300">Bs. 0</div>
            <div id="puenteBsRestantesEq" class="text-[10px] font-mono-ve font-bold text-slate-300">Equiv. cierre: 0 USDT</div>
          </div>
        </div>

        <form id="formCompraUsdt" class="hidden p-3.5 rounded-2xl bg-slate-50 border border-slate-300 space-y-3 text-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="font-extrabold text-slate-950">Nueva Compra de USDT</span>
            <button type="button" id="btnCerrarFormCompra" class="text-[11px] font-bold text-slate-500 hover:text-slate-800 cursor-pointer">✕ Cerrar</button>
          </div>

          <div class="space-y-1.5">
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block">Cuenta Origen (Bs.)</label>
            <div id="gridOrigenBsCompra" class="grid grid-cols-2 sm:grid-cols-4 gap-1.5"></div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
            <div>
              <div class="flex items-center justify-between gap-2 mb-1">
                <label class="text-[10px] font-extrabold uppercase text-slate-500">Bolívares Pagados (Bs.) *</label>
                <button type="button" id="btnUsarSaldoBsOrigen" class="text-[10px] font-extrabold text-sky-700 hover:underline cursor-pointer">Usar saldo</button>
              </div>
              <input id="inpCompraBs" type="text" inputmode="decimal" placeholder="Ej: 21.500" class="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs font-mono-ve font-extrabold text-right text-slate-950 outline-none focus:border-slate-950" />
            </div>
            <div>
              <label class="text-[10px] font-extrabold uppercase text-emerald-800 block mb-1">USDT Comprados *</label>
              <input id="inpCompraUsdt" type="text" inputmode="decimal" placeholder="Ej: 20" class="w-full bg-white border border-emerald-400 rounded-xl px-3 py-2 text-xs font-mono-ve font-extrabold text-right text-emerald-800 outline-none focus:border-emerald-700" />
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-center">
            <div class="sm:col-span-6">
              <input id="inpCompraRef" type="text" maxlength="70" placeholder="Nota o referencia (ej: Binance P2P / Pago Móvil #4821)" class="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs font-semibold outline-none focus:border-slate-950" />
            </div>
            <div class="sm:col-span-6 flex flex-wrap items-center justify-between gap-2">
              <input id="inpCompraCapture" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" class="hidden" />
              <button type="button" id="btnAdjuntarCapCompra" class="px-3 py-2 rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 text-[11px] font-extrabold cursor-pointer">
                📎 Adjuntar capture
              </button>
              <button type="button" id="btnQuitarCapCompra" class="hidden text-[11px] font-bold text-rose-600 hover:underline cursor-pointer">Quitar</button>
              <div id="pillTasaCalcCompra" class="ml-auto font-mono-ve text-[11px] font-extrabold px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-slate-700">
                Tasa real: ---
              </div>
            </div>
          </div>

          <div id="avisoExcesoBsCompra" class="hidden p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-[11px] font-bold text-amber-950"></div>

          <div class="flex justify-end gap-2 pt-1">
            <button id="btnGuardarCompraUsdt" type="submit" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">
              ✓ Guardar Compra USDT
            </button>
          </div>
        </form>

        <div id="listaComprasUsdtAbiertas" class="space-y-2"></div>
      </div>

      <!-- ARQUEO POR MÉTODO DE PAGO -->
      <div class="ve-card p-4 bg-white space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-600">Arqueo por Método de Pago (Toca para ver detalle y comprobantes)</h2>
          <span id="lblTasaCierreRef" class="text-[10px] font-mono-ve font-bold text-slate-400">Al cobro vs. Cierre USDT</span>
        </div>
        <div id="gridMetodosCierre" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5"></div>
        <div id="detalleMetodoCierre" class="hidden pt-3 border-t border-slate-200 space-y-2"></div>
      </div>

      <!-- BOTÓN DE CIERRE DE JORNADA -->
      <div class="ve-card p-4 flex flex-wrap items-center justify-between gap-3 bg-amber-50/40 border-amber-200">
        <div>
          <div class="text-xs font-extrabold text-amber-950">Cerrar Jornada Actual</div>
          <div class="text-[11px] text-amber-800">${usaComprasUsdtP2p ? "Congela las notas, abonos, gastos y compras USDT registradas, y firma el cierre con tu PIN personal." : "Congela las notas, abonos y gastos registrados, y firma el cierre con tu PIN personal."}</div>
        </div>
        <button id="btnEjecutarCierre" type="button" class="px-5 py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold uppercase tracking-wider cursor-pointer">
          🔒 Cerrar Caja Ahora
        </button>
      </div>
    </div>

    <div id="modalVisorCaptureCC" class="hidden fixed inset-0 z-[80] bg-slate-950/65 backdrop-blur-[1px] flex items-center justify-center p-3">
      <div class="bg-white w-full max-w-lg max-h-[90vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-3.5 border-b border-slate-200 flex items-center justify-between gap-2">
          <div id="titVisorCaptureCC" class="text-xs font-extrabold text-slate-900 truncate">Comprobante</div>
          <div class="flex items-center gap-2 shrink-0">
            <a id="btnDescargarCaptureCC" href="#" download="comprobante" class="px-2.5 py-1 rounded-lg bg-slate-950 text-white text-[10px] font-extrabold">⬇ Descargar</a>
            <button type="button" id="btnCerrarVisorCaptureCC" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer">✕</button>
          </div>
        </div>
        <div id="bodyVisorCaptureCC" class="p-3 overflow-y-auto flex-1 flex items-center justify-center bg-slate-100"></div>
      </div>
    </div>
  `;

  const wrapEl = root.querySelector("#cierreCajaWrap");
  let notasAbiertas = [];
  let notasConAbonosAbiertos = [];
  let gastosAbiertos = [];
  let comprasUsdtAbiertas = [];
  let metodoSeleccionadoDetalle = null;
  let origenBsSeleccionado = METODOS_ORIGEN_BS[0].id;
  let cargandoDatos = false;
  let cerrando = false;
  let guardandoCompra = false;
  let captureCompraDraft = null;
  const cacheCapturesCC = new Map();
  const eliminandoCompraIds = new Set();

  const modalVisorCC = root.querySelector("#modalVisorCaptureCC");
  root.querySelector("#btnCerrarVisorCaptureCC").addEventListener("click", () => {
    modalVisorCC.classList.add("hidden");
  });
  modalVisorCC.addEventListener("click", (e) => {
    if (e.target === modalVisorCC) modalVisorCC.classList.add("hidden");
  });

  async function abrirVisorCaptureCC(compId, titulo = "Comprobante") {
    const body = root.querySelector("#bodyVisorCaptureCC");
    const btnDesc = root.querySelector("#btnDescargarCaptureCC");
    root.querySelector("#titVisorCaptureCC").textContent = titulo;
    body.innerHTML = `<div class="py-8 text-xs font-bold text-slate-500">Cargando comprobante...</div>`;
    modalVisorCC.classList.remove("hidden");

    try {
      let data = cacheCapturesCC.get(compId);
      if (!data) {
        const snap = await getDoc(doc(refs.comprobantes(), compId));
        if (!snap.exists()) {
          body.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">Comprobante no encontrado.</div>`;
          return;
        }
        data = snap.data();
        cacheCapturesCC.set(compId, data);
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

  function calcularArqueo() {
    const tasas = getTasaActiva(state);
    const tUsdtActual = Number(tasas.usdtActiva || tasas.usdt || 0);
    const tEurActual = Number(tasas.eurActiva || tasas.eur || 0);

    const crearRegistroMetodo = () => ({
      cobradoAlCobroUsdt: 0,
      cobradoCierreUsdt: 0,
      cobradoBs: 0,
      vueltoAlCobroUsdt: 0,
      vueltoCierreUsdt: 0,
      vueltoBs: 0,
      gastoAlCobroUsdt: 0,
      gastoCierreUsdt: 0,
      gastoBs: 0,
      compraBsGastados: 0,
      compraUsdtRecibidos: 0,
      netoBsAntesCompras: 0,
      netoBs: 0,
      netoAlCobroUsdt: 0,
      netoCierreUsdt: 0,
      variacionUsdt: 0,
      count: 0
    });

    const porMetodo = new Map();
    const movimientosPorMetodo = new Map();
    for (const m of METODOS_PAGO) {
      porMetodo.set(m, crearRegistroMetodo());
      movimientosPorMetodo.set(m, []);
    }

    const asegurarMetodo = (m) => {
      if (!porMetodo.has(m)) {
        porMetodo.set(m, crearRegistroMetodo());
        movimientosPorMetodo.set(m, []);
      }
    };

    let totalVentasAlCobroUsdt = 0;
    let totalVentasCierreUsdt = 0;
    let totalVueltosAlCobroUsdt = 0;
    let totalVueltosCierreUsdt = 0;
    let totalAbonosAlCobroUsdt = 0;
    let totalAbonosCierreUsdt = 0;
    let cantidadAbonos = 0;

    for (const n of notasAbiertas) {
      if (n.anulada || n.cierreId) continue;

      for (const p of n.pagos || []) {
        if (p.usandoSaldoFavor || p.metodo === "Saldo a Favor") continue;
        const met = p.metodo || "Efectivo USD";
        asegurarMetodo(met);
        const val = valorarCobroEnUsdt(p, n, tasas);

        totalVentasAlCobroUsdt = redondear2(totalVentasAlCobroUsdt + val.usdtAlCobro);
        totalVentasCierreUsdt = redondear2(totalVentasCierreUsdt + val.usdtCierre);

        const rec = porMetodo.get(met);
        rec.cobradoAlCobroUsdt = redondear2(rec.cobradoAlCobroUsdt + val.usdtAlCobro);
        rec.cobradoCierreUsdt = redondear2(rec.cobradoCierreUsdt + val.usdtCierre);
        rec.cobradoBs = redondear2(rec.cobradoBs + val.montoBs);
        rec.count += 1;

        movimientosPorMetodo.get(met).push({
          tipo: "venta",
          folio: n.folio || n.id,
          cliente: n.cliente?.nombre || "Consumidor Final",
          usdtAlCobro: val.usdtAlCobro,
          usdtCierre: val.usdtCierre,
          montoBs: val.montoBs,
          referencia: p.referencia || "",
          comprobanteId: p.comprobanteId || "",
          fechaHoraTxt: formatearFechaHora(n.creadoTs, n.fechaIso)
        });
      }

      const vueltoVal = redondear2(Number(n.vueltoEntregadoUsd ?? n.vueltoEntregadoCanal ?? 0));
      if (vueltoVal > 0.009) {
        const metVuelto = n.metodoVuelto || "Efectivo USD";
        asegurarMetodo(metVuelto);

        const esNotaEnBs = n.monedaCanal === "BS" || n.tarifaVentaModo === "BS";
        const vueltoBsExplicito = Number(n.vueltoEntregadoBs || 0) > 0
          ? Number(n.vueltoEntregadoBs)
          : (esNotaEnBs ? vueltoVal : 0);

        const valVuelto = valorarCobroEnUsdt(
          {
            metodo: metVuelto,
            montoUsd: vueltoVal,
            montoCanal: Number(n.vueltoEntregadoCanal ?? vueltoVal),
            montoBs: vueltoBsExplicito,
            tasaUsdtAlCobro: Number(n.tasaUsdtUsada || 0)
          },
          n,
          tasas
        );

        totalVentasAlCobroUsdt = redondear2(totalVentasAlCobroUsdt - valVuelto.usdtAlCobro);
        totalVentasCierreUsdt = redondear2(totalVentasCierreUsdt - valVuelto.usdtCierre);
        totalVueltosAlCobroUsdt = redondear2(totalVueltosAlCobroUsdt + valVuelto.usdtAlCobro);
        totalVueltosCierreUsdt = redondear2(totalVueltosCierreUsdt + valVuelto.usdtCierre);

        const recV = porMetodo.get(metVuelto);
        recV.vueltoAlCobroUsdt = redondear2(recV.vueltoAlCobroUsdt + valVuelto.usdtAlCobro);
        recV.vueltoCierreUsdt = redondear2(recV.vueltoCierreUsdt + valVuelto.usdtCierre);
        recV.vueltoBs = redondear2(recV.vueltoBs + valVuelto.montoBs);
        recV.count += 1;

        movimientosPorMetodo.get(metVuelto).push({
          tipo: "vuelto",
          folio: n.folio || n.id,
          cliente: `Vuelto • ${n.cliente?.nombre || "Consumidor Final"}`,
          usdtAlCobro: valVuelto.usdtAlCobro,
          usdtCierre: valVuelto.usdtCierre,
          montoBs: valVuelto.montoBs,
          referencia: "",
          comprobanteId: "",
          fechaHoraTxt: formatearFechaHora(n.creadoTs, n.fechaIso)
        });
      }
    }

    for (const n of notasConAbonosAbiertos) {
      if (n.anulada || !Array.isArray(n.abonos)) continue;
      for (const ab of n.abonos) {
        if (!esAbonoCajaAbierto(ab)) continue;
        const met = ab.metodo || "Efectivo USD";
        asegurarMetodo(met);

        const baseEquiv = ab.montoUsdEquivalente !== undefined && Number(ab.montoUsdEquivalente) > 0
          ? Number(ab.montoUsdEquivalente)
          : Number(ab.montoUsd || 0);
        const totalAbUsd = redondear2(baseEquiv + Number(ab.sobrepagoUsd || 0));
        const contextoAbono = {
          tarifaVentaModo: "BCV",
          tasaBcvUsada: Number(ab.tasaBcvUsada || n.tasaBcvUsada || 0),
          tasaUsdtUsada: Number(ab.tasaUsdtAlCobro || ab.tasaUsdtUsada || n.tasaUsdtUsada || 0),
          tasaEurUsada: Number(ab.tasaEurUsada || n.tasaEurUsada || 0)
        };
        const valAb = valorarCobroEnUsdt({ ...ab, montoUsd: totalAbUsd }, contextoAbono, tasas);

        totalAbonosAlCobroUsdt = redondear2(totalAbonosAlCobroUsdt + valAb.usdtAlCobro);
        totalAbonosCierreUsdt = redondear2(totalAbonosCierreUsdt + valAb.usdtCierre);
        cantidadAbonos += 1;

        const rec = porMetodo.get(met);
        rec.cobradoAlCobroUsdt = redondear2(rec.cobradoAlCobroUsdt + valAb.usdtAlCobro);
        rec.cobradoCierreUsdt = redondear2(rec.cobradoCierreUsdt + valAb.usdtCierre);
        rec.cobradoBs = redondear2(rec.cobradoBs + valAb.montoBs);
        rec.count += 1;

        movimientosPorMetodo.get(met).push({
          tipo: "abono",
          folio: n.folio || n.id,
          cliente: n.cliente?.nombre || "Consumidor Final",
          usdtAlCobro: valAb.usdtAlCobro,
          usdtCierre: valAb.usdtCierre,
          montoBs: valAb.montoBs,
          referencia: ab.referencia || "",
          comprobanteId: ab.comprobanteId || "",
          fechaHoraTxt: ab.fechaHoraTxt || formatearFechaHora(ab.ts, ab.fechaIso)
        });
      }
    }

    let totalGastosCajaOpAlCobro = 0;
    let totalGastosCajaOpCierre = 0;
    let totalGastosExternos = 0;
    let cantidadGastosCajaOp = 0;
    let cantidadGastosExternos = 0;

    for (const g of gastosAbiertos) {
      if (g.cierreId) continue;
      const met = g.metodo || "Efectivo USD";
      asegurarMetodo(met);
      const eq = calcularEquivalentesGasto(g, tasas);
      const gAlCobro = redondear2(eq.montoUsdt || eq.montoUsd);
      let gCierre = gAlCobro;
      if (esMetodoBs(met) && eq.montoBs > 0 && tUsdtActual > 0) {
        gCierre = redondear2(eq.montoBs / tUsdtActual);
      } else if (esMetodoEur(met) && tUsdtActual > 0) {
        if (eq.montoOriginal > 0 && tEurActual > 0) {
          gCierre = redondear2((eq.montoOriginal * tEurActual) / tUsdtActual);
        } else if (eq.montoBs > 0) {
          gCierre = redondear2(eq.montoBs / tUsdtActual);
        }
      }

      if (esGastoCajaOperativa(g)) {
        totalGastosCajaOpAlCobro = redondear2(totalGastosCajaOpAlCobro + gAlCobro);
        totalGastosCajaOpCierre = redondear2(totalGastosCajaOpCierre + gCierre);
        cantidadGastosCajaOp += 1;

        const rec = porMetodo.get(met);
        rec.gastoAlCobroUsdt = redondear2(rec.gastoAlCobroUsdt + gAlCobro);
        rec.gastoCierreUsdt = redondear2(rec.gastoCierreUsdt + gCierre);
        rec.gastoBs = redondear2(rec.gastoBs + eq.montoBs);
        rec.count += 1;

        movimientosPorMetodo.get(met).push({
          tipo: "gasto",
          folio: g.categoriaNombre || "SALIDA",
          cliente: g.motivo || "Salida de caja",
          usdtAlCobro: gAlCobro,
          usdtCierre: gCierre,
          montoBs: eq.montoBs,
          referencia: "",
          comprobanteId: g.comprobanteId || "",
          fechaHoraTxt: g.fechaHoraTxt || formatearFechaHora(g.creadoTs, g.fechaIso)
        });
      } else {
        totalGastosExternos = redondear2(totalGastosExternos + gAlCobro);
        cantidadGastosExternos += 1;
      }
    }

    let totalComprasBsGastados = 0;
    let totalComprasUsdtRecibidos = 0;
    const comprasActivas = usaComprasUsdtP2p ? comprasUsdtAbiertas.filter((c) => !c.cierreId) : [];

    for (const c of comprasActivas) {
      const metOrigen = c.metodoOrigenBs || "Pago Móvil Bs.";
      const mBs = redondear2(Number(c.montoBs || 0));
      const mUsdt = redondear2(Number(c.usdtComprados || 0));
      if (mBs <= 0 || mUsdt <= 0) continue;

      asegurarMetodo(metOrigen);
      asegurarMetodo("Binance USDT");

      totalComprasBsGastados = redondear2(totalComprasBsGastados + mBs);
      totalComprasUsdtRecibidos = redondear2(totalComprasUsdtRecibidos + mUsdt);

      const recOrig = porMetodo.get(metOrigen);
      recOrig.compraBsGastados = redondear2(recOrig.compraBsGastados + mBs);
      recOrig.count += 1;

      const recBin = porMetodo.get("Binance USDT");
      recBin.compraUsdtRecibidos = redondear2(recBin.compraUsdtRecibidos + mUsdt);
      recBin.count += 1;

      const tasaRealCompra = mUsdt > 0 ? redondear2(mBs / mUsdt) : 0;

      movimientosPorMetodo.get(metOrigen).push({
        tipo: "compra_usdt_salida",
        folio: "P2P",
        cliente: `Compra ${formatearMilesComa(mUsdt)} USDT (@ ${formatearMilesComa(tasaRealCompra)} Bs)`,
        usdtAlCobro: mUsdt,
        usdtCierre: mUsdt,
        montoBs: mBs,
        referencia: c.referencia || "",
        comprobanteId: c.comprobanteId || "",
        fechaHoraTxt: c.fechaHoraTxt || formatearFechaHora(c.creadoTs, c.fechaIso)
      });

      movimientosPorMetodo.get("Binance USDT").push({
        tipo: "compra_usdt_entrada",
        folio: "P2P",
        cliente: `Desde ${metOrigen} (Bs. ${formatearMilesComa(mBs)} @ ${formatearMilesComa(tasaRealCompra)})`,
        usdtAlCobro: mUsdt,
        usdtCierre: mUsdt,
        montoBs: mBs,
        referencia: c.referencia || "",
        comprobanteId: c.comprobanteId || "",
        fechaHoraTxt: c.fechaHoraTxt || formatearFechaHora(c.creadoTs, c.fechaIso)
      });
    }

    const tasaPromedioRealComprasUsdt = totalComprasUsdtRecibidos > 0
      ? redondear2(totalComprasBsGastados / totalComprasUsdtRecibidos)
      : 0;
    const tasaFallbackBs = tUsdtActual > 0 ? tUsdtActual : tasaPromedioRealComprasUsdt;

    let totalBsAntesCompras = 0;
    let totalNetoBs = 0;
    let netoAlCobroUsdt = 0;
    let netoCierreUsdt = 0;
    let totalUsdtRemanenteBs = 0;

    for (const [met, rec] of porMetodo.entries()) {
      rec.netoAlCobroUsdt = redondear2(rec.cobradoAlCobroUsdt - rec.gastoAlCobroUsdt - rec.vueltoAlCobroUsdt);
      rec.netoBsAntesCompras = redondear2(rec.cobradoBs - rec.gastoBs - rec.vueltoBs);
      rec.netoBs = redondear2(rec.netoBsAntesCompras - rec.compraBsGastados);

      if (esMetodoBs(met)) {
        totalBsAntesCompras = redondear2(totalBsAntesCompras + rec.netoBsAntesCompras);
        totalNetoBs = redondear2(totalNetoBs + rec.netoBs);

        const usdtRemanente = tasaFallbackBs > 0
          ? redondear2(rec.netoBs / tasaFallbackBs)
          : (rec.compraBsGastados > 0
              ? 0
              : redondear2(rec.cobradoCierreUsdt - rec.gastoCierreUsdt - rec.vueltoCierreUsdt));
        rec.netoCierreUsdt = usdtRemanente;
        totalUsdtRemanenteBs = redondear2(totalUsdtRemanenteBs + usdtRemanente);

        rec.variacionUsdt = rec.compraBsGastados > 0
          ? 0
          : redondear2(rec.netoCierreUsdt - rec.netoAlCobroUsdt);
      } else if (met === "Binance USDT") {
        rec.netoCierreUsdt = redondear2((rec.cobradoCierreUsdt - rec.gastoCierreUsdt - rec.vueltoCierreUsdt) + rec.compraUsdtRecibidos);
        rec.variacionUsdt = 0;
      } else {
        rec.netoCierreUsdt = redondear2(rec.cobradoCierreUsdt - rec.gastoCierreUsdt - rec.vueltoCierreUsdt);
        rec.variacionUsdt = redondear2(rec.netoCierreUsdt - rec.netoAlCobroUsdt);
      }

      netoAlCobroUsdt = redondear2(netoAlCobroUsdt + rec.netoAlCobroUsdt);
      netoCierreUsdt = redondear2(netoCierreUsdt + rec.netoCierreUsdt);
    }

    const variacionTotalUsdt = redondear2(netoCierreUsdt - netoAlCobroUsdt);

    return {
      totalVentasUsd: totalVentasAlCobroUsdt,
      totalVentasCierreUsdt,
      totalVueltosAlCobroUsdt,
      totalVueltosCierreUsdt,
      totalAbonosUsd: totalAbonosAlCobroUsdt,
      totalAbonosCierreUsdt,
      cantidadAbonos,
      totalGastosUsd: totalGastosCajaOpAlCobro,
      totalGastosCierreUsdt: totalGastosCajaOpCierre,
      cantidadGastos: cantidadGastosCajaOp,
      totalGastosExternos,
      cantidadGastosExternos,
      comprasActivas,
      cantidadComprasUsdt: comprasActivas.length,
      totalComprasBsGastados,
      totalComprasUsdtRecibidos,
      tasaPromedioRealComprasUsdt,
      totalBsAntesCompras,
      totalNetoBs,
      totalUsdtRemanenteBs,
      netoAlCobroUsdt,
      netoCierreUsdt,
      variacionTotalUsdt,
      tUsdtActual,
      porMetodo,
      movimientosPorMetodo
    };
  }

  /* ===== FORMULARIO DE COMPRAS REALES DE USDT ===== */
  const formCompraEl = root.querySelector("#formCompraUsdt");
  const gridOrigenBsEl = root.querySelector("#gridOrigenBsCompra");
  const inpCompraBsEl = root.querySelector("#inpCompraBs");
  const inpCompraUsdtEl = root.querySelector("#inpCompraUsdt");
  const inpCompraRefEl = root.querySelector("#inpCompraRef");
  const inpCompraCapEl = root.querySelector("#inpCompraCapture");
  const btnAdjCapEl = root.querySelector("#btnAdjuntarCapCompra");
  const btnQuitCapEl = root.querySelector("#btnQuitarCapCompra");
  const pillTasaCalcEl = root.querySelector("#pillTasaCalcCompra");
  const avisoExcesoEl = root.querySelector("#avisoExcesoBsCompra");

  function renderBotonesOrigenBs(arq = null) {
    if (!usaComprasUsdtP2p) return;
    const dataArq = arq || calcularArqueo();
    gridOrigenBsEl.innerHTML = METODOS_ORIGEN_BS.map((m) => {
      const sel = origenBsSeleccionado === m.id;
      const dispBs = Number(dataArq.porMetodo.get(m.id)?.netoBs || 0);
      return `
        <button type="button" data-origbs="${escaparHtml(m.id)}" class="btn-pick-origbs p-2 rounded-xl border text-left cursor-pointer transition space-y-0.5 ${
          sel
            ? "bg-slate-950 text-white border-slate-950 shadow-xs"
            : "bg-white text-slate-800 border-slate-200 hover:border-slate-400"
        }">
          <div class="flex items-center gap-1 text-[11px] font-extrabold">
            <span>${m.icono}</span>
            <span class="truncate">${escaparHtml(m.label)}</span>
          </div>
          <div class="font-mono-ve text-[10px] font-bold ${sel ? "text-emerald-300" : (dispBs > 0 ? "text-emerald-700" : "text-slate-400")}">
            Bs. ${formatearMilesComa(dispBs)}
          </div>
        </button>
      `;
    }).join("");
  }

  gridOrigenBsEl?.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-pick-origbs");
    if (!btn) return;
    origenBsSeleccionado = btn.dataset.origbs || METODOS_ORIGEN_BS[0].id;
    renderBotonesOrigenBs();
    actualizarPreviewCompraUsdt();
  });

  root.querySelector("#btnUsarSaldoBsOrigen")?.addEventListener("click", () => {
    const arq = calcularArqueo();
    const dispBs = Math.max(0, Number(arq.porMetodo.get(origenBsSeleccionado)?.netoBs || 0));
    inpCompraBsEl.value = dispBs > 0 ? formatearMilesComa(dispBs) : "";
    actualizarPreviewCompraUsdt();
    inpCompraUsdtEl.focus();
  });

  function actualizarPreviewCompraUsdt(arq = null) {
    if (!usaComprasUsdtP2p) return;
    const mBs = parsearNumeroConComa(inpCompraBsEl.value);
    const mUsdt = parsearNumeroConComa(inpCompraUsdtEl.value);
    const tasas = getTasaActiva(state);
    const tRef = Number(tasas.usdtActiva || 0);

    if (mBs > 0 && mUsdt > 0) {
      const tasaReal = redondear2(mBs / mUsdt);
      let diffTxt = "";
      if (tRef > 0) {
        const diff = redondear2(tasaReal - tRef);
        diffTxt = ` (${diff > 0 ? "+" : ""}${formatearMilesComa(diff)} vs ref.)`;
      }
      pillTasaCalcEl.textContent = `Tasa real: ${formatearMilesComa(tasaReal)} Bs/USDT${diffTxt}`;
      pillTasaCalcEl.className = "ml-auto font-mono-ve text-[11px] font-extrabold px-2.5 py-1 rounded-lg bg-emerald-50 border border-emerald-300 text-emerald-900";
    } else {
      pillTasaCalcEl.textContent = "Tasa real: ---";
      pillTasaCalcEl.className = "ml-auto font-mono-ve text-[11px] font-extrabold px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-slate-600";
    }

    const dataArq = arq || calcularArqueo();
    const recOrig = dataArq.porMetodo.get(origenBsSeleccionado);
    const dispBs = Number(recOrig?.netoBs || 0);
    if (mBs > 0 && mBs > dispBs + 0.01) {
      avisoExcesoEl.textContent =
        `⚠️ El monto ingresado (Bs. ${formatearMilesComa(mBs)}) supera los Bs. disponibles hoy en ${origenBsSeleccionado} (Bs. ${formatearMilesComa(dispBs)}). Si usaste bolívares de días anteriores puedes guardarlo igual; se reflejará el ajuste en el saldo del día.`;
      avisoExcesoEl.classList.remove("hidden");
    } else {
      avisoExcesoEl.classList.add("hidden");
    }
  }

  function resetFormCompraUsdt() {
    inpCompraBsEl.value = "";
    inpCompraUsdtEl.value = "";
    inpCompraRefEl.value = "";
    inpCompraCapEl.value = "";
    captureCompraDraft = null;
    btnAdjCapEl.textContent = "📎 Adjuntar capture";
    btnAdjCapEl.className = "px-3 py-2 rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 text-[11px] font-extrabold cursor-pointer";
    btnQuitCapEl.classList.add("hidden");
    avisoExcesoEl.classList.add("hidden");
    actualizarPreviewCompraUsdt();
  }

  root.querySelector("#btnToggleFormCompraUsdt")?.addEventListener("click", () => {
    if (!usaComprasUsdtP2p) return;
    const abrir = formCompraEl.classList.contains("hidden");
    formCompraEl.classList.toggle("hidden", !abrir);
    if (abrir) {
      const arq = calcularArqueo();
      let mejorMet = METODOS_ORIGEN_BS[0].id;
      let mejorSaldo = -Infinity;
      for (const m of METODOS_ORIGEN_BS) {
        const s = Number(arq.porMetodo.get(m.id)?.netoBs || 0);
        if (s > mejorSaldo) {
          mejorSaldo = s;
          mejorMet = m.id;
        }
      }
      origenBsSeleccionado = mejorMet;
      renderBotonesOrigenBs(arq);
      actualizarPreviewCompraUsdt(arq);
      inpCompraBsEl.focus();
    }
  });

  root.querySelector("#btnCerrarFormCompra")?.addEventListener("click", () => {
    formCompraEl.classList.add("hidden");
  });

  [inpCompraBsEl, inpCompraUsdtEl].forEach((inp) => {
    inp?.addEventListener("focus", () => fijarCursorAlFinal(inp));
    inp?.addEventListener("click", () => fijarCursorAlFinal(inp));
    inp?.addEventListener("input", () => {
      formatearTextoEnInputConComa(inp);
      actualizarPreviewCompraUsdt();
    });
  });

  btnAdjCapEl?.addEventListener("click", () => inpCompraCapEl.click());
  btnQuitCapEl?.addEventListener("click", () => {
    captureCompraDraft = null;
    inpCompraCapEl.value = "";
    btnAdjCapEl.textContent = "📎 Adjuntar capture";
    btnAdjCapEl.className = "px-3 py-2 rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 text-[11px] font-extrabold cursor-pointer";
    btnQuitCapEl.classList.add("hidden");
  });

  inpCompraCapEl?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      captureCompraDraft = await procesarArchivoComprobante(file);
      btnAdjCapEl.textContent = `✓ ${captureCompraDraft.nombreArchivo.slice(0, 22)}`;
      btnAdjCapEl.className = "px-3 py-2 rounded-xl bg-emerald-100 border border-emerald-300 text-emerald-900 text-[11px] font-extrabold cursor-pointer";
      btnQuitCapEl.classList.remove("hidden");
    } catch (err) {
      alert(err.message);
    }
  });

  formCompraEl?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!usaComprasUsdtP2p || guardandoCompra) return;

    const metodoOrigenBs = origenBsSeleccionado || "Pago Móvil Bs.";
    const montoBs = redondear2(parsearNumeroConComa(inpCompraBsEl.value));
    const usdtComprados = redondear2(parsearNumeroConComa(inpCompraUsdtEl.value));
    const referencia = inpCompraRefEl.value.trim();

    if (montoBs <= 0) return alert("Ingresa los bolívares pagados (mayor a 0).");
    if (usdtComprados <= 0) return alert("Ingresa la cantidad de USDT comprados (mayor a 0).");

    const tasaReal = redondear2(montoBs / usdtComprados);
    const auth = await solicitarAutorizacionPin(state, {
      modulo: "cierre-caja",
      accion: `Registrar compra de ${formatearMilesComa(usdtComprados)} USDT`,
      detalle: `${metodoOrigenBs}: Bs. ${formatearMilesComa(montoBs)} (tasa real ${formatearMilesComa(tasaReal)} Bs/USDT)`,
      permitirLote: true
    });
    if (!auth.autorizado) return;

    guardandoCompra = true;
    const btn = root.querySelector("#btnGuardarCompraUsdt");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      const now = Date.now();
      const fechaIso = obtenerFechaLocalIso(now);
      const fechaHoraTxt = formatearFechaHora(now, fechaIso);
      const compraId = `P2P-${fechaIso}-${now}`;
      const tasas = getTasaActiva(state);

      let comprobanteId = "";
      let captureNombre = "";
      if (captureCompraDraft?.dataUrl) {
        comprobanteId = `COMP-${compraId}`;
        captureNombre = captureCompraDraft.nombreArchivo || "capture_p2p.jpg";
        await setDoc(doc(refs.comprobantes(), comprobanteId), {
          id: comprobanteId,
          origenTipo: "compra_usdt",
          compraId,
          metodo: metodoOrigenBs,
          montoUsd: usdtComprados,
          montoBs,
          referencia,
          tipoArchivo: captureCompraDraft.tipo,
          nombreArchivo: captureNombre,
          kb: captureCompraDraft.kb,
          dataUrl: captureCompraDraft.dataUrl,
          creadoTs: now,
          fechaIso,
          usuario: auth.firmante?.nombre || state.sesion?.usuario || "Administrador",
          creadoEn: serverTimestamp()
        });
        cacheCapturesCC.set(comprobanteId, {
          tipoArchivo: captureCompraDraft.tipo,
          nombreArchivo: captureNombre,
          dataUrl: captureCompraDraft.dataUrl
        });
      }

      const compraDoc = {
        id: compraId,
        fechaIso,
        fechaHoraTxt,
        creadoTs: now,
        cierreId: null,
        metodoOrigenBs,
        montoBs,
        usdtComprados,
        tasaReal,
        tasaUsdtRefMomento: Number(tasas.usdtActiva || 0),
        referencia,
        tieneCapture: Boolean(comprobanteId),
        comprobanteId,
        captureNombre,
        firmanteId: auth.firmante?.id || "sesion",
        firmanteNombre: auth.firmante?.nombre || state.sesion?.usuario || "Administrador",
        firmanteColor: auth.firmante?.color || "slate",
        usuario: state.sesion?.usuario || "Administrador",
        creadoEn: serverTimestamp()
      };

      await setDoc(doc(colComprasUsdt, compraId), compraDoc);

      await registrarEventoAuditoria(state, {
        modulo: "cierre-caja",
        categoria: "caja",
        accion: "Compra USDT (Binance P2P) registrada",
        resumen: `Compró ${formatearMilesComa(usdtComprados)} USDT pagando Bs. ${formatearMilesComa(montoBs)} desde ${metodoOrigenBs} (tasa real: ${formatearMilesComa(tasaReal)} Bs/USDT).`,
        entidadId: compraId,
        entidadCodigo: "P2P",
        entidadNombre: `${formatearMilesComa(usdtComprados)} USDT`,
        cambios: [
          { campo: metodoOrigenBs, antes: "En bolívares", despues: `−Bs. ${formatearMilesComa(montoBs)}` },
          { campo: "Binance USDT", antes: "Pendiente", despues: `+${formatearMilesComa(usdtComprados)} USDT (@ ${formatearMilesComa(tasaReal)})` }
        ],
        firmante: auth.firmante
      });

      resetFormCompraUsdt();
      formCompraEl.classList.add("hidden");
    } catch (err) {
      alert("Error guardando compra USDT: " + err.message);
    } finally {
      guardandoCompra = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "✓ Guardar Compra USDT";
      }
    }
  });

  function renderListaComprasUsdt(arq) {
    if (!usaComprasUsdtP2p) return;
    const cont = root.querySelector("#listaComprasUsdtAbiertas");
    const lista = arq.comprasActivas || [];
    root.querySelector("#badgeComprasCount").textContent = `${lista.length} compra(s)`;

    if (!lista.length) {
      cont.innerHTML = `<div class="text-[11px] text-slate-400 font-semibold text-center py-2">Sin compras de USDT registradas en esta jornada. Si compraste en Binance P2P, regístralas arriba antes de cerrar caja.</div>`;
      return;
    }

    cont.innerHTML = lista.map((c) => {
      const est = obtenerEstiloColorFirmante(c.firmanteColor || "slate");
      const tasaR = Number(c.tasaReal || (c.usdtComprados > 0 ? c.montoBs / c.usdtComprados : 0));
      return `
        <div class="p-2.5 rounded-xl bg-emerald-50/50 border border-emerald-200 flex flex-wrap items-center justify-between gap-2 text-xs" data-cid="${escaparHtml(c.id)}">
          <div class="min-w-0 flex-1 space-y-0.5">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve font-extrabold text-emerald-800">+${formatearMilesComa(c.usdtComprados)} USDT</span>
              <span class="text-[10px] font-mono-ve font-extrabold px-2 py-0.5 rounded-full bg-white border border-emerald-300 text-emerald-950">
                ${formatearMilesComa(tasaR)} Bs/USDT
              </span>
              <span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                ${escaparHtml(c.metodoOrigenBs || "Pago Móvil Bs.")}
              </span>
              ${c.firmanteNombre ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full border ${est.badge}">${escaparHtml(c.firmanteNombre)}</span>` : ""}
            </div>
            <div class="text-[11px] font-mono-ve text-slate-600">
              Pagado: <strong class="text-slate-900">Bs. ${formatearMilesComa(c.montoBs)}</strong>
              ${c.referencia ? ` • ${escaparHtml(c.referencia)}` : ""}
              • <span class="text-slate-400">${escaparHtml(c.fechaHoraTxt || c.fechaIso || "")}</span>
            </div>
          </div>

          <div class="flex items-center gap-1.5 shrink-0">
            ${c.comprobanteId ? `
              <button type="button" data-compid="${encodeURIComponent(c.comprobanteId)}" data-title="${encodeURIComponent(`Compra ${formatearMilesComa(c.usdtComprados)} USDT`)}" class="btn-ver-cap-compra px-2.5 py-1 rounded-lg bg-white border border-emerald-300 text-emerald-900 text-[10px] font-extrabold cursor-pointer">
                👁 Capture
              </button>
            ` : ""}
            <button type="button" class="btn-del-compra px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[10px] font-extrabold cursor-pointer" title="Eliminar compra">
              ✕
            </button>
          </div>
        </div>
      `;
    }).join("");
  }

  root.querySelector("#listaComprasUsdtAbiertas")?.addEventListener("click", async (e) => {
    const btnVer = e.target.closest(".btn-ver-cap-compra");
    if (btnVer) {
      abrirVisorCaptureCC(
        decodeURIComponent(btnVer.dataset.compid || ""),
        decodeURIComponent(btnVer.dataset.title || "Comprobante P2P")
      );
      return;
    }

    const btnDel = e.target.closest(".btn-del-compra");
    if (!btnDel) return;
    const card = e.target.closest("[data-cid]");
    const cid = card?.dataset.cid;
    if (!cid || eliminandoCompraIds.has(cid)) return;
    const compra = comprasUsdtAbiertas.find((x) => x.id === cid);
    if (!compra) return;

    if (!confirm(`¿Eliminar la compra de ${formatearMilesComa(compra.usdtComprados)} USDT (Bs. ${formatearMilesComa(compra.montoBs)})?`)) return;

    const auth = await solicitarAutorizacionPin(state, {
      modulo: "cierre-caja",
      accion: `Eliminar compra de ${formatearMilesComa(compra.usdtComprados)} USDT`,
      detalle: `Se restaurarán Bs. ${formatearMilesComa(compra.montoBs)} en ${compra.metodoOrigenBs}.`,
      permitirLote: true
    });
    if (!auth.autorizado) return;

    eliminandoCompraIds.add(cid);
    btnDel.disabled = true;
    btnDel.textContent = "...";
    try {
      await deleteDoc(doc(colComprasUsdt, cid));
      if (compra.comprobanteId) {
        deleteDoc(doc(refs.comprobantes(), compra.comprobanteId)).catch(() => {});
        cacheCapturesCC.delete(compra.comprobanteId);
      }
      await registrarEventoAuditoria(state, {
        modulo: "cierre-caja",
        categoria: "caja",
        accion: "Compra USDT eliminada",
        resumen: `Se eliminó la compra de ${formatearMilesComa(compra.usdtComprados)} USDT (Bs. ${formatearMilesComa(compra.montoBs)} en ${compra.metodoOrigenBs}).`,
        entidadId: cid,
        firmante: auth.firmante
      });
    } catch (err) {
      alert("No se pudo eliminar la compra: " + err.message);
      if (root.isConnected) {
        btnDel.disabled = false;
        btnDel.textContent = "✕";
      }
    } finally {
      eliminandoCompraIds.delete(cid);
    }
  });

  function renderDetalleMetodo(arqueo) {
    const detEl = root.querySelector("#detalleMetodoCierre");
    if (!metodoSeleccionadoDetalle || !arqueo.porMetodo.has(metodoSeleccionadoDetalle)) {
      detEl.classList.add("hidden");
      detEl.innerHTML = "";
      return;
    }

    const met = metodoSeleccionadoDetalle;
    const rec = arqueo.porMetodo.get(met);
    const movs = arqueo.movimientosPorMetodo.get(met) || [];

    const vueltoTxt = rec.vueltoAlCobroUsdt > 0.009
      ? ` • Vueltos: <strong class="text-rose-700">−${esMetodoBs(met) ? `Bs. ${formatearMilesComa(rec.vueltoBs)}` : `${formatearMilesComa(rec.vueltoAlCobroUsdt)} USDT`}</strong>`
      : "";

    detEl.classList.remove("hidden");
    detEl.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div class="text-xs font-extrabold text-slate-950">Detalle de ${escaparHtml(met)}</div>
          <div class="text-[11px] font-mono-ve text-slate-600">
            ${esMetodoBs(met)
              ? `Bs. netos: <strong>Bs. ${formatearMilesComa(rec.netoBsAntesCompras)}</strong>${vueltoTxt}${rec.compraBsGastados > 0 ? ` • Convertidos a USDT: <strong class="text-emerald-700">−Bs. ${formatearMilesComa(rec.compraBsGastados)}</strong>` : ""} • Quedan en cuenta: <strong class="text-slate-950">Bs. ${formatearMilesComa(rec.netoBs)}</strong> (${formatearMilesComa(rec.netoCierreUsdt)} USDT)`
              : (met === "Binance USDT"
                  ? `Directo: <strong>${formatearMilesComa(rec.netoAlCobroUsdt)} USDT</strong>${vueltoTxt}${rec.compraUsdtRecibidos > 0 ? ` • Comprados hoy: <strong class="text-emerald-700">+${formatearMilesComa(rec.compraUsdtRecibidos)} USDT</strong>` : ""} • Total en Binance: <strong class="text-emerald-700">${formatearMilesComa(rec.netoCierreUsdt)} USDT</strong>`
                  : `Al cobro: <strong class="text-slate-950">${formatearMilesComa(rec.netoAlCobroUsdt)} USDT</strong>${vueltoTxt} • Al cierre: <strong class="text-emerald-700">${formatearMilesComa(rec.netoCierreUsdt)} USDT</strong>`)}
          </div>
        </div>
        <button type="button" id="btnCerrarDetalleMetodo" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer">✕ Cerrar</button>
      </div>
      <div class="space-y-1.5 max-h-60 overflow-y-auto">
        ${movs.length ? movs.map((m) => {
          const esGasto = m.tipo === "gasto";
          const esVuelto = m.tipo === "vuelto";
          const esAbono = m.tipo === "abono";
          const esCompraSal = m.tipo === "compra_usdt_salida";
          const esCompraEnt = m.tipo === "compra_usdt_entrada";

          const badge = esGasto
            ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-rose-100 text-rose-800">SALIDA</span>`
            : (esVuelto
                ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-orange-100 text-orange-900">VUELTO</span>`
                : (esCompraSal
                    ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-900">COMPRA USDT</span>`
                    : (esCompraEnt
                        ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-emerald-700 text-white">P2P +USDT</span>`
                        : (esAbono
                            ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-900">ABONO</span>`
                            : `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800">VENTA</span>`))));

          const esNegativo = esGasto || esVuelto || esCompraSal;
          const signo = esNegativo ? "-" : "+";
          const colorMonto = esNegativo ? "text-rose-700" : "text-emerald-700";

          return `
            <div class="p-2 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-2 text-[11px]">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  ${badge}
                  <span class="font-mono-ve font-extrabold text-slate-900">${(esGasto || esCompraSal || esCompraEnt) ? escaparHtml(m.folio) : `#${escaparHtml(m.folio)}`}</span>
                  <span class="font-bold text-slate-800 truncate">${escaparHtml(m.cliente)}</span>
                  ${m.referencia ? `<span class="font-mono-ve text-[10px] text-slate-500">Ref: ${escaparHtml(m.referencia)}</span>` : ""}
                  ${m.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(m.comprobanteId)}" data-title="${encodeURIComponent(`${met} • ${m.cliente}`)}" class="btn-ver-cap-cc px-2 py-0.5 rounded-lg bg-white border border-emerald-300 text-emerald-900 text-[10px] font-extrabold cursor-pointer">👁 Ver</button>` : ""}
                </div>
                <div class="text-[10px] font-mono-ve text-slate-400">${escaparHtml(m.fechaHoraTxt)}</div>
              </div>
              <div class="text-right font-mono-ve shrink-0">
                ${esCompraSal
                  ? `<div class="font-extrabold text-amber-900">−Bs. ${formatearMilesComa(m.montoBs)}</div><div class="text-[10px] font-bold text-emerald-700">➔ +${formatearMilesComa(m.usdtAlCobro)} USDT</div>`
                  : `<div class="font-extrabold ${colorMonto}">${signo}${formatearMilesComa(m.usdtAlCobro)} USDT</div>${m.montoBs > 0 && (esMetodoBs(met) || esMetodoEur(met)) ? `<div class="text-[10px] font-bold text-slate-500">${esVuelto || esGasto ? "−" : ""}Bs. ${formatearMilesComa(m.montoBs)}</div>` : ""}`}
              </div>
            </div>
          `;
        }).join("") : `<div class="text-xs text-slate-400 py-4 text-center">Sin movimientos en este método.</div>`}
      </div>
    `;

    detEl.querySelector("#btnCerrarDetalleMetodo")?.addEventListener("click", () => {
      metodoSeleccionadoDetalle = null;
      render();
    });

    detEl.querySelectorAll(".btn-ver-cap-cc").forEach((b) => {
      b.addEventListener("click", () => {
        abrirVisorCaptureCC(
          decodeURIComponent(b.dataset.compid || ""),
          decodeURIComponent(b.dataset.title || "Comprobante")
        );
      });
    });
  }

  function render() {
    if (!wrapEl.isConnected) return;
    const arq = calcularArqueo();
    const notasActivasCount = notasAbiertas.filter((n) => !n.anulada && !n.cierreId).length;

    root.querySelector("#ccVentasUsd").textContent = `${formatearMilesComa(arq.totalVentasUsd)} USDT`;
    root.querySelector("#ccNotasCount").textContent = arq.totalVueltosAlCobroUsdt > 0.009
      ? `${notasActivasCount} nota(s) • Vueltos: −${formatearMilesComa(arq.totalVueltosAlCobroUsdt)}`
      : `${notasActivasCount} nota(s)`;
    root.querySelector("#ccAbonosUsd").textContent = `+${formatearMilesComa(arq.totalAbonosUsd)} USDT`;
    root.querySelector("#ccAbonosCount").textContent = `${arq.cantidadAbonos} abono(s)`;
    root.querySelector("#ccGastosUsd").textContent = `-${formatearMilesComa(arq.totalGastosUsd)} USDT`;
    root.querySelector("#ccGastosCount").textContent = `${arq.cantidadGastos} salida(s)`;

    root.querySelector("#ccNetoUsdtDia").textContent = `${arq.netoCierreUsdt < 0 ? "-" : ""}${formatearMilesComa(Math.abs(arq.netoCierreUsdt))} USDT`;
    root.querySelector("#ccNetoAlCobroInfo").textContent = `Al cobro: ${arq.netoAlCobroUsdt < 0 ? "-" : ""}${formatearMilesComa(Math.abs(arq.netoAlCobroUsdt))} USDT`;
    const varSigno = arq.variacionTotalUsdt > 0 ? "+" : "";
    root.querySelector("#ccNetoBs").textContent = `Var. real: ${varSigno}${formatearMilesComa(arq.variacionTotalUsdt)} USDT`;
    root.querySelector("#ccNetoBs").className = `font-mono-ve text-[10px] font-extrabold ${arq.variacionTotalUsdt < -0.01 ? "text-rose-700" : "text-emerald-800"}`;

    root.querySelector("#ccGastosExternosUsd").textContent = `${formatearMilesComa(arq.totalGastosExternos)} USDT`;
    root.querySelector("#ccGastosExternosCount").textContent = `${arq.cantidadGastosExternos} mov. externo(s)`;

    if (usaComprasUsdtP2p) {
      root.querySelector("#puenteBsInicial").textContent = `Bs. ${formatearMilesComa(arq.totalBsAntesCompras)}`;
      root.querySelector("#puenteBsInicialSub").textContent = arq.tUsdtActual > 0
        ? `Ref. cierre (${arq.tUsdtActual.toFixed(2)}): ${formatearMilesComa(arq.totalBsAntesCompras / arq.tUsdtActual)} USDT`
        : "Antes de compras USDT";

      root.querySelector("#puenteUsdtComprados").textContent = `+${formatearMilesComa(arq.totalComprasUsdtRecibidos)} USDT`;
      root.querySelector("#puenteBsGastados").textContent = arq.cantidadComprasUsdt > 0
        ? `−Bs. ${formatearMilesComa(arq.totalComprasBsGastados)} • Prom. real: ${formatearMilesComa(arq.tasaPromedioRealComprasUsdt)} Bs`
        : "−Bs. 0 • Sin compras aún";

      root.querySelector("#puenteBsRestantes").textContent = `Bs. ${formatearMilesComa(arq.totalNetoBs)}`;
      root.querySelector("#puenteBsRestantesEq").textContent = arq.totalNetoBs < -0.01
        ? `Usó Bs. ${formatearMilesComa(Math.abs(arq.totalNetoBs))} de fondo previo`
        : `Equiv. cierre: ${formatearMilesComa(arq.totalUsdtRemanenteBs)} USDT`;

      renderListaComprasUsdt(arq);
      if (!formCompraEl.classList.contains("hidden")) {
        renderBotonesOrigenBs(arq);
        actualizarPreviewCompraUsdt(arq);
      }
    }

    root.querySelector("#lblTasaCierreRef").textContent = arq.tUsdtActual > 0
      ? `Tasa USDT cierre: ${arq.tUsdtActual.toFixed(2)} Bs`
      : "Al cobro vs. Cierre USDT";

    const grid = root.querySelector("#gridMetodosCierre");
    grid.innerHTML = Array.from(arq.porMetodo.entries()).map(([met, rec]) => {
      const sel = metodoSeleccionadoDetalle === met;
      const esBs = esMetodoBs(met);
      const esBin = met === "Binance USDT";

      let lineaPrincipal = `${rec.netoCierreUsdt < 0 ? "-" : ""}${formatearMilesComa(Math.abs(rec.netoCierreUsdt))} USDT`;
      let lineaSecundaria = `Al cobro: ${formatearMilesComa(rec.netoAlCobroUsdt)} USDT`;
      let lineaTercera = "";

      if (esBs) {
        lineaPrincipal = `Bs. ${formatearMilesComa(rec.netoBs)}`;
        lineaSecundaria = `Quedan: ${formatearMilesComa(rec.netoCierreUsdt)} USDT`;
        if (rec.compraBsGastados > 0) {
          lineaTercera = `Convertidos: −Bs. ${formatearMilesComa(rec.compraBsGastados)}`;
        } else if (rec.vueltoBs > 0) {
          lineaTercera = `Vueltos: −Bs. ${formatearMilesComa(rec.vueltoBs)}`;
        } else if (rec.netoAlCobroUsdt > 0) {
          lineaTercera = `Al cobro: ${formatearMilesComa(rec.netoAlCobroUsdt)} USDT`;
        }
      } else if (esBin) {
        lineaPrincipal = `${formatearMilesComa(rec.netoCierreUsdt)} USDT`;
        lineaSecundaria = rec.compraUsdtRecibidos > 0
          ? `Directo: ${formatearMilesComa(rec.netoAlCobroUsdt)} • P2P: +${formatearMilesComa(rec.compraUsdtRecibidos)}`
          : `Entradas: ${formatearMilesComa(rec.cobradoAlCobroUsdt)} • Sal: -${formatearMilesComa(rec.gastoAlCobroUsdt + rec.vueltoAlCobroUsdt)}`;
      } else if (esMetodoEur(met) && rec.netoBs > 0) {
        lineaTercera = `Ref. Bs. ${formatearMilesComa(rec.netoBs)}`;
      } else if (rec.vueltoAlCobroUsdt > 0) {
        lineaTercera = `Vueltos dados: −${formatearMilesComa(rec.vueltoAlCobroUsdt)} USDT`;
      }

      return `
        <button type="button" data-metcc="${escaparHtml(met)}" class="btn-card-met-cc text-left p-3 rounded-xl border ${sel ? "bg-slate-950 text-white border-slate-950" : "bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-900"} space-y-1 cursor-pointer transition">
          <div class="flex items-center justify-between gap-1">
            <span class="text-xs font-extrabold truncate">${escaparHtml(met)}</span>
            <span class="text-[10px] font-mono-ve opacity-75">${rec.count} mov.</span>
          </div>
          <div class="font-mono-ve text-sm font-extrabold ${sel ? "text-emerald-300" : (rec.netoCierreUsdt < 0 ? "text-rose-700" : "text-slate-950")}">
            ${lineaPrincipal}
          </div>
          <div class="font-mono-ve text-[10px] font-bold ${sel ? "text-slate-300" : "text-emerald-800"}">
            ${lineaSecundaria}
          </div>
          ${lineaTercera ? `<div class="font-mono-ve text-[10px] ${sel ? "text-amber-300" : "text-slate-500"}">${lineaTercera}</div>` : ""}
        </button>
      `;
    }).join("");

    grid.querySelectorAll(".btn-card-met-cc").forEach((btn) => {
      btn.addEventListener("click", () => {
        const met = btn.dataset.metcc;
        metodoSeleccionadoDetalle = metodoSeleccionadoDetalle === met ? null : met;
        render();
      });
    });

    renderDetalleMetodo(arq);
  }

  root.querySelector("#btnEjecutarCierre").addEventListener("click", async () => {
    if (cerrando) return;
    const arq = calcularArqueo();
    const notasACerrar = notasAbiertas.filter((n) => !n.anulada && !n.cierreId);
    const gastosACerrar = gastosAbiertos.filter((g) => !g.cierreId);
    const comprasACerrar = usaComprasUsdtP2p ? (arq.comprasActivas || []) : [];
    const notasConAbonosACerrar = notasConAbonosAbiertos.filter(
      (n) => !n.anulada && Array.isArray(n.abonos) && n.abonos.some(esAbonoCajaAbierto)
    );

    if (!notasACerrar.length && !gastosACerrar.length && !notasConAbonosACerrar.length && !comprasACerrar.length) {
      return alert("No hay ventas, abonos ni gastos abiertos para cerrar.");
    }

    if (Math.abs(arq.totalNetoBs) > 0.01 && arq.tUsdtActual <= 0) {
      return alert("Hay bolívares pendientes por valorar al cierre pero la tasa USDT está en 0. Presiona \"↻ Tasas\" arriba antes de cerrar caja.");
    }

    const resumenComprasTxt = comprasACerrar.length
      ? `• Compras USDT (${comprasACerrar.length}): +${formatearMilesComa(arq.totalComprasUsdtRecibidos)} USDT (pagó Bs. ${formatearMilesComa(arq.totalComprasBsGastados)} @ ${formatearMilesComa(arq.tasaPromedioRealComprasUsdt)} Bs)\n`
      : "";
    const resumenVueltosTxt = arq.totalVueltosAlCobroUsdt > 0.009
      ? `• Vueltos descontados: −${formatearMilesComa(arq.totalVueltosAlCobroUsdt)} USDT\n`
      : "";

    if (!confirm(
      `¿Confirmar el Cierre de Caja?\n\n` +
      `• Al cobro (neto): ${formatearMilesComa(arq.netoAlCobroUsdt)} USDT\n` +
      resumenVueltosTxt +
      resumenComprasTxt +
      `• Neto real al cierre: ${formatearMilesComa(arq.netoCierreUsdt)} USDT\n` +
      `• Variación real del día: ${arq.variacionTotalUsdt > 0 ? "+" : ""}${formatearMilesComa(arq.variacionTotalUsdt)} USDT\n` +
      `• Bs. reales restantes en cuenta: Bs. ${formatearMilesComa(arq.totalNetoBs)}`
    )) return;

    const auth = await solicitarAutorizacionPin(state, {
      modulo: "cierre-caja",
      accion: "Aprobar Cierre de Caja",
      detalle: `Neto real: ${formatearMilesComa(arq.netoCierreUsdt)} USDT • Remanente Bs.: Bs. ${formatearMilesComa(arq.totalNetoBs)}`,
      permitirLote: false
    });
    if (!auth.autorizado) return;

    cerrando = true;
    const btn = root.querySelector("#btnEjecutarCierre");
    btn.disabled = true;
    btn.textContent = "Cerrando caja...";

    try {
      const now = Date.now();
      const fechaHoyLocal = obtenerFechaLocalIso(now);
      const cierreId = `CIERRE-${fechaHoyLocal}-${now}`;
      const fechaHoraTxt = formatearFechaHora(now);
      const sigJornada = `J-${fechaHoyLocal}-${now}`;

      const desgloseObj = {};
      for (const [m, r] of arq.porMetodo.entries()) {
        desgloseObj[m] = {
          netoAlCobroUsdt: r.netoAlCobroUsdt,
          netoCierreUsdt: r.netoCierreUsdt,
          variacionUsdt: r.variacionUsdt,
          vueltoAlCobroUsdt: r.vueltoAlCobroUsdt,
          vueltoBs: r.vueltoBs,
          netoBsAntesCompras: r.netoBsAntesCompras,
          compraBsGastados: r.compraBsGastados,
          compraUsdtRecibidos: r.compraUsdtRecibidos,
          netoBs: r.netoBs
        };
      }

      const comprasResumen = comprasACerrar.map((c) => ({
        id: c.id,
        metodoOrigenBs: c.metodoOrigenBs || "Pago Móvil Bs.",
        montoBs: Number(c.montoBs || 0),
        usdtComprados: Number(c.usdtComprados || 0),
        tasaReal: Number(c.tasaReal || 0),
        referencia: c.referencia || "",
        comprobanteId: c.comprobanteId || "",
        fechaHoraTxt: c.fechaHoraTxt || "",
        firmanteNombre: c.firmanteNombre || ""
      }));

      const cierrePayload = {
        id: cierreId,
        fechaIso: fechaHoyLocal,
        fechaHoraTxt,
        cerradoTs: now,
        tasaUsdtCierre: arq.tUsdtActual,
        totalVentasUsd: arq.totalVentasUsd,
        totalVentasCierreUsdt: arq.totalVentasCierreUsdt,
        totalVueltosAlCobroUsdt: arq.totalVueltosAlCobroUsdt,
        totalVueltosCierreUsdt: arq.totalVueltosCierreUsdt,
        totalAbonosUsd: arq.totalAbonosUsd,
        totalAbonosCierreUsdt: arq.totalAbonosCierreUsdt,
        totalGastosUsd: arq.totalGastosUsd,
        totalGastosCierreUsdt: arq.totalGastosCierreUsdt,
        totalGastosExternosUsd: arq.totalGastosExternos,
        netoCajaUsd: arq.netoAlCobroUsdt,
        netoAlCobroUsdt: arq.netoAlCobroUsdt,
        netoCierreUsdt: arq.netoCierreUsdt,
        variacionTotalUsdt: arq.variacionTotalUsdt,
        totalBsAntesCompras: arq.totalBsAntesCompras,
        totalComprasBsGastados: arq.totalComprasBsGastados,
        totalComprasUsdtRecibidos: arq.totalComprasUsdtRecibidos,
        tasaPromedioRealComprasUsdt: arq.tasaPromedioRealComprasUsdt,
        cantidadComprasUsdt: comprasResumen.length,
        comprasUsdt: comprasResumen,
        totalNetoBs: arq.totalNetoBs,
        totalUsdtRemanenteBs: arq.totalUsdtRemanenteBs,
        totalNetoUsdtDia: arq.netoCierreUsdt,
        cantidadNotas: notasACerrar.length,
        cantidadAbonos: arq.cantidadAbonos,
        cantidadGastos: arq.cantidadGastos,
        cantidadGastosExternos: arq.cantidadGastosExternos,
        desgloseMetodos: desgloseObj,
        usuario: auth.firmante?.nombre || state.sesion.usuario || "Administrador",
        firmanteId: auth.firmante?.id || "sesion",
        firmanteNombre: auth.firmante?.nombre || state.sesion.usuario || "Administrador",
        firmanteRol: auth.firmante?.rol || "Administrador",
        firmanteColor: auth.firmante?.color || "slate",
        creadoEn: serverTimestamp()
      };

      const notasMergeMap = new Map();
      for (const n of notasACerrar) {
        notasMergeMap.set(n.id, { cierreId, cerradaEn: fechaHoyLocal });
      }

      if (notasConAbonosACerrar.length) {
        const snapsAbonos = await Promise.all(
          notasConAbonosACerrar.map((n) => getDoc(doc(refs.notasEntrega(), n.id)).catch(() => null))
        );
        notasConAbonosACerrar.forEach((n, idx) => {
          const firmasConfirmadas = new Set(
            (n.abonos || []).filter(esAbonoCajaAbierto).map(claveFirmaAbono)
          );
          const snapFresco = snapsAbonos[idx];
          const abonosBase = snapFresco?.exists()
            ? (Array.isArray(snapFresco.data()?.abonos) ? snapFresco.data().abonos : [])
            : (n.abonos || []);

          const abonosActualizados = abonosBase.map((a) => (
            esAbonoCajaAbierto(a) && firmasConfirmadas.has(claveFirmaAbono(a))
              ? { ...a, cierreId, cerradaEn: fechaHoyLocal }
              : a
          ));
          const quedanSinCerrar = abonosActualizados.some(esAbonoCajaAbierto);
          const prev = notasMergeMap.get(n.id) || {};
          notasMergeMap.set(n.id, {
            ...prev,
            abonos: abonosActualizados,
            tieneAbonosSinCerrar: quedanSinCerrar
          });
        });
      }

      const batchItems = [];
      for (const [nid, data] of notasMergeMap.entries()) {
        batchItems.push({ ref: doc(refs.notasEntrega(), nid), data });
      }
      for (const g of gastosACerrar) {
        batchItems.push({ ref: doc(refs.gastosCaja(), g.id), data: { cierreId, cerradaEn: fechaHoyLocal } });
      }
      for (const c of comprasACerrar) {
        batchItems.push({ ref: doc(colComprasUsdt, c.id), data: { cierreId, cerradaEn: fechaHoyLocal } });
      }

      batchItems.push({ ref: doc(refs.cierresCaja(), cierreId), data: cierrePayload });
      batchItems.push({ ref: refs.empresaRef, data: { jornadaActivaId: sigJornada, ultimoCierreId: cierreId } });

      for (let i = 0; i < batchItems.length; i += LOTE_BATCH_MAX) {
        const slice = batchItems.slice(i, i + LOTE_BATCH_MAX);
        const batch = writeBatch(db);
        for (const item of slice) batch.set(item.ref, item.data, { merge: true });
        await batch.commit();
      }

      if (state.empresa) {
        state.empresa.jornadaActivaId = sigJornada;
        state.empresa.ultimoCierreId = cierreId;
      }

      await registrarEventoAuditoria(state, {
        modulo: "cierre-caja",
        categoria: "caja",
        accion: "Cierre de Caja ejecutado",
        resumen: `Cierre ${cierreId}: Neto real ${formatearMilesComa(arq.netoCierreUsdt)} USDT (Al cobro: ${formatearMilesComa(arq.netoAlCobroUsdt)} USDT${arq.totalComprasUsdtRecibidos > 0 ? ` • Compras P2P: +${formatearMilesComa(arq.totalComprasUsdtRecibidos)} USDT` : ""} • Remanente Bs.: Bs. ${formatearMilesComa(arq.totalNetoBs)}).`,
        entidadId: cierreId,
        entidadCodigo: cierreId,
        cambios: [
          { campo: "Neto Real Cierre", antes: `${formatearMilesComa(arq.netoAlCobroUsdt)} USDT`, despues: `${formatearMilesComa(arq.netoCierreUsdt)} USDT` },
          ...(arq.totalComprasUsdtRecibidos > 0 ? [{ campo: "Compras USDT", antes: `Bs. ${formatearMilesComa(arq.totalComprasBsGastados)}`, despues: `+${formatearMilesComa(arq.totalComprasUsdtRecibidos)} USDT` }] : []),
          { campo: "Bs. Restantes", antes: `Bs. ${formatearMilesComa(arq.totalBsAntesCompras)}`, despues: `Bs. ${formatearMilesComa(arq.totalNetoBs)}` }
        ],
        firmante: auth.firmante
      });

      metodoSeleccionadoDetalle = null;
      await cargarDatos(true);
      alert(`✓ Cierre ${cierreId} guardado y firmado por ${auth.firmante?.nombre || "Administrador"}.`);
    } catch (err) {
      alert("Error al cerrar caja: " + err.message);
    } finally {
      cerrando = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "🔒 Cerrar Caja Ahora";
      }
    }
  });

  function aplicarListasLive(listaNotas = [], listaGastos = []) {
    if (!wrapEl.isConnected) return;
    notasAbiertas = listaNotas.filter((n) => !n.anulada && !n.cierreId);
    notasConAbonosAbiertos = listaNotas.filter(
      (n) => !n.anulada && Array.isArray(n.abonos) && n.abonos.some(esAbonoCajaAbierto)
    );
    gastosAbiertos = listaGastos.filter((g) => !g.cierreId);
    render();
  }

  const onTasaChanged = () => {
    if (wrapEl.isConnected) {
      render();
    }
  };
  window.addEventListener("ve-tasa-changed", onTasaChanged);

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["notasEntrega", "gastosCaja"], () => {
        aplicarListasLive(state.live?.notasEntrega || [], state.live?.gastosCaja || []);
      })
    : null;

  const unsubCompras = usaComprasUsdtP2p
    ? onSnapshot(
        query(colComprasUsdt, where("cierreId", "==", null)),
        (snap) => {
          if (!wrapEl.isConnected) return;
          comprasUsdtAbiertas = snap.docs
            .map((d) => ({ id: d.id, ...d.data() }))
            .sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
          render();
        },
        (err) => console.warn("onSnapshot comprasUsdt:", err)
      )
    : null;

  async function cargarDatos(forzar = false) {
    if (cargandoDatos) return;
    cargandoDatos = true;
    const btnRec = root.querySelector("#btnRecargarCierre");
    if (btnRec) {
      btnRec.disabled = true;
      btnRec.textContent = "↻ ...";
    }
    try {
      let listaNotas = [];
      let listaGastos = [];
      let snapCompras = null;

      if (forzar) {
        const [snapNotasAb, snapNotasAbo, snapGastosAb, snapComp] = await Promise.all([
          getDocs(query(refs.notasEntrega(), where("cierreId", "==", null))),
          getDocs(query(refs.notasEntrega(), where("tieneAbonosSinCerrar", "==", true))),
          getDocs(query(refs.gastosCaja(), where("cierreId", "==", null))),
          usaComprasUsdtP2p ? getDocs(query(colComprasUsdt, where("cierreId", "==", null))).catch(() => null) : Promise.resolve(null)
        ]);
        const mapaNotas = new Map();
        snapNotasAb.docs.forEach((d) => mapaNotas.set(d.id, { id: d.id, ...d.data() }));
        snapNotasAbo.docs.forEach((d) => mapaNotas.set(d.id, { id: d.id, ...d.data() }));
        listaNotas = Array.from(mapaNotas.values());
        listaGastos = snapGastosAb.docs.map((d) => ({ id: d.id, ...d.data() }));
        snapCompras = snapComp;
      } else {
        const [ln, lg, snapComp] = await Promise.all([
          typeof state.obtenerNotas === "function"
            ? state.obtenerNotas({ forzar: false })
            : getDocs(query(refs.notasEntrega(), where("cierreId", "==", null))).then((s) =>
                s.docs.map((d) => ({ id: d.id, ...d.data() }))
              ),
          typeof state.obtenerGastos === "function"
            ? state.obtenerGastos({ forzar: false })
            : getDocs(query(refs.gastosCaja(), where("cierreId", "==", null))).then((s) =>
                s.docs.map((d) => ({ id: d.id, ...d.data() }))
              ),
          usaComprasUsdtP2p ? getDocs(query(colComprasUsdt, where("cierreId", "==", null))).catch(() => null) : Promise.resolve(null)
        ]);
        listaNotas = ln;
        listaGastos = lg;
        snapCompras = snapComp;
      }

      if (!root.isConnected) return;
      if (snapCompras) {
        comprasUsdtAbiertas = snapCompras.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
      }
      aplicarListasLive(listaNotas, listaGastos);
    } finally {
      cargandoDatos = false;
      if (btnRec && root.isConnected) {
        btnRec.disabled = false;
        btnRec.textContent = "↻ Sincronizar";
      }
    }
  }

  root.querySelector("#btnRecargarCierre").addEventListener("click", async () => {
    try {
      await cargarDatos(true);
    } catch (err) {
      alert("No se pudo sincronizar Cierre de Caja: " + (err?.message || err));
    }
  });

  await cargarDatos(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
    if (typeof unsubCompras === "function") unsubCompras();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
  };
}
