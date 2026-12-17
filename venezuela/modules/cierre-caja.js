// venezuela/modules/cierre-caja.js
import {
  db,
  getTenantRefs,
  doc,
  getDoc,
  getDocs,
  setDoc,
  writeBatch,
  serverTimestamp,
  obtenerFechaLocalIso
} from "../core/db.js";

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

/**
 * Calcula cuánto representó un cobro en USDT al momento de cobrarse (usdtAlCobro)
 * y cuánto vale hoy en USDT a la última tasa USDT registrada (usdtCierre).
 */
function valorarCobroEnUsdt(mov, docContexto, tasasActuales) {
  const met = mov?.metodo || "Efectivo USD";
  const tBcvActual = Number(tasasActuales.bcvActiva || tasasActuales.bcvHoy || 0);
  const tUsdtActual = Number(tasasActuales.usdtActiva || tasasActuales.usdt || 0);
  const tEurActual = Number(tasasActuales.eurActiva || tasasActuales.eur || 0);

  const tBcvHist = Number(docContexto?.tasaBcvUsada || tBcvActual || 0);
  const tUsdtHist = Number(mov?.tasaUsdtAlCobro || docContexto?.tasaUsdtUsada || tUsdtActual || 0);
  const tEurHist = Number(docContexto?.tasaEurUsada || tEurActual || 0);

  const montoUsdDoc = Number(mov?.montoUsd || 0);
  const montoCanalDoc = Number(mov?.montoCanal ?? montoUsdDoc ?? 0);
  const montoEurDoc = Number(mov?.montoEur || 0);
  let montoBs = Number(mov?.montoBs || 0);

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
    const eurVal = montoEurDoc > 0 ? montoEurDoc : (montoCanalDoc > 0 ? montoCanalDoc : montoUsdDoc);
    const tEurRef = tEurHist || tEurActual || 0;
    if (montoBs <= 0 && eurVal > 0 && tEurRef > 0) {
      montoBs = redondear2(eurVal * tEurRef);
    }
  }

  let usdtAlCobro = 0;
  if (mov?.usdtAlCobro !== undefined && mov?.usdtAlCobro !== null && Number(mov.usdtAlCobro) >= 0) {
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
  if ((esMetodoBs(met) || esMetodoEur(met)) && montoBs > 0 && tUsdtActual > 0) {
    usdtCierre = redondear2(montoBs / tUsdtActual);
  }

  return {
    usdtAlCobro,
    usdtCierre,
    montoBs: redondear2(montoBs)
  };
}

function calcularEquivalentesGasto(g, tasas) {
  const bcv = Number(tasas.bcvActiva || g.tasaBcvUsada || 0);
  const usdt = Number(tasas.usdtActiva || g.tasaUsdtUsada || 0);
  const eur = Number(tasas.eurActiva || g.tasaEurUsada || 0);
  const metodo = g.metodo || "Efectivo USD";

  let montoOriginal = Number(g.montoOriginal || 0);
  let montoBs = Number(g.montoBs || 0);
  let montoUsd = Number(g.montoUsd || 0);
  let montoUsdt = Number(g.montoUsdt || 0);

  if (esMetodoBs(metodo)) {
    if (montoBs <= 0 && montoOriginal > 0) montoBs = montoOriginal;
    if (montoBs <= 0 && montoUsd > 0 && bcv > 0) montoBs = redondear2(montoUsd * bcv);
    if (montoOriginal <= 0 && montoBs > 0) montoOriginal = montoBs;
    montoUsd = bcv > 0 && montoBs > 0 ? redondear2(montoBs / bcv) : montoUsd;
    montoUsdt = usdt > 0 && montoBs > 0 ? redondear2(montoBs / usdt) : (montoUsdt || montoUsd);
  } else if (esMetodoEur(metodo)) {
    if (montoOriginal <= 0 && montoUsd > 0) montoOriginal = montoUsd;
    if (montoBs <= 0 && montoOriginal > 0 && eur > 0) montoBs = redondear2(montoOriginal * eur);
    if (montoUsd <= 0 && montoBs > 0 && bcv > 0) montoUsd = redondear2(montoBs / bcv);
    if (montoUsdt <= 0) montoUsdt = (montoBs > 0 && usdt > 0) ? redondear2(montoBs / usdt) : montoUsd;
  } else if (esMetodoDirectoUsdt(metodo)) {
    if (montoUsdt <= 0 && montoOriginal > 0) montoUsdt = montoOriginal;
    if (montoUsdt <= 0 && montoUsd > 0) montoUsdt = montoUsd;
    if (montoBs <= 0 && montoUsdt > 0 && usdt > 0) montoBs = redondear2(montoUsdt * usdt);
    if (montoUsd <= 0) montoUsd = montoUsdt;
  } else {
    if (montoUsd <= 0 && montoOriginal > 0) montoUsd = montoOriginal;
    if (montoUsdt <= 0) montoUsdt = montoUsd;
    if (montoBs <= 0 && montoUsd > 0 && usdt > 0) montoBs = redondear2(montoUsd * usdt);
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

  root.innerHTML = `
    <div id="cierreCajaWrap" class="space-y-4 max-w-5xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Arqueo y Cierre de Caja</h1>
          <p class="text-xs text-slate-500">Valoración en USDT al momento de cada cobro y equivalencia a la última tasa USDT al cierre.</p>
        </div>
        <button id="btnRecargarCierre" type="button" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold cursor-pointer">
          ↻ Sincronizar
        </button>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Ventas al Cobro (USDT)</div>
          <div id="ccVentasUsd" class="font-mono-ve text-lg font-extrabold text-slate-950 mt-1">0 USDT</div>
          <div id="ccNotasCount" class="text-[11px] text-slate-500 font-bold mt-0.5">0 notas</div>
        </div>
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-sky-700">Abonos al Cobro (USDT)</div>
          <div id="ccAbonosUsd" class="font-mono-ve text-lg font-extrabold text-sky-700 mt-1">+0 USDT</div>
          <div id="ccAbonosCount" class="text-[11px] text-slate-500 font-bold mt-0.5">0 abonos</div>
        </div>
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-rose-700">Salidas Caja Op.</div>
          <div id="ccGastosUsd" class="font-mono-ve text-lg font-extrabold text-rose-700 mt-1">-0 USDT</div>
          <div id="ccGastosCount" class="text-[11px] text-slate-500 font-bold mt-0.5">0 salidas</div>
        </div>
        <div class="ve-card p-3.5 border-emerald-200 bg-emerald-50/40">
          <div class="text-[10px] font-extrabold uppercase text-emerald-800">Equiv. al Cierre (USDT)</div>
          <div id="ccNetoUsdtDia" class="font-mono-ve text-lg font-extrabold text-emerald-700 mt-1">0 USDT</div>
          <div id="ccNetoAlCobroInfo" class="font-mono-ve text-[10px] text-slate-700 font-bold mt-0.5">Al cobro: 0 USDT</div>
          <div id="ccNetoBs" class="font-mono-ve text-[10px] text-slate-500 font-bold">Bs. 0 • Var.: 0 USDT</div>
        </div>
        <div class="ve-card p-3.5 border-indigo-200 bg-indigo-50/40">
          <div class="text-[10px] font-extrabold uppercase text-indigo-800">Cap. Externo (Info)</div>
          <div id="ccGastosExternosUsd" class="font-mono-ve text-lg font-extrabold text-indigo-900 mt-1">0 USDT</div>
          <div id="ccGastosExternosCount" class="text-[11px] text-indigo-800/80 font-bold mt-0.5">No resta de caja</div>
        </div>
      </div>

      <div class="ve-card p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-600">Arqueo por Método de Pago (Toca para ver detalle y comprobantes)</h2>
          <span id="lblTasaCierreRef" class="text-[10px] font-mono-ve font-bold text-slate-400">Al cobro vs. Cierre USDT</span>
        </div>
        <div id="gridMetodosCierre" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5"></div>
        <div id="detalleMetodoCierre" class="hidden pt-3 border-t border-slate-200 space-y-2"></div>
      </div>

      <div class="ve-card p-4 flex flex-wrap items-center justify-between gap-3 bg-amber-50/40 border-amber-200">
        <div>
          <div class="text-xs font-extrabold text-amber-950">Cerrar Jornada Actual</div>
          <div class="text-[11px] text-amber-800">Congela las notas, abonos y gastos pendientes y habilita el próximo número de jornada.</div>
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
  let metodoSeleccionadoDetalle = null;
  let cerrando = false;
  const cacheCapturesCC = new Map();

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

    const porMetodo = new Map();
    const movimientosPorMetodo = new Map();
    for (const m of METODOS_PAGO) {
      porMetodo.set(m, {
        cobradoAlCobroUsdt: 0,
        cobradoCierreUsdt: 0,
        cobradoBs: 0,
        gastoAlCobroUsdt: 0,
        gastoCierreUsdt: 0,
        gastoBs: 0,
        netoAlCobroUsdt: 0,
        netoCierreUsdt: 0,
        variacionUsdt: 0,
        netoBs: 0,
        count: 0
      });
      movimientosPorMetodo.set(m, []);
    }

    const asegurarMetodo = (m) => {
      if (!porMetodo.has(m)) {
        porMetodo.set(m, {
          cobradoAlCobroUsdt: 0,
          cobradoCierreUsdt: 0,
          cobradoBs: 0,
          gastoAlCobroUsdt: 0,
          gastoCierreUsdt: 0,
          gastoBs: 0,
          netoAlCobroUsdt: 0,
          netoCierreUsdt: 0,
          variacionUsdt: 0,
          netoBs: 0,
          count: 0
        });
        movimientosPorMetodo.set(m, []);
      }
    };

    let totalVentasAlCobroUsdt = 0;
    let totalVentasCierreUsdt = 0;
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
    }

    for (const n of notasConAbonosAbiertos) {
      if (n.anulada || !Array.isArray(n.abonos)) continue;
      for (const ab of n.abonos) {
        if (ab.cierreId || ab.usandoSaldoFavor || ab.metodo === "Saldo a Favor") continue;
        const met = ab.metodo || "Efectivo USD";
        asegurarMetodo(met);

        const baseEquiv = ab.montoUsdEquivalente !== undefined && Number(ab.montoUsdEquivalente) > 0
          ? Number(ab.montoUsdEquivalente)
          : Number(ab.montoUsd || 0);
        const totalAbUsd = redondear2(baseEquiv + Number(ab.sobrepagoUsd || 0));
        const valAb = valorarCobroEnUsdt({ ...ab, montoUsd: totalAbUsd }, n, tasas);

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
      const gCierre = (esMetodoBs(met) || esMetodoEur(met)) && eq.montoBs > 0 && tUsdtActual > 0
        ? redondear2(eq.montoBs / tUsdtActual)
        : gAlCobro;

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

    let totalNetoBs = 0;
    let netoAlCobroUsdt = 0;
    let netoCierreUsdt = 0;

    for (const [, rec] of porMetodo.entries()) {
      rec.netoAlCobroUsdt = redondear2(rec.cobradoAlCobroUsdt - rec.gastoAlCobroUsdt);
      rec.netoCierreUsdt = redondear2(rec.cobradoCierreUsdt - rec.gastoCierreUsdt);
      rec.variacionUsdt = redondear2(rec.netoCierreUsdt - rec.netoAlCobroUsdt);
      rec.netoBs = redondear2(rec.cobradoBs - rec.gastoBs);

      totalNetoBs = redondear2(totalNetoBs + rec.netoBs);
      netoAlCobroUsdt = redondear2(netoAlCobroUsdt + rec.netoAlCobroUsdt);
      netoCierreUsdt = redondear2(netoCierreUsdt + rec.netoCierreUsdt);
    }

    const variacionTotalUsdt = redondear2(netoCierreUsdt - netoAlCobroUsdt);

    return {
      totalVentasUsd: totalVentasAlCobroUsdt,
      totalVentasCierreUsdt,
      totalAbonosUsd: totalAbonosAlCobroUsdt,
      totalAbonosCierreUsdt,
      cantidadAbonos,
      totalGastosUsd: totalGastosCajaOpAlCobro,
      totalGastosCierreUsdt: totalGastosCajaOpCierre,
      cantidadGastos: cantidadGastosCajaOp,
      totalGastosExternos,
      cantidadGastosExternos,
      netoAlCobroUsdt,
      netoCierreUsdt,
      variacionTotalUsdt,
      totalNetoBs,
      tUsdtActual,
      porMetodo,
      movimientosPorMetodo
    };
  }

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

    detEl.classList.remove("hidden");
    detEl.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div class="text-xs font-extrabold text-slate-950">Detalle de ${escaparHtml(met)}</div>
          <div class="text-[11px] font-mono-ve text-slate-600">
            Al cobro: <strong class="text-slate-950">${formatearMilesComa(rec.netoAlCobroUsdt)} USDT</strong> • Al cierre: <strong class="text-emerald-700">${formatearMilesComa(rec.netoCierreUsdt)} USDT</strong> • Var.: <strong class="${rec.variacionUsdt < 0 ? "text-rose-700" : "text-emerald-700"}">${rec.variacionUsdt > 0 ? "+" : ""}${formatearMilesComa(rec.variacionUsdt)} USDT</strong>${esMetodoBs(met) || esMetodoEur(met) ? ` • Bs.: <strong>Bs. ${formatearMilesComa(rec.netoBs)}</strong>` : ""}
          </div>
        </div>
        <button type="button" id="btnCerrarDetalleMetodo" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer">✕ Cerrar</button>
      </div>
      <div class="space-y-1.5 max-h-60 overflow-y-auto">
        ${movs.length ? movs.map((m) => {
          const esGasto = m.tipo === "gasto";
          const esAbono = m.tipo === "abono";
          const badge = esGasto
            ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-rose-100 text-rose-800">SALIDA</span>`
            : (esAbono
                ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-900">ABONO</span>`
                : `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800">VENTA</span>`);
          const signo = esGasto ? "-" : "+";
          const colorMonto = esGasto ? "text-rose-700" : "text-emerald-700";
          const diffMov = redondear2(m.usdtCierre - m.usdtAlCobro);

          return `
            <div class="p-2 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-2 text-[11px]">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  ${badge}
                  <span class="font-mono-ve font-extrabold text-slate-900">${esGasto ? escaparHtml(m.folio) : `#${escaparHtml(m.folio)}`}</span>
                  <span class="font-bold text-slate-800 truncate">${escaparHtml(m.cliente)}</span>
                  ${m.referencia ? `<span class="font-mono-ve text-[10px] text-slate-500">Ref: ${escaparHtml(m.referencia)}</span>` : ""}
                  ${m.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(m.comprobanteId)}" data-title="${encodeURIComponent(`${met} • ${m.cliente}`)}" class="btn-ver-cap-cc px-2 py-0.5 rounded-lg bg-white border border-emerald-300 text-emerald-900 text-[10px] font-extrabold cursor-pointer">👁 Ver</button>` : ""}
                </div>
                <div class="text-[10px] font-mono-ve text-slate-400">${escaparHtml(m.fechaHoraTxt)}</div>
              </div>
              <div class="text-right font-mono-ve shrink-0">
                <div class="font-extrabold ${colorMonto}">${signo}${formatearMilesComa(m.usdtAlCobro)} USDT <span class="text-[10px] text-slate-600">(Cierre: ${formatearMilesComa(m.usdtCierre)})</span></div>
                <div class="text-[10px] font-bold text-slate-500">
                  ${m.montoBs > 0 ? `Bs. ${formatearMilesComa(m.montoBs)}` : ""}
                  ${Math.abs(diffMov) >= 0.01 ? ` • ${diffMov > 0 ? "+" : ""}${formatearMilesComa(diffMov)} USDT` : ""}
                </div>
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
    root.querySelector("#ccNotasCount").textContent = `${notasActivasCount} nota(s)`;
    root.querySelector("#ccAbonosUsd").textContent = `+${formatearMilesComa(arq.totalAbonosUsd)} USDT`;
    root.querySelector("#ccAbonosCount").textContent = `${arq.cantidadAbonos} abono(s)`;
    root.querySelector("#ccGastosUsd").textContent = `-${formatearMilesComa(arq.totalGastosUsd)} USDT`;
    root.querySelector("#ccGastosCount").textContent = `${arq.cantidadGastos} salida(s)`;

    root.querySelector("#ccNetoUsdtDia").textContent = `${arq.netoCierreUsdt < 0 ? "-" : ""}${formatearMilesComa(Math.abs(arq.netoCierreUsdt))} USDT`;
    root.querySelector("#ccNetoAlCobroInfo").textContent = `Al cobro: ${arq.netoAlCobroUsdt < 0 ? "-" : ""}${formatearMilesComa(Math.abs(arq.netoAlCobroUsdt))} USDT`;
    const varSigno = arq.variacionTotalUsdt > 0 ? "+" : "";
    root.querySelector("#ccNetoBs").textContent = `Bs. ${formatearMilesComa(arq.totalNetoBs)} • Var.: ${varSigno}${formatearMilesComa(arq.variacionTotalUsdt)} USDT`;

    root.querySelector("#ccGastosExternosUsd").textContent = `${formatearMilesComa(arq.totalGastosExternos)} USDT`;
    root.querySelector("#ccGastosExternosCount").textContent = `${arq.cantidadGastosExternos} mov. externo(s)`;

    root.querySelector("#lblTasaCierreRef").textContent = arq.tUsdtActual > 0
      ? `Tasa USDT cierre: ${arq.tUsdtActual.toFixed(2)} Bs`
      : "Al cobro vs. Cierre USDT";

    const grid = root.querySelector("#gridMetodosCierre");
    grid.innerHTML = Array.from(arq.porMetodo.entries()).map(([met, rec]) => {
      const sel = metodoSeleccionadoDetalle === met;
      const diff = rec.variacionUsdt;
      const diffTxt = Math.abs(diff) >= 0.01 ? ` • ${diff > 0 ? "+" : ""}${formatearMilesComa(diff)} USDT` : "";
      return `
        <button type="button" data-metcc="${escaparHtml(met)}" class="btn-card-met-cc text-left p-3 rounded-xl border ${sel ? "bg-slate-950 text-white border-slate-950" : "bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-900"} space-y-1 cursor-pointer transition">
          <div class="flex items-center justify-between gap-1">
            <span class="text-xs font-extrabold truncate">${escaparHtml(met)}</span>
            <span class="text-[10px] font-mono-ve opacity-75">${rec.count} mov.</span>
          </div>
          <div class="font-mono-ve text-sm font-extrabold ${sel ? "text-emerald-300" : (rec.netoAlCobroUsdt < 0 ? "text-rose-700" : "text-slate-950")}">
            ${rec.netoAlCobroUsdt < 0 ? "-" : ""}${formatearMilesComa(Math.abs(rec.netoAlCobroUsdt))} USDT
          </div>
          <div class="font-mono-ve text-[10px] font-bold ${sel ? "text-slate-300" : "text-emerald-800"}">
            Cierre: ${formatearMilesComa(rec.netoCierreUsdt)} USDT${diffTxt}
          </div>
          ${(esMetodoBs(met) || esMetodoEur(met)) && rec.netoBs > 0
            ? `<div class="font-mono-ve text-[10px] ${sel ? "text-slate-400" : "text-slate-500"}">Bs. ${formatearMilesComa(rec.netoBs)}</div>`
            : ""}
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
    const notasConAbonosACerrar = notasConAbonosAbiertos.filter(
      (n) => !n.anulada && Array.isArray(n.abonos) && n.abonos.some((a) => !a.cierreId)
    );

    if (!notasACerrar.length && !gastosACerrar.length && !notasConAbonosACerrar.length) {
      return alert("No hay ventas, abonos ni gastos abiertos para cerrar.");
    }

    if (!confirm(
      `¿Confirmar el Cierre de Caja?\n\n` +
      `• Al cobro: ${formatearMilesComa(arq.netoAlCobroUsdt)} USDT\n` +
      `• Equivalencia al cierre: ${formatearMilesComa(arq.netoCierreUsdt)} USDT\n` +
      `• Variación del día: ${arq.variacionTotalUsdt > 0 ? "+" : ""}${formatearMilesComa(arq.variacionTotalUsdt)} USDT\n` +
      `• En cuenta Bs.: Bs. ${formatearMilesComa(arq.totalNetoBs)}`
    )) return;

    cerrando = true;
    const btn = root.querySelector("#btnEjecutarCierre");
    btn.disabled = true;
    btn.textContent = "Cerrando caja...";

    try {
      const now = Date.now();
      const fechaHoyLocal = obtenerFechaLocalIso(now);
      const cierreId = `CIERRE-${fechaHoyLocal}-${now}`;
      const fechaHoraTxt = formatearFechaHora(now);
      const desgloseObj = {};
      for (const [m, r] of arq.porMetodo.entries()) {
        desgloseObj[m] = {
          netoAlCobroUsdt: r.netoAlCobroUsdt,
          netoCierreUsdt: r.netoCierreUsdt,
          variacionUsdt: r.variacionUsdt,
          netoBs: r.netoBs
        };
      }

      await setDoc(doc(refs.cierresCaja(), cierreId), {
        id: cierreId,
        fechaIso: fechaHoyLocal,
        fechaHoraTxt,
        cerradoTs: now,
        tasaUsdtCierre: arq.tUsdtActual,
        totalVentasUsd: arq.totalVentasUsd,
        totalVentasCierreUsdt: arq.totalVentasCierreUsdt,
        totalAbonosUsd: arq.totalAbonosUsd,
        totalAbonosCierreUsdt: arq.totalAbonosCierreUsdt,
        totalGastosUsd: arq.totalGastosUsd,
        totalGastosCierreUsdt: arq.totalGastosCierreUsdt,
        totalGastosExternosUsd: arq.totalGastosExternos,
        netoCajaUsd: arq.netoAlCobroUsdt,
        netoAlCobroUsdt: arq.netoAlCobroUsdt,
        netoCierreUsdt: arq.netoCierreUsdt,
        variacionTotalUsdt: arq.variacionTotalUsdt,
        totalNetoBs: arq.totalNetoBs,
        totalNetoUsdtDia: arq.netoCierreUsdt,
        cantidadNotas: notasACerrar.length,
        cantidadAbonos: arq.cantidadAbonos,
        cantidadGastos: arq.cantidadGastos,
        cantidadGastosExternos: arq.cantidadGastosExternos,
        desgloseMetodos: desgloseObj,
        usuario: state.sesion.usuario || "Administrador",
        creadoEn: serverTimestamp()
      });

      const batchItems = [];
      for (const n of notasACerrar) batchItems.push({ ref: doc(refs.notasEntrega(), n.id), data: { cierreId, cerradaEn: fechaHoyLocal } });
      for (const g of gastosACerrar) batchItems.push({ ref: doc(refs.gastosCaja(), g.id), data: { cierreId, cerradaEn: fechaHoyLocal } });
      for (const n of notasConAbonosACerrar) {
        const abonosActualizados = (n.abonos || []).map((a) => (a.cierreId ? a : { ...a, cierreId, cerradaEn: fechaHoyLocal }));
        batchItems.push({ ref: doc(refs.notasEntrega(), n.id), data: { abonos: abonosActualizados, tieneAbonosSinCerrar: false } });
      }

      for (let i = 0; i < batchItems.length; i += LOTE_BATCH_MAX) {
        const slice = batchItems.slice(i, i + LOTE_BATCH_MAX);
        const batch = writeBatch(db);
        for (const item of slice) batch.set(item.ref, item.data, { merge: true });
        await batch.commit();
      }

      const sigJornada = `J-${fechaHoyLocal}-${now}`;
      await setDoc(refs.empresaRef, { jornadaActivaId: sigJornada, ultimoCierreId: cierreId }, { merge: true });
      if (state.empresa) {
        state.empresa.jornadaActivaId = sigJornada;
        state.empresa.ultimoCierreId = cierreId;
      }

      metodoSeleccionadoDetalle = null;
      await cargarDatos(true);
      alert(`✓ Cierre ${cierreId} guardado correctamente.`);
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
      (n) => !n.anulada && Array.isArray(n.abonos) && n.abonos.some((a) => !a.cierreId)
    );
    gastosAbiertos = listaGastos.filter((g) => !g.cierreId);
    render();
  }

  const onTasaChanged = () => {
    if (wrapEl.isConnected) render();
  };
  window.addEventListener("ve-tasa-changed", onTasaChanged);

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["notasEntrega", "gastosCaja"], () => {
        aplicarListasLive(state.live?.notasEntrega || [], state.live?.gastosCaja || []);
      })
    : null;

  async function cargarDatos(forzar = false) {
    try {
      const [listaNotas, listaGastos] = await Promise.all([
        typeof state.obtenerNotas === "function"
          ? state.obtenerNotas({ forzar })
          : getDocs(refs.notasEntrega()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerGastos === "function"
          ? state.obtenerGastos({ forzar })
          : getDocs(refs.gastosCaja()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
      ]);
      if (!root.isConnected) return;
      aplicarListasLive(listaNotas, listaGastos);
    } catch (err) {
      if (!root.isConnected) return;
      throw err;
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
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
  };
}
