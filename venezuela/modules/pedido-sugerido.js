// venezuela/modules/pedido-sugerido.js
import {
  getTenantRefs,
  doc,
  getDocs,
  setDoc,
  query,
  where,
  serverTimestamp,
  obtenerFechaLocalIso
} from "../core/db.js";

const DIA_MS = 86400000;
const DIAS_90_MS = 90 * DIA_MS;
const DIAS_92_MS = 92 * DIA_MS;

async function cargarSheetJS() {
  if (window.XLSX) return window.XLSX;
  await new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.sheetjs.com/xlsx-0.20.2/package/dist/xlsx.full.min.js";
    s.onload = resolve;
    s.onerror = () => reject(new Error("No se pudo cargar SheetJS."));
    document.head.appendChild(s);
  });
  return window.XLSX;
}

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

function normalizarTexto(txt) {
  return String(txt || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

function obtenerTsNota(n) {
  if (Number(n?.creadoTs) > 0) return Number(n.creadoTs);
  if (n?.fechaIso && /^\d{4}-\d{2}-\d{2}$/.test(n.fechaIso)) {
    return new Date(`${n.fechaIso}T12:00:00-04:00`).getTime();
  }
  return 0;
}

/**
 * Calcula la demanda base mensual a partir de los 3 bloques de 30 días:
 * m3 = hace 61–90d, m2 = hace 31–60d, m1 = últimos 30d.
 */
function calcularDemandaInteligente3Meses(m3, m2, m1, stockAlmacen) {
  const total90d = m3 + m2 + m1;
  const max3m = Math.max(m3, m2, m1);
  const mesesActivos = [m3, m2, m1].filter((x) => x > 0);
  const prom3m = total90d / 3;

  if (total90d <= 0) {
    return {
      demandaBase30d: 0,
      tendencia: "sin_venta",
      tendenciaLabel: "Sin venta",
      tendenciaCls: "bg-slate-100 text-slate-600",
      explicacionBase: "Sin ventas en 90 días"
    };
  }

  if (m1 === 0 && stockAlmacen <= 0 && (m2 > 0 || m3 > 0)) {
    const baseRescate = mesesActivos.reduce((a, b) => a + b, 0) / mesesActivos.length;
    return {
      demandaBase30d: redondear2(baseRescate),
      tendencia: "rescate",
      tendenciaLabel: "🚨 Rescate Agotado",
      tendenciaCls: "bg-rose-100 text-rose-800 border border-rose-200",
      explicacionBase: `Agotado sin stock • Prom. activo ${formatearMilesComa(baseRescate)}/mes`
    };
  }

  if (m1 > 0 && m1 >= m2 && m1 >= m3) {
    const subio = m1 > Math.max(m2, m3) && (m2 > 0 || m3 > 0);
    return {
      demandaBase30d: m1,
      tendencia: subio ? "alza" : "estable",
      tendenciaLabel: subio ? "↗ En Alza" : "→ Estable",
      tendenciaCls: subio
        ? "bg-emerald-100 text-emerald-900 border border-emerald-200"
        : "bg-sky-100 text-sky-900 border border-sky-200",
      explicacionBase: subio ? `Tendencia al alza (últ. mes ${m1})` : `Ritmo actual (${m1}/mes)`
    };
  }

  if (m1 > 0 && m1 >= max3m * 0.65) {
    return {
      demandaBase30d: max3m,
      tendencia: "estable",
      tendenciaLabel: "→ Estable",
      tendenciaCls: "bg-sky-100 text-sky-900 border border-sky-200",
      explicacionBase: `Base en pico 3m (${max3m}/mes • prom. ${formatearMilesComa(prom3m)})`
    };
  }

  const ponderado = redondear2(m1 * 0.6 + m2 * 0.25 + m3 * 0.15);
  return {
    demandaBase30d: Math.max(0.5, ponderado),
    tendencia: "baja",
    tendenciaLabel: "↘ En Baja",
    tendenciaCls: "bg-amber-100 text-amber-900 border border-amber-200",
    explicacionBase: `Ritmo moderado (${formatearMilesComa(ponderado)}/mes ponderado)`
  };
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const usaDobleInventario = state.empresa?.modulos?.dobleInventario !== false;
  const fDetal = Number(state.empresa?.precios?.factorDetal) || 2.5;
  const nombreEmpresa = state.empresa?.nombre || state.sesion?.nombreEmpresa || "Mi Empresa";

  root.innerHTML = `
    <div id="sugWrap" class="space-y-4 max-w-7xl mx-auto pb-8">
      <!-- Encabezado ejecutivo -->
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-[10px] font-extrabold uppercase tracking-widest px-2.5 py-0.5 rounded-full bg-slate-950 text-white">Asesor de Compras • 90 días</span>
            <span id="badgeNotasAnalizadas" class="text-[11px] font-bold text-slate-500">Analizando historial...</span>
          </div>
          <h1 class="text-xl sm:text-2xl font-extrabold tracking-tight text-slate-950 mt-1">Pedido Sugerido Inteligente</h1>
          <p class="text-xs text-slate-500 mt-0.5">
            Proyección basada en los últimos 3 meses (M-3, M-2, Últimos 30d) con colchón de seguridad, rescate de agotados y prioridad por utilidad.
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button id="btnCopiarWhatsApp" type="button" class="px-3.5 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-300 text-slate-900 text-xs font-extrabold cursor-pointer flex items-center gap-1.5 shadow-2xs transition">
            <span>📋</span> <span>Copiar Orden</span>
          </button>
          <button id="btnExportarPedidoExcel" type="button" class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer flex items-center gap-1.5 shadow-xs transition">
            <span>↓</span> <span>Exportar Excel</span>
          </button>
          <button id="btnRecargarSug" type="button" class="px-3 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer transition">
            ↻
          </button>
        </div>
      </div>

      <!-- KPIs Ejecutivos -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="ve-card p-4 bg-white">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Inversión Orden Activa</div>
          <div id="kpiSugInversion" class="font-mono-ve text-xl font-extrabold text-slate-950 mt-1">$0</div>
          <div id="kpiSugUnds" class="text-[11px] font-semibold text-slate-500 mt-0.5">0 ítems • 0 und</div>
        </div>
        <div class="ve-card p-4 bg-emerald-50/40 border-emerald-200">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-800">Ganancia Proyectada</div>
          <div id="kpiSugGanancia" class="font-mono-ve text-xl font-extrabold text-emerald-700 mt-1">+$0</div>
          <div id="kpiSugRoi" class="text-[11px] font-bold text-emerald-800/80 mt-0.5">Retorno est.: 0%</div>
        </div>
        <div class="ve-card p-4 bg-rose-50/40 border-rose-200">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-rose-800">Urgencia Crítica</div>
          <div id="kpiSugCriticos" class="font-mono-ve text-xl font-extrabold text-rose-700 mt-1">0</div>
          <div id="kpiSugCriticosSub" class="text-[11px] font-semibold text-rose-800/80 mt-0.5">Agotados o &lt;5d de stock</div>
        </div>
        <div class="ve-card p-4 bg-white">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">${usaDobleInventario ? "Agotados en Planta" : "Capital Estancado (90d)"}</div>
          <div id="kpiSugCuarto" class="font-mono-ve text-xl font-extrabold text-amber-700 mt-1">0</div>
          <div id="kpiSugCuartoSub" class="text-[11px] font-semibold text-slate-500 mt-0.5">Sin rotación reciente</div>
        </div>
      </div>

      <!-- Diagnóstico del Asesor -->
      <div class="ve-card p-4 border-sky-200 bg-gradient-to-r from-sky-50/70 to-white space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="w-6 h-6 rounded-lg bg-sky-900 text-white text-xs flex items-center justify-center font-extrabold">🧠</span>
            <span class="text-xs font-extrabold uppercase tracking-wider text-sky-950">Diagnóstico del Asesor de Compras</span>
          </div>
          <span id="badgeFormulaActiva" class="text-[10px] font-mono-ve font-extrabold px-2.5 py-0.5 rounded-full bg-white border border-sky-200 text-sky-900">
            Cobertura 30d • Colchón +10%
          </span>
        </div>
        <div id="txtExplicacionSug" class="text-xs text-slate-700 leading-relaxed">Calculando rotación de los últimos 3 meses...</div>
      </div>

      <!-- Panel de Parámetros y Filtros Estructurados -->
      <div class="ve-card p-4 bg-white space-y-3">
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 items-end">
          <div class="lg:col-span-3">
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block mb-1">Buscar producto</label>
            <input id="sugBusq" type="text" autocomplete="off" placeholder="Código, descripción, marca, medida o color..." class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950 focus:bg-white" />
          </div>

          <div class="lg:col-span-2">
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block mb-1">${usaDobleInventario ? "Proveedor" : "Categoría"}</label>
            <select id="sugFiltroProv" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold outline-none focus:border-slate-950">
              <option value="">${usaDobleInventario ? "Todos" : "Todas"}</option>
            </select>
          </div>

          <div class="lg:col-span-2">
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block mb-1">Cobertura</label>
            <select id="sugDiasCob" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold outline-none focus:border-slate-950">
              <option value="7">7 días (Semanal)</option>
              <option value="15" ${usaDobleInventario ? "selected" : ""}>15 días (Quincenal)</option>
              <option value="30" ${!usaDobleInventario ? "selected" : ""}>30 días (Mensual)</option>
              <option value="45">45 días</option>
              <option value="60">60 días (Bimestral)</option>
            </select>
          </div>

          <div class="lg:col-span-2">
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-800 block mb-1">Colchón Seguridad</label>
            <select id="sugColchonPct" class="w-full bg-emerald-50/50 border border-emerald-300 rounded-xl px-2.5 py-2 text-xs font-extrabold text-emerald-950 outline-none focus:border-emerald-700">
              <option value="0">0% (Exacto al ras)</option>
              <option value="10" selected>+10% (Recomendado)</option>
              <option value="15">+15% (Holgado)</option>
              <option value="20">+20% (Temporada alta)</option>
            </select>
          </div>

          <div class="lg:col-span-3">
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block mb-1">Presupuesto de Compra ($)</label>
            <div class="flex gap-1.5">
              <input id="sugPresupuestoUsd" type="text" inputmode="decimal" placeholder="Ej: 1.500" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-mono-ve font-extrabold text-right text-slate-900 outline-none focus:border-slate-950 focus:bg-white" />
              <button id="btnAplicarPresupuesto" type="button" class="px-3 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-[11px] font-extrabold cursor-pointer shrink-0">
                Optimizar
              </button>
            </div>
          </div>
        </div>

        <div id="bannerPresupuestoActivo" class="hidden p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span id="txtPresupuestoActivo" class="font-bold text-emerald-950"></span>
          <button id="btnResetPresupuesto" type="button" class="text-[11px] font-extrabold text-rose-700 hover:underline cursor-pointer">
            Restaurar cantidades sugeridas
          </button>
        </div>

        <div class="pt-2.5 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-1.5" id="chipsFiltroRapidoSug">
            <span class="text-[10px] font-extrabold uppercase text-slate-400 mr-0.5">Filtrar:</span>
            <button type="button" data-frap="todos" class="btn-frap-sug px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer">Todos</button>
            <button type="button" data-frap="criticos" class="btn-frap-sug px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-rose-300 text-rose-800 cursor-pointer">🔴 Críticos</button>
            <button type="button" data-frap="alza" class="btn-frap-sug px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-emerald-300 text-emerald-800 cursor-pointer">↗ En Alza</button>
            <button type="button" data-frap="rescate" class="btn-frap-sug px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-amber-300 text-amber-900 cursor-pointer">🚨 Rescate Agotados</button>
            <button type="button" data-frap="claseA" class="btn-frap-sug px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-indigo-300 text-indigo-900 cursor-pointer">★ Clase A</button>
          </div>

          <div class="flex flex-wrap items-center gap-2.5">
            ${!usaDobleInventario ? `
              <div class="flex items-center gap-1.5">
                <span class="text-[10px] font-extrabold uppercase text-slate-400">Marca:</span>
                <select id="sugFiltroMarca" class="bg-slate-50 border border-slate-300 rounded-lg px-2 py-1 text-[11px] font-extrabold text-slate-800">
                  <option value="">Todas</option>
                </select>
              </div>
            ` : `
              <label class="flex items-center gap-1.5 text-[11px] font-extrabold text-slate-700 cursor-pointer">
                <input id="sugSoloPlanta" type="checkbox" checked />
                Solo disponibles en Planta
              </label>
            `}
            <div class="flex items-center gap-1.5">
              <span class="text-[10px] font-extrabold uppercase text-slate-400">Orden:</span>
              <select id="sugOrden" class="bg-slate-50 border border-slate-300 rounded-lg px-2 py-1 text-[11px] font-extrabold text-slate-800">
                <option value="prioridad">Prioridad Inteligente</option>
                <option value="urgencia">Menos días de stock</option>
                <option value="rotacion">Mayor venta (90d)</option>
                <option value="ganancia">Mayor ganancia proyectada</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      <!-- Pestañas de Categorización de Inventario -->
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <button type="button" data-tab="pedir" class="btn-tab-sug p-3 rounded-2xl border-2 text-left cursor-pointer bg-slate-950 text-white border-slate-950 transition">
          <div class="text-[10px] font-extrabold uppercase opacity-80">🔥 Pedir / Reponer</div>
          <div id="cntTabPedir" class="font-mono-ve text-lg font-extrabold mt-0.5">0</div>
        </button>
        ${usaDobleInventario ? `
          <button type="button" data-tab="agotados_planta" class="btn-tab-sug p-3 rounded-2xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200 transition">
            <div class="text-[10px] font-extrabold uppercase text-rose-700">Agotados en Planta</div>
            <div id="cntTabAgotados" class="font-mono-ve text-lg font-extrabold text-rose-700 mt-0.5">0</div>
          </button>
        ` : `
          <button type="button" data-tab="estancado" class="btn-tab-sug p-3 rounded-2xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200 transition">
            <div class="text-[10px] font-extrabold uppercase text-rose-700">🧊 Capital Estancado</div>
            <div id="cntTabEstancado" class="font-mono-ve text-lg font-extrabold text-rose-700 mt-0.5">0</div>
          </button>
        `}
        <button type="button" data-tab="mantener" class="btn-tab-sug p-3 rounded-2xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200 transition">
          <div class="text-[10px] font-extrabold uppercase text-emerald-700">✓ Stock Saludable</div>
          <div id="cntTabMantener" class="font-mono-ve text-lg font-extrabold text-emerald-700 mt-0.5">0</div>
        </button>
        <button type="button" data-tab="sin_movimiento" class="btn-tab-sug p-3 rounded-2xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200 transition">
          <div class="text-[10px] font-extrabold uppercase text-slate-500">${usaDobleInventario ? "Sin Venta (90d)" : "Agotados Sin Venta"}</div>
          <div id="cntTabSinMov" class="font-mono-ve text-lg font-extrabold text-slate-600 mt-0.5">0</div>
        </button>
      </div>

      <!-- Barra de selección rápida en pestaña Pedir -->
      <div id="barraSeleccionOrden" class="hidden ve-card px-3.5 py-2.5 bg-slate-950 text-white flex flex-wrap items-center justify-between gap-2 text-xs">
        <div class="flex items-center gap-2.5 flex-wrap">
          <span class="font-extrabold">Orden seleccionada:</span>
          <span id="txtResumenBarraOrden" class="font-mono-ve text-emerald-300 font-extrabold">0 ítems • 0 und • $0</span>
        </div>
        <div class="flex items-center gap-2">
          <button id="btnSelTodosOrden" type="button" class="px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-white text-[11px] font-extrabold cursor-pointer">Marcar todos</button>
          <button id="btnDeselTodosOrden" type="button" class="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-slate-200 text-[11px] font-bold cursor-pointer">Desmarcar</button>
        </div>
      </div>

      <!-- Listado -->
      <div id="listaSugerido" class="space-y-2.5">
        <div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">Analizando ventas de los últimos 3 meses...</div>
      </div>
    </div>
  `;

  let catalogo = [];
  let notas = [];
  let tabActiva = "pedir";
  let filtroRapido = "todos";
  let ordenActivo = "prioridad";
  let cargando = false;
  let cantPedirManual = new Map();
  let excluidosOrden = new Set();
  let presupuestoAplicadoInfo = "";
  let analisisActual = {
    pedir: [],
    agotados_planta: [],
    estancado: [],
    mantener: [],
    sin_movimiento: []
  };

  const provEl = root.querySelector("#sugFiltroProv");
  const marcaEl = root.querySelector("#sugFiltroMarca");
  const cobEl = root.querySelector("#sugDiasCob");
  const colchonEl = root.querySelector("#sugColchonPct");
  const busqEl = root.querySelector("#sugBusq");
  const ordenEl = root.querySelector("#sugOrden");
  const soloPlantaEl = root.querySelector("#sugSoloPlanta");
  const presupuestoEl = root.querySelector("#sugPresupuestoUsd");
  const listaEl = root.querySelector("#listaSugerido");
  const btnRecargarEl = root.querySelector("#btnRecargarSug");

  if (presupuestoEl) {
    presupuestoEl.addEventListener("focus", () => fijarCursorAlFinal(presupuestoEl));
    presupuestoEl.addEventListener("click", () => fijarCursorAlFinal(presupuestoEl));
    presupuestoEl.addEventListener("input", () => {
      formatearTextoEnInputConComa(presupuestoEl);
    });
  }

  function poblarSelectorMarca() {
    if (!root.isConnected || !marcaEl || usaDobleInventario) return;
    const catSel = provEl.value;
    const pool = catSel
      ? catalogo.filter((p) => String(p.categoria || "").trim().toUpperCase() === catSel)
      : catalogo;

    const marcas = Array.from(
      new Set(
        pool
          .map((p) => String(p.marca || "").trim().toUpperCase())
          .filter((x) => x && x !== "GENÉRICO")
      )
    ).sort((a, b) => a.localeCompare(b, "es"));

    const prevVal = marcaEl.value;
    marcaEl.innerHTML =
      `<option value="">Todas (${marcas.length})</option>` +
      marcas.map((m) => `<option value="${escaparHtml(m)}">${escaparHtml(m)}</option>`).join("");
    if (prevVal && marcas.includes(prevVal)) marcaEl.value = prevVal;
  }

  function poblarSelectorFiltro() {
    if (!root.isConnected) return;
    const campo = usaDobleInventario ? "proveedor" : "categoria";
    const valores = Array.from(
      new Set(
        catalogo
          .map((p) => String(p[campo] || "").trim().toUpperCase())
          .filter((x) => x && x !== "SIN CATEGORÍA")
      )
    ).sort((a, b) => a.localeCompare(b, "es"));

    const prevVal = provEl.value;
    const lblTodos = usaDobleInventario
      ? `Todos los Proveedores (${valores.length})`
      : `Todas las Categorías (${valores.length})`;
    provEl.innerHTML =
      `<option value="">${lblTodos}</option>` +
      valores.map((v) => `<option value="${escaparHtml(v)}">${escaparHtml(v)}</option>`).join("");
    if (prevVal && valores.includes(prevVal)) provEl.value = prevVal;
    poblarSelectorMarca();
  }

  function obtenerItemsActivosOrden() {
    return (analisisActual.pedir || []).filter(
      (x) => !excluidosOrden.has(x.id) && Number(x.pedirFinal || 0) > 0
    );
  }

  function actualizarKPIsYBarraOrden() {
    const activos = obtenerItemsActivosOrden();
    const totalUnd = activos.reduce((acc, x) => acc + Number(x.pedirFinal || 0), 0);
    const inversionUsd = redondear2(
      activos.reduce((acc, x) => acc + Number(x.pedirFinal || 0) * Number(x.costoUsd || 0), 0)
    );
    const gananciaUsd = redondear2(
      activos.reduce((acc, x) => acc + Number(x.pedirFinal || 0) * Number(x.gananciaUnitRef || 0), 0)
    );
    const roiPct = inversionUsd > 0 ? Math.round((gananciaUsd / inversionUsd) * 100) : 0;

    root.querySelector("#kpiSugInversion").textContent = `$${formatearMilesComa(inversionUsd)}`;
    root.querySelector("#kpiSugUnds").textContent = `${activos.length} ítem(s) • ${totalUnd} und`;
    root.querySelector("#kpiSugGanancia").textContent = `+$${formatearMilesComa(gananciaUsd)}`;
    root.querySelector("#kpiSugRoi").textContent = inversionUsd > 0
      ? `Retorno est.: +${roiPct}% sobre inversión`
      : "Selecciona productos para proyectar";

    const barra = root.querySelector("#barraSeleccionOrden");
    if (tabActiva === "pedir" && (analisisActual.pedir || []).length > 0) {
      barra.classList.remove("hidden");
      root.querySelector("#txtResumenBarraOrden").textContent =
        `${activos.length} de ${analisisActual.pedir.length} ítems • ${totalUnd} und • Inv. $${formatearMilesComa(inversionUsd)} • Gan. +$${formatearMilesComa(gananciaUsd)}`;
    } else {
      barra.classList.add("hidden");
    }
  }

  function calcularAnalisis() {
    if (!root.isConnected) return;
    const ahora = Date.now();
    const diasCob = Math.max(1, parseInt(cobEl.value, 10) || (usaDobleInventario ? 15 : 30));
    const colchonPct = Math.max(0, parseInt(colchonEl.value, 10) || 0);
    const filtroSel = provEl.value;
    const marcaSel = !usaDobleInventario && marcaEl ? marcaEl.value : "";
    const q = normalizarTexto(busqEl.value);
    const terminos = q ? q.split(/\s+/).filter(Boolean) : [];
    const soloDispPlanta = usaDobleInventario ? Boolean(soloPlantaEl?.checked) : false;

    const corte30d = ahora - 30 * DIA_MS;
    const corte60d = ahora - 60 * DIA_MS;
    const corte90d = ahora - DIAS_90_MS;

    root.querySelector("#badgeFormulaActiva").textContent =
      `Base 3 meses • Cobertura ${diasCob}d • Colchón +${colchonPct}%`;

    const prodPorId = new Map();
    const prodPorCodigo = new Map();
    for (const p of catalogo) {
      prodPorId.set(p.id, p);
      const cod = String(p.codigo || "").trim().toUpperCase();
      if (cod && !prodPorCodigo.has(cod)) prodPorCodigo.set(cod, p);
    }

    const ventasPorProd = new Map();
    let notasValidas90d = 0;

    for (const n of notas) {
      if (!n || n.anulada) continue;
      const ts = obtenerTsNota(n);
      if (ts < corte90d) continue;
      notasValidas90d++;

      const bucketMes = ts >= corte30d ? "m1" : (ts >= corte60d ? "m2" : "m3");
      const vistosEnEstaNota = new Set();

      for (const it of n.items || []) {
        const cant = Math.max(0, Number(it.cantidad || 0));
        if (cant <= 0) continue;

        let pid = it.prodId || it.id || "";
        if (!prodPorId.has(pid) && it.codigo) {
          const matchCod = prodPorCodigo.get(String(it.codigo).trim().toUpperCase());
          if (matchCod) pid = matchCod.id;
        }
        if (!pid) continue;

        const ventaLinea = cant * Number(it.precioUsd || 0);
        const costoLinea = cant * Number(it.costoUsd || 0);
        const utilLinea = ventaLinea - costoLinea;

        const rec = ventasPorProd.get(pid) || {
          m3: 0,
          m2: 0,
          m1: 0,
          vendidos90d: 0,
          ventasUsd90d: 0,
          utilidadUsd90d: 0,
          frecuenciaNotas: 0,
          ultimaVentaValidaTs: 0
        };

        rec[bucketMes] += cant;
        rec.vendidos90d += cant;
        rec.ventasUsd90d = redondear2(rec.ventasUsd90d + ventaLinea);
        rec.utilidadUsd90d = redondear2(rec.utilidadUsd90d + utilLinea);
        if (!vistosEnEstaNota.has(pid)) {
          rec.frecuenciaNotas += 1;
          vistosEnEstaNota.add(pid);
        }
        if (ts > rec.ultimaVentaValidaTs) rec.ultimaVentaValidaTs = ts;
        ventasPorProd.set(pid, rec);
      }
    }

    const rankingAbc = Array.from(ventasPorProd.entries())
      .map(([pid, r]) => ({ pid, val: Math.max(0, r.utilidadUsd90d > 0 ? r.utilidadUsd90d : r.ventasUsd90d) }))
      .sort((a, b) => b.val - a.val);
    const totalValAbc = rankingAbc.reduce((s, x) => s + x.val, 0);
    const claseAbcMap = new Map();
    let acumAbc = 0;
    for (const item of rankingAbc) {
      acumAbc += item.val;
      const share = totalValAbc > 0 ? acumAbc / totalValAbc : 1;
      claseAbcMap.set(item.pid, share <= 0.8 ? "A" : (share <= 0.95 ? "B" : "C"));
    }

    const pedir = [];
    const agotados_planta = [];
    const estancado = [];
    const mantener = [];
    const sin_movimiento = [];

    for (const p of catalogo) {
      if (filtroSel) {
        const valCampo = usaDobleInventario
          ? String(p.proveedor || "").trim().toUpperCase()
          : String(p.categoria || "").trim().toUpperCase();
        if (valCampo !== filtroSel) continue;
      }
      if (marcaSel && String(p.marca || "").trim().toUpperCase() !== marcaSel) {
        continue;
      }
      if (terminos.length) {
        const txt = normalizarTexto(
          `${p.codigo || ""} ${p.descripcion || ""} ${p.marca || ""} ${p.talla || ""} ${p.colorProducto || ""} ${p.categoria || ""} ${p.proveedor || ""}`
        );
        if (!terminos.every((t) => txt.includes(t))) continue;
      }

      const v = ventasPorProd.get(p.id) || {
        m3: 0,
        m2: 0,
        m1: 0,
        vendidos90d: 0,
        ventasUsd90d: 0,
        utilidadUsd90d: 0,
        frecuenciaNotas: 0,
        ultimaVentaValidaTs: 0
      };

      const stockAlmacen = Math.max(0, Number(p.stockAlmacen || 0));
      const pausadaParaCompra = p.activoParaFactura === false;

      // Si una talla/variante fue pausada y ya no tiene stock, no debe sugerirse ni estorbar
      if (pausadaParaCompra && stockAlmacen <= 0) {
        continue;
      }

      const stockPlanta = Math.max(0, Number(p.stockPlanta || 0));
      const plantaSinStock = Boolean(p.plantaSinStock);
      const costoUsd = Math.max(0, Number(p.costoUsd || 0));
      const precioFijo = Number(p.precioVentaUsdt || p.precioVentaFijoUsd || 0);
      const precioVentaRef = precioFijo > 0 ? precioFijo : redondear2(costoUsd * fDetal);
      const gananciaUnitRef = Math.max(0, redondear2(precioVentaRef - costoUsd));
      const capitalCongeladoUsd = redondear2(stockAlmacen * costoUsd);
      const claseAbc = claseAbcMap.get(p.id) || "C";

      const motor = calcularDemandaInteligente3Meses(v.m3, v.m2, v.m1, stockAlmacen);
      const ritmoDiario = motor.demandaBase30d / 30;
      const demandaBasePeriodo = ritmoDiario * diasCob;
      const objetivoConColchon = motor.demandaBase30d > 0
        ? Math.ceil(demandaBasePeriodo * (1 + colchonPct / 100))
        : 0;
      const pedirNecesario = Math.max(0, objetivoConColchon - stockAlmacen);
      const diasStockActual = ritmoDiario > 0 ? Number((stockAlmacen / ritmoDiario).toFixed(1)) : null;

      let urgencia = "planificar";
      let urgenciaLabel = "Planificar";
      let urgenciaCls = "bg-slate-100 text-slate-700";
      if (motor.demandaBase30d > 0) {
        if (stockAlmacen <= 0 || (diasStockActual !== null && diasStockActual < 5)) {
          urgencia = "critico";
          urgenciaLabel = stockAlmacen <= 0 ? "🔴 Agotado" : `🔴 Crítico (${diasStockActual}d)`;
          urgenciaCls = "bg-rose-600 text-white";
        } else if (diasStockActual !== null && diasStockActual <= 14) {
          urgencia = "pronto";
          urgenciaLabel = `🟡 Pronto (${diasStockActual}d)`;
          urgenciaCls = "bg-amber-100 text-amber-950 border border-amber-300";
        } else {
          urgenciaLabel = `🟢 ${diasStockActual}d stock`;
          urgenciaCls = "bg-emerald-50 text-emerald-800 border border-emerald-200";
        }
      }

      const registroBase = {
        ...p,
        ...v,
        pausadaParaCompra,
        claseAbc,
        ...motor,
        stockAlmacen,
        stockPlanta,
        plantaSinStock,
        costoUsd,
        precioVentaRef,
        gananciaUnitRef,
        capitalCongeladoUsd,
        ritmoDiario,
        objetivoConColchon,
        pedirNecesario,
        diasStockActual,
        urgencia,
        urgenciaLabel,
        urgenciaCls
      };

      if (v.vendidos90d <= 0) {
        if (!usaDobleInventario && stockAlmacen > 0) {
          estancado.push({
            ...registroBase,
            pedirFinal: 0,
            motivo: pausadaParaCompra
              ? `Variante pausada con ${stockAlmacen} und sin rotación ($${formatearMilesComa(capitalCongeladoUsd)}). Liquidar hasta agotar.`
              : `Tienes ${stockAlmacen} und sin rotación en 90 días ($${formatearMilesComa(capitalCongeladoUsd)} inmovilizados). Evita recomprar; conviene activar oferta o combo.`
          });
        } else {
          sin_movimiento.push({
            ...registroBase,
            pedirFinal: 0,
            motivo: stockAlmacen > 0
              ? `Sin ventas en los últimos 90 días (${stockAlmacen} und en stock). No requiere reposición.`
              : `Agotado (0 stock) y sin ventas registradas en los últimos 90 días.`
          });
        }
        continue;
      }

      if (pausadaParaCompra) {
        mantener.push({
          ...registroBase,
          pedirFinal: 0,
          motivo: `Variante pausada para nuevas compras (${stockAlmacen} und restantes en inventario para liquidar).`
        });
        continue;
      }

      if (pedirNecesario <= 0) {
        mantener.push({
          ...registroBase,
          pedirFinal: 0,
          motivo: `Cobertura cubierta: tu stock (${stockAlmacen} und) supera la meta de ${objetivoConColchon} und para ${diasCob} días con +${colchonPct}% de colchón (~${diasStockActual}d disponibles).`
        });
        continue;
      }

      if (usaDobleInventario && soloDispPlanta && !plantaSinStock && stockPlanta <= 0) {
        agotados_planta.push({
          ...registroBase,
          pedirFinal: 0,
          motivo: `Meta ${objetivoConColchon} und − Stock ${stockAlmacen} = necesitas ${pedirNecesario} und (${diasCob}d + ${colchonPct}%), pero Planta reporta 0 disponibles.`
        });
        continue;
      }

      const sugeridoBase = usaDobleInventario && soloDispPlanta && !plantaSinStock
        ? Math.min(pedirNecesario, stockPlanta)
        : pedirNecesario;

      const cantEditada = cantPedirManual.has(p.id)
        ? Math.max(0, Number(cantPedirManual.get(p.id)))
        : sugeridoBase;

      const subtotalUsd = redondear2(cantEditada * costoUsd);
      const gananciaProyectadaUsd = redondear2(cantEditada * gananciaUnitRef);
      const pesoUrg = urgencia === "critico" ? 2.0 : (urgencia === "pronto" ? 1.35 : 1.0);
      const pesoAbc = claseAbc === "A" ? 1.4 : (claseAbc === "B" ? 1.1 : 1.0);
      const pesoTend = motor.tendencia === "alza" || motor.tendencia === "rescate" ? 1.2 : 1.0;
      const baseValor = v.utilidadUsd90d > 0 ? v.utilidadUsd90d : (v.vendidos90d * Math.max(1, gananciaUnitRef));
      const scorePrioridad = redondear2(baseValor * pesoUrg * pesoAbc * pesoTend);

      const formulaDetalle = `Meta ${diasCob}d (+${colchonPct}%): ${objetivoConColchon} und − Stock ${stockAlmacen} = Pedir ${pedirNecesario} und` +
        (usaDobleInventario && !plantaSinStock && stockPlanta > 0 && stockPlanta < pedirNecesario
          ? ` (topado a ${stockPlanta} en Planta)`
          : "");

      pedir.push({
        ...registroBase,
        sugeridoBase,
        pedirFinal: cantEditada,
        subtotalUsd,
        gananciaProyectadaUsd,
        scorePrioridad,
        formulaDetalle
      });
    }

    const ordenarPedir = (a, b) => {
      if (ordenActivo === "urgencia") {
        const dA = a.diasStockActual ?? 9999;
        const dB = b.diasStockActual ?? 9999;
        return dA - dB || b.scorePrioridad - a.scorePrioridad;
      }
      if (ordenActivo === "rotacion") {
        return b.vendidos90d - a.vendidos90d || b.scorePrioridad - a.scorePrioridad;
      }
      if (ordenActivo === "ganancia") {
        return b.gananciaProyectadaUsd - a.gananciaProyectadaUsd || b.scorePrioridad - a.scorePrioridad;
      }
      return b.scorePrioridad - a.scorePrioridad || b.vendidos90d - a.vendidos90d;
    };

    pedir.sort(ordenarPedir);
    agotados_planta.sort((a, b) => b.vendidos90d - a.vendidos90d || b.pedirNecesario - a.pedirNecesario);
    estancado.sort((a, b) => b.capitalCongeladoUsd - a.capitalCongeladoUsd || b.stockAlmacen - a.stockAlmacen);
    mantener.sort((a, b) => b.vendidos90d - a.vendidos90d);
    sin_movimiento.sort((a, b) => b.stockAlmacen - a.stockAlmacen || (a.descripcion || "").localeCompare(b.descripcion || "", "es"));

    analisisActual = { pedir, agotados_planta, estancado, mantener, sin_movimiento };

    const totalCriticos = pedir.filter((x) => x.urgencia === "critico").length;
    const totalRescates = pedir.filter((x) => x.tendencia === "rescate").length;
    const totalAlza = pedir.filter((x) => x.tendencia === "alza").length;
    const totalEstancadoUsd = redondear2(estancado.reduce((s, x) => s + Number(x.capitalCongeladoUsd || 0), 0));
    const top1 = [...pedir, ...agotados_planta, ...mantener].sort((a, b) => b.vendidos90d - a.vendidos90d)[0];

    root.querySelector("#badgeNotasAnalizadas").textContent = `${notasValidas90d} venta(s) válidas en 90d`;
    root.querySelector("#cntTabPedir").textContent = String(pedir.length);
    if (usaDobleInventario) {
      root.querySelector("#cntTabAgotados").textContent = String(agotados_planta.length);
      root.querySelector("#kpiSugCuarto").textContent = `${agotados_planta.length} ítems`;
      root.querySelector("#kpiSugCuartoSub").textContent = "Con demanda pero 0 en Planta";
    } else {
      root.querySelector("#cntTabEstancado").textContent = String(estancado.length);
      root.querySelector("#kpiSugCuarto").textContent = `$${formatearMilesComa(totalEstancadoUsd)}`;
      root.querySelector("#kpiSugCuartoSub").textContent = `${estancado.length} variante(s) sin venta en 90d`;
    }
    root.querySelector("#cntTabMantener").textContent = String(mantener.length);
    root.querySelector("#cntTabSinMov").textContent = String(sin_movimiento.length);

    root.querySelector("#kpiSugCriticos").textContent = String(totalCriticos);
    root.querySelector("#kpiSugCriticosSub").textContent = totalRescates > 0
      ? `Incluye ${totalRescates} rescate(s) agotados`
      : "Agotados o <5 días de cobertura";

    const bannerPres = root.querySelector("#bannerPresupuestoActivo");
    if (presupuestoAplicadoInfo) {
      root.querySelector("#txtPresupuestoActivo").textContent = presupuestoAplicadoInfo;
      bannerPres.classList.remove("hidden");
    } else {
      bannerPres.classList.add("hidden");
    }

    if (notasValidas90d === 0) {
      root.querySelector("#txtExplicacionSug").innerHTML =
        `Aún no hay ventas válidas registradas en los últimos 90 días. En cuanto factures en Caja, el asesor proyectará tus compras mes a mes con colchón de seguridad.`;
    } else {
      const partes = [];
      partes.push(
        `Con <strong>${notasValidas90d} venta(s)</strong> de los últimos 3 meses, proyectamos <strong>${diasCob} días</strong> con un colchón de <strong>+${colchonPct}%</strong> sobre el ritmo real.`
      );
      if (totalCriticos > 0) {
        partes.push(
          `Tienes <strong class="text-rose-700">${totalCriticos} producto(s) en urgencia crítica</strong>${totalRescates > 0 ? ` (${totalRescates} agotados rescatados por historial previo)` : ""} que conviene reponer primero.`
        );
      }
      if (totalAlza > 0) {
        partes.push(
          `<strong class="text-emerald-800">${totalAlza} producto(s) vienen en alza</strong> respecto a los meses anteriores.`
        );
      }
      if (!usaDobleInventario && totalEstancadoUsd > 0) {
        partes.push(
          `Además, detectamos <strong class="text-rose-700">$${formatearMilesComa(totalEstancadoUsd)} estancados</strong> en ${estancado.length} variante(s) sin salida en 90 días: no las recompres hasta rotarlas.`
        );
      }
      if (top1) {
        const varTop = [top1.talla || "", top1.colorProducto || ""].filter(Boolean).join(" • ");
        const topNom = `${top1.descripcion || top1.codigo}${varTop ? ` (${varTop})` : ""}`;
        partes.push(`Líder de rotación (90d): <strong>${escaparHtml(topNom)}</strong> (${top1.m3} → ${top1.m2} → ${top1.m1} = ${top1.vendidos90d} und).`);
      }
      root.querySelector("#txtExplicacionSug").innerHTML = partes.join(" ");
    }

    actualizarKPIsYBarraOrden();
  }

  function actualizarTabsUI() {
    root.querySelectorAll(".btn-tab-sug").forEach((btn) => {
      const activo = btn.dataset.tab === tabActiva;
      btn.className = activo
        ? "btn-tab-sug p-3 rounded-2xl border-2 text-left cursor-pointer bg-slate-950 text-white border-slate-950 transition shadow-xs"
        : "btn-tab-sug p-3 rounded-2xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200 hover:border-slate-400 transition";
    });
  }

  function actualizarChipsRapidosUI() {
    root.querySelectorAll(".btn-frap-sug").forEach((btn) => {
      const act = btn.dataset.frap === filtroRapido;
      btn.className = act
        ? "btn-frap-sug px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-frap-sug px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 hover:border-slate-500 cursor-pointer";
    });
  }

  function aplicarFiltroRapidoLista(items = []) {
    if (filtroRapido === "todos") return items;
    if (filtroRapido === "criticos") return items.filter((x) => x.urgencia === "critico");
    if (filtroRapido === "alza") return items.filter((x) => x.tendencia === "alza");
    if (filtroRapido === "rescate") return items.filter((x) => x.tendencia === "rescate");
    if (filtroRapido === "claseA") return items.filter((x) => x.claseAbc === "A");
    return items;
  }

  function renderLista() {
    if (!root.isConnected) return;
    actualizarTabsUI();
    actualizarChipsRapidosUI();
    actualizarKPIsYBarraOrden();

    const baseItems = analisisActual[tabActiva] || [];
    const items = tabActiva === "pedir" ? aplicarFiltroRapidoLista(baseItems) : baseItems;

    if (!items.length) {
      const vacios = {
        pedir: filtroRapido !== "todos"
          ? "No hay productos sugeridos con ese filtro rápido. Toca 'Todos' para ver la lista completa."
          : "No hay productos sugeridos para pedir con los parámetros actuales.",
        agotados_planta: "No hay productos con demanda agotados en Planta.",
        estancado: "¡Excelente! No tienes capital estancado sin ventas en los últimos 90 días.",
        mantener: "No hay productos en estado de stock saludable en este filtro.",
        sin_movimiento: "No hay productos sin movimiento en este filtro."
      };
      listaEl.innerHTML = `<div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">${vacios[tabActiva] || "Sin registros."}</div>`;
      return;
    }

    const esTabPedir = tabActiva === "pedir";
    const mostrarInputPlanta = usaDobleInventario && (tabActiva === "pedir" || tabActiva === "agotados_planta");

    listaEl.innerHTML = items.slice(0, 150).map((it) => {
      const incluido = !excluidosOrden.has(it.id);
      const maxMes = Math.max(1, it.m3, it.m2, it.m1);
      const pctBar = (v) => (v > 0 ? Math.max(18, Math.round((v / maxMes) * 100)) : 8);

      const badgeAbc = it.vendidos90d > 0
        ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full ${
            it.claseAbc === "A"
              ? "bg-indigo-950 text-white"
              : (it.claseAbc === "B" ? "bg-indigo-100 text-indigo-900" : "bg-slate-100 text-slate-600")
          }">Clase ${it.claseAbc}</span>`
        : "";

      let bloquePlanta = "";
      if (usaDobleInventario) {
        bloquePlanta = it.plantaSinStock
          ? `
            <div class="text-center px-2.5 py-1.5 rounded-xl bg-sky-50/70 border border-sky-200">
              <div class="text-[9px] font-extrabold uppercase text-sky-800">Planta</div>
              <div class="text-[11px] font-extrabold text-sky-700 whitespace-nowrap">Sin stock</div>
            </div>
          `
          : (mostrarInputPlanta
              ? `
                <div class="text-center px-2 py-1.5 rounded-xl bg-sky-50/70 border border-sky-200">
                  <label class="text-[9px] font-extrabold uppercase text-sky-900 block">Planta Real</label>
                  <input
                    type="number"
                    inputmode="numeric"
                    min="0"
                    value="${it.stockPlanta}"
                    title="Se sincroniza con el catálogo de Caja y Cotizaciones"
                    class="inp-planta-real w-14 bg-white border border-sky-300 rounded-lg px-1 py-0.5 text-xs font-mono-ve font-extrabold text-center text-sky-950"
                  />
                </div>
              `
              : `
                <div class="text-center px-2.5 py-1.5 rounded-xl bg-sky-50/50 border border-sky-200">
                  <div class="text-[9px] font-extrabold uppercase text-sky-800">Planta</div>
                  <div class="font-mono-ve text-xs font-extrabold text-sky-900">${it.stockPlanta}</div>
                </div>
              `);
      }

      const bloqueHistorial3m = it.vendidos90d > 0
        ? `
          <div class="flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl bg-slate-50 border border-slate-200/80 shrink-0">
            <div class="text-[9px] font-extrabold uppercase text-slate-400 leading-tight">
              3 Meses<br/><span class="font-mono-ve text-slate-700">${it.vendidos90d} und</span>
            </div>
            <div class="flex items-end gap-1.5 h-8">
              ${[
                { lbl: "M-3", val: it.m3, cls: "bg-slate-300" },
                { lbl: "M-2", val: it.m2, cls: "bg-slate-500" },
                { lbl: "30d", val: it.m1, cls: "bg-slate-950" }
              ].map((b) => `
                <div class="flex flex-col items-center justify-end h-full w-7">
                  <span class="font-mono-ve text-[9px] font-extrabold text-slate-800 leading-none mb-0.5">${b.val}</span>
                  <div class="w-4 rounded-t ${b.cls}" style="height:${pctBar(b.val)}%"></div>
                  <span class="text-[8px] font-bold text-slate-400 leading-none mt-0.5">${b.lbl}</span>
                </div>
              `).join("")}
            </div>
          </div>
        `
        : "";

      const bloqueEstancado = !usaDobleInventario && tabActiva === "estancado"
        ? `
          <div class="text-right px-3 py-1.5 rounded-xl bg-rose-50 border border-rose-200">
            <div class="text-[9px] font-extrabold uppercase text-rose-700">Congelado</div>
            <div class="font-mono-ve text-sm font-extrabold text-rose-800">$${formatearMilesComa(it.capitalCongeladoUsd)}</div>
          </div>
        `
        : "";

      const bordeCard = esTabPedir && !incluido
        ? "opacity-55 border-slate-200 bg-slate-50/70"
        : (esTabPedir && it.urgencia === "critico" ? "border-rose-300 bg-white" : "bg-white");

      return `
        <div class="ve-card p-3.5 space-y-2.5 transition ${bordeCard}" data-pid="${encodeURIComponent(it.id)}">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="flex items-start gap-2.5 min-w-0 flex-1">
              ${esTabPedir ? `
                <input type="checkbox" class="chk-incluir-orden mt-1 w-4 h-4 accent-slate-950 cursor-pointer shrink-0" ${incluido ? "checked" : ""} title="Incluir en la orden de compra" />
              ` : ""}
              <div class="min-w-0 flex-1 space-y-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="font-mono-ve text-xs font-extrabold text-slate-950">${escaparHtml(it.codigo || it.id)}</span>
                  ${esTabPedir ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full ${it.urgenciaCls}">${escaparHtml(it.urgenciaLabel)}</span>` : ""}
                  ${it.pausadaParaCompra ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">⏸ Pausada</span>` : ""}
                  ${it.vendidos90d > 0 ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full ${it.tendenciaCls}">${escaparHtml(it.tendenciaLabel)}</span>` : ""}
                  ${badgeAbc}
                  ${it.talla ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-100 text-violet-900">${escaparHtml(it.talla)}</span>` : ""}
                  ${it.colorProducto ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(it.colorProducto)}</span>` : ""}
                  ${usaDobleInventario && it.proveedor ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-50 border border-sky-200 text-sky-900">${escaparHtml(it.proveedor)}</span>` : ""}
                  ${!usaDobleInventario && it.categoria && it.categoria !== "SIN CATEGORÍA" ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">${escaparHtml(it.categoria)}</span>` : ""}
                  ${!usaDobleInventario && it.marca && it.marca !== "GENÉRICO" ? `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">${escaparHtml(it.marca)}</span>` : ""}
                </div>

                <div class="text-xs sm:text-sm font-extrabold text-slate-900 leading-snug">${escaparHtml(it.descripcion || "")}</div>

                <div class="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] font-semibold text-slate-600">
                  <span>Costo: <strong class="font-mono-ve text-slate-900">$${formatearMilesComa(it.costoUsd)}</strong></span>
                  <span>Venta: <strong class="font-mono-ve text-indigo-900">$${formatearMilesComa(it.precioVentaRef)}</strong></span>
                  ${it.gananciaUnitRef > 0 ? `<span>Gan./u: <strong class="font-mono-ve text-emerald-700">+$${formatearMilesComa(it.gananciaUnitRef)}</strong></span>` : ""}
                  ${it.vendidos90d > 0 ? `<span class="text-slate-500">• ${escaparHtml(it.explicacionBase)}</span>` : ""}
                </div>

                <div class="text-[11px] font-bold ${esTabPedir ? "text-sky-900 bg-sky-50/70 border border-sky-100 px-2.5 py-1 rounded-lg inline-block" : "text-slate-600"}">
                  ${escaparHtml(esTabPedir ? it.formulaDetalle : it.motivo)}
                </div>
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-2 shrink-0">
              ${bloqueHistorial3m}

              <div class="text-center px-2.5 py-1.5 rounded-xl bg-slate-50 border border-slate-200">
                <div class="text-[9px] font-extrabold uppercase text-slate-400">${usaDobleInventario ? "Almacén" : "Stock"}</div>
                <div class="font-mono-ve text-sm font-extrabold ${it.stockAlmacen > 0 ? "text-emerald-700" : "text-rose-600"}">${it.stockAlmacen}</div>
              </div>

              ${bloquePlanta}
              ${bloqueEstancado}

              ${esTabPedir ? `
                <div class="text-center px-2.5 py-1.5 rounded-xl bg-emerald-50 border border-emerald-300">
                  <label class="text-[9px] font-extrabold uppercase text-emerald-900 block">Pedir</label>
                  <input
                    type="number"
                    inputmode="numeric"
                    min="0"
                    value="${it.pedirFinal}"
                    class="inp-cant-pedir w-14 bg-white border border-emerald-400 rounded-lg px-1 py-0.5 text-xs font-mono-ve font-extrabold text-center text-emerald-950"
                  />
                </div>
                <div class="text-right min-w-[82px]">
                  <div class="text-[9px] font-extrabold uppercase text-slate-400">Inversión</div>
                  <div class="txt-sub-pedir font-mono-ve text-sm font-extrabold text-slate-950">$${formatearMilesComa(it.subtotalUsd)}</div>
                  <div class="txt-gan-pedir font-mono-ve text-[10px] font-bold text-emerald-700">+$${formatearMilesComa(it.gananciaProyectadaUsd)}</div>
                </div>
              ` : ""}
            </div>
          </div>
          <div class="msg-sync-planta hidden text-[10px] font-extrabold text-emerald-700"></div>
        </div>
      `;
    }).join("") +
    (items.length > 150 ? `<div class="text-[11px] text-center text-slate-400 font-bold py-2">Mostrando 150 de ${items.length}. Usa los filtros o el buscador.</div>` : "");
  }

  function recalcularYRenderizar() {
    if (!root.isConnected) return;
    calcularAnalisis();
    renderLista();
  }

  root.querySelector("#btnAplicarPresupuesto").addEventListener("click", () => {
    const maxPresupuesto = parsearNumeroConComa(presupuestoEl?.value);
    if (maxPresupuesto <= 0) {
      return alert("Ingresa un presupuesto en USD mayor a 0 (ej. 1.500).");
    }

    cantPedirManual.clear();
    excluidosOrden.clear();
    calcularAnalisis();
    const candidatos = analisisActual.pedir || [];
    if (!candidatos.length) {
      return alert("No hay productos sugeridos en 'Pedir / Reponer' para distribuir el presupuesto.");
    }

    let restante = maxPresupuesto;
    let totalUndsAsig = 0;
    let totalProdsAsig = 0;

    for (const it of candidatos) {
      const costo = Number(it.costoUsd || 0);
      const deseado = Math.max(0, Number(it.sugeridoBase ?? it.pedirNecesario ?? 0));
      if (costo <= 0 || deseado <= 0) {
        cantPedirManual.set(it.id, 0);
        excluidosOrden.add(it.id);
        continue;
      }
      const maxPuede = Math.floor(restante / costo);
      const asignar = Math.min(deseado, maxPuede);
      cantPedirManual.set(it.id, asignar);
      if (asignar > 0) {
        restante = redondear2(restante - asignar * costo);
        totalUndsAsig += asignar;
        totalProdsAsig++;
      } else {
        excluidosOrden.add(it.id);
      }
    }

    const invertido = redondear2(maxPresupuesto - restante);
    presupuestoAplicadoInfo = `💰 Presupuesto de $${formatearMilesComa(maxPresupuesto)} optimizado: $${formatearMilesComa(invertido)} en ${totalProdsAsig} ítem(s) (${totalUndsAsig} und) priorizando Críticos y Clase A.`;
    tabActiva = "pedir";
    filtroRapido = "todos";
    recalcularYRenderizar();
  });

  root.querySelector("#btnResetPresupuesto").addEventListener("click", () => {
    cantPedirManual.clear();
    excluidosOrden.clear();
    presupuestoAplicadoInfo = "";
    if (presupuestoEl) presupuestoEl.value = "";
    recalcularYRenderizar();
  });

  root.querySelector("#btnSelTodosOrden").addEventListener("click", () => {
    excluidosOrden.clear();
    renderLista();
  });

  root.querySelector("#btnDeselTodosOrden").addEventListener("click", () => {
    for (const it of analisisActual.pedir || []) excluidosOrden.add(it.id);
    renderLista();
  });

  root.querySelector("#chipsFiltroRapidoSug").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-frap-sug");
    if (!btn) return;
    filtroRapido = btn.dataset.frap || "todos";
    tabActiva = "pedir";
    renderLista();
  });

  listaEl.addEventListener("input", (e) => {
    const card = e.target.closest("[data-pid]");
    if (!card) return;
    const pid = decodeURIComponent(card.dataset.pid || "");

    if (e.target.classList.contains("inp-cant-pedir")) {
      const val = Math.max(0, parseInt(e.target.value, 10) || 0);
      cantPedirManual.set(pid, val);
      if (val > 0) excluidosOrden.delete(pid);
      const item = analisisActual.pedir.find((x) => x.id === pid);
      if (item) {
        item.pedirFinal = val;
        item.subtotalUsd = redondear2(val * item.costoUsd);
        item.gananciaProyectadaUsd = redondear2(val * item.gananciaUnitRef);
        const subEl = card.querySelector(".txt-sub-pedir");
        if (subEl) subEl.textContent = `$${formatearMilesComa(item.subtotalUsd)}`;
        const ganEl = card.querySelector(".txt-gan-pedir");
        if (ganEl) ganEl.textContent = `+$${formatearMilesComa(item.gananciaProyectadaUsd)}`;
      }
      actualizarKPIsYBarraOrden();
    }
  });

  listaEl.addEventListener("change", async (e) => {
    const card = e.target.closest("[data-pid]");
    if (!card) return;
    const pid = decodeURIComponent(card.dataset.pid || "");

    if (e.target.classList.contains("chk-incluir-orden")) {
      if (e.target.checked) excluidosOrden.delete(pid);
      else excluidosOrden.add(pid);
      renderLista();
      return;
    }

    if (!usaDobleInventario || !e.target.classList.contains("inp-planta-real")) return;
    const nuevoStockPlanta = Math.max(0, parseInt(e.target.value, 10) || 0);
    e.target.value = String(nuevoStockPlanta);

    const msgEl = card.querySelector(".msg-sync-planta");
    if (msgEl) {
      msgEl.textContent = "Guardando disponibilidad real de Planta...";
      msgEl.className = "msg-sync-planta text-[10px] font-extrabold text-sky-800";
    }

    try {
      await setDoc(
        doc(refs.catalogo(), pid),
        { stockPlanta: nuevoStockPlanta, actualizadoEn: serverTimestamp() },
        { merge: true }
      );

      const prod = catalogo.find((p) => p.id === pid);
      if (prod) prod.stockPlanta = nuevoStockPlanta;
      state.parchearStockCatalogo?.([{ id: pid, stockPlanta: nuevoStockPlanta }]);

      if (
        !prod?.plantaSinStock &&
        cantPedirManual.has(pid) &&
        soloPlantaEl?.checked &&
        cantPedirManual.get(pid) > nuevoStockPlanta
      ) {
        cantPedirManual.set(pid, nuevoStockPlanta);
      }

      recalcularYRenderizar();
    } catch (err) {
      alert("No se pudo guardar la disponibilidad real de Planta: " + err.message);
    }
  });

  root.querySelectorAll(".btn-tab-sug").forEach((btn) => {
    btn.addEventListener("click", () => {
      tabActiva = btn.dataset.tab;
      renderLista();
    });
  });

  root.querySelector("#btnCopiarWhatsApp").addEventListener("click", async () => {
    const listaOrden = obtenerItemsActivosOrden();
    if (!listaOrden.length) {
      return alert("No hay productos marcados con cantidad mayor a 0 para copiar.");
    }

    const diasCob = cobEl.value;
    const colchon = colchonEl.value;
    const grupos = new Map();
    for (const it of listaOrden) {
      const claveGrupo = usaDobleInventario
        ? (it.proveedor || "GENERAL")
        : (it.marca && it.marca !== "GENÉRICO" ? it.marca : (it.categoria || "GENERAL"));
      if (!grupos.has(claveGrupo)) grupos.set(claveGrupo, []);
      grupos.get(claveGrupo).push(it);
    }

    const lineas = [
      `*ORDEN DE COMPRA — ${nombreEmpresa}*`,
      `Fecha: ${obtenerFechaLocalIso()} • Cobertura: ${diasCob}d (+${colchon}% colchón)`,
      ""
    ];

    let totalUnd = 0;
    let totalInv = 0;

    for (const [grp, arr] of grupos.entries()) {
      lineas.push(`*${grp}*`);
      for (const it of arr) {
        const extras = [it.talla || "", it.colorProducto || ""].filter(Boolean).join(" • ");
        const desc = `${it.codigo || ""} ${it.descripcion || ""}${extras ? ` (${extras})` : ""}`.trim();
        lineas.push(`• ${it.pedirFinal} und — ${desc}`);
        totalUnd += Number(it.pedirFinal || 0);
        totalInv = redondear2(totalInv + Number(it.pedirFinal || 0) * Number(it.costoUsd || 0));
      }
      lineas.push("");
    }

    lineas.push(`*Total:* ${listaOrden.length} ítems • ${totalUnd} und • Inversión est.: $${formatearMilesComa(totalInv)}`);
    const texto = lineas.join("\n");

    try {
      await navigator.clipboard.writeText(texto);
      alert(`✓ Orden copiada al portapapeles (${listaOrden.length} ítems, ${totalUnd} und). Lista para pegar en WhatsApp.`);
    } catch {
      prompt("Copia la orden de compra:", texto);
    }
  });

  root.querySelector("#btnExportarPedidoExcel").addEventListener("click", async () => {
    const listaExport = obtenerItemsActivosOrden();
    if (!listaExport.length) {
      return alert("No hay productos marcados con cantidad mayor a 0 para exportar.");
    }

    try {
      const XLSX = await cargarSheetJS();
      const totalUnd = listaExport.reduce((acc, x) => acc + Number(x.pedirFinal || 0), 0);
      const totalCosto = redondear2(
        listaExport.reduce((acc, x) => acc + Number(x.pedirFinal || 0) * Number(x.costoUsd || 0), 0)
      );
      const totalGanProy = redondear2(
        listaExport.reduce((acc, x) => acc + Number(x.pedirFinal || 0) * Number(x.gananciaUnitRef || 0), 0)
      );
      const colchonPct = colchonEl.value;

      const filas = listaExport.map((it) => {
        const base = {
          Prioridad: it.urgencia.toUpperCase(),
          Clase: it.claseAbc,
          Tendencia: it.tendencia.toUpperCase(),
          ...(usaDobleInventario
            ? { Proveedor: it.proveedor || "GENERAL" }
            : { Categoria: it.categoria || "", Marca: it.marca || "" }),
          Codigo: it.codigo || it.id,
          Descripcion: it.descripcion || "",
          ...(it.talla || !usaDobleInventario ? { "Medida / Variante": it.talla || "", Color: it.colorProducto || "" } : {}),
          "Mes -3": it.m3,
          "Mes -2": it.m2,
          "Ultimos 30d": it.m1,
          "Total 90d": it.vendidos90d,
          "Stock Actual": it.stockAlmacen,
          ...(usaDobleInventario ? { "Planta Real": it.plantaSinStock ? "Sin stock" : it.stockPlanta } : {}),
          [`Meta (+${colchonPct}%)`]: it.objetivoConColchon,
          "Cantidad a Pedir": it.pedirFinal,
          "Costo USD": redondear2(it.costoUsd),
          "Inversion Costo USD": redondear2(it.pedirFinal * it.costoUsd),
          "Ganancia Proy. USD": redondear2(it.pedirFinal * it.gananciaUnitRef)
        };
        return base;
      });

      filas.push({
        Prioridad: "TOTAL",
        Clase: "",
        Tendencia: "",
        Codigo: `${listaExport.length} ítems`,
        Descripcion: `Cobertura ${cobEl.value}d (+${colchonPct}% colchón)`,
        "Cantidad a Pedir": totalUnd,
        "Inversion Costo USD": totalCosto,
        "Ganancia Proy. USD": totalGanProy
      });

      const ws = XLSX.utils.json_to_sheet(filas);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Pedido Sugerido");

      const tagRaw = [provEl.value, marcaEl?.value].filter(Boolean).join("_") || "TODOS";
      const tag = tagRaw.replace(/[^A-Z0-9]+/gi, "_");
      XLSX.writeFile(wb, `Pedido_Sugerido_${tag}_${obtenerFechaLocalIso()}.xlsx`);
    } catch (err) {
      alert("Error generando el Excel: " + err.message);
    }
  });

  provEl.addEventListener("change", () => {
    cantPedirManual.clear();
    excluidosOrden.clear();
    presupuestoAplicadoInfo = "";
    poblarSelectorMarca();
    recalcularYRenderizar();
  });
  marcaEl?.addEventListener("change", () => {
    cantPedirManual.clear();
    excluidosOrden.clear();
    presupuestoAplicadoInfo = "";
    recalcularYRenderizar();
  });
  cobEl.addEventListener("change", () => {
    cantPedirManual.clear();
    excluidosOrden.clear();
    presupuestoAplicadoInfo = "";
    recalcularYRenderizar();
  });
  colchonEl.addEventListener("change", () => {
    cantPedirManual.clear();
    excluidosOrden.clear();
    presupuestoAplicadoInfo = "";
    recalcularYRenderizar();
  });
  ordenEl.addEventListener("change", () => {
    ordenActivo = ordenEl.value || "prioridad";
    recalcularYRenderizar();
  });
  busqEl.addEventListener("input", recalcularYRenderizar);
  soloPlantaEl?.addEventListener("change", recalcularYRenderizar);
  btnRecargarEl.addEventListener("click", () => cargarDatos(true));

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["catalogo", "notasEntrega"], () => {
        if (!root.isConnected) return;
        catalogo = state.live?.catalogo || catalogo;
        const hace92Dias = Date.now() - DIAS_92_MS;
        notas = (state.live?.notasEntrega || []).filter((n) => obtenerTsNota(n) >= hace92Dias);
        poblarSelectorFiltro();
        recalcularYRenderizar();
      })
    : null;

  async function cargarDatos(forzarCatalogo = false) {
    if (cargando) return;
    cargando = true;
    btnRecargarEl.disabled = true;
    btnRecargarEl.textContent = "...";

    try {
      const hace92Dias = Date.now() - DIAS_92_MS;
      const [listaCat, listaNotasRaw] = await Promise.all([
        typeof state.obtenerCatalogo === "function"
          ? state.obtenerCatalogo({ forzar: forzarCatalogo })
          : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerNotas === "function"
          ? state.obtenerNotas({ forzar: false })
          : getDocs(query(refs.notasEntrega(), where("creadoTs", ">=", hace92Dias))).then((s) =>
              s.docs.map((d) => ({ id: d.id, ...d.data() }))
            )
      ]);

      if (!root.isConnected) return;

      catalogo = listaCat;
      notas = listaNotasRaw.filter((n) => obtenerTsNota(n) >= hace92Dias);
      cantPedirManual.clear();
      excluidosOrden.clear();
      presupuestoAplicadoInfo = "";
      poblarSelectorFiltro();
      recalcularYRenderizar();
    } catch (err) {
      if (!root.isConnected) return;
      root.querySelector("#txtExplicacionSug").textContent = "Error al cargar ventas e inventario.";
      listaEl.innerHTML = `
        <div class="ve-card bg-white text-center py-10 space-y-3">
          <div class="text-xs font-extrabold text-rose-700">No se pudo calcular el pedido sugerido.</div>
          <div class="text-[11px] text-slate-500">${escaparHtml(err?.message || "Verifica tu conexión e intenta de nuevo.")}</div>
          <button id="btnReintentarSug" type="button" class="px-4 py-2 rounded-xl bg-slate-950 text-white text-xs font-extrabold cursor-pointer">
            ↻ Reintentar
          </button>
        </div>
      `;
      listaEl.querySelector("#btnReintentarSug")?.addEventListener("click", () => cargarDatos(true));
    } finally {
      cargando = false;
      if (root.isConnected) {
        btnRecargarEl.disabled = false;
        btnRecargarEl.textContent = "↻";
      }
    }
  }

  await cargarDatos(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
  };
}
