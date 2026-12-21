// venezuela/modules/inicio.js
import {
  getTenantRefs,
  getDocs,
  obtenerFechaLocalIso
} from "../core/db.js";

const EXPIRACION_COT_MS = 3 * 24 * 60 * 60 * 1000;
const ALERTA_COT_HORAS_MS = 24 * 60 * 60 * 1000;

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

function fmtUsdt(n) {
  const val = Number(n || 0);
  return `${val < 0 ? "-" : ""}${formatearMilesComa(Math.abs(val))} USDT`;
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

function esMetodoBancoBs(metodo = "") {
  const m = String(metodo || "").toLowerCase();
  return m.includes("bs") && !m.includes("efectivo");
}

function esMetodoDirectoUsdt(metodo = "") {
  const m = String(metodo || "").toLowerCase();
  return m.includes("binance") || m.includes("usdt");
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

function esGastoCajaOperativa(g) {
  if (!g) return true;
  if (g.origenFondos === "capital_externo" || g.esCapitalExterno === true) return false;
  return true;
}

/**
 * Calcula tanto el valor en USDT al momento del cobro (usdtAlCobro)
 * como el valor revaluado a la última tasa USDT registrada (usdtCierre).
 */
function valorarMovimientoCobro(mov, tasasActuales, fallbackNota = null) {
  const met = mov?.metodo || "Efectivo USD";
  const tUsdtActual = Number(tasasActuales.usdtActiva || 0);
  const tBcv = Number(tasasActuales.bcvActiva || fallbackNota?.tasaBcvUsada || 0);
  const tEur = Number(tasasActuales.eurActiva || fallbackNota?.tasaEurUsada || 0);

  let bs = Number(mov?.montoBs || 0);
  if (esMetodoBs(met) && bs <= 0) {
    const mCanal = Number(mov?.montoCanal ?? mov?.montoUsd ?? 0);
    const modoBs = mov?.tasaBsModo || fallbackNota?.tasaBsModo || fallbackNota?.tarifaVentaModo || "BCV";
    const tRef = modoBs === "EUR"
      ? (tEur > 0 ? tEur : tBcv)
      : (modoBs === "USDT" ? (tUsdtActual > 0 ? tUsdtActual : tBcv) : (tBcv > 0 ? tBcv : tUsdtActual));
    if (mCanal > 0 && tRef > 0) bs = redondear2(mCanal * tRef);
  } else if (esMetodoEur(met) && bs <= 0) {
    const mEur = Number(mov?.montoEur || mov?.montoCanal || mov?.montoUsd || 0);
    if (mEur > 0 && tEur > 0) bs = redondear2(mEur * tEur);
  }

  let usdtAlCobro = 0;
  if (mov?.usdtAlCobro !== undefined && mov?.usdtAlCobro !== null && Number(mov.usdtAlCobro) >= 0) {
    usdtAlCobro = redondear2(mov.usdtAlCobro);
  } else if (esMetodoDirectoUsdt(met)) {
    usdtAlCobro = redondear2(mov?.montoCanal ?? mov?.montoUsd ?? 0);
  } else if (esMetodoBs(met) || esMetodoEur(met)) {
    const tCobro = Number(mov?.tasaUsdtAlCobro || fallbackNota?.tasaUsdtUsada || tUsdtActual || 0);
    usdtAlCobro = (bs > 0 && tCobro > 0)
      ? redondear2(bs / tCobro)
      : redondear2(mov?.montoCanal ?? mov?.montoUsd ?? 0);
  } else {
    usdtAlCobro = redondear2(mov?.montoCanal ?? mov?.montoUsd ?? 0);
  }

  let usdtCierre = usdtAlCobro;
  if (esMetodoBs(met)) {
    usdtCierre = (bs > 0 && tUsdtActual > 0)
      ? redondear2(bs / tUsdtActual)
      : usdtAlCobro;
  }

  return {
    usdtAlCobro,
    usdtCierre,
    bs: esMetodoBs(met) ? redondear2(bs) : 0
  };
}

function calcularGastoUsdtYBs(g, tasasActuales) {
  const tBcv = Number(g.tasaBcvUsada || tasasActuales.bcvActiva || 0);
  const tUsdtCobro = Number(g.tasaUsdtUsada || tasasActuales.usdtActiva || 0);
  const tUsdtActual = Number(tasasActuales.usdtActiva || g.tasaUsdtUsada || 0);
  const tEur = Number(g.tasaEurUsada || tasasActuales.eurActiva || 0);
  const met = g.metodo || "Efectivo USD";
  const mOrig = Number(g.montoOriginal ?? g.montoUsd ?? 0);
  const mBs = Number(g.montoBs || 0);

  if (esMetodoBs(met)) {
    const bs = mBs > 0 ? redondear2(mBs) : (mOrig > 0 ? redondear2(mOrig) : (tBcv > 0 ? redondear2(Number(g.montoUsd || 0) * tBcv) : 0));
    const usdtAlCobro = Number(g.montoUsdt || 0) > 0
      ? redondear2(g.montoUsdt)
      : (tUsdtCobro > 0 && bs > 0 ? redondear2(bs / tUsdtCobro) : redondear2(Number(g.montoUsd || 0)));
    const usdtCierre = tUsdtActual > 0 && bs > 0 ? redondear2(bs / tUsdtActual) : usdtAlCobro;
    return { usdtAlCobro, usdtCierre, bs };
  }

  if (esMetodoEur(met)) {
    const bs = mBs > 0 ? redondear2(mBs) : (tEur > 0 ? redondear2(mOrig * tEur) : 0);
    const usdtAlCobro = Number(g.montoUsdt || 0) > 0
      ? redondear2(g.montoUsdt)
      : (tUsdtCobro > 0 && bs > 0 ? redondear2(bs / tUsdtCobro) : redondear2(Number(g.montoUsd || 0)));
    const usdtCierre = tUsdtActual > 0 && bs > 0 ? redondear2(bs / tUsdtActual) : usdtAlCobro;
    return { usdtAlCobro, usdtCierre, bs: 0 };
  }

  const usdtVal = redondear2(Number(g.montoUsdt || g.montoUsd || mOrig || 0));
  return { usdtAlCobro: usdtVal, usdtCierre: usdtVal, bs: 0 };
}

function obtenerDatosSemanaCaracas() {
  const hoyIso = obtenerFechaLocalIso();
  const baseDate = new Date(`${hoyIso}T12:00:00Z`);
  const diaSem = baseDate.getUTCDay();
  const diffALunes = diaSem === 0 ? -6 : 1 - diaSem;

  const lunesDate = new Date(baseDate.getTime() + diffALunes * 86400000);
  const NOMBRES_CORTOS = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];
  const dias = [];

  for (let i = 0; i < 7; i++) {
    const d = new Date(lunesDate.getTime() + i * 86400000);
    const iso = d.toISOString().slice(0, 10);
    const [, m, day] = iso.split("-");
    dias.push({
      iso,
      etiqueta: NOMBRES_CORTOS[i],
      fechaCorta: `${day}/${m}`,
      esHoy: iso === hoyIso,
      esFuturo: iso > hoyIso,
      totalUsd: 0,
      cantidadVentas: 0
    });
  }

  return {
    hoyIso,
    lunesIso: dias[0].iso,
    domingoIso: dias[6].iso,
    rangoTexto: `${dias[0].fechaCorta} al ${dias[6].fechaCorta}`,
    dias
  };
}

function esPagoDigital(metodo = "") {
  const m = String(metodo || "").toLowerCase();
  return (
    m.includes("pago") ||
    m.includes("móvil") ||
    m.includes("movil") ||
    m.includes("transf") ||
    m.includes("zelle") ||
    m.includes("binance") ||
    m.includes("usdt")
  );
}

function pagoTieneComprobante(p = {}) {
  return Boolean(
    p.comprobanteId ||
    p.tieneCapture ||
    p.comprobanteUrl ||
    p.captureUrl ||
    p.comprobanteBase64
  );
}

function obtenerExpiracionCot(c) {
  const creado = Number(c?.creadoTs || 0);
  return Number(c?.expiraTs || (creado > 0 ? creado + EXPIRACION_COT_MS : 0));
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const usaDobleInventario = state.empresa?.modulos?.dobleInventario !== false;
  const esModoCalzado = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );
  const esCapturesActivos = Boolean(
    state.empresa?.capturesPagos || state.empresa?.modulos?.capturesPagos || esModoCalzado
  );
  const nombreEmpresa = state.empresa?.nombre || state.sesion?.nombreEmpresa || "Central";
  const semanaInicial = obtenerDatosSemanaCaracas();

  let cacheCatalogo = [];
  let cacheNotas = [];
  let cacheGastos = [];
  let cacheCotizaciones = [];
  let cargando = false;

  root.innerHTML = `
    <div id="inicioWrap" class="space-y-6 max-w-7xl mx-auto pb-8">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div class="text-[11px] font-bold uppercase tracking-widest text-slate-400">Panel Ejecutivo • En vivo</div>
          <h1 id="tituloEmpresaInicio" class="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-950 mt-0.5">${escaparHtml(nombreEmpresa)}</h1>
        </div>
        <div class="flex items-center gap-2">
          <button id="btnRefrescarInicio" type="button" class="ve-pill-action px-3.5 py-2 rounded-full bg-white border border-slate-200/90 text-xs font-bold text-slate-700 hover:border-slate-400 cursor-pointer flex items-center gap-1.5 shadow-2xs transition">
            <span>↻</span> <span id="lblSyncInicio">Sincronizar</span>
          </button>
          <button type="button" data-go="caja-pos" class="px-4 py-2 rounded-full bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer flex items-center gap-1.5 shadow-sm transition">
            <span>+</span> <span>Nueva Venta</span>
          </button>
        </div>
      </div>

      <div>
        <div class="text-[11px] font-extrabold uppercase tracking-wider text-slate-400 mb-3">Operaciones Principales</div>
        <div class="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
          <button type="button" data-go="caja-pos" class="ve-hub-card group text-left p-4 sm:p-5 rounded-2xl bg-white border border-slate-200/80 hover:border-slate-900 hover:shadow-md transition cursor-pointer flex flex-col justify-between min-h-[138px]">
            <div class="flex items-center justify-between">
              <span class="w-10 h-10 rounded-xl bg-slate-950 text-white flex items-center justify-center text-base font-bold shadow-xs">🧾</span>
              <span class="w-8 h-8 rounded-full border border-slate-200 flex items-center justify-center text-xs text-slate-500 group-hover:bg-slate-950 group-hover:text-white group-hover:border-slate-950 transition">↗</span>
            </div>
            <div class="pt-5">
              <div class="text-sm sm:text-[15px] font-extrabold text-slate-950">Punto de Venta</div>
              <div class="text-[11px] text-slate-500 mt-0.5">Emitir nota de entrega</div>
            </div>
          </button>

          <button type="button" data-go="archivo" class="ve-hub-card group text-left p-4 sm:p-5 rounded-2xl bg-white border border-slate-200/80 hover:border-slate-900 hover:shadow-md transition cursor-pointer flex flex-col justify-between min-h-[138px]">
            <div class="flex items-center justify-between">
              <span class="w-10 h-10 rounded-xl bg-slate-900 text-white flex items-center justify-center text-base font-bold shadow-xs">📋</span>
              <span class="w-8 h-8 rounded-full border border-slate-200 flex items-center justify-center text-xs text-slate-500 group-hover:bg-slate-950 group-hover:text-white group-hover:border-slate-950 transition">↗</span>
            </div>
            <div class="pt-5">
              <div class="text-sm sm:text-[15px] font-extrabold text-slate-950">Ventas del Día</div>
              <div id="subCardVentasHoy" class="text-[11px] text-slate-500 mt-0.5">Calculando jornada...</div>
            </div>
          </button>

          <button type="button" data-go="catalogo" class="ve-hub-card group text-left p-4 sm:p-5 rounded-2xl bg-white border border-slate-200/80 hover:border-slate-900 hover:shadow-md transition cursor-pointer flex flex-col justify-between min-h-[138px]">
            <div class="flex items-center justify-between">
              <span class="w-10 h-10 rounded-xl bg-slate-800 text-white flex items-center justify-center text-base font-bold shadow-xs">📦</span>
              <span class="w-8 h-8 rounded-full border border-slate-200 flex items-center justify-center text-xs text-slate-500 group-hover:bg-slate-950 group-hover:text-white group-hover:border-slate-950 transition">↗</span>
            </div>
            <div class="pt-5">
              <div class="text-sm sm:text-[15px] font-extrabold text-slate-950">${usaDobleInventario ? "Inventario y Bodega" : "Inventario"}</div>
              <div id="subCardInventario" class="text-[11px] text-slate-500 mt-0.5">Existencias y precios</div>
            </div>
          </button>

          <button type="button" data-go="deudores" class="ve-hub-card group text-left p-4 sm:p-5 rounded-2xl bg-white border border-slate-200/80 hover:border-slate-900 hover:shadow-md transition cursor-pointer flex flex-col justify-between min-h-[138px]">
            <div class="flex items-center justify-between">
              <span class="w-10 h-10 rounded-xl bg-slate-700 text-white flex items-center justify-center text-base font-bold shadow-xs">💳</span>
              <span class="w-8 h-8 rounded-full border border-slate-200 flex items-center justify-center text-xs text-slate-500 group-hover:bg-slate-950 group-hover:text-white group-hover:border-slate-950 transition">↗</span>
            </div>
            <div class="pt-5">
              <div class="text-sm sm:text-[15px] font-extrabold text-slate-950">Cuentas por Cobrar</div>
              <div id="subCardDeudores" class="text-[11px] text-slate-500 mt-0.5">Saldos pendientes</div>
            </div>
          </button>
        </div>
      </div>

      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div class="ve-card p-4 sm:p-5 bg-white">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Facturado Hoy</div>
          <div id="kpiHoyTotal" class="font-mono-ve text-xl sm:text-2xl font-extrabold text-slate-950 mt-1.5">0 USDT</div>
          <div id="kpiHoyNotas" class="text-[11px] font-semibold text-slate-500 mt-1">0 operaciones</div>
        </div>
        <div class="ve-card p-4 sm:p-5 bg-white">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Equiv. al Cierre Hoy</div>
          <div id="kpiHoyCobrado" class="font-mono-ve text-xl sm:text-2xl font-extrabold text-emerald-700 mt-1.5">0 USDT</div>
          <div id="kpiHoyCobradoSub" class="text-[11px] font-semibold text-slate-500 mt-1">Al cobro: 0 USDT</div>
        </div>
        <div class="ve-card p-4 sm:p-5 bg-white">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Ventas Semana</div>
          <div id="kpiSemanaTotal" class="font-mono-ve text-xl sm:text-2xl font-extrabold text-slate-950 mt-1.5">0 USDT</div>
          <div id="kpiSemanaRango" class="text-[11px] font-semibold text-slate-500 mt-1">Lun ${semanaInicial.rangoTexto}</div>
        </div>
        <div class="ve-card p-4 sm:p-5 bg-white">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Alertas Activas</div>
          <div id="kpiAlertasCount" class="font-mono-ve text-xl sm:text-2xl font-extrabold text-amber-600 mt-1.5">0</div>
          <div id="kpiAlertasSub" class="text-[11px] font-semibold text-slate-500 mt-1">Stock bajo (&lt;20%) y avisos</div>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div class="lg:col-span-7 ve-card p-4 sm:p-5 bg-white flex flex-col justify-between space-y-4">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Rendimiento Semanal (Reinicio cada Lunes)</div>
              <h2 class="text-base font-extrabold text-slate-950 mt-0.5">Ventas de Lunes a Domingo</h2>
            </div>
            <span id="badgeRangoGrafica" class="px-3 py-1 rounded-full bg-slate-100 text-slate-700 font-mono-ve text-[11px] font-bold">
              ${semanaInicial.rangoTexto}
            </span>
          </div>

          <div id="graficaSemanalWrap" class="pt-2">
            <div class="h-48 flex items-center justify-center text-xs text-slate-400 font-bold">
              Cargando gráfica de la semana...
            </div>
          </div>

          <div class="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 font-semibold">
            <span>Ciclo activo: Lunes a Domingo (Hora Caracas)</span>
            <button type="button" data-go="analitica" class="font-extrabold text-slate-900 hover:underline cursor-pointer">
              Ver analítica completa →
            </button>
          </div>
        </div>

        <div class="lg:col-span-5 ve-card p-4 sm:p-5 bg-white flex flex-col justify-between space-y-3">
          <div class="flex items-center justify-between gap-2">
            <div>
              <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Monitoreo Inteligente</div>
              <h2 class="text-base font-extrabold text-slate-950 mt-0.5">Notificaciones Importantes</h2>
            </div>
            <span id="badgeNotifTotal" class="px-2.5 py-1 rounded-full bg-amber-100 text-amber-900 font-mono-ve text-[11px] font-extrabold">
              0
            </span>
          </div>

          <div id="listaNotificacionesInicio" class="space-y-2 max-h-72 overflow-y-auto pr-0.5">
            <div class="text-xs text-slate-400 text-center py-8 font-bold">Analizando inventario y operaciones...</div>
          </div>

          <div class="pt-3 border-t border-slate-100 flex items-center justify-between text-[11px]">
            <span class="text-slate-400 font-semibold">Umbral crítico: &lt; 20% del lote</span>
            <button type="button" data-go="pedido-sugerido" class="font-extrabold text-slate-900 hover:underline cursor-pointer">
              Ir a Pedido Sugerido →
            </button>
          </div>
        </div>
      </div>

      <div>
        <div class="text-[11px] font-extrabold uppercase tracking-wider text-slate-400 mb-2.5">Administración</div>
        <div class="ve-dock-bar rounded-2xl bg-slate-950 text-white p-2.5 sm:px-5 sm:py-3.5 grid grid-cols-2 sm:grid-cols-4 gap-2 shadow-md">
          <button type="button" data-go="cotizaciones" class="flex items-center gap-2.5 px-3 py-2.5 rounded-xl hover:bg-white/10 transition text-xs font-bold cursor-pointer">
            <span class="w-7 h-7 rounded-lg bg-white/10 flex items-center justify-center text-sm">📄</span>
            <span class="truncate">Cotizaciones</span>
            <span id="badgeCotsInicioDock" class="hidden ml-auto px-1.5 py-0.5 rounded-full bg-amber-500 text-white font-mono-ve text-[10px] font-extrabold">0</span>
          </button>
          <button type="button" data-go="clientes" class="flex items-center gap-2.5 px-3 py-2.5 rounded-xl hover:bg-white/10 transition text-xs font-bold cursor-pointer">
            <span class="w-7 h-7 rounded-lg bg-white/10 flex items-center justify-center text-sm">👥</span>
            <span>Clientes</span>
          </button>
          <button type="button" data-go="cierre-caja" class="flex items-center gap-2.5 px-3 py-2.5 rounded-xl hover:bg-white/10 transition text-xs font-bold cursor-pointer">
            <span class="w-7 h-7 rounded-lg bg-white/10 flex items-center justify-center text-sm">🔒</span>
            <span>Arqueo y Cierre</span>
          </button>
          <button type="button" data-go="configuracion-logos" class="flex items-center gap-2.5 px-3 py-2.5 rounded-xl hover:bg-white/10 transition text-xs font-bold cursor-pointer">
            <span class="w-7 h-7 rounded-lg bg-white/10 flex items-center justify-center text-sm">⚙️</span>
            <span>Configuración</span>
          </button>
        </div>
      </div>
    </div>
  `;

  root.querySelectorAll("[data-go]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const destino = btn.dataset.go;
      if (destino && typeof window.NEXUS_VE_NAV === "function") {
        window.NEXUS_VE_NAV(destino);
      }
    });
  });

  function renderGraficaSemanal(diasSemana) {
    const wrap = root.querySelector("#graficaSemanalWrap");
    if (!wrap) return;
    const maxVal = Math.max(10, ...diasSemana.map((d) => d.totalUsd));

    wrap.innerHTML = `
      <div class="grid grid-cols-7 gap-2 sm:gap-3 items-end h-48 pt-6 px-1">
        ${diasSemana.map((d) => {
          const pct = d.totalUsd > 0 ? Math.max(10, Math.round((d.totalUsd / maxVal) * 100)) : 4;
          const barCls = d.esHoy
            ? "bg-slate-950 shadow-sm"
            : d.totalUsd > 0
              ? "bg-slate-400/80 hover:bg-slate-700"
              : "bg-slate-200/70";
          return `
            <div class="flex flex-col items-center justify-end h-full gap-1.5 min-w-0">
              <div class="font-mono-ve text-[10px] font-extrabold ${d.esHoy ? "text-slate-950" : "text-slate-500"} truncate max-w-full">
                ${d.totalUsd > 0 ? `$${formatearMilesComa(Math.round(d.totalUsd))}` : "—"}
              </div>
              <div class="w-full max-w-[38px] flex-1 flex items-end justify-center bg-slate-100/80 rounded-xl p-1">
                <div class="w-full rounded-lg transition-all duration-300 ${barCls}" style="height:${pct}%"></div>
              </div>
              <div class="text-center leading-tight">
                <div class="text-[11px] font-extrabold ${d.esHoy ? "text-slate-950" : "text-slate-600"}">${d.etiqueta}</div>
                <div class="text-[9px] font-mono-ve text-slate-400">${d.fechaCorta}</div>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    `;
  }

  function calcularAlertasStockBajo(catalogo = []) {
    const alertas = [];
    for (const p of catalogo) {
      if (!p || p.activoParaFactura === false) continue;

      const stockActual = Math.max(0, Number(p.stockAlmacen || 0));
      const baseRef = Math.max(
        Number(p.stockInicialCiclo || 0),
        Number(p.stockReferencia20 || 0),
        Number(p.stockMaximoHistorico || 0)
      );

      const umbralInferido = baseRef > 0 ? baseRef * 0.2 : (esModoCalzado ? 2 : 3);
      const pctRestante = baseRef > 0 ? Math.round((stockActual / baseRef) * 100) : null;

      if (baseRef >= 2 && stockActual < umbralInferido) {
        alertas.push({
          id: p.id,
          codigo: p.codigo || p.id,
          descripcion: p.descripcion || p.codigo || p.id,
          talla: p.talla || "",
          color: p.colorProducto || "",
          stockActual,
          baseRef,
          pctRestante: pctRestante ?? 0,
          agotado: stockActual === 0
        });
      } else if (baseRef === 0 && stockActual > 0 && stockActual <= (esModoCalzado ? 1 : 2)) {
        alertas.push({
          id: p.id,
          codigo: p.codigo || p.id,
          descripcion: p.descripcion || p.codigo || p.id,
          talla: p.talla || "",
          color: p.colorProducto || "",
          stockActual,
          baseRef: 0,
          pctRestante: 15,
          agotado: false
        });
      }
    }

    return alertas.sort((a, b) => a.stockActual - b.stockActual || a.pctRestante - b.pctRestante);
  }

  function renderNotificaciones({ alertasStock = [], sinComprobante = 0, vencidas30 = 0, cotsPorVencer = 0 }) {
    const cont = root.querySelector("#listaNotificacionesInicio");
    const badge = root.querySelector("#badgeNotifTotal");
    const kpiCount = root.querySelector("#kpiAlertasCount");
    const kpiSub = root.querySelector("#kpiAlertasSub");
    if (!cont) return;

    const totalAvisos =
      alertasStock.length +
      (sinComprobante > 0 ? 1 : 0) +
      (vencidas30 > 0 ? 1 : 0) +
      (cotsPorVencer > 0 ? 1 : 0);

    badge.textContent = String(totalAvisos);
    kpiCount.textContent = String(totalAvisos);
    kpiSub.textContent = alertasStock.length
      ? `${alertasStock.length} producto(s) bajo 20%`
      : (totalAvisos > 0 ? "Avisos operativos pendientes" : "Sin quiebres críticos de stock");

    const itemsHtml = [];

    if (vencidas30 > 0) {
      itemsHtml.push(`
        <div data-go-notif="deudores" class="p-3 rounded-xl bg-rose-50 border border-rose-200 flex items-start justify-between gap-2 cursor-pointer hover:bg-rose-100/70 transition">
          <div class="min-w-0">
            <div class="text-xs font-extrabold text-rose-900">Cuentas vencidas (+30 días)</div>
            <div class="text-[11px] text-rose-700 mt-0.5">Tienes <strong>${vencidas30}</strong> nota(s) con saldo vencido por gestionar.</div>
          </div>
          <span class="text-xs font-extrabold text-rose-800 shrink-0">Revisar →</span>
        </div>
      `);
    }

    if (cotsPorVencer > 0) {
      itemsHtml.push(`
        <div data-go-notif="archivo" class="p-3 rounded-xl bg-sky-50 border border-sky-200 flex items-start justify-between gap-2 cursor-pointer hover:bg-sky-100/70 transition">
          <div class="min-w-0">
            <div class="text-xs font-extrabold text-sky-950">Cotizaciones por vencer (&lt;24h)</div>
            <div class="text-[11px] text-sky-800 mt-0.5"><strong>${cotsPorVencer}</strong> cotización(es) se borrarán pronto si el cliente no confirma.</div>
          </div>
          <span class="text-xs font-extrabold text-sky-900 shrink-0">Ver →</span>
        </div>
      `);
    }

    if (esCapturesActivos && sinComprobante > 0) {
      itemsHtml.push(`
        <div data-go-notif="archivo" class="p-3 rounded-xl bg-amber-50 border border-amber-200 flex items-start justify-between gap-2 cursor-pointer hover:bg-amber-100/70 transition">
          <div class="min-w-0">
            <div class="text-xs font-extrabold text-amber-950">Pagos sin comprobante adjunto</div>
            <div class="text-[11px] text-amber-800 mt-0.5"><strong>${sinComprobante}</strong> nota(s) con pago digital sin comprobante cargado.</div>
          </div>
          <span class="text-xs font-extrabold text-amber-900 shrink-0">Adjuntar →</span>
        </div>
      `);
    }

    for (const al of alertasStock.slice(0, 12)) {
      const detalleVar = [al.talla || "", al.color || ""].filter(Boolean).join(" • ");
      const etiquetaStock = al.agotado
        ? `<span class="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[10px] font-extrabold">0 und (Agotado)</span>`
        : `<span class="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-extrabold">Quedan ${al.stockActual}${al.baseRef > 0 ? ` de ${al.baseRef} (${al.pctRestante}%)` : " und"}</span>`;

      itemsHtml.push(`
        <div data-go-notif="catalogo" class="p-2.5 rounded-xl bg-slate-50 border border-slate-200/90 flex items-center justify-between gap-2 cursor-pointer hover:border-slate-400 transition">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve text-[11px] font-extrabold text-slate-900">${escaparHtml(al.codigo)}</span>
              ${etiquetaStock}
            </div>
            <div class="text-xs font-semibold text-slate-700 truncate mt-0.5">${escaparHtml(al.descripcion)}${detalleVar ? ` (${escaparHtml(detalleVar)})` : ""}</div>
          </div>
          <span class="text-xs font-bold text-slate-400 shrink-0">↗</span>
        </div>
      `);
    }

    if (!itemsHtml.length) {
      cont.innerHTML = `
        <div class="p-6 rounded-2xl bg-slate-50 border border-slate-200/70 text-center space-y-1">
          <div class="text-sm font-extrabold text-slate-800">Todo en orden</div>
          <div class="text-xs text-slate-500">Todos tus productos superan el 20% de disponibilidad y no hay comprobantes pendientes.</div>
        </div>
      `;
      return;
    }

    cont.innerHTML = itemsHtml.join("");
    cont.querySelectorAll("[data-go-notif]").forEach((el) => {
      el.addEventListener("click", () => {
        if (typeof window.NEXUS_VE_NAV === "function") {
          window.NEXUS_VE_NAV(el.dataset.goNotif);
        }
      });
    });
  }

  function pintarDashboardConDatos(catalogo = [], notas = [], gastos = [], cotizaciones = []) {
    if (!root.isConnected) return;
    cacheCatalogo = catalogo;
    cacheNotas = notas;
    cacheGastos = gastos;
    cacheCotizaciones = cotizaciones;

    const semana = obtenerDatosSemanaCaracas();
    const tasas = getTasaActiva(state);
    const mapaDias = new Map(semana.dias.map((d) => [d.iso, { ...d, totalUsd: 0, cantidadVentas: 0 }]));

    const nomEmpActual = state.empresa?.nombre || state.sesion?.nombreEmpresa || "Central";
    const titEl = root.querySelector("#tituloEmpresaInicio");
    if (titEl) titEl.textContent = nomEmpActual;
    const rangoEl = root.querySelector("#kpiSemanaRango");
    if (rangoEl) rangoEl.textContent = `Lun ${semana.rangoTexto}`;
    const badgeGrafEl = root.querySelector("#badgeRangoGrafica");
    if (badgeGrafEl) badgeGrafEl.textContent = semana.rangoTexto;

    let hoyTotal = 0;
    let hoyCobradoAlCobroUsdt = 0;
    let hoyCobradoCierreUsdt = 0;
    let hoyBancoBsNeto = 0;
    let hoyNotas = 0;
    let semanaTotal = 0;
    let sinComprobante = 0;
    let carteraActivaUsdt = 0;
    let vencidas30 = 0;
    const ahora = Date.now();

    for (const n of notas) {
      if (!n || n.anulada) continue;

      const fIso = String(n.fechaIso || (n.creadoTs ? obtenerFechaLocalIso(n.creadoTs) : "")).trim();
      const total = Number(n.totalUsd || 0);
      const saldoPend = Number(n.saldoPendienteUsd ?? (n.esCredito ? total : 0) ?? 0);

      if (saldoPend > 0.01) {
        carteraActivaUsdt = redondear2(
          carteraActivaUsdt + convertirSaldoAUsdt(saldoPend, n.monedaCredito || "USDT", tasas)
        );
        const baseTs = Number(n.creadoTs || 0);
        const dias = baseTs ? (ahora - baseTs) / 86400000 : 0;
        if (dias >= 30 || (n.venceTs && ahora > n.venceTs && dias >= 30)) {
          vencidas30 += 1;
        }
      }

      if (mapaDias.has(fIso)) {
        const itemDia = mapaDias.get(fIso);
        itemDia.totalUsd = redondear2(itemDia.totalUsd + total);
        itemDia.cantidadVentas += 1;
        semanaTotal = redondear2(semanaTotal + total);
      }

      if (fIso === semana.hoyIso) {
        hoyTotal = redondear2(hoyTotal + total);
        hoyNotas += 1;
        if (Array.isArray(n.pagos)) {
          for (const p of n.pagos) {
            if (p.usandoSaldoFavor || p.metodo === "Saldo a Favor") continue;
            const val = valorarMovimientoCobro(p, tasas, n);
            hoyCobradoAlCobroUsdt = redondear2(hoyCobradoAlCobroUsdt + val.usdtAlCobro);
            hoyCobradoCierreUsdt = redondear2(hoyCobradoCierreUsdt + val.usdtCierre);
            if (esMetodoBancoBs(p.metodo)) {
              hoyBancoBsNeto = redondear2(hoyBancoBsNeto + val.bs);
            }
          }
        }

        const vueltoVal = redondear2(Number(n.vueltoEntregadoUsd ?? n.vueltoEntregadoCanal ?? 0));
        if (vueltoVal > 0.009) {
          const metVuelto = n.metodoVuelto || "Efectivo USD";
          const esNotaEnBs = n.monedaCanal === "BS" || n.tarifaVentaModo === "BS";
          const vueltoBsExp = Number(n.vueltoEntregadoBs || 0) > 0
            ? Number(n.vueltoEntregadoBs)
            : (esNotaEnBs ? vueltoVal : 0);
          const valVuelto = valorarMovimientoCobro(
            {
              metodo: metVuelto,
              montoUsd: vueltoVal,
              montoCanal: Number(n.vueltoEntregadoCanal ?? vueltoVal),
              montoBs: vueltoBsExp,
              tasaUsdtAlCobro: Number(n.tasaUsdtUsada || 0)
            },
            tasas,
            n
          );
          hoyCobradoAlCobroUsdt = redondear2(hoyCobradoAlCobroUsdt - valVuelto.usdtAlCobro);
          hoyCobradoCierreUsdt = redondear2(hoyCobradoCierreUsdt - valVuelto.usdtCierre);
          if (esMetodoBancoBs(metVuelto)) {
            hoyBancoBsNeto = redondear2(hoyBancoBsNeto - valVuelto.bs);
          }
        }
      }

      if (Array.isArray(n.abonos)) {
        for (const ab of n.abonos) {
          if (ab.usandoSaldoFavor || ab.metodo === "Saldo a Favor") continue;
          const abFechaIso = String(ab.fechaIso || (ab.ts ? obtenerFechaLocalIso(ab.ts) : "")).trim();
          if (abFechaIso === semana.hoyIso) {
            const montoEquiv = ab.montoUsdEquivalente !== undefined && Number(ab.montoUsdEquivalente) > 0
              ? Number(ab.montoUsdEquivalente)
              : Number(ab.montoUsd || 0);
            const totalAb = redondear2(montoEquiv + Number(ab.sobrepagoUsd || 0));
            const valAb = valorarMovimientoCobro({ ...ab, montoUsd: totalAb }, tasas, {
              tarifaVentaModo: "BCV",
              tasaBcvUsada: ab.tasaBcvUsada,
              tasaUsdtUsada: ab.tasaUsdtAlCobro || ab.tasaUsdtUsada,
              tasaEurUsada: ab.tasaEurUsada
            });
            hoyCobradoAlCobroUsdt = redondear2(hoyCobradoAlCobroUsdt + valAb.usdtAlCobro);
            hoyCobradoCierreUsdt = redondear2(hoyCobradoCierreUsdt + valAb.usdtCierre);
            if (esMetodoBancoBs(ab.metodo)) {
              hoyBancoBsNeto = redondear2(hoyBancoBsNeto + valAb.bs);
            }
          }
        }
      }

      if (esCapturesActivos && Array.isArray(n.pagos)) {
        const faltaSoporte = n.pagos.some((p) => {
          const monto = Number(p.montoCanal ?? p.montoUsd ?? 0);
          return monto > 0.01 && esPagoDigital(p.metodo) && !pagoTieneComprobante(p);
        });
        if (faltaSoporte) sinComprobante += 1;
      }
    }

    let hoyGastosCajaAlCobro = 0;
    let hoyGastosCajaCierre = 0;
    for (const g of gastos) {
      if (!esGastoCajaOperativa(g)) continue;
      const gFecha = String(g.fechaIso || (g.creadoTs ? obtenerFechaLocalIso(g.creadoTs) : ""));
      if (gFecha !== semana.hoyIso) continue;
      const gConv = calcularGastoUsdtYBs(g, tasas);
      hoyGastosCajaAlCobro = redondear2(hoyGastosCajaAlCobro + gConv.usdtAlCobro);
      hoyGastosCajaCierre = redondear2(hoyGastosCajaCierre + gConv.usdtCierre);
      if (esMetodoBancoBs(g.metodo)) {
        hoyBancoBsNeto = redondear2(hoyBancoBsNeto - gConv.bs);
      }
    }

    const netoAlCobroUsdt = redondear2(hoyCobradoAlCobroUsdt - hoyGastosCajaAlCobro);
    const netoCierreUsdt = redondear2(hoyCobradoCierreUsdt - hoyGastosCajaCierre);
    const difTasaUsdt = redondear2(netoCierreUsdt - netoAlCobroUsdt);

    const diasActualizados = Array.from(mapaDias.values());
    const variantesVisibles = catalogo.filter(
      (p) => p && (p.activoParaFactura !== false || Number(p.stockAlmacen || 0) > 0)
    );
    const unidadesTotales = catalogo.reduce((acc, p) => acc + Math.max(0, Number(p.stockAlmacen || 0)), 0);

    const cotsVigentes = cotizaciones.filter((c) => {
      const exp = obtenerExpiracionCot(c);
      return !exp || exp > ahora;
    });
    const cotsPorVencer = cotsVigentes.filter((c) => {
      const exp = obtenerExpiracionCot(c);
      return exp > ahora && (exp - ahora) <= ALERTA_COT_HORAS_MS;
    }).length;

    const badgeCotsDock = root.querySelector("#badgeCotsInicioDock");
    if (badgeCotsDock) {
      if (cotsVigentes.length > 0) {
        badgeCotsDock.textContent = String(cotsVigentes.length);
        badgeCotsDock.classList.remove("hidden");
      } else {
        badgeCotsDock.classList.add("hidden");
      }
    }

    root.querySelector("#kpiHoyTotal").textContent = fmtUsdt(hoyTotal);
    root.querySelector("#kpiHoyNotas").textContent = `${hoyNotas} operación(es) hoy`;
    root.querySelector("#kpiHoyCobrado").textContent = fmtUsdt(netoCierreUsdt);

    const partesSub = [`Al cobro: ${fmtUsdt(netoAlCobroUsdt)}`];
    if (Math.abs(difTasaUsdt) >= 0.01) {
      partesSub.push(`Var. tasa: ${difTasaUsdt > 0 ? "+" : ""}${formatearMilesComa(difTasaUsdt)} USDT`);
    }
    if (Math.abs(hoyBancoBsNeto) > 0.01) {
      partesSub.push(`Cuenta Bs.: Bs. ${formatearMilesComa(hoyBancoBsNeto)}`);
    }
    root.querySelector("#kpiHoyCobradoSub").textContent = partesSub.join(" • ");

    root.querySelector("#kpiSemanaTotal").textContent = fmtUsdt(semanaTotal);

    root.querySelector("#subCardVentasHoy").textContent = `${hoyNotas} venta(s) • ${fmtUsdt(hoyTotal)}`;
    root.querySelector("#subCardInventario").textContent = `${variantesVisibles.length} ítems • ${unidadesTotales} und`;
    root.querySelector("#subCardDeudores").textContent = carteraActivaUsdt > 0.01
      ? `${formatearMilesComa(carteraActivaUsdt)} USDT por cobrar${vencidas30 > 0 ? ` (${vencidas30} +30d)` : ""}`
      : "Cartera al día";

    renderGraficaSemanal(diasActualizados);

    const alertasStock = calcularAlertasStockBajo(catalogo);
    renderNotificaciones({
      alertasStock,
      sinComprobante,
      vencidas30,
      cotsPorVencer
    });
  }

  async function cargarDashboard(forzar = false) {
    if (cargando) return;
    cargando = true;
    const btnRef = root.querySelector("#btnRefrescarInicio");
    const lblSync = root.querySelector("#lblSyncInicio");
    if (btnRef) btnRef.disabled = true;
    if (lblSync) lblSync.textContent = "Sincronizando...";

    try {
      const [catalogo, notas, gastos, cotizaciones] = await Promise.all([
        typeof state.obtenerCatalogo === "function"
          ? state.obtenerCatalogo({ forzar })
          : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerNotas === "function"
          ? state.obtenerNotas({ forzar })
          : getDocs(refs.notasEntrega()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerGastos === "function"
          ? state.obtenerGastos({ forzar })
          : getDocs(refs.gastosCaja()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerCotizaciones === "function"
          ? state.obtenerCotizaciones({ forzar })
          : getDocs(refs.cotizaciones()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
      ]);

      pintarDashboardConDatos(catalogo, notas, gastos, cotizaciones);
    } catch (err) {
      console.warn("Error cargando Inicio:", err);
    } finally {
      cargando = false;
      if (btnRef && root.isConnected) btnRef.disabled = false;
      if (lblSync && root.isConnected) lblSync.textContent = "Sincronizar";
    }
  }

  root.querySelector("#btnRefrescarInicio")?.addEventListener("click", () => cargarDashboard(true));

  const onTasaChanged = () => {
    if (!root.isConnected) return;
    pintarDashboardConDatos(cacheCatalogo, cacheNotas, cacheGastos, cacheCotizaciones);
  };
  window.addEventListener("ve-tasa-changed", onTasaChanged);

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["catalogo", "notasEntrega", "gastosCaja", "cotizaciones", "empresa"], () => {
        if (!root.isConnected) return;
        pintarDashboardConDatos(
          state.live?.catalogo || [],
          state.live?.notasEntrega || [],
          state.live?.gastosCaja || [],
          state.live?.cotizaciones || []
        );
      })
    : null;

  await cargarDashboard(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
  };
}
