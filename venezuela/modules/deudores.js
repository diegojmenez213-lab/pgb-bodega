// venezuela/modules/deudores.js
import {
  db,
  getTenantRefs,
  doc,
  getDocs,
  setDoc,
  query,
  where,
  runTransaction,
  normalizarIdVE,
  serverTimestamp,
  obtenerFechaLocalIso,
  procesarArchivoComprobante
} from "../core/db.js";
import { abrirDocumentoPDF } from "./documentos-pdf.js";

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

function labelMonedaDeuda(mon = "USDT") {
  if (mon === "USD_BCV") return "USD BCV";
  if (mon === "EUR_BCV") return "EUR BCV";
  return "USDT";
}

function simboloMoneda(mon = "USDT") {
  return mon === "EUR_BCV" ? "€" : "$";
}

function tasaDeudaEnBs(monedaDeuda, tasas) {
  if (monedaDeuda === "USD_BCV") return Number(tasas.bcvActiva || 0);
  if (monedaDeuda === "EUR_BCV") return Number(tasas.eurActiva || 0);
  return Number(tasas.usdtActiva || tasas.bcvActiva || 0);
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

function obtenerOrigenFavorModo(cliData = {}) {
  const modo = String(cliData.saldoFavorTasaModo || "").toUpperCase();
  if (modo === "USDT" || modo === "BCV" || modo === "EUR") return modo;
  const met = String(cliData.saldoFavorMetodo || "").toLowerCase();
  if (met.includes("usdt") || met.includes("binance") || met.includes("zelle") || met.includes("efectivo usd")) return "USDT";
  if (met.includes("eur")) return "EUR";
  return "BCV";
}

function tasaOrigenFavorEnBs(origenModo, tasas) {
  const tBcv = Number(tasas.bcvActiva || 0);
  const tUsdt = Number(tasas.usdtActiva || 0);
  const tEur = Number(tasas.eurActiva || 0);
  if (origenModo === "USDT") return tUsdt > 0 ? tUsdt : tBcv;
  if (origenModo === "EUR") return tEur > 0 ? tEur : tBcv;
  return tBcv > 0 ? tBcv : tUsdt;
}

function convertirEntreModosTasa(monto, modoOrigen, modoDestino, tasas) {
  const val = Math.max(0, Number(monto || 0));
  if (val <= 0 || modoOrigen === modoDestino) return redondear2(val);
  const tOrig = tasaOrigenFavorEnBs(modoOrigen, tasas);
  const tDest = tasaOrigenFavorEnBs(modoDestino, tasas);
  if (tOrig > 0 && tDest > 0) return redondear2((val * tOrig) / tDest);
  return redondear2(val);
}

function convertirBsAModoFavor(bsMonto, modoFavor, tasas) {
  const bs = Math.max(0, Number(bsMonto || 0));
  if (bs <= 0) return 0;
  const tDest = tasaOrigenFavorEnBs(modoFavor, tasas);
  return tDest > 0 ? redondear2(bs / tDest) : 0;
}

function validarTasaDisponible(metodo, monedaDeuda, tasas, usandoSaldoFavor = false, origenFavorModo = "BCV") {
  const tBcv = Number(tasas.bcvActiva || 0);
  const tUsdt = Number(tasas.usdtActiva || 0);
  const tEur = Number(tasas.eurActiva || 0);
  const tDeuda = tasaDeudaEnBs(monedaDeuda, tasas);

  if (usandoSaldoFavor) {
    if (
      (origenFavorModo === "USDT" && monedaDeuda === "USDT") ||
      (origenFavorModo === "BCV" && monedaDeuda === "USD_BCV") ||
      (origenFavorModo === "EUR" && monedaDeuda === "EUR_BCV")
    ) {
      return;
    }
    const tOrig = tasaOrigenFavorEnBs(origenFavorModo, tasas);
    if (tOrig <= 0 || tDeuda <= 0) {
      throw new Error("Faltan tasas activas para convertir el saldo a favor a la moneda de esta nota. Presiona \"↻ Tasas\".");
    }
    return;
  }

  if (esMetodoBs(metodo) && tDeuda <= 0) {
    throw new Error(`No hay tasa activa para convertir Bs. a ${labelMonedaDeuda(monedaDeuda)}. Presiona "↻ Tasas".`);
  }
  if (esMetodoEur(metodo) && (tEur <= 0 || tDeuda <= 0)) {
    throw new Error("No hay tasa EUR activa para realizar la conversión. Presiona \"↻ Tasas\".");
  }
  if (!esMetodoBs(metodo) && !esMetodoEur(metodo) && monedaDeuda === "EUR_BCV" && (tEur <= 0 || (tUsdt <= 0 && tBcv <= 0))) {
    throw new Error("Faltan tasas activas (USD/EUR) para convertir el abono. Presiona \"↻ Tasas\".");
  }
}

function convertirMontoAMonedaDeudaDesdeBs(bsPuente, monedaDeuda, tasas) {
  const bs = Math.max(0, Number(bsPuente || 0));
  const tasaDest = tasaDeudaEnBs(monedaDeuda, tasas);
  if (tasaDest <= 0) return 0;
  return redondear2(bs / tasaDest);
}

function convertirMontoDeudaABs(montoDeuda, monedaDeuda, tasas) {
  const val = Math.max(0, Number(montoDeuda || 0));
  const tasaDest = tasaDeudaEnBs(monedaDeuda, tasas);
  if (tasaDest <= 0) return 0;
  return redondear2(val * tasaDest);
}

function convertirBsAUsdtReferencia(bsPuente, tasas) {
  const bs = Math.max(0, Number(bsPuente || 0));
  const tUsdt = Number(tasas.usdtActiva || 0);
  if (tUsdt > 0) return redondear2(bs / tUsdt);
  const tRef = Number(tasas.bcvActiva || 0);
  return tRef > 0 ? redondear2(bs / tRef) : 0;
}

function convertirSaldoFavorAMonedaDeuda(montoFavor, monedaDeuda, tasas, origenFavorModo = "BCV") {
  const val = Math.max(0, Number(montoFavor || 0));
  if (
    (origenFavorModo === "USDT" && monedaDeuda === "USDT") ||
    (origenFavorModo === "BCV" && monedaDeuda === "USD_BCV") ||
    (origenFavorModo === "EUR" && monedaDeuda === "EUR_BCV")
  ) {
    return redondear2(val);
  }
  const tOrig = tasaOrigenFavorEnBs(origenFavorModo, tasas);
  const tDest = tasaDeudaEnBs(monedaDeuda, tasas);
  if (tOrig > 0 && tDest > 0) {
    return redondear2((val * tOrig) / tDest);
  }
  return redondear2(val);
}

function convertirMonedaDeudaASaldoFavor(montoDeuda, monedaDeuda, tasas, origenFavorModo = "BCV") {
  const val = Math.max(0, Number(montoDeuda || 0));
  if (
    (origenFavorModo === "USDT" && monedaDeuda === "USDT") ||
    (origenFavorModo === "BCV" && monedaDeuda === "USD_BCV") ||
    (origenFavorModo === "EUR" && monedaDeuda === "EUR_BCV")
  ) {
    return redondear2(val);
  }
  const tDest = tasaDeudaEnBs(monedaDeuda, tasas);
  const tOrig = tasaOrigenFavorEnBs(origenFavorModo, tasas);
  if (tDest > 0 && tOrig > 0) {
    return redondear2((val * tDest) / tOrig);
  }
  return redondear2(val);
}

function calcularConversionPuente(montoIngresado, metodo, monedaDeuda, tasas) {
  const val = Math.max(0, Number(montoIngresado || 0));

  let bsPuente = 0;
  if (esMetodoBs(metodo)) {
    bsPuente = val;
  } else if (esMetodoEur(metodo)) {
    const tEur = Number(tasas.eurActiva || 0);
    bsPuente = tEur > 0 ? val * tEur : 0;
  } else {
    const tUsdt = Number(tasas.usdtActiva || tasas.bcvActiva || 0);
    bsPuente = tUsdt > 0 ? val * tUsdt : 0;
  }

  let descuentoDeuda = 0;
  if (!esMetodoBs(metodo) && !esMetodoEur(metodo) && monedaDeuda === "USDT") {
    descuentoDeuda = redondear2(val);
  } else if (esMetodoEur(metodo) && monedaDeuda === "EUR_BCV") {
    descuentoDeuda = redondear2(val);
  } else if (bsPuente > 0) {
    descuentoDeuda = convertirMontoAMonedaDeudaDesdeBs(bsPuente, monedaDeuda, tasas);
  } else if (!esMetodoBs(metodo) && !esMetodoEur(metodo) && monedaDeuda !== "EUR_BCV") {
    descuentoDeuda = redondear2(val);
  }

  let equivalenteUsd = 0;
  if (!esMetodoBs(metodo) && !esMetodoEur(metodo)) {
    equivalenteUsd = redondear2(val);
  } else if (bsPuente > 0) {
    equivalenteUsd = convertirBsAUsdtReferencia(bsPuente, tasas);
  } else {
    equivalenteUsd = redondear2(val);
  }

  return {
    descuentoDeuda,
    equivalenteUsd,
    montoBsReal: redondear2(bsPuente),
    montoOriginal: redondear2(val),
    etiqueta: labelMonedaDeuda(monedaDeuda)
  };
}

function convertirEntreMetodos(montoOrigen, metodoOrigen, metodoDestino, tasas) {
  const val = Math.max(0, Number(montoOrigen || 0));
  if (metodoOrigen === metodoDestino) return redondear2(val);

  let bsPuente = 0;
  if (esMetodoBs(metodoOrigen)) {
    bsPuente = val;
  } else if (esMetodoEur(metodoOrigen)) {
    const tEur = Number(tasas.eurActiva || 0);
    if (tEur <= 0) return redondear2(val);
    bsPuente = val * tEur;
  } else {
    const tUsdt = Number(tasas.usdtActiva || tasas.bcvActiva || 0);
    if (tUsdt <= 0) return redondear2(val);
    bsPuente = val * tUsdt;
  }

  if (esMetodoBs(metodoDestino)) return redondear2(bsPuente);
  if (esMetodoEur(metodoDestino)) {
    const tEur = Number(tasas.eurActiva || 0);
    return tEur > 0 ? redondear2(bsPuente / tEur) : redondear2(val);
  }
  const tUsdt = Number(tasas.usdtActiva || tasas.bcvActiva || 0);
  return tUsdt > 0 ? redondear2(bsPuente / tUsdt) : redondear2(val);
}

function calcularMontoExactoParaSaldar(saldoDeuda, metodo, monedaDeuda, tasas) {
  if (!esMetodoBs(metodo) && !esMetodoEur(metodo) && monedaDeuda === "USDT") {
    return redondear2(Number(saldoDeuda || 0));
  }
  if (esMetodoEur(metodo) && monedaDeuda === "EUR_BCV") {
    return redondear2(Number(saldoDeuda || 0));
  }
  const bsNecesarios = convertirMontoDeudaABs(saldoDeuda, monedaDeuda, tasas);
  if (bsNecesarios <= 0) return redondear2(Number(saldoDeuda || 0));
  if (esMetodoBs(metodo)) return redondear2(bsNecesarios);
  if (esMetodoEur(metodo)) {
    const tEur = Number(tasas.eurActiva || 0);
    return tEur > 0 ? redondear2(bsNecesarios / tEur) : redondear2(Number(saldoDeuda || 0));
  }
  const tUsdt = Number(tasas.usdtActiva || tasas.bcvActiva || 0);
  return tUsdt > 0 ? redondear2(bsNecesarios / tUsdt) : redondear2(Number(saldoDeuda || 0));
}

function equivalenciasTexto(montoFavor, tasas, origenFavorModo = "BCV") {
  const val = Number(montoFavor || 0);
  const bcv = Number(tasas.bcvActiva || tasas.bcvHoy || 0);
  const usdt = Number(tasas.usdtActiva || tasas.usdt || 0);
  const eur = Number(tasas.eurActiva || tasas.eur || 0);
  const tOrig = tasaOrigenFavorEnBs(origenFavorModo, tasas);
  const bsBase = tOrig > 0 ? val * tOrig : 0;

  const partes = [];
  if (bsBase > 0) partes.push(`Bs. ${formatearMilesComa(bsBase)}`);
  if (origenFavorModo === "USDT") {
    partes.push(`${formatearMilesComa(val)} USDT`);
  } else {
    const valUsdt = bsBase > 0 && usdt > 0 ? bsBase / usdt : val;
    partes.push(`${formatearMilesComa(valUsdt)} USDT`);
  }
  if (bsBase > 0 && eur > 0) partes.push(`€ ${formatearMilesComa(bsBase / eur)}`);
  else if (bcv > 0 && eur > 0) partes.push(`€ ${formatearMilesComa((val * bcv) / eur)}`);
  return partes.join(" • ");
}

function diasTranscurridos(nota, ahora = Date.now()) {
  const baseTs = Number(nota.creadoTs || 0);
  if (!baseTs) return 0;
  return Math.max(0, Math.floor((ahora - baseTs) / 86400000));
}

function diasRestantesVencimiento(nota, ahora = Date.now()) {
  const plazo = Math.max(1, Number(nota.diasCredito || 15));
  const baseTs = Number(nota.creadoTs || 0);
  const venceTs = Number(nota.venceTs || (baseTs ? baseTs + plazo * 86400000 : 0));
  if (!venceTs) return plazo;
  return (venceTs - ahora) / 86400000;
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

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);

  root.innerHTML = `
    <div id="deudoresWrap" class="space-y-4 max-w-6xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Cuentas por Cobrar</h1>
          <p class="text-xs text-slate-500">Abonos multimoneda (USDT, USD BCV, EUR BCV) con el Bolívar como puente, comprobantes y cascada FIFO.</p>
        </div>
        <div class="flex flex-wrap gap-2 text-xs font-extrabold">
          <div class="px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 font-mono-ve">
            Total por Cobrar: <span id="sumTotalDeudaUsd">0 USDT</span>
          </div>
          <div id="pillPorVencer" class="hidden px-3 py-1.5 rounded-xl bg-sky-50 border border-sky-200 text-sky-800 font-mono-ve">
            Por vencer ≤3d: <span id="sumPorVencer">0</span>
          </div>
          <div id="pillVencidas" class="hidden px-3 py-1.5 rounded-xl bg-amber-100 border border-amber-300 text-amber-900 font-mono-ve">
            Vencidas: <span id="sumVencidas">0</span>
          </div>
          <div id="pillCriticos30" class="hidden px-3 py-1.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 font-mono-ve">
            +30d: <span id="sumCriticos30">0</span>
          </div>
        </div>
      </div>

      <div class="ve-card p-3 flex flex-wrap items-center justify-between gap-2">
        <input id="busqDeudor" type="text" placeholder="Buscar cliente por nombre o cédula/RIF..." class="flex-1 min-w-[200px] bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />
        <div class="flex flex-wrap items-center gap-3 text-xs font-bold text-slate-700 px-1">
          <label class="flex items-center gap-1.5 cursor-pointer">
            <input id="chkPorVencer" type="checkbox" />
            Por vencer (≤3d)
          </label>
          <label class="flex items-center gap-1.5 cursor-pointer">
            <input id="chkVencidas" type="checkbox" />
            Vencidas
          </label>
          <label class="flex items-center gap-1.5 cursor-pointer">
            <input id="chkSolo30Dias" type="checkbox" />
            +30 días
          </label>
        </div>
      </div>

      <div id="listaDeudores" class="space-y-2.5">
        <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">Cargando cuentas por cobrar...</div>
      </div>
    </div>
  `;

  const wrapEl = root.querySelector("#deudoresWrap");
  let ultimaListaNotas = [];
  let gruposDeudores = [];
  let clientesMap = new Map();
  let procesandoAbono = false;
  const expandidos = new Set();
  const abonosAbiertos = new Set();
  const capturesPendientes = new Map();
  const metodoSeleccionadoRow = new Map();
  const montoRowDraft = new Map();
  const refRowDraft = new Map();

  const busqEl = root.querySelector("#busqDeudor");
  const porVencerEl = root.querySelector("#chkPorVencer");
  const vencidasEl = root.querySelector("#chkVencidas");
  const solo30El = root.querySelector("#chkSolo30Dias");
  const contEl = root.querySelector("#listaDeudores");

  function construirGrupos(notasRaw) {
    const ahora = Date.now();
    const tasas = getTasaActiva(state);
    const mapa = new Map();

    for (const n of notasRaw) {
      if (n.anulada) continue;
      const saldo = Number(n.saldoPendienteUsd ?? (n.esCredito ? n.totalUsd : 0) ?? 0);
      if (saldo <= 0.01) continue;

      const monCred = n.monedaCredito || "USDT";
      const docId = normalizarIdVE(n.cliente?.documento || "") || "V-00000000";
      const nombreCli = (n.cliente?.nombre || "").trim() || "Consumidor Final";
      const dias = diasTranscurridos(n, ahora);
      const plazo = Math.max(1, Number(n.diasCredito || 15));
      const diasRest = diasRestantesVencimiento(n, ahora);
      const vencida = diasRest < 0 || dias > plazo;
      const porVencer = !vencida && diasRest <= 3;

      if (!mapa.has(docId)) {
        const cliData = clientesMap.get(docId) || {};
        mapa.set(docId, {
          documento: docId,
          nombre: cliData.nombre || nombreCli,
          saldoFavorUsd: Number(cliData.saldoAFavorUsd || 0),
          saldoFavorMetodo: cliData.saldoFavorMetodo || "",
          saldoFavorTasaModo: obtenerOrigenFavorModo(cliData),
          limiteCreditoUsd: Number(cliData.limiteCreditoUsd || 0),
          totalSaldoUsd: 0,
          totalSaldoBs: 0,
          saldosPorMoneda: { USDT: 0, USD_BCV: 0, EUR_BCV: 0 },
          maxDias: 0,
          tienePorVencer: false,
          tieneVencida: false,
          tieneMas30: false,
          notas: []
        });
      }

      const g = mapa.get(docId);
      if (nombreCli && g.nombre === "Consumidor Final") g.nombre = nombreCli;
      g.saldosPorMoneda[monCred] = redondear2((g.saldosPorMoneda[monCred] || 0) + saldo);

      const bsNota = convertirMontoDeudaABs(saldo, monCred, tasas);
      const usdtRefNota = monCred === "USDT"
        ? redondear2(saldo)
        : (bsNota > 0 ? convertirBsAUsdtReferencia(bsNota, tasas) : redondear2(saldo));
      g.totalSaldoBs = redondear2(g.totalSaldoBs + bsNota);
      g.totalSaldoUsd = redondear2(g.totalSaldoUsd + usdtRefNota);

      g.maxDias = Math.max(g.maxDias, dias);
      if (porVencer) g.tienePorVencer = true;
      if (vencida) g.tieneVencida = true;
      if (dias >= 30) g.tieneMas30 = true;

      g.notas.push({
        ...n,
        monedaCredito: monCred,
        saldoPendienteUsd: saldo,
        diasTranscurridos: dias,
        plazoDias: plazo,
        diasRestantes: diasRest,
        vencida,
        porVencer
      });
    }

    return Array.from(mapa.values())
      .map((g) => {
        g.notas.sort((a, b) => (a.creadoTs || 0) - (b.creadoTs || 0));
        return g;
      })
      .sort((a, b) => b.totalSaldoUsd - a.totalSaldoUsd);
  }

  function formatearResumenMonedasGrupo(g) {
    const partes = [];
    const usdt = Number(g.saldosPorMoneda?.USDT || 0);
    const usdBcv = Number(g.saldosPorMoneda?.USD_BCV || 0);
    const eurBcv = Number(g.saldosPorMoneda?.EUR_BCV || 0);
    if (usdt > 0.01) partes.push(`${formatearMilesComa(usdt)} USDT`);
    if (usdBcv > 0.01) partes.push(`$${formatearMilesComa(usdBcv)} BCV`);
    if (eurBcv > 0.01) partes.push(`€${formatearMilesComa(eurBcv)}`);
    if (partes.length === 1) {
      if (eurBcv > 0.01) return `€${formatearMilesComa(eurBcv)}`;
      if (usdt > 0.01) return `${formatearMilesComa(usdt)} USDT`;
      return `$${formatearMilesComa(usdBcv)}`;
    }
    return partes.join(" + ") || `${formatearMilesComa(g.totalSaldoUsd)} USDT`;
  }

  function actualizarPreviewFila(rowEl, monedaDeuda) {
    const tasas = getTasaActiva(state);
    const rkey = rowEl.dataset.rkey || "";
    const metodo = metodoSeleccionadoRow.get(rkey) || "Efectivo USD";
    const inp = rowEl.querySelector(".inp-abono, .inp-monto-fifo");
    const lblPrev = rowEl.querySelector(".lbl-conv-abono");
    const badgeUni = rowEl.querySelector(".badge-unidad-abono");
    if (!inp || !lblPrev) return;

    const monto = parsearNumeroConComa(inp.value);

    if (badgeUni) {
      badgeUni.textContent = esMetodoBs(metodo) ? "Bs." : (esMetodoEur(metodo) ? "€" : "$");
    }

    if (monto <= 0) {
      lblPrev.textContent = "";
      return;
    }

    try {
      validarTasaDisponible(metodo, monedaDeuda, tasas, false);
    } catch (err) {
      lblPrev.textContent = `⚠️ ${err.message}`;
      return;
    }

    if (rowEl.classList.contains("fila-fifo-wrap")) {
      const docId = decodeURIComponent(rowEl.closest("[data-doc]")?.dataset.doc || "");
      const grupo = gruposDeudores.find((g) => g.documento === docId);
      const conv0 = calcularConversionPuente(monto, metodo, monedaDeuda, tasas);
      let bsRestante = conv0.montoBsReal;
      let totalDescontado = 0;
      for (const n of (grupo?.notas || [])) {
        if (bsRestante <= 0.01) break;
        const nMon = n.monedaCredito || "USDT";
        const bsNecesarios = convertirMontoDeudaABs(n.saldoPendienteUsd, nMon, tasas);
        if (bsNecesarios <= 0) continue;
        const bsAplicados = Math.min(bsRestante, bsNecesarios);
        totalDescontado = redondear2(totalDescontado + convertirMontoAMonedaDeudaDesdeBs(bsAplicados, nMon, tasas));
        bsRestante = redondear2(bsRestante - bsAplicados);
      }
      lblPrev.textContent = `Puente: Bs. ${formatearMilesComa(conv0.montoBsReal)} • Cubre aprox. ${formatearMilesComa(totalDescontado)} en notas${bsRestante > 0.05 ? ` (Sobra Bs. ${formatearMilesComa(bsRestante)})` : ""}`;
      return;
    }

    const conv = calcularConversionPuente(monto, metodo, monedaDeuda, tasas);
    const simboloDeuda = simboloMoneda(monedaDeuda);
    lblPrev.textContent = `Descuenta: ${simboloDeuda}${formatearMilesComa(conv.descuentoDeuda)} (${conv.etiqueta})${esMetodoBs(metodo) ? "" : ` • Puente: Bs. ${formatearMilesComa(conv.montoBsReal)}`}`;
  }

  function renderBotonesMetodoAb(rkey, metActivo, esFifo = false) {
    return `
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-1 w-full">
        ${METODOS_PAGO.map((m) => {
          const act = m === metActivo;
          const clsAct = esFifo
            ? "bg-indigo-700 border-indigo-700 text-white"
            : "bg-slate-950 border-slate-950 text-white";
          return `
            <button type="button" data-rkey="${escaparHtml(rkey)}" data-met="${escaparHtml(m)}" class="btn-pick-met-ab py-1.5 px-2 rounded-lg border text-[10px] font-extrabold truncate cursor-pointer transition ${act ? clsAct : "bg-white border-slate-300 hover:border-slate-500 text-slate-800"}">
              ${escaparHtml(m)}
            </button>
          `;
        }).join("")}
      </div>
    `;
  }

  function render() {
    if (!wrapEl.isConnected) return;
    const q = busqEl.value.trim().toLowerCase();
    const fPorVencer = porVencerEl.checked;
    const fVencidas = vencidasEl.checked;
    const fSolo30 = solo30El.checked;

    const totalCartera = redondear2(gruposDeudores.reduce((acc, g) => acc + g.totalSaldoUsd, 0));
    const cntPorVencer = gruposDeudores.filter((g) => g.tienePorVencer).length;
    const cntVencidas = gruposDeudores.filter((g) => g.tieneVencida).length;
    const cntCriticos30 = gruposDeudores.filter((g) => g.tieneMas30).length;

    root.querySelector("#sumTotalDeudaUsd").textContent = `${formatearMilesComa(totalCartera)} USDT`;

    const pPv = root.querySelector("#pillPorVencer");
    if (cntPorVencer > 0) { pPv.classList.remove("hidden"); root.querySelector("#sumPorVencer").textContent = String(cntPorVencer); }
    else pPv.classList.add("hidden");

    const pVe = root.querySelector("#pillVencidas");
    if (cntVencidas > 0) { pVe.classList.remove("hidden"); root.querySelector("#sumVencidas").textContent = String(cntVencidas); }
    else pVe.classList.add("hidden");

    const p30 = root.querySelector("#pillCriticos30");
    if (cntCriticos30 > 0) { p30.classList.remove("hidden"); root.querySelector("#sumCriticos30").textContent = String(cntCriticos30); }
    else p30.classList.add("hidden");

    const filtrados = gruposDeudores.filter((g) => {
      if (fSolo30 && !g.tieneMas30) return false;
      if (fVencidas && !g.tieneVencida) return false;
      if (fPorVencer && !g.tienePorVencer) return false;
      if (q && !`${g.nombre} ${g.documento}`.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!filtrados.length) {
      contEl.innerHTML = `<div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No hay cuentas pendientes con ese filtro.</div>`;
      return;
    }

    const tasas = getTasaActiva(state);

    contEl.innerHTML = filtrados.map((g) => {
      const abierta = expandidos.has(g.documento);
      const bsTotal = g.totalSaldoBs > 0 ? `Bs. ${formatearMilesComa(g.totalSaldoBs)}` : "";
      const capFifoKey = `fifo::${g.documento}`;
      const capFifo = capturesPendientes.get(capFifoKey);
      const monedaPrimeraNota = g.notas[0]?.monedaCredito || "USDT";
      const resumenDeudaTxt = formatearResumenMonedasGrupo(g);
      const metFifoAct = metodoSeleccionadoRow.get(capFifoKey) || "Efectivo USD";
      const valFifoMostrar = montoRowDraft.has(capFifoKey)
        ? montoRowDraft.get(capFifoKey)
        : formatearMilesComa(g.totalSaldoUsd);
      const refFifoMostrar = refRowDraft.get(capFifoKey) || "";
      const favorEtiqueta = g.saldoFavorTasaModo === "USDT"
        ? `${formatearMilesComa(g.saldoFavorUsd)} USDT`
        : (g.saldoFavorTasaModo === "EUR" ? `€${formatearMilesComa(g.saldoFavorUsd)}` : `$${formatearMilesComa(g.saldoFavorUsd)}`);

      return `
        <div class="ve-card p-3.5 space-y-3" data-doc="${encodeURIComponent(g.documento)}">
          <div class="btn-toggle-cli flex items-center justify-between gap-3 cursor-pointer select-none">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-sm font-extrabold text-slate-900 truncate">${escaparHtml(g.nombre)}</span>
                <span class="font-mono-ve text-[11px] font-bold px-2 py-0.5 rounded-lg bg-slate-100 text-slate-700">${escaparHtml(g.documento)}</span>
                <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full ${g.notas.length > 1 ? "bg-indigo-100 text-indigo-800" : "bg-slate-100 text-slate-600"}">${g.notas.length} ${g.notas.length === 1 ? "nota" : "notas"}</span>
                ${g.tieneMas30 ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">+30 días</span>` : ""}
                ${!g.tieneMas30 && g.tieneVencida ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">Vencida</span>` : ""}
                ${!g.tieneVencida && g.tienePorVencer ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-100 text-sky-800">Por vencer ≤3d</span>` : ""}
                ${g.limiteCreditoUsd > 0 ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-900">Tope: $${formatearMilesComa(g.limiteCreditoUsd)}</span>` : ""}
                ${g.saldoFavorUsd > 0.01 ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">A favor: ${favorEtiqueta}</span>` : ""}
              </div>
              <div class="text-[11px] text-slate-500 mt-0.5">
                Mayor antigüedad: <strong class="text-slate-700">${g.maxDias}d</strong> • Toca para ${abierta ? "ocultar" : "ver y abonar"} facturas
              </div>
            </div>

            <div class="text-right shrink-0">
              <div class="text-[10px] font-extrabold uppercase text-slate-400">Deuda Total</div>
              <div class="font-mono-ve text-base font-extrabold text-rose-700">${escaparHtml(resumenDeudaTxt)}</div>
              ${bsTotal ? `<div class="font-mono-ve text-[10px] font-bold text-slate-500">${bsTotal}</div>` : ""}
            </div>
          </div>

          <div class="${abierta ? "" : "hidden"} pt-3 border-t border-slate-200 space-y-2.5">
            <div class="p-2.5 rounded-xl bg-amber-50/60 border border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span class="font-bold text-amber-950">
                Límite de crédito: <strong class="font-mono-ve">${g.limiteCreditoUsd > 0 ? `$${formatearMilesComa(g.limiteCreditoUsd)}` : "Sin límite"}</strong>
              </span>
              <div class="flex items-center gap-1.5">
                <input type="text" inputmode="decimal" value="${formatearMilesComa(g.limiteCreditoUsd)}" class="inp-lim-cli w-24 bg-white border border-amber-300 rounded-lg px-2 py-1 text-xs font-mono-ve font-bold text-right" title="0 = Sin límite" />
                <button type="button" class="btn-save-lim px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-extrabold cursor-pointer">
                  Guardar tope
                </button>
              </div>
            </div>

            ${g.saldoFavorUsd > 0.01 ? `
              <div class="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-[11px] text-emerald-900">
                <strong>Saldo a favor disponible: ${favorEtiqueta}${g.saldoFavorMetodo ? ` (${escaparHtml(g.saldoFavorMetodo)})` : ""}</strong>
                <span class="font-mono-ve ml-1">(${equivalenciasTexto(g.saldoFavorUsd, tasas, g.saldoFavorTasaModo)})</span>
              </div>
            ` : ""}

            ${g.notas.length > 1 ? `
              <div class="fila-fifo-wrap p-3 rounded-xl bg-indigo-50/70 border border-indigo-200 space-y-2" data-rkey="${escaparHtml(capFifoKey)}" data-moneda="${monedaPrimeraNota}">
                <div class="text-[11px] font-extrabold text-indigo-950">
                  ⚡ Abono Global en Cascada (FIFO) — paga desde la nota más vieja a la más nueva (puente en Bs.)
                </div>
                ${renderBotonesMetodoAb(capFifoKey, metFifoAct, true)}
                <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
                  <input type="text" value="${escaparHtml(refFifoMostrar)}" placeholder="Ref." class="inp-ref-fifo w-20 bg-white border border-indigo-300 rounded-lg px-2 py-1 text-[11px] font-mono-ve font-bold" />
                  <div class="flex items-center bg-white border border-indigo-300 rounded-lg overflow-hidden">
                    <span class="badge-unidad-abono px-1.5 text-[10px] font-extrabold text-slate-500 bg-slate-50">$</span>
                    <input type="text" inputmode="decimal" value="${escaparHtml(valFifoMostrar)}" class="inp-monto-fifo w-28 px-2 py-1 text-xs font-mono-ve font-bold text-right outline-none" />
                  </div>
                  <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" class="inp-cap-abono hidden" data-capkey="${encodeURIComponent(capFifoKey)}" />
                  <button type="button" class="btn-adj-cap-abono px-2 py-1 rounded-lg bg-white border border-indigo-300 text-indigo-900 text-[11px] font-extrabold cursor-pointer" data-capkey="${encodeURIComponent(capFifoKey)}">
                    ${capFifo ? "✓ Cap" : "📎"}
                  </button>
                  <button type="button" class="btn-abono-fifo px-3 py-1.5 rounded-lg bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-extrabold cursor-pointer">
                    Aplicar Abono Global
                  </button>
                </div>
                <div class="lbl-conv-abono text-[10px] font-mono-ve font-extrabold text-indigo-900"></div>
              </div>
            ` : ""}

            ${g.notas.map((n) => {
              const folioStr = n.folio || n.id;
              const claveNota = `${g.documento}::${folioStr}`;
              const verAbonos = abonosAbiertos.has(claveNota);
              const abonos = Array.isArray(n.abonos) ? n.abonos : [];
              const monCred = n.monedaCredito || "USDT";
              const capKey = `nota::${claveNota}`;
              const capNota = capturesPendientes.get(capKey);
              const metNotaAct = metodoSeleccionadoRow.get(capKey) || "Efectivo USD";
              const simboloMon = simboloMoneda(monCred);
              const valNotaMostrar = montoRowDraft.has(capKey)
                ? montoRowDraft.get(capKey)
                : formatearMilesComa(n.saldoPendienteUsd);
              const refNotaMostrar = refRowDraft.get(capKey) || "";

              const badgeEstado = n.diasTranscurridos >= 30
                ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">+30d (${n.diasTranscurridos}d / ${n.plazoDias}d)</span>`
                : (n.vencida
                  ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">Vencida (${n.diasTranscurridos}d / ${n.plazoDias}d)</span>`
                  : (n.porVencer
                    ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-100 text-sky-800">Por vencer en ${Math.max(0, Math.ceil(n.diasRestantes))}d</span>`
                    : `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">${n.diasTranscurridos}d / plazo ${n.plazoDias}d</span>`));

              return `
                <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2" data-folio="${escaparHtml(folioStr)}" data-rkey="${escaparHtml(capKey)}" data-moneda="${monCred}">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-mono-ve text-xs font-extrabold text-slate-900">Nota #${escaparHtml(folioStr)}</span>
                      <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">${labelMonedaDeuda(monCred)}</span>
                      <span class="text-[11px] text-slate-500">${escaparHtml(n.fechaIso || "")}</span>
                      ${badgeEstado}
                    </div>
                    <div class="font-mono-ve text-xs font-extrabold text-slate-900">
                      Saldo: <span class="text-rose-700">${simboloMon}${formatearMilesComa(n.saldoPendienteUsd)}</span>
                      <span class="text-slate-400 font-normal">/ ${simboloMon}${formatearMilesComa(n.totalUsd)}</span>
                    </div>
                  </div>

                  ${renderBotonesMetodoAb(capKey, metNotaAct, false)}

                  <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <input type="text" value="${escaparHtml(refNotaMostrar)}" placeholder="Ref." class="inp-ref-abono w-20 bg-white border border-slate-300 rounded-lg px-2 py-1 text-[11px] font-mono-ve font-bold" />
                      <div class="flex items-center bg-white border border-slate-300 rounded-lg overflow-hidden">
                        <span class="badge-unidad-abono px-1.5 text-[10px] font-extrabold text-slate-500 bg-slate-50">$</span>
                        <input
                          type="text"
                          inputmode="decimal"
                          value="${escaparHtml(valNotaMostrar)}"
                          class="inp-abono w-28 px-2 py-1 text-xs font-mono-ve font-bold text-right outline-none"
                        />
                      </div>
                      <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" class="inp-cap-abono hidden" data-capkey="${encodeURIComponent(capKey)}" />
                      <button type="button" class="btn-adj-cap-abono px-2 py-1 rounded-lg bg-white border border-slate-300 text-slate-700 text-[11px] font-extrabold cursor-pointer" data-capkey="${encodeURIComponent(capKey)}" title="Adjuntar comprobante">
                        ${capNota ? "✓ Cap" : "📎"}
                      </button>
                      <button type="button" class="btn-abonar px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">
                        Registrar Abono
                      </button>
                      <button type="button" class="btn-saldar px-2.5 py-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
                        Saldar
                      </button>
                      ${g.saldoFavorUsd > 0.01 ? `
                        <button type="button" class="btn-usar-favor px-2.5 py-1.5 rounded-lg bg-emerald-100 hover:bg-emerald-200 text-emerald-900 text-xs font-extrabold cursor-pointer">
                          Usar saldo a favor
                        </button>
                      ` : ""}
                    </div>
                    <div class="flex items-center gap-1.5">
                      <button type="button" class="btn-hist-abonos px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700 text-[11px] font-bold cursor-pointer">
                        Abonos (${abonos.length})
                      </button>
                      <button type="button" class="btn-ver-nota px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700 text-[11px] font-bold cursor-pointer">
                        PDF Nota
                      </button>
                    </div>
                  </div>
                  <div class="lbl-conv-abono text-[10px] font-mono-ve font-extrabold text-emerald-800"></div>

                  <div class="${verAbonos ? "" : "hidden"} pt-2 border-t border-slate-200 space-y-1">
                    <div class="text-[10px] font-extrabold uppercase text-slate-400">Historial de Abonos</div>
                    ${abonos.length
                      ? abonos.map((ab) => {
                        const eqTxt = ab.montoUsdEquivalente !== undefined && Number(ab.montoUsdEquivalente) > 0
                          ? ` • ~${formatearMilesComa(ab.montoUsdEquivalente)} USDT`
                          : "";
                        const tasaTxt = Number(ab.tasaUsdtUsada || 0) > 0
                          ? ` • Tasa USDT: ${formatearMilesComa(ab.tasaUsdtUsada)}`
                          : (Number(ab.tasaBcvUsada || 0) > 0 ? ` • Tasa BCV: ${formatearMilesComa(ab.tasaBcvUsada)}` : "");
                        return `
                          <div class="flex items-center justify-between gap-2 text-[11px] bg-white px-2.5 py-1.5 rounded-lg border border-slate-200/80">
                            <span class="font-mono-ve text-slate-600">
                              ${escaparHtml(ab.fechaHoraTxt || formatearFechaHora(ab.ts, ab.fechaIso))} • <strong class="text-slate-800">${escaparHtml(ab.metodo || "Efectivo USD")}</strong>${ab.referencia ? ` (Ref: ${escaparHtml(ab.referencia)})` : ""}${ab.montoBs > 0 && esMetodoBs(ab.metodo) ? ` • Bs. ${formatearMilesComa(ab.montoBs)}` : ""}${eqTxt}${tasaTxt} • ${escaparHtml(ab.usuario || "Admin")}
                            </span>
                            <span class="font-mono-ve font-extrabold text-emerald-700">+${simboloMon}${formatearMilesComa(ab.montoUsd)}</span>
                          </div>
                        `;
                      }).join("")
                      : `<div class="text-[11px] text-slate-400">Sin abonos registrados aún en esta nota.</div>`}
                  </div>
                </div>
              `;
            }).join("")}
          </div>
        </div>
      `;
    }).join("");

    contEl.querySelectorAll("[data-folio], .fila-fifo-wrap").forEach((row) => {
      actualizarPreviewFila(row, row.dataset.moneda || "USDT");
    });
  }

  async function aplicarAbono(docId, folio, montoIngresado, metodo = "Efectivo USD", referencia = "", usandoSaldoFavor = false, captureDraft = null) {
    if (procesandoAbono) return;
    const grupo = gruposDeudores.find((g) => g.documento === docId);
    const nota = grupo?.notas.find((n) => (n.folio || n.id) === folio);
    if (!nota) return;

    const monto = Math.max(0, Number(montoIngresado || 0));
    if (monto <= 0) return alert("Ingresa un monto mayor a 0.");

    const tasas = getTasaActiva(state);
    const monCred = nota.monedaCredito || "USDT";
    const origenFavorModo = grupo.saldoFavorTasaModo || "BCV";

    try {
      validarTasaDisponible(metodo, monCred, tasas, usandoSaldoFavor, origenFavorModo);
    } catch (err) {
      return alert(err.message);
    }

    procesandoAbono = true;
    try {
      const now = Date.now();
      const fechaHoyIso = obtenerFechaLocalIso(now);
      const jornadaId = state.empresa?.jornadaActivaId || fechaHoyIso;

      const conv = usandoSaldoFavor
        ? {
            descuentoDeuda: convertirSaldoFavorAMonedaDeuda(monto, monCred, tasas, origenFavorModo),
            equivalenteUsd: redondear2(monto),
            montoBsReal: 0,
            montoOriginal: redondear2(monto)
          }
        : calcularConversionPuente(monto, metodo, monCred, tasas);

      if (conv.descuentoDeuda <= 0) {
        throw new Error("No se pudo calcular la conversión del abono. Verifica las tasas activas.");
      }

      let comprobanteId = "";
      if (captureDraft?.dataUrl) {
        comprobanteId = `COMP-ABO-${folio}-${now}`;
        await setDoc(doc(refs.comprobantes(), comprobanteId), {
          id: comprobanteId,
          origenTipo: "abono",
          notaId: nota.id,
          folio,
          metodo,
          montoUsd: conv.equivalenteUsd,
          montoEnMonedaDeuda: conv.descuentoDeuda,
          monedaDeuda: monCred,
          montoBs: conv.montoBsReal,
          tasaBcvUsada: Number(tasas.bcvActiva || 0),
          tasaUsdtUsada: Number(tasas.usdtActiva || 0),
          tasaEurUsada: Number(tasas.eurActiva || 0),
          referencia: String(referencia || "").trim(),
          tipoArchivo: captureDraft.tipo,
          nombreArchivo: captureDraft.nombreArchivo,
          kb: captureDraft.kb,
          dataUrl: captureDraft.dataUrl,
          clienteNombre: grupo.nombre,
          clienteDoc: docId,
          creadoTs: now,
          fechaIso: fechaHoyIso,
          usuario: state.sesion?.usuario || "Administrador",
          creadoEn: serverTimestamp()
        });
      }

      const notaRef = doc(refs.notasEntrega(), nota.id);
      const esClienteReal = Boolean(docId && docId !== "V-00000000");
      const cliRef = esClienteReal ? doc(refs.clientes(), docId) : null;
      const tasaModoSobrepago = esMetodoBs(metodo)
        ? (Number(tasas.bcvActiva || 0) > 0 ? "BCV" : "USDT")
        : (esMetodoEur(metodo) ? "EUR" : "USDT");

      const { sobrepagoEnFavorFinal } = await runTransaction(db, async (tx) => {
        const notaSnap = await tx.get(notaRef);
        if (!notaSnap.exists()) throw new Error("La nota ya no existe.");
        const nData = notaSnap.data();
        if (nData.anulada) throw new Error("No se puede abonar a una nota anulada.");

        const saldoActual = Number(nData.saldoPendienteUsd ?? (nData.esCredito ? nData.totalUsd : 0) ?? 0);
        if (saldoActual <= 0.01) throw new Error("Esta nota ya se encuentra saldada.");

        let actualFavor = 0;
        let origenFavorReal = origenFavorModo;
        let metodoFavorReal = "";
        if (cliRef) {
          const cliSnap = await tx.get(cliRef);
          const cliData = cliSnap.data() || {};
          actualFavor = Number(cliData.saldoAFavorUsd || 0);
          origenFavorReal = obtenerOrigenFavorModo(cliData);
          metodoFavorReal = cliData.saldoFavorMetodo || "";
        }

        const maxDescuentoPorFavor = usandoSaldoFavor
          ? convertirSaldoFavorAMonedaDeuda(actualFavor, monCred, tasas, origenFavorReal)
          : conv.descuentoDeuda;
        const montoEfectivo = usandoSaldoFavor
          ? Math.min(conv.descuentoDeuda, maxDescuentoPorFavor)
          : conv.descuentoDeuda;

        if (montoEfectivo <= 0.009) throw new Error("El monto a descontar es insuficiente.");

        const abonoAplicadoANota = redondear2(Math.min(saldoActual, montoEfectivo));
        const abonoUsdEquivAplicado = usandoSaldoFavor
          ? redondear2(Math.min(actualFavor, convertirMonedaDeudaASaldoFavor(abonoAplicadoANota, monCred, tasas, origenFavorReal)))
          : redondear2(conv.equivalenteUsd * Math.min(1, abonoAplicadoANota / montoEfectivo));

        const diff = redondear2(montoEfectivo - saldoActual);
        const sobrepagoEnMoneda = usandoSaldoFavor || diff <= 0.05 ? 0 : diff;
        let sobrepagoUsdRef = 0;
        let sobrepagoEnFavor = 0;

        if (sobrepagoEnMoneda > 0) {
          const bsSobrante = convertirMontoDeudaABs(sobrepagoEnMoneda, monCred, tasas);
          if (!esMetodoBs(metodo) && !esMetodoEur(metodo) && monCred === "USDT") {
            sobrepagoUsdRef = sobrepagoEnMoneda;
            sobrepagoEnFavor = sobrepagoEnMoneda;
          } else if (esMetodoEur(metodo) && monCred === "EUR_BCV") {
            sobrepagoUsdRef = sobrepagoEnMoneda;
            sobrepagoEnFavor = sobrepagoEnMoneda;
          } else {
            sobrepagoUsdRef = bsSobrante > 0
              ? convertirBsAUsdtReferencia(bsSobrante, tasas)
              : sobrepagoEnMoneda;
            sobrepagoEnFavor = bsSobrante > 0
              ? convertirBsAModoFavor(bsSobrante, tasaModoSobrepago, tasas)
              : sobrepagoEnMoneda;
          }
        }
        const nuevoSaldo = Math.max(0, redondear2(saldoActual - abonoAplicadoANota));

        const historialAbonos = Array.isArray(nData.abonos) ? [...nData.abonos] : [];
        historialAbonos.push({
          montoUsd: abonoAplicadoANota,
          montoUsdEquivalente: abonoUsdEquivAplicado,
          sobrepagoUsd: sobrepagoUsdRef,
          sobrepagoEnFavor,
          sobrepagoTasaModo: sobrepagoEnFavor > 0.01 ? tasaModoSobrepago : "",
          montoBs: conv.montoBsReal,
          montoOriginal: conv.montoOriginal,
          monedaDeuda: monCred,
          tasaBcvUsada: Number(tasas.bcvActiva || 0),
          tasaUsdtUsada: Number(tasas.usdtActiva || 0),
          tasaEurUsada: Number(tasas.eurActiva || 0),
          metodo: usandoSaldoFavor ? "Saldo a Favor" : metodo,
          referencia: String(referencia || "").trim(),
          comprobanteId,
          usandoSaldoFavor,
          jornadaId,
          cierreId: usandoSaldoFavor ? "SALDO_FAVOR" : null,
          fechaIso: fechaHoyIso,
          fechaHoraTxt: formatearFechaHora(now),
          ts: now,
          usuario: state.sesion?.usuario || "Administrador"
        });

        const totalAbonadoUsd = redondear2(
          historialAbonos.reduce((s, a) => s + Number(a.montoUsd || 0), 0)
        );
        const tieneAbonosSinCerrar = historialAbonos.some(
          (a) => !a.cierreId && !a.usandoSaldoFavor && a.metodo !== "Saldo a Favor"
        );

        tx.set(
          notaRef,
          {
            saldoPendienteUsd: nuevoSaldo,
            totalAbonadoUsd,
            esCredito: nuevoSaldo > 0.01,
            tieneAbonosSinCerrar,
            saldadaEn: nuevoSaldo <= 0.01 ? fechaHoyIso : (nData.saldadaEn || null),
            saldadaTs: nuevoSaldo <= 0.01 ? now : (nData.saldadaTs || null),
            abonos: historialAbonos,
            actualizadoEn: serverTimestamp()
          },
          { merge: true }
        );

        if (cliRef && (usandoSaldoFavor || sobrepagoEnFavor > 0.01)) {
          let nuevoFavor = 0;
          let finalModo = origenFavorReal;
          let finalMetodo = metodoFavorReal;

          if (usandoSaldoFavor) {
            nuevoFavor = Math.max(0, redondear2(actualFavor - abonoUsdEquivAplicado));
          } else {
            const previoHomologado = actualFavor > 0.01
              ? convertirEntreModosTasa(actualFavor, origenFavorReal, tasaModoSobrepago, tasas)
              : 0;
            nuevoFavor = redondear2(previoHomologado + sobrepagoEnFavor);
            finalModo = tasaModoSobrepago;
            finalMetodo = metodo;
          }

          const payloadCli = {
            documento: docId,
            nombre: grupo.nombre,
            saldoAFavorUsd: nuevoFavor,
            actualizadoEn: serverTimestamp()
          };
          if (nuevoFavor > 0.01) {
            payloadCli.saldoFavorMetodo = finalMetodo;
            payloadCli.saldoFavorTasaModo = finalModo;
          } else {
            payloadCli.saldoFavorMetodo = "";
            payloadCli.saldoFavorTasaModo = "";
          }
          tx.set(cliRef, payloadCli, { merge: true });
        }

        return { sobrepagoEnFavorFinal: sobrepagoEnFavor };
      });

      const rkeyNota = `nota::${docId}::${folio}`;
      capturesPendientes.delete(rkeyNota);
      montoRowDraft.delete(rkeyNota);
      refRowDraft.delete(rkeyNota);

      if (sobrepagoEnFavorFinal > 0.01 && esClienteReal) {
        const symSob = tasaModoSobrepago === "USDT"
          ? `${formatearMilesComa(sobrepagoEnFavorFinal)} USDT`
          : (tasaModoSobrepago === "EUR" ? `€${formatearMilesComa(sobrepagoEnFavorFinal)}` : `$${formatearMilesComa(sobrepagoEnFavorFinal)} BCV`);
        alert(`Abono registrado. Se acreditaron +${symSob} al saldo a favor de ${grupo.nombre}.`);
      }

      if (typeof window.NEXUS_VE_REFRESH_ALERTAS === "function") {
        window.NEXUS_VE_REFRESH_ALERTAS();
      }
    } catch (err) {
      alert("Error al registrar abono: " + err.message);
    } finally {
      procesandoAbono = false;
    }
  }

  async function aplicarAbonoGlobalFIFO(docId, montoIngresado, metodo = "Efectivo USD", referencia = "", captureDraft = null) {
    if (procesandoAbono) return;
    const grupo = gruposDeudores.find((g) => g.documento === docId);
    if (!grupo || !grupo.notas.length) return;

    const montoVal = Math.max(0, Number(montoIngresado || 0));
    if (montoVal <= 0) return alert("Ingresa un monto mayor a 0.");

    const tasas = getTasaActiva(state);
    try {
      for (const n of grupo.notas) {
        validarTasaDisponible(metodo, n.monedaCredito || "USDT", tasas, false);
      }
    } catch (err) {
      return alert(err.message);
    }

    procesandoAbono = true;
    try {
      const now = Date.now();
      const fechaHoyIso = obtenerFechaLocalIso(now);
      const jornadaId = state.empresa?.jornadaActivaId || fechaHoyIso;
      const convInicial = calcularConversionPuente(montoVal, metodo, grupo.notas[0]?.monedaCredito || "USDT", tasas);
      const bsTotalEntregado = convInicial.montoBsReal;
      if (bsTotalEntregado <= 0) {
        throw new Error("No hay tasas activas suficientes para distribuir el abono global. Presiona \"↻ Tasas\".");
      }

      let comprobanteId = "";
      if (captureDraft?.dataUrl) {
        comprobanteId = `COMP-FIFO-${docId}-${now}`;
        await setDoc(doc(refs.comprobantes(), comprobanteId), {
          id: comprobanteId,
          origenTipo: "abono_fifo",
          metodo,
          montoUsd: convInicial.equivalenteUsd,
          montoBs: bsTotalEntregado,
          tasaBcvUsada: Number(tasas.bcvActiva || 0),
          tasaUsdtUsada: Number(tasas.usdtActiva || 0),
          tasaEurUsada: Number(tasas.eurActiva || 0),
          referencia: String(referencia || "").trim(),
          tipoArchivo: captureDraft.tipo,
          nombreArchivo: captureDraft.nombreArchivo,
          kb: captureDraft.kb,
          dataUrl: captureDraft.dataUrl,
          clienteNombre: grupo.nombre,
          clienteDoc: docId,
          creadoTs: now,
          fechaIso: fechaHoyIso,
          usuario: state.sesion?.usuario || "Administrador",
          creadoEn: serverTimestamp()
        });
      }

      const esClienteReal = Boolean(docId && docId !== "V-00000000");
      const cliRef = esClienteReal ? doc(refs.clientes(), docId) : null;
      const notasIds = grupo.notas.map((n) => n.id);
      const tasaModoSobrepago = esMetodoBs(metodo)
        ? (Number(tasas.bcvActiva || 0) > 0 ? "BCV" : "USDT")
        : (esMetodoEur(metodo) ? "EUR" : "USDT");
      const esDivisaUsd = !esMetodoBs(metodo) && !esMetodoEur(metodo);

      const { notasAfectadas, sobrepagoEnFavorFinal } = await runTransaction(db, async (tx) => {
        const notaSnaps = [];
        for (const nid of notasIds) {
          const snap = await tx.get(doc(refs.notasEntrega(), nid));
          if (snap.exists()) {
            const data = snap.data();
            const saldo = Number(data.saldoPendienteUsd ?? (data.esCredito ? data.totalUsd : 0) ?? 0);
            if (!data.anulada && saldo > 0.009) notaSnaps.push({ id: nid, data, saldo });
          }
        }
        if (!notaSnaps.length) throw new Error("No hay notas pendientes activas para este cliente.");

        let actualFavor = 0;
        let origenFavorReal = "BCV";
        if (cliRef) {
          const cliSnap = await tx.get(cliRef);
          const cliData = cliSnap.data() || {};
          actualFavor = Number(cliData.saldoAFavorUsd || 0);
          origenFavorReal = obtenerOrigenFavorModo(cliData);
        }

        let bsRestante = bsTotalEntregado;
        let afectadas = 0;
        let sobrepagoUsdRef = 0;
        let sobrepagoEnFavor = 0;

        for (let i = 0; i < notaSnaps.length && bsRestante > 0.01; i++) {
          const { id: nid, data: nData, saldo: saldoActual } = notaSnaps[i];
          const esUltima = i === notaSnaps.length - 1;
          const nMon = nData.monedaCredito || "USDT";
          const bsNecesariosNota = convertirMontoDeudaABs(saldoActual, nMon, tasas);
          if (bsNecesariosNota <= 0) continue;

          const bsAplicadoNota = Math.min(bsRestante, bsNecesariosNota);
          const aplicadoEnMonedaNota = redondear2(
            Math.min(saldoActual, convertirMontoAMonedaDeudaDesdeBs(bsAplicadoNota, nMon, tasas))
          );
          const aplicadoUsdEquiv = esDivisaUsd
            ? redondear2(convInicial.equivalenteUsd * (bsAplicadoNota / bsTotalEntregado))
            : convertirBsAUsdtReferencia(bsAplicadoNota, tasas);

          bsRestante = redondear2(bsRestante - bsAplicadoNota);
          let bsTotalRegistroNota = bsAplicadoNota;

          if (esUltima && bsRestante > 0.5) {
            sobrepagoUsdRef = esDivisaUsd
              ? redondear2(convInicial.equivalenteUsd * (bsRestante / bsTotalEntregado))
              : convertirBsAUsdtReferencia(bsRestante, tasas);
            sobrepagoEnFavor = esDivisaUsd
              ? sobrepagoUsdRef
              : convertirBsAModoFavor(bsRestante, tasaModoSobrepago, tasas);
            bsTotalRegistroNota = redondear2(bsAplicadoNota + bsRestante);
            bsRestante = 0;
          }

          const nuevoSaldo = Math.max(0, redondear2(saldoActual - aplicadoEnMonedaNota));
          const historialAbonos = Array.isArray(nData.abonos) ? [...nData.abonos] : [];
          historialAbonos.push({
            montoUsd: aplicadoEnMonedaNota,
            montoUsdEquivalente: aplicadoUsdEquiv,
            sobrepagoUsd: esUltima ? sobrepagoUsdRef : 0,
            sobrepagoEnFavor: esUltima ? sobrepagoEnFavor : 0,
            sobrepagoTasaModo: esUltima && sobrepagoEnFavor > 0.01 ? tasaModoSobrepago : "",
            montoBs: redondear2(bsTotalRegistroNota),
            monedaDeuda: nMon,
            tasaBcvUsada: Number(tasas.bcvActiva || 0),
            tasaUsdtUsada: Number(tasas.usdtActiva || 0),
            tasaEurUsada: Number(tasas.eurActiva || 0),
            metodo,
            referencia: String(referencia || "").trim(),
            comprobanteId,
            usandoSaldoFavor: false,
            esFifo: true,
            jornadaId,
            cierreId: null,
            fechaIso: fechaHoyIso,
            fechaHoraTxt: formatearFechaHora(now),
            ts: now,
            usuario: state.sesion?.usuario || "Administrador"
          });

          const totalAbonadoUsd = redondear2(historialAbonos.reduce((s, a) => s + Number(a.montoUsd || 0), 0));
          const tieneAbonosSinCerrar = historialAbonos.some(
            (a) => !a.cierreId && !a.usandoSaldoFavor && a.metodo !== "Saldo a Favor"
          );

          tx.set(
            doc(refs.notasEntrega(), nid),
            {
              saldoPendienteUsd: nuevoSaldo,
              totalAbonadoUsd,
              esCredito: nuevoSaldo > 0.01,
              tieneAbonosSinCerrar,
              saldadaEn: nuevoSaldo <= 0.01 ? fechaHoyIso : (nData.saldadaEn || null),
              saldadaTs: nuevoSaldo <= 0.01 ? now : (nData.saldadaTs || null),
              abonos: historialAbonos,
              actualizadoEn: serverTimestamp()
            },
            { merge: true }
          );
          afectadas++;
        }

        if (cliRef && sobrepagoEnFavor > 0.01) {
          const previoHomologado = actualFavor > 0.01
            ? convertirEntreModosTasa(actualFavor, origenFavorReal, tasaModoSobrepago, tasas)
            : 0;
          tx.set(
            cliRef,
            {
              documento: docId,
              nombre: grupo.nombre,
              saldoAFavorUsd: redondear2(previoHomologado + sobrepagoEnFavor),
              saldoFavorMetodo: metodo,
              saldoFavorTasaModo: tasaModoSobrepago,
              actualizadoEn: serverTimestamp()
            },
            { merge: true }
          );
        }

        return { notasAfectadas: afectadas, sobrepagoEnFavorFinal: sobrepagoEnFavor };
      });

      const capFifoKey = `fifo::${docId}`;
      capturesPendientes.delete(capFifoKey);
      montoRowDraft.delete(capFifoKey);
      refRowDraft.delete(capFifoKey);

      const symSob = tasaModoSobrepago === "USDT"
        ? `${formatearMilesComa(sobrepagoEnFavorFinal)} USDT`
        : (tasaModoSobrepago === "EUR" ? `€${formatearMilesComa(sobrepagoEnFavorFinal)}` : `$${formatearMilesComa(sobrepagoEnFavorFinal)} BCV`);
      const msgExtra = sobrepagoEnFavorFinal > 0.01 && esClienteReal ? ` (+${symSob} acreditados a saldo a favor).` : ".";
      alert(`Abono Global FIFO aplicado en ${notasAfectadas} nota(s) de ${grupo.nombre}${msgExtra}`);
      if (typeof window.NEXUS_VE_REFRESH_ALERTAS === "function") window.NEXUS_VE_REFRESH_ALERTAS();
    } catch (err) {
      alert("Error al aplicar Abono Global: " + err.message);
    } finally {
      procesandoAbono = false;
    }
  }

  contEl.addEventListener("focusin", (e) => {
    if (
      e.target.classList.contains("inp-abono") ||
      e.target.classList.contains("inp-monto-fifo") ||
      e.target.classList.contains("inp-lim-cli")
    ) {
      fijarCursorAlFinal(e.target);
    }
  });

  contEl.addEventListener("input", (e) => {
    const row = e.target.closest("[data-folio], .fila-fifo-wrap");
    const rkey = row?.dataset.rkey || "";

    if (
      e.target.classList.contains("inp-abono") ||
      e.target.classList.contains("inp-monto-fifo") ||
      e.target.classList.contains("inp-lim-cli")
    ) {
      const res = formatearTextoEnInputConComa(e.target);
      if (rkey && (e.target.classList.contains("inp-abono") || e.target.classList.contains("inp-monto-fifo"))) {
        montoRowDraft.set(rkey, res.texto);
      }
      if (row) actualizarPreviewFila(row, row.dataset.moneda || "USDT");
    } else if (
      e.target.classList.contains("inp-ref-abono") ||
      e.target.classList.contains("inp-ref-fifo")
    ) {
      if (rkey) refRowDraft.set(rkey, e.target.value);
    }
  });

  contEl.addEventListener("change", async (e) => {
    if (e.target.classList.contains("inp-cap-abono")) {
      const file = e.target.files?.[0];
      if (!file) return;
      const capKey = decodeURIComponent(e.target.dataset.capkey || "");
      try {
        const res = await procesarArchivoComprobante(file);
        capturesPendientes.set(capKey, res);
        render();
      } catch (err) {
        e.target.value = "";
        alert(err.message);
      }
    }
  });

  contEl.addEventListener("click", async (e) => {
    if (
      e.target.classList.contains("inp-abono") ||
      e.target.classList.contains("inp-monto-fifo") ||
      e.target.classList.contains("inp-lim-cli")
    ) {
      fijarCursorAlFinal(e.target);
      return;
    }

    const btnMet = e.target.closest(".btn-pick-met-ab");
    if (btnMet) {
      const rkey = btnMet.dataset.rkey || "";
      const metodoNuevo = btnMet.dataset.met || "Efectivo USD";
      const row = btnMet.closest("[data-folio], .fila-fifo-wrap");
      if (row && rkey) {
        const metodoAnterior = metodoSeleccionadoRow.get(rkey) || "Efectivo USD";
        const inpMonto = row.querySelector(".inp-abono, .inp-monto-fifo");
        const inpRef = row.querySelector(".inp-ref-abono, .inp-ref-fifo");
        if (inpRef) refRowDraft.set(rkey, inpRef.value);
        if (inpMonto) {
          const valActual = parsearNumeroConComa(inpMonto.value);
          if (valActual > 0) {
            const convertido = convertirEntreMetodos(valActual, metodoAnterior, metodoNuevo, getTasaActiva(state));
            const txtConv = formatearMilesComa(convertido);
            inpMonto.value = txtConv;
            montoRowDraft.set(rkey, txtConv);
          }
        }
        metodoSeleccionadoRow.set(rkey, metodoNuevo);
        render();
      }
      return;
    }

    const btnCap = e.target.closest(".btn-adj-cap-abono");
    if (btnCap) {
      const key = btnCap.dataset.capkey;
      const inpFile = contEl.querySelector(`.inp-cap-abono[data-capkey="${key}"]`);
      inpFile?.click();
      return;
    }

    const card = e.target.closest("[data-doc]");
    if (!card) return;
    const docId = decodeURIComponent(card.dataset.doc || "");

    if (e.target.closest(".btn-toggle-cli")) {
      if (expandidos.has(docId)) expandidos.delete(docId);
      else expandidos.add(docId);
      render();
      return;
    }

    if (e.target.closest(".btn-save-lim")) {
      const val = Math.max(0, parsearNumeroConComa(card.querySelector(".inp-lim-cli")?.value));
      const grupo = gruposDeudores.find((g) => g.documento === docId);
      await setDoc(doc(refs.clientes(), docId), {
        documento: docId,
        nombre: grupo?.nombre || docId,
        limiteCreditoUsd: val,
        actualizadoEn: serverTimestamp()
      }, { merge: true });
      alert(val > 0 ? `Límite de crédito actualizado a $${formatearMilesComa(val)}.` : "Límite de crédito eliminado (sin tope).");
      return;
    }

    if (e.target.closest(".btn-abono-fifo")) {
      const capFifoKey = `fifo::${docId}`;
      const monto = parsearNumeroConComa(card.querySelector(".inp-monto-fifo")?.value);
      const met = metodoSeleccionadoRow.get(capFifoKey) || "Efectivo USD";
      const ref = card.querySelector(".inp-ref-fifo")?.value || "";
      const cap = capturesPendientes.get(capFifoKey) || null;
      await aplicarAbonoGlobalFIFO(docId, monto, met, ref, cap);
      return;
    }

    const rowNota = e.target.closest("[data-folio]");
    if (!rowNota) return;
    const folio = rowNota.dataset.folio;
    const grupo = gruposDeudores.find((g) => g.documento === docId);
    const nota = grupo?.notas.find((n) => (n.folio || n.id) === folio);
    if (!nota) return;

    const capKey = `nota::${docId}::${folio}`;
    const metodoSel = metodoSeleccionadoRow.get(capKey) || "Efectivo USD";
    const refTxt = rowNota.querySelector(".inp-ref-abono")?.value || "";
    const capNota = capturesPendientes.get(capKey) || null;

    if (e.target.closest(".btn-abonar")) {
      const val = parsearNumeroConComa(rowNota.querySelector(".inp-abono")?.value);
      await aplicarAbono(docId, folio, val, metodoSel, refTxt, false, capNota);
    } else if (e.target.closest(".btn-saldar")) {
      const tasas = getTasaActiva(state);
      const montoExacto = calcularMontoExactoParaSaldar(nota.saldoPendienteUsd, metodoSel, nota.monedaCredito || "USDT", tasas);
      await aplicarAbono(docId, folio, montoExacto, metodoSel, refTxt, false, capNota);
    } else if (e.target.closest(".btn-usar-favor")) {
      const tasas = getTasaActiva(state);
      const monCred = nota.monedaCredito || "USDT";
      const origModo = grupo.saldoFavorTasaModo || "BCV";
      try {
        validarTasaDisponible("Saldo a Favor", monCred, tasas, true, origModo);
      } catch (err) {
        return alert(err.message);
      }
      const dispFavor = Number(grupo.saldoFavorUsd || 0);
      const saldoEnMonFavor = convertirMonedaDeudaASaldoFavor(nota.saldoPendienteUsd, monCred, tasas, origModo);
      const aplicarFavor = redondear2(Math.min(dispFavor, saldoEnMonFavor));
      if (aplicarFavor <= 0) return;
      const equivMon = convertirSaldoFavorAMonedaDeuda(aplicarFavor, monCred, tasas, origModo);
      const lblApl = origModo === "USDT" ? `${formatearMilesComa(aplicarFavor)} USDT` : (origModo === "EUR" ? `€${formatearMilesComa(aplicarFavor)}` : `$${formatearMilesComa(aplicarFavor)} BCV`);
      const extraTxt = monCred === "EUR_BCV" ? ` (~€${formatearMilesComa(equivMon)})` : "";
      if (!confirm(`¿Aplicar ${lblApl}${extraTxt} del saldo a favor de ${grupo.nombre} a la Nota #${folio}?`)) return;
      await aplicarAbono(docId, folio, aplicarFavor, "Saldo a Favor", "", true, null);
    } else if (e.target.closest(".btn-hist-abonos")) {
      const claveNota = `${docId}::${folio}`;
      if (abonosAbiertos.has(claveNota)) abonosAbiertos.delete(claveNota);
      else abonosAbiertos.add(claveNota);
      render();
    } else if (e.target.closest(".btn-ver-nota")) {
      abrirDocumentoPDF(
        "nota",
        { ...nota, cliente: nota.cliente || { documento: grupo.documento, nombre: grupo.nombre } },
        state
      );
    }
  });

  function reconstruirDesdeListas(notasLista = [], clientesLista = []) {
    if (!wrapEl.isConnected) return;
    ultimaListaNotas = Array.isArray(notasLista) ? notasLista : [];
    clientesMap = new Map();
    for (const c of clientesLista) {
      const id = normalizarIdVE(c.documento || c.id);
      if (id) clientesMap.set(id, { id, ...c });
    }
    gruposDeudores = construirGrupos(ultimaListaNotas);
    render();
  }

  const onTasaChanged = () => {
    if (wrapEl.isConnected) {
      const baseNotas = (state.live?.notasEntrega && state.live.notasEntrega.length)
        ? state.live.notasEntrega
        : ultimaListaNotas;
      gruposDeudores = construirGrupos(baseNotas);
      render();
    }
  };
  window.addEventListener("ve-tasa-changed", onTasaChanged);

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["notasEntrega", "clientes"], () => {
        reconstruirDesdeListas(state.live?.notasEntrega || [], state.live?.clientes || []);
      })
    : null;

  const [notasInit, clientesInit] = await Promise.all([
    typeof state.obtenerNotas === "function"
      ? state.obtenerNotas()
      : getDocs(query(refs.notasEntrega(), where("saldoPendienteUsd", ">", 0))).then((s) =>
          s.docs.map((d) => ({ id: d.id, ...d.data() }))
        ),
    typeof state.obtenerClientes === "function"
      ? state.obtenerClientes()
      : getDocs(refs.clientes()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
  ]);

  if (!wrapEl.isConnected) {
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
    return;
  }

  reconstruirDesdeListas(notasInit, clientesInit);

  busqEl.addEventListener("input", render);
  porVencerEl.addEventListener("change", render);
  vencidasEl.addEventListener("change", render);
  solo30El.addEventListener("change", render);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
  };
}
