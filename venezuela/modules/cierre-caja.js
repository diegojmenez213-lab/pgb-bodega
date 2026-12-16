// venezuela/modules/cierre-caja.js
import {
  db,
  getTenantRefs,
  doc,
  getDoc,
  getDocs,
  setDoc,
  query,
  where,
  writeBatch,
  serverTimestamp,
  obtenerFechaLocalIso,
  procesarArchivoComprobante
} from "../core/db.js";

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

const CATEGORIAS_GASTO_DEFAULT = [
  { id: "bolsas", label: "🛍️ Bolsas" },
  { id: "tecnologia_contenido", label: "📱 Tecnología para la creación de contenido" },
  { id: "delivery", label: "🛵 Delivery" },
  { id: "publicidad", label: "📣 Publicidad" },
  { id: "gasolina_moto", label: "⛽ Gasolina moto delivery" }
];

function obtenerCategoriasGastoEmpresa(emp) {
  if (Array.isArray(emp?.categoriasGasto) && emp.categoriasGasto.length) {
    return emp.categoriasGasto
      .map((c, idx) => ({
        id: String(c.id || `cat_${idx}`).trim(),
        label: String(c.label || "").trim()
      }))
      .filter((c) => c.label);
  }
  return CATEGORIAS_GASTO_DEFAULT.map((c) => ({ ...c }));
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
  const usaProxima = state.modoTasaBCV === "manana" && Boolean(t.bcvManana);
  const bcv = usaProxima ? t.bcvManana : t.bcvHoy;
  const etiquetaBcv = usaProxima ? (t.etiquetaProxima || "BCV Mañana") : "BCV Hoy";
  return {
    ...t,
    bcvActiva: Number(bcv || 0),
    usdtActiva: Number(t.usdt || 0),
    eurActiva: Number(t.eur || 0),
    modoTasaBCV: usaProxima ? "manana" : "hoy",
    etiquetaBcv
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

function formatearFechaHora(ts) {
  if (!ts) return "---";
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
    return "---";
  }
}

function calcularEquivalentesGasto(g, tasas) {
  const bcv = Number(tasas.bcvActiva || g.tasaBcvUsada || 0);
  const usdt = Number(tasas.usdtActiva || g.tasaUsdtUsada || 0);
  const eur = Number(tasas.eurActiva || g.tasaEurUsada || 0);
  const monOrig = g.monedaOriginal || (esMetodoBs(g.metodo) ? "BS" : (esMetodoEur(g.metodo) ? "EUR" : "USD"));
  const montoOrig = Number(g.montoOriginal ?? (monOrig === "BS" ? g.montoBs : g.montoUsd) ?? 0);

  if (monOrig === "BS") {
    const bs = Number((Number(g.montoBs || 0) > 0 ? g.montoBs : montoOrig).toFixed(2));
    const eqBcv = Number(g.montoUsd || 0) > 0
      ? Number(g.montoUsd)
      : (bcv > 0 ? Number((bs / bcv).toFixed(2)) : 0);
    const eqUsdt = Number(g.montoUsdt || 0) > 0
      ? Number(g.montoUsdt)
      : (usdt > 0 ? Number((bs / usdt).toFixed(2)) : eqBcv);
    return {
      esBs: true,
      bs,
      usdOperativo: eqBcv,
      eqBcv,
      eqUsdt
    };
  }

  if (monOrig === "EUR") {
    const montoEur = Number(montoOrig.toFixed(2));
    const bs = Number(g.montoBs || 0) > 0
      ? Number(g.montoBs)
      : (eur > 0 ? Number((montoEur * eur).toFixed(2)) : 0);
    const eqBcv = Number(g.montoUsd || 0) > 0
      ? Number(g.montoUsd)
      : (bcv > 0 && bs > 0 ? Number((bs / bcv).toFixed(2)) : montoEur);
    const eqUsdt = Number(g.montoUsdt || 0) > 0
      ? Number(g.montoUsdt)
      : (usdt > 0 && bs > 0 ? Number((bs / usdt).toFixed(2)) : montoEur);
    return {
      esBs: false,
      bs,
      usdOperativo: eqBcv,
      eqBcv,
      eqUsdt
    };
  }

  const usdVal = Number((Number(g.montoUsd || 0) > 0 ? g.montoUsd : montoOrig).toFixed(2));
  const eqUsdt = Number(g.montoUsdt || 0) > 0
    ? Number(g.montoUsdt)
    : (usdt > 0 && bcv > 0 ? Number(((usdVal * bcv) / usdt).toFixed(2)) : usdVal);
  const bs = Number(g.montoBs || 0) > 0
    ? Number(g.montoBs)
    : (usdt > 0 && String(g.metodo || "").toLowerCase().includes("usdt")
        ? Number((eqUsdt * usdt).toFixed(2))
        : (bcv > 0 ? Number((usdVal * bcv).toFixed(2)) : 0));

  return {
    esBs: false,
    bs,
    usdOperativo: usdVal,
    eqBcv: usdVal,
    eqUsdt
  };
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const esCapturesActivos = Boolean(
    state.empresa?.capturesPagos || state.empresa?.modulos?.capturesPagos || state.empresa?.modoCalzadoAccesorios
  );
  const esEnviosActivos = Boolean(
    state.empresa?.enviosNacionales || state.empresa?.modulos?.enviosNacionales
  );

  root.innerHTML = `
    <div class="space-y-4 max-w-6xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Cierre de Caja (Jornada Actual)</h1>
          <p class="text-xs text-slate-500">Arqueo en vivo de la jornada (Cobros de Notas + Abonos − Salidas de Caja Operativa). Gastos de Capital Externo se reportan aparte sin afectar la caja.</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button id="btnIrArchivoCierre" type="button" class="px-3 py-2 rounded-xl bg-white border border-slate-300 text-slate-800 text-xs font-extrabold cursor-pointer">
            Ver Archivo
          </button>
          <button id="btnAbrirGasto" type="button" class="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold cursor-pointer">
            − Salida / Gasto
          </button>
          <button id="btnEjecutarCierre" type="button" class="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold cursor-pointer">
            Cerrar Caja (<span id="cntPendientesCierre">0</span>)
          </button>
        </div>
      </div>

      <div id="estadoJornadaCierre" class="ve-card p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div class="flex items-center gap-2">
          <span class="w-2.5 h-2.5 rounded-full bg-emerald-500 inline-block"></span>
          <span id="txtJornadaActiva" class="font-extrabold text-slate-900">Jornada Abierta en Vivo</span>
        </div>
        <div id="txtUltimoCierre" class="text-[11px] text-slate-500 font-semibold"></div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Ventas Facturadas</div>
          <div id="ccVentasUsd" class="text-xl font-mono-ve font-extrabold text-slate-950 mt-1">$0</div>
          <div id="ccVentasBs" class="text-[11px] font-mono-ve text-slate-500 mt-0.5">Cobrado en notas: $0</div>
        </div>
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-sky-700">Abonos Cobrados</div>
          <div id="ccAbonosUsd" class="text-xl font-mono-ve font-extrabold text-sky-800 mt-1">$0</div>
          <div id="ccAbonosCount" class="text-[11px] text-slate-500 mt-0.5">0 abono(s)</div>
        </div>
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-rose-700">Salidas Caja Operativa</div>
          <div id="ccGastosUsd" class="text-xl font-mono-ve font-extrabold text-rose-700 mt-1">-$0</div>
          <div id="ccGastosCount" class="text-[11px] text-slate-500 mt-0.5">0 salida(s)</div>
        </div>
        <div class="ve-card p-3.5 border-emerald-200 bg-emerald-50/40">
          <div class="text-[10px] font-extrabold uppercase text-emerald-800">Neto Real en Caja</div>
          <div id="ccNetoUsd" class="text-xl font-mono-ve font-extrabold text-emerald-950 mt-1">$0</div>
          <div id="ccResumenCount" class="text-[11px] text-emerald-800 font-semibold mt-0.5">0 nota(s)</div>
        </div>
      </div>

      <div class="ve-card p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-600">Cuadre Real por Método de Pago (Caja Operativa)</h2>
            <p class="text-[11px] text-slate-500">Toca cualquier método para ver ingresos, gastos descontados en ese método y comprobantes. Gastos de Capital Externo no restan de caja.</p>
          </div>
          <div id="resumenBsTotalCaja" class="text-xs font-mono-ve font-extrabold text-slate-800 bg-slate-100 px-3 py-1.5 rounded-xl">
            Total Bs. en Caja: Bs. 0
          </div>
        </div>
        <div id="ccMetodos" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5"></div>
        <div id="detalleMetodoCierre" class="hidden p-3.5 rounded-2xl bg-slate-50 border border-slate-300 space-y-2"></div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
        <div class="ve-card p-4 space-y-2.5">
          <div class="flex items-center justify-between">
            <h2 class="text-xs font-extrabold uppercase tracking-wider text-sky-900">Abonos Cobrados en Jornada</h2>
            <span id="badgeAbonosHoy" class="text-[11px] font-mono-ve font-extrabold text-sky-800">0</span>
          </div>
          <div id="listaAbonosHoy" class="space-y-2 max-h-64 overflow-y-auto text-xs">
            <div class="text-slate-400 text-center py-6">Sin abonos cobrados en esta jornada.</div>
          </div>
        </div>

        <div class="ve-card p-4 space-y-2.5">
          <div class="flex items-center justify-between">
            <h2 class="text-xs font-extrabold uppercase tracking-wider text-rose-800">Salidas / Gastos Pendientes</h2>
            <span id="badgeGastosHoy" class="text-[11px] font-mono-ve font-extrabold text-rose-700">0</span>
          </div>
          <div id="listaGastosHoy" class="space-y-2 max-h-64 overflow-y-auto text-xs">
            <div class="text-slate-400 text-center py-6">Sin salidas registradas en esta jornada.</div>
          </div>
        </div>
      </div>
    </div>

    <div id="modalGasto" class="hidden fixed inset-0 z-[75] bg-slate-950/60 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-2.5 sm:p-4">
      <div class="bg-white w-full max-w-md max-h-[92dvh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0">
          <div>
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-amber-700">Salida de Dinero • Movimiento</div>
            <h3 class="text-sm font-extrabold text-slate-950">Registrar Gasto Operativo</h3>
          </div>
          <button type="button" id="btnCerrarModalGasto" class="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-600 flex items-center justify-center cursor-pointer">✕</button>
        </div>

        <form id="formGasto" class="p-4 space-y-3.5 overflow-y-auto flex-1 text-xs">
          <div class="space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">1. Categoría del Gasto</label>
              <button type="button" id="btnToggleEditCatsGasto" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[10px] font-extrabold cursor-pointer">
                ⚙ Editar / Añadir
              </button>
            </div>

            <div id="gridCatsGasto" class="grid grid-cols-2 gap-1.5"></div>

            <div id="panelEditCatsGasto" class="hidden p-2.5 rounded-xl bg-slate-100 border border-slate-300 space-y-2">
              <div class="text-[10px] font-extrabold uppercase text-slate-600">Modificar o añadir categorías de gasto</div>
              <div id="listaEditCatsGasto" class="space-y-1.5 max-h-40 overflow-y-auto"></div>
              <div class="flex items-center gap-1.5 pt-1">
                <input id="inpNuevaCatGasto" type="text" maxlength="48" placeholder="Nueva categoría (ej. Alquiler, Agua...)" class="flex-1 min-w-0 bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-bold outline-none focus:border-slate-950" />
                <button type="button" id="btnAddCatGasto" class="px-3 py-1.5 rounded-lg bg-slate-950 text-white text-[11px] font-extrabold cursor-pointer shrink-0">+ Añadir</button>
              </div>
              <div class="flex justify-end gap-1.5 pt-1 border-t border-slate-200">
                <button type="button" id="btnCerrarEditCatsGasto" class="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-[10px] font-bold text-slate-700 cursor-pointer">Cerrar</button>
                <button type="button" id="btnGuardarCatsGasto" class="px-3 py-1 rounded-lg bg-emerald-600 text-white text-[10px] font-extrabold cursor-pointer">✓ Guardar Lista</button>
              </div>
            </div>
          </div>

          <div class="space-y-1.5">
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block">2. ¿Cómo lo pagaste?</label>
            <div id="gridMetodosGasto" class="grid grid-cols-2 gap-1.5">
              ${METODOS_PAGO.map((m, i) => `
                <button type="button" data-gmet="${escaparHtml(m)}" class="btn-gmet py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition ${i === 0 ? "bg-amber-600 border-amber-600 text-white shadow-2xs" : "bg-white border-slate-200 hover:border-slate-400 text-slate-800"}">
                  ${escaparHtml(m)}
                </button>
              `).join("")}
            </div>
          </div>

          <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <label id="lblMontoGasto" class="text-[10px] font-extrabold uppercase text-slate-700">3. Monto USD ($) *</label>
              <input id="gastoMonto" type="text" inputmode="decimal" value="0" class="w-36 bg-white border border-slate-300 focus:border-slate-950 rounded-xl px-3 py-1.5 text-sm font-mono-ve font-extrabold text-right outline-none" />
            </div>
            <div id="gastoEquivLive" class="text-[11px] font-mono-ve font-bold text-slate-500 text-right">
              Equiv. al momento: 0 USDT
            </div>
          </div>

          <div>
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block mb-1">4. Concepto / Detalle *</label>
            <input id="gastoMotivo" type="text" required placeholder="Ej: Gasolina moto delivery / Pago publicidad Instagram..." class="w-full bg-slate-50 border border-slate-300 focus:border-slate-950 focus:bg-white rounded-xl px-3 py-2.5 font-bold outline-none" />
          </div>

          <div class="space-y-1.5">
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block">5. Origen de los Fondos</label>
            <div id="gridOrigenGasto" class="grid grid-cols-2 gap-1.5">
              <button type="button" data-gorigen="caja_operativa" class="btn-gorigen py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer transition bg-slate-950 border-slate-950 text-white shadow-2xs">
                🏦 Caja Operativa
                <span class="block text-[9px] font-semibold opacity-80">Descuenta del método en caja</span>
              </button>
              <button type="button" data-gorigen="capital_externo" class="btn-gorigen py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer transition bg-white border-slate-200 hover:border-slate-400 text-slate-800">
                💼 Capital Externo
                <span class="block text-[9px] font-semibold opacity-75">Suma a gastos sin restar de caja</span>
              </button>
            </div>
          </div>

          ${esCapturesActivos ? `
            <div>
              <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block mb-1">6. Comprobante (Opcional)</label>
              <input id="gastoFile" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" class="hidden" />
              <div class="flex items-center gap-2">
                <button type="button" id="btnPickGastoFile" class="flex-1 py-2.5 px-3 rounded-xl border border-dashed border-slate-300 hover:border-slate-950 bg-slate-50 text-slate-700 text-xs font-extrabold cursor-pointer flex items-center justify-center gap-1.5 transition">
                  <span>📎</span> <span id="lblPickGastoFile">Adjuntar foto o PDF del recibo</span>
                </button>
                <button type="button" id="btnClearGastoFile" class="hidden px-2.5 py-2.5 rounded-xl bg-rose-50 text-rose-700 font-extrabold text-xs cursor-pointer">✕</button>
              </div>
              <div id="gastoFileInfo" class="text-[10px] font-bold text-emerald-700 mt-1"></div>
            </div>
          ` : ""}

          <div class="flex justify-end gap-2 pt-2 border-t border-slate-200">
            <button type="button" id="btnCancelarGasto" class="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold cursor-pointer">Cancelar</button>
            <button id="btnGuardarGasto" type="submit" class="px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-extrabold cursor-pointer shadow-xs">✓ Guardar Movimiento</button>
          </div>
        </form>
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

  let notas = [];
  let gastos = [];
  let cierres = [];
  let metodoSeleccionadoDetalle = null;
  let captureGastoDraft = null;
  let categoriasGastoLista = obtenerCategoriasGastoEmpresa(state.empresa);
  let draftCatsGasto = [];
  let gastoCatSeleccionada = categoriasGastoLista[0]?.id || "bolsas";
  let gastoMetodoSeleccionado = METODOS_PAGO[0];
  let gastoOrigenSeleccionado = "caja_operativa";
  let cerrando = false;
  const cacheComprobantes = new Map();

  const modalGasto = root.querySelector("#modalGasto");
  const gastoMontoEl = root.querySelector("#gastoMonto");
  const gastoFileEl = root.querySelector("#gastoFile");
  const gastoFileInfoEl = root.querySelector("#gastoFileInfo");
  const gastoEquivEl = root.querySelector("#gastoEquivLive");
  const lblMontoGasto = root.querySelector("#lblMontoGasto");
  const gridCatsGasto = root.querySelector("#gridCatsGasto");
  const panelEditCats = root.querySelector("#panelEditCatsGasto");
  const listaEditCats = root.querySelector("#listaEditCatsGasto");
  const inpNuevaCat = root.querySelector("#inpNuevaCatGasto");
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
      let data = cacheComprobantes.get(compId);
      if (!data) {
        const snap = await getDoc(doc(refs.comprobantes(), compId));
        if (!snap.exists()) {
          body.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">No se encontró el archivo adjunto.</div>`;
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
      body.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">Error: ${escaparHtml(err.message)}</div>`;
    }
  }

  function renderCategoriasGastoUI() {
    if (!categoriasGastoLista.some((c) => c.id === gastoCatSeleccionada)) {
      gastoCatSeleccionada = categoriasGastoLista[0]?.id || "";
    }
    gridCatsGasto.innerHTML = categoriasGastoLista.map((c) => {
      const act = c.id === gastoCatSeleccionada;
      return `
        <button type="button" data-gcat="${escaparHtml(c.id)}" title="${escaparHtml(c.label)}" class="btn-gcat py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition ${act ? "bg-slate-950 border-slate-950 text-white shadow-2xs" : "bg-slate-50 border-slate-200 hover:border-slate-400 text-slate-800"}">
          ${escaparHtml(c.label)}
        </button>
      `;
    }).join("");
  }

  function renderListaEditorCats() {
    listaEditCats.innerHTML = draftCatsGasto.map((c, idx) => `
      <div class="flex items-center gap-1.5" data-ecatg-idx="${idx}">
        <input type="text" value="${escaparHtml(c.label)}" class="inp-edit-catg flex-1 min-w-0 bg-white border border-slate-300 rounded-lg px-2 py-1 text-xs font-bold text-slate-900" />
        ${draftCatsGasto.length > 1 ? `<button type="button" class="btn-rm-catg px-2 py-1 rounded-lg bg-rose-100 text-rose-700 text-xs font-extrabold cursor-pointer">✕</button>` : ""}
      </div>
    `).join("");
  }

  root.querySelector("#btnToggleEditCatsGasto").addEventListener("click", () => {
    const abrir = panelEditCats.classList.contains("hidden");
    if (abrir) {
      draftCatsGasto = categoriasGastoLista.map((c) => ({ ...c }));
      renderListaEditorCats();
      panelEditCats.classList.remove("hidden");
    } else {
      panelEditCats.classList.add("hidden");
    }
  });

  root.querySelector("#btnCerrarEditCatsGasto").addEventListener("click", () => {
    panelEditCats.classList.add("hidden");
  });

  listaEditCats.addEventListener("input", (e) => {
    if (!e.target.classList.contains("inp-edit-catg")) return;
    const idx = Number(e.target.closest("[data-ecatg-idx]")?.dataset.ecatgIdx);
    if (draftCatsGasto[idx]) draftCatsGasto[idx].label = e.target.value;
  });

  listaEditCats.addEventListener("click", (e) => {
    const btnRm = e.target.closest(".btn-rm-catg");
    if (!btnRm) return;
    const idx = Number(btnRm.closest("[data-ecatg-idx]")?.dataset.ecatgIdx);
    draftCatsGasto.splice(idx, 1);
    renderListaEditorCats();
  });

  root.querySelector("#btnAddCatGasto").addEventListener("click", () => {
    const txt = inpNuevaCat.value.trim();
    if (!txt) return;
    draftCatsGasto.push({ id: `cat_${Date.now()}`, label: txt });
    inpNuevaCat.value = "";
    renderListaEditorCats();
  });

  root.querySelector("#btnGuardarCatsGasto").addEventListener("click", async () => {
    const limpias = draftCatsGasto
      .map((c, idx) => ({ id: c.id || `cat_${idx}_${Date.now()}`, label: String(c.label || "").trim() }))
      .filter((c) => c.label.length > 0);
    if (!limpias.length) return alert("Deja al menos una categoría.");
    const btn = root.querySelector("#btnGuardarCatsGasto");
    btn.disabled = true;
    try {
      await setDoc(refs.empresaRef, { categoriasGasto: limpias, actualizadoEn: serverTimestamp() }, { merge: true });
      categoriasGastoLista = limpias;
      if (state.empresa) state.empresa.categoriasGasto = limpias;
      renderCategoriasGastoUI();
      panelEditCats.classList.add("hidden");
    } catch (err) {
      alert("No se pudieron guardar las categorías: " + err.message);
    } finally {
      btn.disabled = false;
    }
  });

  function actualizarBotonesOrigenGastoUI() {
    root.querySelectorAll(".btn-gorigen").forEach((btn) => {
      const act = btn.dataset.gorigen === gastoOrigenSeleccionado;
      btn.className = act
        ? "btn-gorigen py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer transition bg-slate-950 border-slate-950 text-white shadow-2xs"
        : "btn-gorigen py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer transition bg-white border-slate-200 hover:border-slate-400 text-slate-800";
    });
  }

  function actualizarBotonesModalGastoUI() {
    renderCategoriasGastoUI();
    root.querySelectorAll(".btn-gmet").forEach((btn) => {
      const act = btn.dataset.gmet === gastoMetodoSeleccionado;
      btn.className = act
        ? "btn-gmet py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition bg-amber-600 border-amber-600 text-white shadow-2xs"
        : "btn-gmet py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition bg-white border-slate-200 hover:border-slate-400 text-slate-800";
    });

    if (esMetodoBs(gastoMetodoSeleccionado)) {
      lblMontoGasto.textContent = "3. Monto gastado en Bs. *";
    } else if (esMetodoEur(gastoMetodoSeleccionado)) {
      lblMontoGasto.textContent = "3. Monto gastado en EUR (€) *";
    } else if (gastoMetodoSeleccionado.toLowerCase().includes("usdt")) {
      lblMontoGasto.textContent = "3. Monto gastado en USDT *";
    } else {
      lblMontoGasto.textContent = "3. Monto gastado en USD ($) *";
    }
    actualizarBotonesOrigenGastoUI();
  }

  function calcularConversionGasto(montoIngresado, metodo, tasas) {
    const m = Number(montoIngresado || 0);
    const bcv = Number(tasas.bcvActiva || 0);
    const usdt = Number(tasas.usdtActiva || 0);
    const eur = Number(tasas.eurActiva || 0);

    if (esMetodoBs(metodo)) {
      const montoBs = Number(m.toFixed(2));
      const montoUsd = bcv > 0 ? Number((montoBs / bcv).toFixed(2)) : 0;
      const montoUsdt = usdt > 0 ? Number((montoBs / usdt).toFixed(2)) : montoUsd;
      return { montoUsd, montoUsdt, montoBs };
    }

    if (esMetodoEur(metodo)) {
      const montoEur = Number(m.toFixed(2));
      const montoBs = eur > 0 ? Number((montoEur * eur).toFixed(2)) : (bcv > 0 ? Number((montoEur * bcv).toFixed(2)) : 0);
      const montoUsd = bcv > 0 && montoBs > 0 ? Number((montoBs / bcv).toFixed(2)) : montoEur;
      const montoUsdt = usdt > 0 && montoBs > 0 ? Number((montoBs / usdt).toFixed(2)) : montoUsd;
      return { montoUsd, montoUsdt, montoBs };
    }

    if (metodo.toLowerCase().includes("usdt")) {
      const montoUsdt = Number(m.toFixed(2));
      const montoBs = usdt > 0 ? Number((montoUsdt * usdt).toFixed(2)) : 0;
      const montoUsd = bcv > 0 && montoBs > 0 ? Number((montoBs / bcv).toFixed(2)) : montoUsdt;
      return { montoUsd, montoUsdt, montoBs };
    }

    const montoUsd = Number(m.toFixed(2));
    const montoBs = usdt > 0 ? Number((montoUsd * usdt).toFixed(2)) : (bcv > 0 ? Number((montoUsd * bcv).toFixed(2)) : 0);
    return { montoUsd, montoUsdt: montoUsd, montoBs };
  }

  function actualizarEquivalenciaGastoLive() {
    const montoIngresado = parsearNumeroConComa(gastoMontoEl.value);
    const tasas = getTasaActiva(state);
    const conv = calcularConversionGasto(montoIngresado, gastoMetodoSeleccionado, tasas);

    if (esMetodoBs(gastoMetodoSeleccionado)) {
      gastoEquivEl.textContent = `Al momento: $${formatearMilesComa(conv.montoUsd)} BCV • ${formatearMilesComa(conv.montoUsdt)} USDT`;
    } else {
      gastoEquivEl.textContent = `Al momento: ${formatearMilesComa(conv.montoUsdt)} USDT${conv.montoBs > 0 ? ` • Bs. ${formatearMilesComa(conv.montoBs)}` : ""}`;
    }
  }

  gridCatsGasto.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-gcat");
    if (!btn) return;
    gastoCatSeleccionada = btn.dataset.gcat || categoriasGastoLista[0]?.id || "";
    renderCategoriasGastoUI();
  });

  root.querySelector("#gridMetodosGasto").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-gmet");
    if (!btn) return;
    gastoMetodoSeleccionado = btn.dataset.gmet || METODOS_PAGO[0];
    actualizarBotonesModalGastoUI();
    actualizarEquivalenciaGastoLive();
  });

  root.querySelector("#gridOrigenGasto").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-gorigen");
    if (!btn) return;
    gastoOrigenSeleccionado = btn.dataset.gorigen === "capital_externo" ? "capital_externo" : "caja_operativa";
    actualizarBotonesOrigenGastoUI();
  });

  gastoMontoEl.addEventListener("focus", () => fijarCursorAlFinal(gastoMontoEl));
  gastoMontoEl.addEventListener("click", () => fijarCursorAlFinal(gastoMontoEl));
  gastoMontoEl.addEventListener("input", () => {
    formatearTextoEnInputConComa(gastoMontoEl);
    actualizarEquivalenciaGastoLive();
  });

  root.querySelector("#btnAbrirGasto").addEventListener("click", () => {
    captureGastoDraft = null;
    categoriasGastoLista = obtenerCategoriasGastoEmpresa(state.empresa);
    gastoCatSeleccionada = categoriasGastoLista[0]?.id || "bolsas";
    gastoMetodoSeleccionado = METODOS_PAGO[0];
    gastoOrigenSeleccionado = "caja_operativa";
    gastoMontoEl.value = "0";
    root.querySelector("#gastoMotivo").value = "";
    if (gastoFileEl) {
      gastoFileEl.value = "";
      gastoFileInfoEl.textContent = "";
      root.querySelector("#lblPickGastoFile").textContent = "Adjuntar foto o PDF del recibo";
      root.querySelector("#btnClearGastoFile")?.classList.add("hidden");
    }
    panelEditCats.classList.add("hidden");
    actualizarBotonesModalGastoUI();
    actualizarEquivalenciaGastoLive();
    modalGasto.classList.remove("hidden");
    setTimeout(() => {
      gastoMontoEl.focus();
      fijarCursorAlFinal(gastoMontoEl);
    }, 40);
  });

  const cerrarModalGasto = () => {
    captureGastoDraft = null;
    modalGasto.classList.add("hidden");
  };
  root.querySelector("#btnCerrarModalGasto").addEventListener("click", cerrarModalGasto);
  root.querySelector("#btnCancelarGasto").addEventListener("click", cerrarModalGasto);
  modalGasto.addEventListener("click", (e) => { if (e.target === modalGasto) cerrarModalGasto(); });

  if (gastoFileEl) {
    root.querySelector("#btnPickGastoFile").addEventListener("click", () => gastoFileEl.click());
    root.querySelector("#btnClearGastoFile").addEventListener("click", () => {
      captureGastoDraft = null;
      gastoFileEl.value = "";
      gastoFileInfoEl.textContent = "";
      root.querySelector("#lblPickGastoFile").textContent = "Adjuntar foto o PDF del recibo";
      root.querySelector("#btnClearGastoFile").classList.add("hidden");
    });

    gastoFileEl.addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      if (!f) {
        captureGastoDraft = null;
        gastoFileInfoEl.textContent = "";
        root.querySelector("#lblPickGastoFile").textContent = "Adjuntar foto o PDF del recibo";
        root.querySelector("#btnClearGastoFile").classList.add("hidden");
        return;
      }
      try {
        gastoFileInfoEl.textContent = "Procesando archivo...";
        const res = await procesarArchivoComprobante(f);
        captureGastoDraft = res;
        root.querySelector("#lblPickGastoFile").textContent = res.nombreArchivo;
        gastoFileInfoEl.textContent = `✓ Listo: ${res.nombreArchivo} (${res.kb} KB)`;
        root.querySelector("#btnClearGastoFile").classList.remove("hidden");
      } catch (err) {
        captureGastoDraft = null;
        gastoFileEl.value = "";
        gastoFileInfoEl.textContent = "";
        root.querySelector("#lblPickGastoFile").textContent = "Adjuntar foto o PDF del recibo";
        root.querySelector("#btnClearGastoFile").classList.add("hidden");
        alert(err.message);
      }
    });
  }

  root.querySelector("#formGasto").addEventListener("submit", async (e) => {
    e.preventDefault();
    const montoIngresado = parsearNumeroConComa(gastoMontoEl.value);
    const motivo = root.querySelector("#gastoMotivo").value.trim();
    const metodo = gastoMetodoSeleccionado;
    const catObj = categoriasGastoLista.find((c) => c.id === gastoCatSeleccionada) || categoriasGastoLista[0] || { id: "otros", label: "Otros" };
    const esExterno = gastoOrigenSeleccionado === "capital_externo";

    if (montoIngresado <= 0) return alert("Ingresa un monto mayor a 0.");
    if (!motivo) return alert("Escribe el concepto del gasto.");

    const btn = root.querySelector("#btnGuardarGasto");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      const now = Date.now();
      const tasas = getTasaActiva(state);
      const conv = calcularConversionGasto(montoIngresado, metodo, tasas);
      const montoOriginal = Number(montoIngresado.toFixed(2));
      const gastoId = `GAS-${now}`;
      const fechaIso = obtenerFechaLocalIso(now);
      const fechaHoraTxt = formatearFechaHora(now);
      const monedaOriginal = esMetodoBs(metodo) ? "BS" : (esMetodoEur(metodo) ? "EUR" : (metodo.toLowerCase().includes("usdt") ? "USDT" : "USD"));

      let comprobanteId = "";
      if (captureGastoDraft?.dataUrl) {
        comprobanteId = `COMP-GAS-${now}`;
        await setDoc(doc(refs.comprobantes(), comprobanteId), {
          id: comprobanteId,
          origenTipo: "gasto",
          gastoId,
          origenFondos: gastoOrigenSeleccionado,
          metodo,
          montoOriginal,
          montoUsd: conv.montoUsd,
          montoUsdt: conv.montoUsdt,
          montoBs: conv.montoBs,
          tipoArchivo: captureGastoDraft.tipo,
          nombreArchivo: captureGastoDraft.nombreArchivo,
          kb: captureGastoDraft.kb,
          dataUrl: captureGastoDraft.dataUrl,
          creadoTs: now,
          fechaIso,
          fechaHoraTxt,
          usuario: state.sesion?.usuario || "Administrador",
          creadoEn: serverTimestamp()
        });
      }

      await setDoc(doc(refs.gastosCaja(), gastoId), {
        id: gastoId,
        categoriaId: catObj.id,
        categoriaNombre: catObj.label,
        origenFondos: gastoOrigenSeleccionado,
        esCapitalExterno: esExterno,
        monedaOriginal,
        montoOriginal,
        montoUsd: conv.montoUsd,
        montoUsdt: conv.montoUsdt,
        montoBs: conv.montoBs,
        tasaBcvUsada: Number(tasas.bcvActiva || 0),
        tasaUsdtUsada: Number(tasas.usdtActiva || 0),
        tasaEurUsada: Number(tasas.eurActiva || 0),
        metodo,
        motivo,
        tieneCapture: Boolean(comprobanteId),
        comprobanteId,
        captureTipo: captureGastoDraft?.tipo || "",
        cierreId: null,
        creadoTs: now,
        fechaIso,
        fechaHoraTxt,
        usuario: state.sesion?.usuario || "Administrador",
        creadoEn: serverTimestamp()
      });

      cerrarModalGasto();
    } catch (err) {
      alert("Error guardando gasto: " + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "✓ Guardar Movimiento";
    }
  });

  function calcularDatosJornadaActual() {
    const hoyLocal = obtenerFechaLocalIso();
    const jornadaActiva = state.empresa?.jornadaActivaId || hoyLocal;

    const notasPendientes = notas.filter((n) => {
      if (n.anulada || n.cierreId) return false;
      if (n.jornadaId && jornadaActiva) return n.jornadaId === jornadaActiva;
      return (n.fechaIso || "") === hoyLocal;
    });

    const abonosHoy = [];
    for (const n of notas) {
      if (n.anulada || !Array.isArray(n.abonos)) continue;
      for (const ab of n.abonos) {
        if (ab.cierreId) continue;
        const perteneceAJornada = (ab.jornadaId && jornadaActiva)
          ? ab.jornadaId === jornadaActiva
          : ((ab.fechaIso || (ab.ts ? obtenerFechaLocalIso(ab.ts) : "")) === hoyLocal);
        if (!perteneceAJornada) continue;
        const montoBase = ab.montoUsdEquivalente !== undefined && Number(ab.montoUsdEquivalente) > 0
          ? Number(ab.montoUsdEquivalente)
          : Number(ab.montoUsd || 0);
        const sobre = Number(ab.sobrepagoUsd || 0);
        abonosHoy.push({
          notaId: n.id,
          folio: n.folio || n.id,
          clienteNombre: n.cliente?.nombre || "Consumidor Final",
          metodo: ab.metodo || "Efectivo USD",
          montoUsd: Number((montoBase + sobre).toFixed(2)),
          montoBs: Number(ab.montoBs || 0),
          referencia: ab.referencia || "",
          comprobanteId: ab.comprobanteId || "",
          usandoSaldoFavor: Boolean(ab.usandoSaldoFavor),
          fechaHoraTxt: ab.fechaHoraTxt || formatearFechaHora(ab.ts),
          ts: Number(ab.ts || 0)
        });
      }
    }

    const gastosHoy = gastos.filter((g) => !g.cierreId);

    const gastosCajaOperativa = gastosHoy.filter(esGastoCajaOperativa);
    const gastosCapitalExterno = gastosHoy.filter((g) => !esGastoCajaOperativa(g));

    const totalVentasFacturadasUsd = Number(notasPendientes.reduce((acc, n) => acc + Number(n.totalUsd || 0), 0).toFixed(2));
    const totalCobradoNotasUsd = Number(
      notasPendientes.reduce((acc, n) => {
        const sumaPagos = (n.pagos || []).reduce((s, p) => s + Number(p.montoUsd || 0), 0);
        return acc + sumaPagos;
      }, 0).toFixed(2)
    );
    const totalEnviosUsd = Number(
      notasPendientes.reduce((acc, n) => acc + Number(n.envio?.montoEnvioUsd ?? n.montoEnvioUsd ?? 0), 0).toFixed(2)
    );
    const totalAbonosUsd = Number(
      abonosHoy.filter((a) => !a.usandoSaldoFavor).reduce((acc, a) => acc + Number(a.montoUsd || 0), 0).toFixed(2)
    );

    const tasas = getTasaActiva(state);
    const totalGastosOperativosUsd = Number(
      gastosCajaOperativa.reduce((acc, g) => acc + calcularEquivalentesGasto(g, tasas).usdOperativo, 0).toFixed(2)
    );
    const totalGastosExternosUsd = Number(
      gastosCapitalExterno.reduce((acc, g) => acc + calcularEquivalentesGasto(g, tasas).usdOperativo, 0).toFixed(2)
    );

    const netoUsd = Number((totalCobradoNotasUsd + totalAbonosUsd - totalGastosOperativosUsd).toFixed(2));

    const porMetodo = new Map();
    const asegurarMetodo = (met) => {
      if (!porMetodo.has(met)) {
        porMetodo.set(met, {
          metodo: met,
          esBs: esMetodoBs(met),
          esEur: esMetodoEur(met),
          totalUsd: 0,
          totalBs: 0,
          gastosUsd: 0,
          gastosBs: 0,
          movimientos: []
        });
      }
      return porMetodo.get(met);
    };

    for (const n of notasPendientes) {
      for (const p of n.pagos || []) {
        const met = p.metodo || "Efectivo USD";
        const mUsd = Number(p.montoUsd || 0);
        const mBs = Number(p.montoBs || 0);
        const rec = asegurarMetodo(met);
        rec.totalUsd = Number((rec.totalUsd + mUsd).toFixed(2));
        rec.totalBs = Number((rec.totalBs + mBs).toFixed(2));
        rec.movimientos.push({
          tipo: "nota",
          folio: n.folio || n.id,
          cliente: n.cliente?.nombre || "Consumidor Final",
          montoUsd: mUsd,
          montoBs: mBs,
          referencia: p.referencia || "",
          comprobanteId: p.comprobanteId || "",
          hora: formatearFechaHora(n.creadoTs)
        });
      }
    }

    for (const a of abonosHoy) {
      if (a.usandoSaldoFavor) continue;
      const met = a.metodo || "Efectivo USD";
      const rec = asegurarMetodo(met);
      rec.totalUsd = Number((rec.totalUsd + Number(a.montoUsd || 0)).toFixed(2));
      rec.totalBs = Number((rec.totalBs + Number(a.montoBs || 0)).toFixed(2));
      rec.movimientos.push({
        tipo: "abono",
        folio: a.folio,
        cliente: a.clienteNombre,
        montoUsd: Number(a.montoUsd || 0),
        montoBs: Number(a.montoBs || 0),
        referencia: a.referencia || "",
        comprobanteId: a.comprobanteId || "",
        hora: a.fechaHoraTxt
      });
    }

    for (const g of gastosCajaOperativa) {
      const met = g.metodo || "Efectivo USD";
      const eq = calcularEquivalentesGasto(g, tasas);
      const rec = asegurarMetodo(met);
      rec.totalUsd = Number((rec.totalUsd - eq.usdOperativo).toFixed(2));
      rec.totalBs = Number((rec.totalBs - eq.bs).toFixed(2));
      rec.gastosUsd = Number((rec.gastosUsd + eq.usdOperativo).toFixed(2));
      rec.gastosBs = Number((rec.gastosBs + eq.bs).toFixed(2));
      rec.movimientos.push({
        tipo: "gasto",
        motivo: g.motivo || "Salida",
        categoriaNombre: g.categoriaNombre || "",
        montoUsd: -eq.usdOperativo,
        montoBs: -eq.bs,
        eqUsdt: eq.eqUsdt,
        eqBcv: eq.eqBcv,
        comprobanteId: g.comprobanteId || "",
        hora: g.fechaHoraTxt || formatearFechaHora(g.creadoTs)
      });
    }

    const totalBsEnCaja = Number(
      Array.from(porMetodo.values())
        .filter((m) => m.esBs)
        .reduce((acc, m) => acc + m.totalBs, 0)
        .toFixed(2)
    );

    const cantItemsPendientes = notasPendientes.length + abonosHoy.length + gastosHoy.length;

    return {
      hoyLocal,
      jornadaActiva,
      notasPendientes,
      abonosHoy,
      gastosHoy,
      gastosCajaOperativa,
      gastosCapitalExterno,
      totalVentasUsd: totalVentasFacturadasUsd,
      totalCobradoNotasUsd,
      totalEnviosUsd,
      totalAbonosUsd,
      totalGastosUsd: totalGastosOperativosUsd,
      totalGastosExternosUsd,
      netoUsd,
      totalBsEnCaja,
      porMetodo,
      cantItemsPendientes,
      tasas
    };
  }

  function renderDetalleMetodo(datos) {
    const box = root.querySelector("#detalleMetodoCierre");
    if (!metodoSeleccionadoDetalle || !datos.porMetodo.has(metodoSeleccionadoDetalle)) {
      box.classList.add("hidden");
      return;
    }

    const rec = datos.porMetodo.get(metodoSeleccionadoDetalle);
    const { bcvActiva, usdtActiva } = datos.tasas;

    const filasHtml = rec.movimientos.map((m) => {
      if (m.tipo === "gasto") {
        const bsAbs = Math.abs(Number(m.montoBs || 0));
        const usdtAbs = Math.abs(Number(m.eqUsdt || 0));
        const bcvAbs = Math.abs(Number(m.eqBcv || 0));
        const montoPrincipalGasto = rec.esBs && bsAbs > 0
          ? `-Bs. ${formatearMilesComa(bsAbs)}`
          : `-$${formatearMilesComa(Math.abs(Number(m.montoUsd || 0)))}`;
        const subRefGasto = rec.esBs
          ? `Ref.: ${formatearMilesComa(usdtAbs)} USDT • $${formatearMilesComa(bcvAbs)} BCV`
          : (bsAbs > 0 ? `-Bs. ${formatearMilesComa(bsAbs)}` : "");

        return `
          <div class="p-2 rounded-xl bg-rose-50/70 border border-rose-200 flex items-center justify-between gap-2 text-xs">
            <div class="min-w-0 flex-1">
              <div class="font-extrabold text-rose-900 truncate">Gasto${m.categoriaNombre ? ` (${escaparHtml(m.categoriaNombre)})` : ""}: ${escaparHtml(m.motivo)}</div>
              <div class="text-[10px] font-mono-ve text-rose-700">${escaparHtml(m.hora)}${subRefGasto ? ` • ${escaparHtml(subRefGasto)}` : ""}</div>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              ${m.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(m.comprobanteId)}" data-title="${encodeURIComponent(`Gasto: ${m.motivo}`)}" class="btn-ver-cap-cc px-2 py-0.5 rounded-lg bg-white border border-rose-300 text-rose-900 text-[10px] font-extrabold cursor-pointer">👁 Ver</button>` : ""}
              <span class="font-mono-ve font-extrabold text-rose-800">${montoPrincipalGasto}</span>
            </div>
          </div>
        `;
      }

      const sinCap = esCapturesActivos && !m.comprobanteId;
      const montoPrincipalIng = rec.esBs && Number(m.montoBs || 0) > 0
        ? `Bs. ${formatearMilesComa(m.montoBs)}`
        : `$${formatearMilesComa(m.montoUsd)}`;

      return `
        <div class="p-2 rounded-xl bg-white border ${sinCap ? "border-amber-300" : "border-slate-200"} flex items-center justify-between gap-2 text-xs">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-extrabold text-slate-900">${m.tipo === "abono" ? "Abono" : "Nota"} #${escaparHtml(m.folio)}</span>
              <span class="text-slate-600 truncate">${escaparHtml(m.cliente)}</span>
              ${m.referencia ? `<span class="font-mono-ve text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-700">Ref: ${escaparHtml(m.referencia)}</span>` : ""}
              ${sinCap ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-900">Sin capture</span>` : ""}
            </div>
            <div class="text-[10px] font-mono-ve text-slate-500">${escaparHtml(m.hora)}${rec.esBs && Number(m.montoUsd || 0) > 0 ? ` • $${formatearMilesComa(m.montoUsd)} USD` : ""}</div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            ${m.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(m.comprobanteId)}" data-title="${encodeURIComponent(`${rec.metodo} • Nota #${m.folio}`)}" class="btn-ver-cap-cc px-2.5 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-[10px] font-extrabold cursor-pointer">👁 Ver capture</button>` : ""}
            <span class="font-mono-ve font-extrabold text-slate-950">${montoPrincipalIng}</span>
          </div>
        </div>
      `;
    }).join("");

    const totalPrincipalMetodo = rec.esBs
      ? `Bs. ${formatearMilesComa(rec.totalBs)}`
      : `$${formatearMilesComa(rec.totalUsd)}`;

    const equivsMetodoBs = rec.esBs
      ? `<span class="ml-2 font-mono-ve text-[11px] font-bold text-slate-600">(${usdtActiva > 0 ? `${formatearMilesComa(rec.totalBs / usdtActiva)} USDT` : "---"} • ${bcvActiva > 0 ? `$${formatearMilesComa(rec.totalBs / bcvActiva)} BCV` : "---"})</span>`
      : "";

    box.innerHTML = `
      <div class="flex items-center justify-between gap-2 pb-2 border-b border-slate-200">
        <div class="flex flex-wrap items-baseline">
          <span class="text-xs font-extrabold text-slate-950">${escaparHtml(rec.metodo)} — Saldo neto: ${totalPrincipalMetodo}</span>
          ${equivsMetodoBs}
        </div>
        <button type="button" id="btnCerrarDetalleMet" class="text-[11px] font-extrabold text-slate-600 cursor-pointer">Ocultar ✕</button>
      </div>
      <div class="space-y-1.5 max-h-60 overflow-y-auto">${filasHtml}</div>
    `;
    box.classList.remove("hidden");
  }

  function render() {
    if (!root.isConnected) return;
    const datos = calcularDatosJornadaActual();
    const { bcvActiva, usdtActiva } = datos.tasas;

    root.querySelector("#cntPendientesCierre").textContent = String(datos.cantItemsPendientes);
    root.querySelector("#txtJornadaActiva").textContent = `Jornada Abierta en Vivo • ${datos.jornadaActiva}`;

    const ultimo = cierres[0];
    root.querySelector("#txtUltimoCierre").textContent = ultimo
      ? `Último cierre: ${ultimo.fechaHoraTxt || ultimo.fechaIso || ultimo.id}`
      : "Aún no se ha realizado ningún cierre de caja.";

    root.querySelector("#ccVentasUsd").textContent = `$${formatearMilesComa(datos.totalVentasUsd)}`;
    root.querySelector("#ccVentasBs").textContent = esEnviosActivos && datos.totalEnviosUsd > 0
      ? `Cobrado en notas: $${formatearMilesComa(datos.totalCobradoNotasUsd)} • Incl. $${formatearMilesComa(datos.totalEnviosUsd)} envío`
      : `Cobrado en notas: $${formatearMilesComa(datos.totalCobradoNotasUsd)}`;

    root.querySelector("#ccAbonosUsd").textContent = `$${formatearMilesComa(datos.totalAbonosUsd)}`;
    root.querySelector("#ccAbonosCount").textContent = `${datos.abonosHoy.length} abono(s)`;

    root.querySelector("#ccGastosUsd").textContent = `-$${formatearMilesComa(datos.totalGastosUsd)}`;
    const txtExt = datos.totalGastosExternosUsd > 0
      ? ` • +$${formatearMilesComa(datos.totalGastosExternosUsd)} Cap. Externo`
      : "";
    root.querySelector("#ccGastosCount").textContent = `${datos.gastosCajaOperativa.length} de caja${txtExt}`;

    root.querySelector("#ccNetoUsd").textContent = `$${formatearMilesComa(datos.netoUsd)}`;
    root.querySelector("#ccResumenCount").textContent = `${datos.notasPendientes.length} nota(s) • Cobros notas: $${formatearMilesComa(datos.totalCobradoNotasUsd)}`;

    const bsEquivUsdt = usdtActiva > 0 ? `${formatearMilesComa(datos.totalBsEnCaja / usdtActiva)} USDT` : "---";
    const bsEquivBcv = bcvActiva > 0 ? `$${formatearMilesComa(datos.totalBsEnCaja / bcvActiva)} BCV` : "---";
    root.querySelector("#resumenBsTotalCaja").textContent = `Total Bs. en Caja: Bs. ${formatearMilesComa(datos.totalBsEnCaja)} (${bsEquivUsdt} • ${bsEquivBcv})`;

    const metodosActivos = Array.from(datos.porMetodo.values()).filter(
      (m) => Math.abs(m.totalUsd) > 0.005 || Math.abs(m.totalBs) > 0.005 || m.movimientos.length > 0
    );

    if (metodoSeleccionadoDetalle && !datos.porMetodo.has(metodoSeleccionadoDetalle)) {
      metodoSeleccionadoDetalle = null;
    }

    root.querySelector("#ccMetodos").innerHTML = !metodosActivos.length
      ? `<div class="col-span-full text-xs text-slate-400 text-center py-4">Sin movimientos en esta jornada.</div>`
      : metodosActivos.map((m) => {
          const sinCapCount = esCapturesActivos
            ? m.movimientos.filter((mv) => mv.tipo !== "gasto" && !mv.comprobanteId).length
            : 0;
          const activo = metodoSeleccionadoDetalle === m.metodo;

          const montoPrincipalCard = m.esBs
            ? `Bs. ${formatearMilesComa(m.totalBs)}`
            : `$${formatearMilesComa(m.totalUsd)}`;

          const subTextoCard = m.esBs
            ? `${usdtActiva > 0 ? `${formatearMilesComa(m.totalBs / usdtActiva)} USDT` : "---"} • ${bcvActiva > 0 ? `$${formatearMilesComa(m.totalBs / bcvActiva)} BCV` : "---"}`
            : (m.totalBs > 0 ? `Bs. ${formatearMilesComa(m.totalBs)}` : "");

          return `
            <button type="button" data-met="${encodeURIComponent(m.metodo)}" class="btn-card-met p-3 rounded-xl border text-left cursor-pointer transition ${
              activo
                ? "bg-slate-950 text-white border-slate-950 shadow"
                : (m.totalUsd < -0.005 || m.totalBs < -0.005
                    ? "bg-rose-50/70 border-rose-200 hover:border-rose-400"
                    : "bg-slate-50 border-slate-200 hover:border-slate-400")
            }">
              <div class="flex items-center justify-between gap-1.5">
                <span class="text-xs font-extrabold truncate">${escaparHtml(m.metodo)}</span>
                <span class="text-[10px] font-mono-ve px-1.5 py-0.5 rounded-full ${activo ? "bg-white/20 text-white" : "bg-white border border-slate-200 text-slate-600"}">${m.movimientos.length} mov.</span>
              </div>
              ${sinCapCount > 0 ? `
                <div class="mt-1">
                  <span class="inline-block text-[9px] font-extrabold px-1.5 py-0.5 rounded-full ${activo ? "bg-amber-400 text-slate-950" : "bg-amber-100 text-amber-900"}">⚠ ${sinCapCount} sin capture</span>
                </div>
              ` : ""}
              <div class="flex items-baseline justify-between gap-2 mt-1.5">
                <span class="text-[10px] font-mono-ve truncate ${activo ? "text-slate-300" : "text-slate-500"}">${escaparHtml(subTextoCard)}</span>
                <span class="font-mono-ve text-sm font-extrabold shrink-0 ${activo ? "text-white" : (m.totalUsd < -0.005 || m.totalBs < -0.005 ? "text-rose-700" : "text-slate-950")}">${montoPrincipalCard}</span>
              </div>
            </button>
          `;
        }).join("");

    renderDetalleMetodo(datos);

    root.querySelector("#badgeAbonosHoy").textContent = String(datos.abonosHoy.length);
    root.querySelector("#listaAbonosHoy").innerHTML = !datos.abonosHoy.length
      ? `<div class="text-slate-400 text-center py-6">Sin abonos cobrados en esta jornada.</div>`
      : datos.abonosHoy.map((a) => `
          <div class="p-2.5 rounded-xl bg-sky-50/60 border border-sky-200 flex items-center justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="font-extrabold text-slate-900 truncate">${escaparHtml(a.clienteNombre)} <span class="font-mono-ve text-sky-900">#${escaparHtml(a.folio)}</span></div>
              <div class="text-[10px] text-slate-600 font-mono-ve">${escaparHtml(a.fechaHoraTxt)} • ${escaparHtml(a.metodo)}${a.referencia ? ` • Ref: ${escaparHtml(a.referencia)}` : ""}</div>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              ${a.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(a.comprobanteId)}" data-title="${encodeURIComponent(`Abono Nota #${a.folio}`)}" class="btn-ver-cap-cc px-2 py-1 rounded-lg bg-white border border-sky-300 text-sky-900 text-[10px] font-extrabold cursor-pointer">👁</button>` : ""}
              <span class="font-mono-ve font-extrabold text-emerald-700">+$${formatearMilesComa(a.montoUsd)}</span>
            </div>
          </div>
        `).join("");

    root.querySelector("#badgeGastosHoy").textContent = String(datos.gastosHoy.length);
    root.querySelector("#listaGastosHoy").innerHTML = !datos.gastosHoy.length
      ? `<div class="text-slate-400 text-center py-6">Sin salidas registradas en esta jornada.</div>`
      : datos.gastosHoy.map((g) => {
          const eq = calcularEquivalentesGasto(g, datos.tasas);
          const esExterno = !esGastoCajaOperativa(g);
          const montoGrande = eq.esBs
            ? `-Bs. ${formatearMilesComa(eq.bs)}`
            : `-$${formatearMilesComa(eq.usdOperativo)}`;
          const detalleSub = eq.esBs
            ? `Ref.: ${formatearMilesComa(eq.eqUsdt)} USDT • $${formatearMilesComa(eq.eqBcv)} BCV`
            : `${formatearMilesComa(eq.eqUsdt)} USDT${eq.bs > 0 ? ` • Bs. ${formatearMilesComa(eq.bs)}` : ""}`;

          return `
            <div class="p-2.5 rounded-xl ${esExterno ? "bg-slate-50 border border-slate-300" : "bg-amber-50/60 border border-amber-200"} flex items-center justify-between gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  ${g.categoriaNombre ? `<span class="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-amber-100 text-amber-950">${escaparHtml(g.categoriaNombre)}</span>` : ""}
                  <span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full ${esExterno ? "bg-indigo-100 text-indigo-900" : "bg-emerald-100 text-emerald-900"}">${esExterno ? "Capital Externo (no resta caja)" : "Caja Operativa"}</span>
                  <span class="font-extrabold text-slate-900 truncate">${escaparHtml(g.motivo || "Salida")}</span>
                </div>
                <div class="text-[10px] text-slate-600 font-mono-ve mt-0.5">${escaparHtml(g.fechaHoraTxt || formatearFechaHora(g.creadoTs))} • ${escaparHtml(g.metodo)} • por ${escaparHtml(g.usuario || "Admin")}</div>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                ${g.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(g.comprobanteId)}" data-title="${encodeURIComponent(g.motivo || "Gasto")}" class="btn-ver-cap-cc px-2 py-1 rounded-lg bg-white border border-amber-300 text-amber-950 text-[10px] font-extrabold cursor-pointer">👁</button>` : ""}
                <div class="text-right">
                  <div class="font-mono-ve text-sm font-extrabold ${esExterno ? "text-slate-800" : "text-rose-700"}">${montoGrande}</div>
                  <div class="font-mono-ve text-[10px] font-bold text-slate-500">${escaparHtml(detalleSub)}</div>
                </div>
              </div>
            </div>
          `;
        }).join("");
  }

  root.querySelector("#ccMetodos").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-card-met");
    if (!btn) return;
    const met = decodeURIComponent(btn.dataset.met || "");
    metodoSeleccionadoDetalle = metodoSeleccionadoDetalle === met ? null : met;
    render();
  });

  root.querySelector("#detalleMetodoCierre").addEventListener("click", (e) => {
    if (e.target.closest("#btnCerrarDetalleMet")) {
      metodoSeleccionadoDetalle = null;
      render();
      return;
    }
    const btnVer = e.target.closest(".btn-ver-cap-cc");
    if (btnVer) {
      abrirVisorCaptureCC(
        decodeURIComponent(btnVer.dataset.compid || ""),
        decodeURIComponent(btnVer.dataset.title || "Comprobante")
      );
    }
  });

  root.querySelector("#listaAbonosHoy").addEventListener("click", (e) => {
    const btnVer = e.target.closest(".btn-ver-cap-cc");
    if (btnVer) {
      abrirVisorCaptureCC(
        decodeURIComponent(btnVer.dataset.compid || ""),
        decodeURIComponent(btnVer.dataset.title || "Comprobante de Abono")
      );
    }
  });

  root.querySelector("#listaGastosHoy").addEventListener("click", (e) => {
    const btnVer = e.target.closest(".btn-ver-cap-cc");
    if (btnVer) {
      abrirVisorCaptureCC(
        decodeURIComponent(btnVer.dataset.compid || ""),
        decodeURIComponent(btnVer.dataset.title || "Comprobante de Gasto")
      );
    }
  });

  root.querySelector("#btnIrArchivoCierre").addEventListener("click", () => {
    if (typeof window.NEXUS_VE_NAV === "function") window.NEXUS_VE_NAV("archivo");
  });

  root.querySelector("#btnEjecutarCierre").addEventListener("click", async () => {
    if (cerrando) return;
    const datos = calcularDatosJornadaActual();
    if (!datos.cantItemsPendientes) {
      return alert("No hay ventas, abonos ni salidas pendientes por cerrar en esta jornada.");
    }

    if (!confirm(`¿Cerrar la caja de la jornada ${datos.jornadaActiva}?\n\n• Facturado: $${formatearMilesComa(datos.totalVentasUsd)}\n• Cobrado en notas: $${formatearMilesComa(datos.totalCobradoNotasUsd)}\n• Abonos: +$${formatearMilesComa(datos.totalAbonosUsd)}\n• Salidas Caja Operativa: -$${formatearMilesComa(datos.totalGastosUsd)}${datos.totalGastosExternosUsd > 0 ? `\n• Gastos Capital Externo (aparte): $${formatearMilesComa(datos.totalGastosExternosUsd)}` : ""}\n• Neto en caja: $${formatearMilesComa(datos.netoUsd)}`)) {
      return;
    }

    cerrando = true;
    const btn = root.querySelector("#btnEjecutarCierre");
    btn.disabled = true;
    btn.textContent = "Cerrando...";

    try {
      const now = Date.now();
      const cierreId = `CIERRE-${datos.jornadaActiva}-${now}`;
      const desgloseMetodos = {};
      for (const [met, rec] of datos.porMetodo.entries()) {
        desgloseMetodos[met] = Number(rec.totalUsd.toFixed(2));
      }

      const notasConAbonosPendientes = notas.filter((n) => {
        if (n.anulada || !Array.isArray(n.abonos)) return false;
        return n.abonos.some((ab) => {
          if (ab.cierreId) return false;
          return (ab.jornadaId && datos.jornadaActiva)
            ? ab.jornadaId === datos.jornadaActiva
            : ((ab.fechaIso || (ab.ts ? obtenerFechaLocalIso(ab.ts) : "")) === datos.hoyLocal);
        });
      });

      const batch = writeBatch(db);
      for (const n of datos.notasPendientes) {
        batch.update(doc(refs.notasEntrega(), n.id), { cierreId, cerradaEn: serverTimestamp() });
      }
      for (const n of notasConAbonosPendientes) {
        const abonosActualizados = (n.abonos || []).map((ab) => {
          if (ab.cierreId) return ab;
          const pertenece = (ab.jornadaId && datos.jornadaActiva)
            ? ab.jornadaId === datos.jornadaActiva
            : ((ab.fechaIso || (ab.ts ? obtenerFechaLocalIso(ab.ts) : "")) === datos.hoyLocal);
          return pertenece ? { ...ab, cierreId } : ab;
        });
        batch.update(doc(refs.notasEntrega(), n.id), { abonos: abonosActualizados });
      }
      for (const g of datos.gastosHoy) {
        batch.update(doc(refs.gastosCaja(), g.id), { cierreId, cerradaEn: serverTimestamp() });
      }

      const nuevaJornadaId = `${datos.hoyLocal}-T${String(now).slice(-4)}`;
      batch.set(doc(refs.cierresCaja(), cierreId), {
        id: cierreId,
        fechaIso: datos.hoyLocal,
        jornadaCerradaId: datos.jornadaActiva,
        cerradoTs: now,
        fechaHoraTxt: formatearFechaHora(now),
        totalVentasUsd: datos.totalVentasUsd,
        totalCobradoNotasUsd: datos.totalCobradoNotasUsd,
        totalAbonosUsd: datos.totalAbonosUsd,
        totalGastosUsd: datos.totalGastosUsd,
        totalGastosExternosUsd: datos.totalGastosExternosUsd,
        netoCajaUsd: datos.netoUsd,
        cantidadNotas: datos.notasPendientes.length,
        cantidadAbonos: datos.abonosHoy.length,
        cantidadGastos: datos.gastosHoy.length,
        desgloseMetodos,
        usuario: state.sesion.usuario || "Administrador",
        creadoEn: serverTimestamp()
      });

      batch.set(refs.empresaRef, { jornadaActivaId: nuevaJornadaId }, { merge: true });
      await batch.commit();

      if (state.empresa) state.empresa.jornadaActivaId = nuevaJornadaId;
      metodoSeleccionadoDetalle = null;
      alert(`✓ Caja cerrada (${cierreId}). Nueva jornada abierta en vivo.`);
    } catch (err) {
      alert("Error cerrando caja: " + err.message);
    } finally {
      cerrando = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.innerHTML = `Cerrar Caja (<span id="cntPendientesCierre">${calcularDatosJornadaActual().cantItemsPendientes}</span>)`;
      }
    }
  });

  async function cargarDatos() {
    const [listaNotas, listaGastos, listaCierres] = await Promise.all([
      typeof state.obtenerNotas === "function"
        ? state.obtenerNotas()
        : getDocs(query(refs.notasEntrega(), where("anulada", "==", false))).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerGastos === "function"
        ? state.obtenerGastos()
        : getDocs(query(refs.gastosCaja(), where("cierreId", "==", null))).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerCierres === "function"
        ? state.obtenerCierres()
        : getDocs(refs.cierresCaja()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
    ]);
    if (!root.isConnected) return;
    notas = listaNotas;
    gastos = listaGastos;
    cierres = [...listaCierres].sort((a, b) => Number(b.cerradoTs || b.creadoTs || 0) - Number(a.cerradoTs || a.creadoTs || 0));
    render();
  }

  await cargarDatos();

  const onTasaChanged = () => {
    if (root.isConnected) render();
  };
  window.addEventListener("ve-tasa-changed", onTasaChanged);

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["notasEntrega", "gastosCaja", "cierresCaja", "empresa"], () => {
        if (!root.isConnected) return;
        notas = state.live?.notasEntrega || notas;
        gastos = state.live?.gastosCaja || gastos;
        cierres = [...(state.live?.cierresCaja || cierres)].sort((a, b) => Number(b.cerradoTs || b.creadoTs || 0) - Number(a.cerradoTs || a.creadoTs || 0));
        render();
      })
    : null;

  return () => {
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
  };
}
