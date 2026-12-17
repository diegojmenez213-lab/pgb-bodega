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
    if (montoBs <= 0 && montoUsd > 0 && bcv > 0) montoBs = Number((montoUsd * bcv).toFixed(2));
    if (montoOriginal <= 0 && montoBs > 0) montoOriginal = montoBs;
    montoUsd = bcv > 0 && montoBs > 0 ? Number((montoBs / bcv).toFixed(2)) : montoUsd;
    montoUsdt = usdt > 0 && montoBs > 0 ? Number((montoBs / usdt).toFixed(2)) : (montoUsdt || montoUsd);
  } else if (esMetodoEur(metodo)) {
    if (montoOriginal <= 0 && montoUsd > 0) montoOriginal = montoUsd;
    if (montoBs <= 0 && montoOriginal > 0 && eur > 0) montoBs = Number((montoOriginal * eur).toFixed(2));
    if (montoUsd <= 0 && montoBs > 0 && bcv > 0) montoUsd = Number((montoBs / bcv).toFixed(2));
    if (montoUsdt <= 0) montoUsdt = (montoBs > 0 && usdt > 0) ? Number((montoBs / usdt).toFixed(2)) : montoUsd;
  } else if (metodo.toLowerCase().includes("usdt")) {
    if (montoUsdt <= 0 && montoOriginal > 0) montoUsdt = montoOriginal;
    if (montoUsdt <= 0 && montoUsd > 0) montoUsdt = montoUsd;
    if (montoBs <= 0 && montoUsdt > 0 && usdt > 0) montoBs = Number((montoUsdt * usdt).toFixed(2));
    if (montoUsd <= 0) montoUsd = montoUsdt;
  } else {
    if (montoUsd <= 0 && montoOriginal > 0) montoUsd = montoOriginal;
    if (montoUsdt <= 0) montoUsdt = montoUsd;
    if (montoBs <= 0 && montoUsd > 0 && usdt > 0) montoBs = Number((montoUsd * usdt).toFixed(2));
  }

  return {
    montoOriginal: Number(montoOriginal.toFixed(2)),
    montoUsd: Number(montoUsd.toFixed(2)),
    montoUsdt: Number(montoUsdt.toFixed(2)),
    montoBs: Number(montoBs.toFixed(2))
  };
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);

  root.innerHTML = `
    <div id="cierreCajaWrap" class="space-y-4 max-w-5xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Arqueo y Cierre de Caja</h1>
          <p class="text-xs text-slate-500">Cuadre por método de pago (ventas + abonos − salidas de caja operativa) y cierre de jornada.</p>
        </div>
        <button id="btnRecargarCierre" type="button" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold cursor-pointer">
          ↻ Sincronizar
        </button>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Ventas Sin Cerrar</div>
          <div id="ccVentasUsd" class="font-mono-ve text-lg font-extrabold text-slate-950 mt-1">$0</div>
          <div id="ccNotasCount" class="text-[11px] text-slate-500 font-bold mt-0.5">0 notas</div>
        </div>
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-sky-700">Abonos Cobrados</div>
          <div id="ccAbonosUsd" class="font-mono-ve text-lg font-extrabold text-sky-700 mt-1">+$0</div>
          <div id="ccAbonosCount" class="text-[11px] text-slate-500 font-bold mt-0.5">0 abonos</div>
        </div>
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-rose-700">Salidas Caja Op.</div>
          <div id="ccGastosUsd" class="font-mono-ve text-lg font-extrabold text-rose-700 mt-1">-$0</div>
          <div id="ccGastosCount" class="text-[11px] text-slate-500 font-bold mt-0.5">0 salidas</div>
        </div>
        <div class="ve-card p-3.5 border-emerald-200 bg-emerald-50/40">
          <div class="text-[10px] font-extrabold uppercase text-emerald-800">Neto Total en USDT (Día)</div>
          <div id="ccNetoUsdtDia" class="font-mono-ve text-lg font-extrabold text-emerald-700 mt-1">0 USDT</div>
          <div id="ccNetoBs" class="font-mono-ve text-xs text-slate-900 font-extrabold mt-0.5">En cuenta Bs.: Bs. 0</div>
        </div>
        <div class="ve-card p-3.5 border-indigo-200 bg-indigo-50/40">
          <div class="text-[10px] font-extrabold uppercase text-indigo-800">Cap. Externo (Info)</div>
          <div id="ccGastosExternosUsd" class="font-mono-ve text-lg font-extrabold text-indigo-900 mt-1">$0</div>
          <div id="ccGastosExternosCount" class="text-[11px] text-indigo-800/80 font-bold mt-0.5">No resta de caja</div>
        </div>
      </div>

      <div class="ve-card p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-600">Arqueo por Método de Pago (Toca para ver detalle y comprobantes)</h2>
          <span class="text-[10px] font-bold text-slate-400">Neto por método = Cobrado − Salidas de Caja Operativa</span>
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
    const tBcv = Number(tasas.bcvActiva || tasas.bcvHoy || 0);
    const tUsdt = Number(tasas.usdtActiva || tasas.usdt || 0);
    const tEur = Number(tasas.eurActiva || tasas.eur || 0);
    const tasaRefDia = tUsdt > 0 ? tUsdt : tBcv;

    const porMetodo = new Map();
    const movimientosPorMetodo = new Map();
    for (const m of METODOS_PAGO) {
      porMetodo.set(m, { cobradoUsd: 0, cobradoBs: 0, gastoUsd: 0, gastoBs: 0, netoUsd: 0, netoBs: 0, netoUsdtDia: 0, count: 0 });
      movimientosPorMetodo.set(m, []);
    }

    const asegurarMetodo = (m) => {
      if (!porMetodo.has(m)) {
        porMetodo.set(m, { cobradoUsd: 0, cobradoBs: 0, gastoUsd: 0, gastoBs: 0, netoUsd: 0, netoBs: 0, netoUsdtDia: 0, count: 0 });
        movimientosPorMetodo.set(m, []);
      }
    };

    const resolverTasaParaPago = (p, n) => {
      const m = String(p.metodo || "").toLowerCase();
      if (m.includes("eur")) {
        const eurBase = tEur > 0 ? tEur : Number(n?.tasaEurUsada || tBcv || 0);
        return eurBase > 0 ? eurBase : 0;
      }
      if (m.includes("bs")) {
        const modoBs = p.tasaBsModo || n?.tarifaVentaModo || "BCV";
        if (modoBs === "EUR") return tEur > 0 ? tEur : Number(n?.tasaEurUsada || tBcv || 0);
        if (modoBs === "USDT") return tUsdt > 0 ? tUsdt : Number(n?.tasaUsdtUsada || tBcv || 0);
        return tBcv > 0 ? tBcv : Number(n?.tasaBcvUsada || tUsdt || 0);
      }
      if (m.includes("usdt") || m.includes("binance")) {
        return tUsdt > 0 ? tUsdt : Number(n?.tasaUsdtUsada || tBcv || 0);
      }
      const canal = n?.tarifaVentaModo || "USDT";
      if (canal === "EUR") return tEur > 0 ? tEur : Number(n?.tasaEurUsada || tBcv || 0);
      if (canal === "BCV") return tBcv > 0 ? tBcv : Number(n?.tasaBcvUsada || tUsdt || 0);
      return tUsdt > 0 ? tUsdt : Number(n?.tasaUsdtUsada || tBcv || 0);
    };

    let totalVentasUsd = 0;
    let totalAbonosUsd = 0;
    let cantidadAbonos = 0;

    for (const n of notasAbiertas) {
      if (n.anulada || n.cierreId) continue;
      totalVentasUsd = Number((totalVentasUsd + Number(n.totalUsd || 0)).toFixed(2));
      for (const p of n.pagos || []) {
        const met = p.metodo || "Efectivo USD";
        asegurarMetodo(met);
        const usd = Number(p.montoUsd || 0);
        const tPago = resolverTasaParaPago(p, n);
        const bs = esMetodoBs(met)
          ? (Number(p.montoBs || 0) > 0 ? Number(p.montoBs) : (tPago > 0 ? Number((usd * tPago).toFixed(2)) : 0))
          : (tPago > 0 ? Number((usd * tPago).toFixed(2)) : Number(p.montoBs || 0));

        const rec = porMetodo.get(met);
        rec.cobradoUsd = Number((rec.cobradoUsd + usd).toFixed(2));
        rec.cobradoBs = Number((rec.cobradoBs + bs).toFixed(2));
        rec.count += 1;

        movimientosPorMetodo.get(met).push({
          tipo: "venta",
          folio: n.folio || n.id,
          cliente: n.cliente?.nombre || "Consumidor Final",
          montoUsd: usd,
          montoBs: bs,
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
        const usd = Number(ab.montoUsdEquivalente !== undefined && Number(ab.montoUsdEquivalente) > 0 ? ab.montoUsdEquivalente : ab.montoUsd || 0) + Number(ab.sobrepagoUsd || 0);
        const tAb = esMetodoEur(met)
          ? (tEur > 0 ? tEur : Number(ab.tasaEurUsada || tBcv || 0))
          : (esMetodoBs(met)
              ? (tBcv > 0 ? tBcv : Number(ab.tasaBcvUsada || tUsdt || 0))
              : (tUsdt > 0 ? tUsdt : Number(ab.tasaUsdtUsada || tBcv || 0)));
        const bs = esMetodoBs(met)
          ? (Number(ab.montoBs || 0) > 0 ? Number(ab.montoBs) : (tAb > 0 ? Number((usd * tAb).toFixed(2)) : 0))
          : (tAb > 0 ? Number((usd * tAb).toFixed(2)) : Number(ab.montoBs || 0));

        totalAbonosUsd = Number((totalAbonosUsd + usd).toFixed(2));
        cantidadAbonos += 1;

        const rec = porMetodo.get(met);
        rec.cobradoUsd = Number((rec.cobradoUsd + usd).toFixed(2));
        rec.cobradoBs = Number((rec.cobradoBs + bs).toFixed(2));
        rec.count += 1;

        movimientosPorMetodo.get(met).push({
          tipo: "abono",
          folio: n.folio || n.id,
          cliente: n.cliente?.nombre || "Consumidor Final",
          montoUsd: usd,
          montoBs: bs,
          referencia: ab.referencia || "",
          comprobanteId: ab.comprobanteId || "",
          fechaHoraTxt: ab.fechaHoraTxt || formatearFechaHora(ab.ts, ab.fechaIso)
        });
      }
    }

    let totalGastosCajaOpUsd = 0;
    let totalGastosExternosUsd = 0;
    let cantidadGastosCajaOp = 0;
    let cantidadGastosExternos = 0;

    for (const g of gastosAbiertos) {
      if (g.cierreId) continue;
      const met = g.metodo || "Efectivo USD";
      asegurarMetodo(met);
      const eq = calcularEquivalentesGasto(g, tasas);
      const usd = eq.montoUsd;
      const bs = eq.montoBs;

      if (esGastoCajaOperativa(g)) {
        totalGastosCajaOpUsd = Number((totalGastosCajaOpUsd + usd).toFixed(2));
        cantidadGastosCajaOp += 1;
        const rec = porMetodo.get(met);
        rec.gastoUsd = Number((rec.gastoUsd + usd).toFixed(2));
        rec.gastoBs = Number((rec.gastoBs + bs).toFixed(2));
        rec.count += 1;

        movimientosPorMetodo.get(met).push({
          tipo: "gasto",
          folio: g.categoriaNombre || "SALIDA",
          cliente: g.motivo || "Salida de caja",
          montoUsd: usd,
          montoBs: bs,
          referencia: "",
          comprobanteId: g.comprobanteId || "",
          fechaHoraTxt: g.fechaHoraTxt || formatearFechaHora(g.creadoTs, g.fechaIso)
        });
      } else {
        totalGastosExternosUsd = Number((totalGastosExternosUsd + usd).toFixed(2));
        cantidadGastosExternos += 1;
      }
    }

    let totalNetoBs = 0;
    let totalNetoUsdtDia = 0;
    for (const [, rec] of porMetodo.entries()) {
      rec.netoUsd = Number((rec.cobradoUsd - rec.gastoUsd).toFixed(2));
      rec.netoBs = Number((rec.cobradoBs - rec.gastoBs).toFixed(2));
      rec.netoUsdtDia = tasaRefDia > 0
        ? Number((rec.netoBs / tasaRefDia).toFixed(2))
        : rec.netoUsd;
      totalNetoBs = Number((totalNetoBs + rec.netoBs).toFixed(2));
      totalNetoUsdtDia = Number((totalNetoUsdtDia + rec.netoUsdtDia).toFixed(2));
    }

    const netoCajaUsd = Number((totalVentasUsd + totalAbonosUsd - totalGastosCajaOpUsd).toFixed(2));

    return {
      totalVentasUsd,
      totalAbonosUsd,
      cantidadAbonos,
      totalGastosUsd: totalGastosCajaOpUsd,
      cantidadGastos: cantidadGastosCajaOp,
      totalGastosExternosUsd,
      cantidadGastosExternos,
      netoCajaUsd,
      totalNetoBs,
      totalNetoUsdtDia,
      tasaRefDia,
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
            Entradas: <strong class="text-emerald-700">+$${formatearMilesComa(rec.cobradoUsd)}</strong> • Salidas caja: <strong class="text-rose-700">-$${formatearMilesComa(rec.gastoUsd)}</strong> • Neto: <strong class="text-slate-950">$${formatearMilesComa(rec.netoUsd)}</strong>${esMetodoBs(met) ? ` • En cuenta Bs.: <strong class="text-slate-950">Bs. ${formatearMilesComa(rec.netoBs)}</strong>` : ""}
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
                <div class="font-extrabold ${colorMonto}">${signo}$${formatearMilesComa(m.montoUsd)}</div>
                ${m.montoBs > 0 && esMetodoBs(met) ? `<div class="text-[10px] font-bold text-slate-500">Bs. ${formatearMilesComa(m.montoBs)}</div>` : ""}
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

    root.querySelector("#ccVentasUsd").textContent = `$${formatearMilesComa(arq.totalVentasUsd)}`;
    root.querySelector("#ccNotasCount").textContent = `${notasActivasCount} nota(s)`;
    root.querySelector("#ccAbonosUsd").textContent = `+$${formatearMilesComa(arq.totalAbonosUsd)}`;
    root.querySelector("#ccAbonosCount").textContent = `${arq.cantidadAbonos} abono(s)`;
    root.querySelector("#ccGastosUsd").textContent = `-$${formatearMilesComa(arq.totalGastosUsd)}`;
    root.querySelector("#ccGastosCount").textContent = `${arq.cantidadGastos} salida(s)`;
    root.querySelector("#ccNetoUsdtDia").textContent = `${arq.totalNetoUsdtDia < 0 ? "-" : ""}${formatearMilesComa(Math.abs(arq.totalNetoUsdtDia))} USDT`;
    root.querySelector("#ccNetoBs").textContent = arq.totalNetoBs > 0
      ? `En cuenta Bs.: Bs. ${formatearMilesComa(arq.totalNetoBs)}`
      : "En cuenta Bs.: Bs. 0";
    root.querySelector("#ccGastosExternosUsd").textContent = `$${formatearMilesComa(arq.totalGastosExternosUsd)}`;
    root.querySelector("#ccGastosExternosCount").textContent = `${arq.cantidadGastosExternos} mov. externo(s)`;

    const grid = root.querySelector("#gridMetodosCierre");
    grid.innerHTML = Array.from(arq.porMetodo.entries()).map(([met, rec]) => {
      const sel = metodoSeleccionadoDetalle === met;
      return `
        <button type="button" data-metcc="${escaparHtml(met)}" class="btn-card-met-cc text-left p-3 rounded-xl border ${sel ? "bg-slate-950 text-white border-slate-950" : "bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-900"} space-y-1 cursor-pointer transition">
          <div class="flex items-center justify-between gap-1">
            <span class="text-xs font-extrabold truncate">${escaparHtml(met)}</span>
            <span class="text-[10px] font-mono-ve opacity-75">${rec.count} mov.</span>
          </div>
          <div class="font-mono-ve text-sm font-extrabold ${sel ? "text-emerald-300" : (rec.netoUsd < 0 ? "text-rose-700" : "text-emerald-700")}">
            ${rec.netoUsd < 0 ? "-" : ""}$${formatearMilesComa(Math.abs(rec.netoUsd))}
          </div>
          ${esMetodoBs(met)
            ? `<div class="font-mono-ve text-[10px] font-bold ${sel ? "text-slate-300" : "text-slate-600"}">En cuenta: Bs. ${formatearMilesComa(rec.netoBs)} • ${formatearMilesComa(rec.netoUsdtDia)} USDT</div>`
            : `<div class="font-mono-ve text-[10px] ${sel ? "text-slate-300" : "text-slate-500"}">Entradas: $${formatearMilesComa(rec.cobradoUsd)} • Sal: -$${formatearMilesComa(rec.gastoUsd)}</div>`}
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

    if (!confirm(`¿Confirmar el Cierre de Caja por ${formatearMilesComa(arq.totalNetoUsdtDia)} USDT (En cuenta Bs.: Bs. ${formatearMilesComa(arq.totalNetoBs)})?`)) return;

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
      for (const [m, r] of arq.porMetodo.entries()) desgloseObj[m] = r.netoUsd;

      await setDoc(doc(refs.cierresCaja(), cierreId), {
        id: cierreId,
        fechaIso: fechaHoyLocal,
        fechaHoraTxt,
        cerradoTs: now,
        totalVentasUsd: arq.totalVentasUsd,
        totalAbonosUsd: arq.totalAbonosUsd,
        totalGastosUsd: arq.totalGastosUsd,
        totalGastosExternosUsd: arq.totalGastosExternosUsd,
        netoCajaUsd: arq.netoCajaUsd,
        totalNetoBs: arq.totalNetoBs,
        totalNetoUsdtDia: arq.totalNetoUsdtDia,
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
  }

  root.querySelector("#btnRecargarCierre").addEventListener("click", () => cargarDatos(true));
  await cargarDatos(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
  };
}
