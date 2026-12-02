// venezuela/modules/analitica.js
import {
  getTenantRefs,
  getDocs,
  query,
  where,
  normalizarIdVE,
  obtenerFechaLocalIso
} from "../core/db.js";

const DIAS_90_MS = 90 * 24 * 60 * 60 * 1000;

const PALETA_PROVEEDORES = [
  "#0f172a", // Slate 900
  "#0284c7", // Sky 600
  "#059669", // Emerald 600
  "#d97706", // Amber 600
  "#7c3aed", // Violet 600
  "#e11d48", // Rose 600
  "#0d9488", // Teal 600
  "#ea580c", // Orange 600
  "#2563eb", // Blue 600
  "#4f46e5"  // Indigo 600
];

function escaparHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function diasEntre(inicioTs, finTs) {
  if (!inicioTs || !finTs) return 0;
  return Math.max(0, (finTs - inicioTs) / 86400000);
}

function inicioRangoPreset(preset, ahora = Date.now()) {
  const d = new Date(ahora);
  if (preset === "semana") {
    const diaSemana = d.getDay();
    const diffLunes = (diaSemana + 6) % 7;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() - diffLunes).getTime();
  }
  if (preset === "mes") {
    return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  }
  if (preset === "3meses") {
    return ahora - DIAS_90_MS;
  }
  return 0;
}

function parseFechaLocalInicioTs(isoStr) {
  if (!isoStr || !/^\d{4}-\d{2}-\d{2}$/.test(isoStr)) return 0;
  const [y, m, d] = isoStr.split("-").map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
}

function parseFechaLocalFinTs(isoStr) {
  if (!isoStr || !/^\d{4}-\d{2}-\d{2}$/.test(isoStr)) return 0;
  const [y, m, d] = isoStr.split("-").map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
}

function formatearFechaCorta(isoStr) {
  if (!isoStr || !/^\d{4}-\d{2}-\d{2}$/.test(isoStr)) return isoStr || "";
  const [, m, d] = isoStr.split("-");
  return `${d}/${m}`;
}

function formatearMesCorto(ymStr) {
  if (!ymStr || !/^\d{4}-\d{2}$/.test(ymStr)) return ymStr || "";
  const [y, m] = ymStr.split("-");
  const meses = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
  return `${meses[Number(m) - 1] || m} ${y.slice(2)}`;
}

function obtenerClaveBucket(ts, fechaIsoFallback, granularidad) {
  const d = ts ? new Date(Number(ts)) : null;
  const iso = fechaIsoFallback && /^\d{4}-\d{2}-\d{2}$/.test(fechaIsoFallback)
    ? fechaIsoFallback
    : (d ? obtenerFechaLocalIso(d.getTime()) : "0000-00-00");

  if (granularidad === "mes") {
    const ym = iso.slice(0, 7);
    return { key: ym, label: formatearMesCorto(ym) };
  }
  if (granularidad === "semana") {
    const [y, m, day] = iso.split("-").map(Number);
    const dt = new Date(y, (m || 1) - 1, day || 1);
    const diffLunes = (dt.getDay() + 6) % 7;
    dt.setDate(dt.getDate() - diffLunes);
    const lunesIso = obtenerFechaLocalIso(dt.getTime());
    return { key: lunesIso, label: `Sem ${formatearFechaCorta(lunesIso)}` };
  }
  return { key: iso, label: formatearFechaCorta(iso) };
}

async function cargarChartJS() {
  if (window.Chart) return window.Chart;
  await new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-nexus-chartjs="1"]');
    if (existing) {
      existing.addEventListener("load", resolve, { once: true });
      existing.addEventListener("error", () => reject(new Error("No se pudo cargar Chart.js")), { once: true });
      return;
    }
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/chart.js@4.4.3/dist/chart.umd.min.js";
    s.dataset.nexusChartjs = "1";
    s.onload = resolve;
    s.onerror = () => reject(new Error("No se pudo cargar Chart.js"));
    document.head.appendChild(s);
  });
  return window.Chart;
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);

  root.innerHTML = `
    <div id="analiticaGerencialWrap" class="space-y-4 max-w-6xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Analítica de Negocio</h1>
          <p class="text-xs text-slate-500">
            Comparativa de ventas, inversión (costo) y ganancia entre Almacén, Planta y Proveedores.
          </p>
        </div>
        <button id="btnIrCierreDesdeAnalitica" type="button" class="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer">
          🔒 Ir a Cierre de Caja →
        </button>
      </div>

      <!-- Barra de tiempo: atajos + selector Desde / Hasta -->
      <div class="ve-card p-3.5 space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap gap-1.5" id="filtroPresetBtns">
            <button type="button" data-preset="semana" class="btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Esta Semana</button>
            <button type="button" data-preset="mes" class="btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer">Este Mes</button>
            <button type="button" data-preset="3meses" class="btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Últimos 3 Meses</button>
            <button type="button" data-preset="todo" class="btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Todo</button>
          </div>
          <div id="badgeRangoActivo" class="text-[11px] font-bold text-slate-500"></div>
        </div>

        <div class="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
          <div class="flex items-center gap-1.5">
            <label for="inpFechaDesde" class="text-[11px] font-extrabold text-slate-600 shrink-0">Desde:</label>
            <input id="inpFechaDesde" type="date" class="w-full sm:w-auto bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-bold text-slate-800 outline-none focus:border-slate-950" />
          </div>
          <div class="flex items-center gap-1.5">
            <label for="inpFechaHasta" class="text-[11px] font-extrabold text-slate-600 shrink-0">Hasta:</label>
            <input id="inpFechaHasta" type="date" class="w-full sm:w-auto bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-bold text-slate-800 outline-none focus:border-slate-950" />
          </div>
          <button id="btnLimpiarFechas" type="button" class="hidden col-span-2 sm:col-span-1 px-2.5 py-1.5 rounded-xl bg-rose-50 text-rose-700 border border-rose-200 text-[11px] font-extrabold cursor-pointer">
            ✕ Quitar fechas exactas
          </button>
        </div>
      </div>

      <!-- 4 KPIs Gerenciales del Período -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Total Vendido</div>
          <div id="kpiVendidoUsd" class="font-mono-ve text-lg font-extrabold text-slate-950 mt-1">$0.00</div>
          <div id="kpiNotasCount" class="text-[11px] font-bold text-slate-500 mt-0.5">0 notas • 0 unds</div>
        </div>

        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Inversión / Costo</div>
          <div id="kpiInversionUsd" class="font-mono-ve text-lg font-extrabold text-sky-800 mt-1">$0.00</div>
          <div class="text-[11px] font-bold text-slate-500 mt-0.5">Costo mercancía vendida</div>
        </div>

        <div class="ve-card p-3.5 border-emerald-200 bg-emerald-50/40">
          <div class="text-[10px] font-extrabold uppercase text-emerald-800">Ganancia Neta</div>
          <div id="kpiGananciaUsd" class="font-mono-ve text-lg font-extrabold text-emerald-700 mt-1">$0.00</div>
          <div class="text-[11px] font-bold text-emerald-800/80 mt-0.5">Utilidad real del rango</div>
        </div>

        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Margen Promedio</div>
          <div id="kpiMargenPct" class="font-mono-ve text-lg font-extrabold text-amber-700 mt-1">0.0%</div>
          <div id="kpiCarteraSub" class="text-[11px] font-bold text-slate-500 mt-0.5">Crédito activo: $0.00</div>
        </div>
      </div>

      <!-- Constructor de Gráfica Comparativa -->
      <div class="ve-card p-4 space-y-3.5 border-slate-300">
        <div class="space-y-2.5">
          <!-- Fila 1: Qué comparar -->
          <div>
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 mb-1.5">1. ¿Qué quieres comparar?</div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-1.5" id="grupoModoComp">
              <button type="button" data-comp="origen" class="btn-comp py-2 px-3 rounded-xl border-2 text-xs font-extrabold cursor-pointer transition bg-slate-950 text-white border-slate-950">
                🏭 Almacén vs. Planta
              </button>
              <button type="button" data-comp="proveedores" class="btn-comp py-2 px-3 rounded-xl border text-xs font-extrabold cursor-pointer transition bg-white text-slate-700 border-slate-300 hover:border-slate-500">
                🤝 Comparar Proveedores
              </button>
              <button type="button" data-comp="evolucion" class="btn-comp py-2 px-3 rounded-xl border text-xs font-extrabold cursor-pointer transition bg-white text-slate-700 border-slate-300 hover:border-slate-500">
                📈 Evolución del Negocio
              </button>
            </div>
          </div>

          <!-- Sub-filtros dinámicos (botones de proveedores / filtro de origen) -->
          <div id="panelSubFiltrosComp" class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
            <div id="tituloSubFiltro" class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500"></div>
            <div id="chipsSubFiltro" class="flex flex-wrap gap-1.5"></div>
          </div>

          <!-- Fila 2 y 3: Métrica + Tipo de Gráfica -->
          <div class="grid grid-cols-1 lg:grid-cols-12 gap-2.5 pt-1">
            <div id="wrapSelectorMetrica" class="lg:col-span-8">
              <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 mb-1.5">2. ¿Qué número quieres medir?</div>
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5" id="grupoMetrica">
                <button type="button" data-met="ventas" class="btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-emerald-700 text-white border-emerald-700">Ventas ($)</button>
                <button type="button" data-met="inversion" class="btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300">Inversión ($)</button>
                <button type="button" data-met="ganancia" class="btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300">Ganancia ($)</button>
                <button type="button" data-met="unidades" class="btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300">Unidades</button>
              </div>
            </div>

            <div class="lg:col-span-4">
              <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 mb-1.5">3. Tipo de Gráfica</div>
              <div class="grid grid-cols-2 gap-1.5" id="grupoTipoChart">
                <button type="button" data-tipo="line" class="btn-tipo py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-slate-950 text-white border-slate-950">📉 Líneas</button>
                <button type="button" data-tipo="bar" class="btn-tipo py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300">📊 Barras</button>
              </div>
            </div>
          </div>
        </div>

        <!-- Resumen / Lectura Automática -->
        <div id="insightComparativa" class="p-3 rounded-xl bg-sky-50/80 border border-sky-200 text-xs text-sky-950 font-semibold leading-relaxed">
          Analizando movimientos...
        </div>

        <!-- Lienzo de Gráfica -->
        <div class="relative w-full h-64 sm:h-80 bg-white rounded-xl border border-slate-200 p-2.5">
          <canvas id="canvasAnaliticaPrincipal"></canvas>
          <div id="msgSinDatosChart" class="hidden absolute inset-0 flex items-center justify-center text-xs font-bold text-slate-400 bg-white/90 rounded-xl">
            No hay ventas registradas con estos filtros en el período elegido.
          </div>
        </div>
      </div>

      <!-- Ranking de Productos Más Vendidos de la selección actual -->
      <div class="ve-card p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-900">
              Top Productos Más Vendidos (Según filtro activo)
            </h2>
            <p id="subTopProductos" class="text-[11px] text-slate-500">
              Desglose por unidades, inversión (costo), venta y origen Almacén / Planta.
            </p>
          </div>
          <span id="badgeTopProductos" class="px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-800 text-[11px] font-extrabold">0</span>
        </div>

        <div id="listaTopProductos" class="space-y-2 max-h-96 overflow-y-auto">
          <div class="text-xs text-slate-400 py-6 text-center">Cargando ranking de productos...</div>
        </div>
      </div>

      <!-- Comportamiento de Crédito (Cartera) -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <details class="ve-card p-4 border-rose-200" open>
          <summary class="cursor-pointer flex items-center justify-between gap-2">
            <div>
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-rose-800">
                Se Pasan de los Días de Crédito (Riesgo)
              </h2>
              <p class="text-[11px] text-slate-500">Ordenados por mayor exceso de días sobre el plazo pactado.</p>
            </div>
            <span id="badgePeores" class="px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[11px] font-extrabold">0</span>
          </summary>
          <div id="listaPeoresClientes" class="mt-3 space-y-2 max-h-80 overflow-y-auto">
            <div class="text-xs text-slate-400 py-6 text-center">Analizando historial...</div>
          </div>
        </details>

        <details class="ve-card p-4 border-emerald-200" open>
          <summary class="cursor-pointer flex items-center justify-between gap-2">
            <div>
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-emerald-800">
                Mejores Clientes (Pagan al Día o Antes)
              </h2>
              <p class="text-[11px] text-slate-500">Cumplen dentro o antes del plazo de días de crédito.</p>
            </div>
            <span id="badgeMejores" class="px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[11px] font-extrabold">0</span>
          </summary>
          <div id="listaMejoresClientes" class="mt-3 space-y-2 max-h-80 overflow-y-auto">
            <div class="text-xs text-slate-400 py-6 text-center">Analizando historial...</div>
          </div>
        </details>
      </div>
    </div>
  `;

  const wrapEl = root.querySelector("#analiticaGerencialWrap");
  let chartInstance = null;
  let todasNotas = [];
  let mapaProvPorProdId = new Map();
  let listaProveedoresDisponibles = [];
  let archivoCompletoCargado = false;

  // Estado de controles
  let presetActivo = "mes"; // "semana" | "mes" | "3meses" | "todo" | "custom"
  let fechaDesdeIso = "";
  let fechaHastaIso = "";
  let modoComparacion = "origen"; // "origen" | "proveedores" | "evolucion"
  let metricaActiva = "ventas"; // "ventas" | "inversion" | "ganancia" | "unidades"
  let tipoChart = "line"; // "line" | "bar"

  // Sub-filtros de comparación
  let provFiltroEnOrigen = ""; // "" = Todos los proveedores | "GLOBAL DIESEL" | etc.
  let proveedoresSeleccionados = new Set(); // vacío = Todos
  let origenFiltroEnProv = "todos"; // "todos" | "almacen" | "planta"

  const inpDesde = root.querySelector("#inpFechaDesde");
  const inpHasta = root.querySelector("#inpFechaHasta");
  const btnLimpiarFechas = root.querySelector("#btnLimpiarFechas");

  root.querySelector("#btnIrCierreDesdeAnalitica").addEventListener("click", () => {
    if (typeof window.NEXUS_VE_NAV === "function") {
      window.NEXUS_VE_NAV("cierre-caja");
    }
  });

  function resolverProveedorItem(it) {
    const directo = String(it?.proveedor || "").trim().toUpperCase();
    if (directo) return directo;
    const pid = it?.prodId || it?.id || "";
    if (pid && mapaProvPorProdId.has(pid)) return mapaProvPorProdId.get(pid);
    return "SIN PROVEEDOR";
  }

  function obtenerRangoActualTs() {
    const ahora = Date.now();
    if (presetActivo === "custom") {
      const d1 = parseFechaLocalInicioTs(fechaDesdeIso);
      const d2 = parseFechaLocalFinTs(fechaHastaIso);
      return {
        desdeTs: d1 || 0,
        hastaTs: d2 || ahora,
        etiqueta: `${fechaDesdeIso || "Inicio"} → ${fechaHastaIso || "Hoy"}`
      };
    }
    if (presetActivo === "semana") {
      return { desdeTs: inicioRangoPreset("semana", ahora), hastaTs: ahora, etiqueta: "Esta Semana" };
    }
    if (presetActivo === "mes") {
      return { desdeTs: inicioRangoPreset("mes", ahora), hastaTs: ahora, etiqueta: "Este Mes" };
    }
    if (presetActivo === "3meses") {
      return { desdeTs: inicioRangoPreset("3meses", ahora), hastaTs: ahora, etiqueta: "Últimos 3 Meses" };
    }
    return { desdeTs: 0, hastaTs: ahora, etiqueta: "Todo el Historial" };
  }

  function filtrarNotasEnRango() {
    const { desdeTs, hastaTs } = obtenerRangoActualTs();
    return todasNotas.filter((n) => {
      if (n.anulada) return false;
      const ts = Number(n.creadoTs || 0);
      if (desdeTs && ts < desdeTs) return false;
      if (hastaTs && ts > hastaTs) return false;
      return true;
    });
  }

  function extraerLineasVendidas(notasRango) {
    const lineas = [];
    for (const n of notasRango) {
      const ts = Number(n.creadoTs || 0);
      const fechaIso = n.fechaIso || (ts ? obtenerFechaLocalIso(ts) : "");
      const items = Array.isArray(n.items) ? n.items : [];
      for (const it of items) {
        const cant = Math.max(0, Number(it.cantidad || 0));
        if (cant <= 0) continue;
        const venta = Number((cant * Number(it.precioUsd || 0)).toFixed(2));
        const costo = Number((cant * Number(it.costoUsd || 0)).toFixed(2));
        const ganancia = Number((venta - costo).toFixed(2));
        const origen = it.origen === "planta" ? "planta" : "almacen";
        const proveedor = resolverProveedorItem(it);

        lineas.push({
          ts,
          fechaIso,
          codigo: String(it.codigo || it.id || "---").trim().toUpperCase(),
          descripcion: String(it.descripcion || it.codigo || "Producto").trim(),
          proveedor,
          origen,
          cantidad: cant,
          ventaUsd: venta,
          costoUsd: costo,
          gananciaUsd: ganancia
        });
      }
    }
    return lineas;
  }

  function valorMetrica(linea, metrica = metricaActiva) {
    if (metrica === "inversion") return linea.costoUsd;
    if (metrica === "ganancia") return linea.gananciaUsd;
    if (metrica === "unidades") return linea.cantidad;
    return linea.ventaUsd;
  }

  function formatearValorMetrica(val, metrica = metricaActiva) {
    const num = Number(val || 0);
    if (metrica === "unidades") return `${Math.round(num)} und`;
    return `$${num.toFixed(2)}`;
  }

  function detectarProveedoresUnicos() {
    const set = new Set();
    for (const p of listaProveedoresDisponibles) {
      const nom = String(p.nombre || "").trim().toUpperCase();
      if (nom) set.add(nom);
    }
    for (const n of todasNotas) {
      if (n.anulada || !Array.isArray(n.items)) continue;
      for (const it of n.items) {
        const prov = resolverProveedorItem(it);
        if (prov && prov !== "SIN PROVEEDOR") set.add(prov);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, "es"));
  }

  function renderSubFiltros() {
    const panel = root.querySelector("#panelSubFiltrosComp");
    const titulo = root.querySelector("#tituloSubFiltro");
    const chips = root.querySelector("#chipsSubFiltro");
    const wrapMet = root.querySelector("#wrapSelectorMetrica");

    wrapMet.classList.toggle("opacity-45", modoComparacion === "evolucion");
    wrapMet.classList.toggle("pointer-events-none", modoComparacion === "evolucion");

    const provs = detectarProveedoresUnicos();

    if (modoComparacion === "origen") {
      panel.classList.remove("hidden");
      titulo.textContent = "Filtrar Almacén vs. Planta por Proveedor (opcional):";
      const clsBtn = (act) =>
        act
          ? "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
          : "px-2.5 py-1 rounded-full text-[11px] font-bold bg-white border border-slate-300 text-slate-700 hover:border-slate-900 cursor-pointer";

      chips.innerHTML =
        `<button type="button" data-sub-prov="" class="${clsBtn(provFiltroEnOrigen === "")}">Todos los Proveedores</button>` +
        provs.map((pr) => `
          <button type="button" data-sub-prov="${encodeURIComponent(pr)}" class="${clsBtn(provFiltroEnOrigen === pr)}">${escaparHtml(pr)}</button>
        `).join("");
      return;
    }

    if (modoComparacion === "proveedores") {
      panel.classList.remove("hidden");
      titulo.textContent = "Toca los proveedores que quieres enfrentar (o deja Todos):";
      const todosActivos = proveedoresSeleccionados.size === 0;
      const clsProv = (act) =>
        act
          ? "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-sky-800 text-white cursor-pointer"
          : "px-2.5 py-1 rounded-full text-[11px] font-bold bg-white border border-slate-300 text-slate-700 hover:border-sky-800 cursor-pointer";

      const chipsProvs =
        `<button type="button" data-toggle-prov="__TODOS__" class="${clsProv(todosActivos)}">Todos (${provs.length})</button>` +
        provs.map((pr) => `
          <button type="button" data-toggle-prov="${encodeURIComponent(pr)}" class="${clsProv(proveedoresSeleccionados.has(pr))}">${escaparHtml(pr)}</button>
        `).join("");

      const clsOri = (act) =>
        act
          ? "px-2 py-0.5 rounded-lg text-[10px] font-extrabold bg-slate-900 text-white cursor-pointer"
          : "px-2 py-0.5 rounded-lg text-[10px] font-bold bg-white border border-slate-300 text-slate-600 cursor-pointer";

      chips.innerHTML = `
        <div class="w-full flex flex-wrap gap-1.5">${chipsProvs}</div>
        <div class="w-full flex items-center gap-1.5 pt-1.5 border-t border-slate-200/80">
          <span class="text-[10px] font-extrabold text-slate-500">Origen:</span>
          <button type="button" data-ori-prov="todos" class="${clsOri(origenFiltroEnProv === "todos")}">Almacén + Planta</button>
          <button type="button" data-ori-prov="almacen" class="${clsOri(origenFiltroEnProv === "almacen")}">Solo Almacén</button>
          <button type="button" data-ori-prov="planta" class="${clsOri(origenFiltroEnProv === "planta")}">Solo Planta</button>
        </div>
      `;
      return;
    }

    // Evolución del negocio
    panel.classList.remove("hidden");
    titulo.textContent = "Filtrar evolución por origen:";
    const clsOri = (act) =>
      act
        ? "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "px-2.5 py-1 rounded-full text-[11px] font-bold bg-white border border-slate-300 text-slate-700 cursor-pointer";

    chips.innerHTML = `
      <button type="button" data-ori-prov="todos" class="${clsOri(origenFiltroEnProv === "todos")}">Todo el Negocio</button>
      <button type="button" data-ori-prov="almacen" class="${clsOri(origenFiltroEnProv === "almacen")}">Solo Almacén Físico</button>
      <button type="button" data-ori-prov="planta" class="${clsOri(origenFiltroEnProv === "planta")}">Solo Planta</button>
    `;
  }

  function calcularGranularidad(lineas) {
    const { desdeTs, hastaTs } = obtenerRangoActualTs();
    let minTs = desdeTs;
    if (!minTs && lineas.length) {
      minTs = Math.min(...lineas.map((l) => l.ts || Date.now()));
    }
    const dias = minTs ? diasEntre(minTs, hastaTs || Date.now()) : 30;
    if (dias <= 45) return "dia";
    if (dias <= 185) return "semana";
    return "mes";
  }

  async function pintarGraficaYRanking() {
    if (!wrapEl.isConnected) return;

    const rangoInfo = obtenerRangoActualTs();
    root.querySelector("#badgeRangoActivo").textContent = `Período: ${rangoInfo.etiqueta}`;

    const notasRango = filtrarNotasEnRango();
    const lineasTodas = extraerLineasVendidas(notasRango);

    // KPIs globales del rango seleccionado
    const totalVendido = notasRango.reduce((acc, n) => acc + Number(n.totalUsd || 0), 0);
    const totalInversion = notasRango.reduce((acc, n) => acc + Number(n.costoTotalUsd || 0), 0);
    const totalGanancia = notasRango.reduce((acc, n) => acc + Number(n.utilidadUsd || 0), 0);
    const totalUnidades = lineasTodas.reduce((acc, l) => acc + l.cantidad, 0);
    const margenPct = totalVendido > 0 ? (totalGanancia / totalVendido) * 100 : 0;

    let carteraActivaUsd = 0;
    for (const n of todasNotas) {
      if (n.anulada) continue;
      const saldo = Number(n.saldoPendienteUsd ?? (n.esCredito ? n.totalUsd : 0) ?? 0);
      if (saldo > 0.01) carteraActivaUsd += saldo;
    }

    root.querySelector("#kpiVendidoUsd").textContent = `$${totalVendido.toFixed(2)}`;
    root.querySelector("#kpiNotasCount").textContent = `${notasRango.length} nota(s) • ${totalUnidades} und`;
    root.querySelector("#kpiInversionUsd").textContent = `$${totalInversion.toFixed(2)}`;
    root.querySelector("#kpiGananciaUsd").textContent = `$${totalGanancia.toFixed(2)}`;
    root.querySelector("#kpiMargenPct").textContent = `${margenPct.toFixed(1)}%`;
    root.querySelector("#kpiCarteraSub").textContent = `Crédito activo: $${carteraActivaUsd.toFixed(2)}`;

    // Filtrar líneas según el comparador activo
    let lineasFiltradas = lineasTodas;
    if (modoComparacion === "origen" && provFiltroEnOrigen) {
      lineasFiltradas = lineasTodas.filter((l) => l.proveedor === provFiltroEnOrigen);
    } else if (modoComparacion === "proveedores") {
      lineasFiltradas = lineasTodas.filter((l) => {
        if (proveedoresSeleccionados.size > 0 && !proveedoresSeleccionados.has(l.proveedor)) return false;
        if (origenFiltroEnProv !== "todos" && l.origen !== origenFiltroEnProv) return false;
        return true;
      });
    } else if (modoComparacion === "evolucion" && origenFiltroEnProv !== "todos") {
      lineasFiltradas = lineasTodas.filter((l) => l.origen === origenFiltroEnProv);
    }

    // Construir datasets y lectura inteligente
    const insightEl = root.querySelector("#insightComparativa");
    const msgVacioEl = root.querySelector("#msgSinDatosChart");
    let labelsChart = [];
    let datasetsChart = [];

    if (!lineasFiltradas.length) {
      msgVacioEl.classList.remove("hidden");
      insightEl.textContent = "No hay movimientos en este período con el filtro seleccionado.";
    } else {
      msgVacioEl.classList.add("hidden");
      const granularidad = calcularGranularidad(lineasFiltradas);

      // Recolectar buckets ordenados cronológicamente
      const bucketsMap = new Map();
      for (const l of lineasFiltradas) {
        const b = obtenerClaveBucket(l.ts, l.fechaIso, granularidad);
        if (!bucketsMap.has(b.key)) bucketsMap.set(b.key, b.label);
      }
      const bucketKeys = Array.from(bucketsMap.keys()).sort();
      const bucketLabels = bucketKeys.map((k) => bucketsMap.get(k));

      if (modoComparacion === "origen") {
        let totAlm = 0;
        let totPla = 0;
        const serieAlm = new Map();
        const seriePla = new Map();

        for (const l of lineasFiltradas) {
          const val = valorMetrica(l);
          const b = obtenerClaveBucket(l.ts, l.fechaIso, granularidad);
          if (l.origen === "almacen") {
            totAlm += val;
            serieAlm.set(b.key, (serieAlm.get(b.key) || 0) + val);
          } else {
            totPla += val;
            seriePla.set(b.key, (seriePla.get(b.key) || 0) + val);
          }
        }

        const totalAmbos = totAlm + totPla;
        const pctAlm = totalAmbos > 0 ? Math.round((totAlm / totalAmbos) * 100) : 0;
        const pctPla = totalAmbos > 0 ? 100 - pctAlm : 0;
        const tagProv = provFiltroEnOrigen ? ` de <strong>${escaparHtml(provFiltroEnOrigen)}</strong>` : "";

        insightEl.innerHTML = totPla >= totAlm
          ? `En este período${tagProv}, <strong>Planta (${pctPla}%)</strong> superó a <strong>Almacén (${pctAlm}%)</strong>: <strong>${formatearValorMetrica(totPla)}</strong> frente a <strong>${formatearValorMetrica(totAlm)}</strong>.`
          : `En este período${tagProv}, <strong>Almacén Físico (${pctAlm}%)</strong> superó a <strong>Planta (${pctPla}%)</strong>: <strong>${formatearValorMetrica(totAlm)}</strong> frente a <strong>${formatearValorMetrica(totPla)}</strong>.`;

        if (tipoChart === "bar") {
          labelsChart = ["Almacén Físico", "Planta"];
          datasetsChart = [{
            label: metricaActiva.toUpperCase(),
            data: [Number(totAlm.toFixed(2)), Number(totPla.toFixed(2))],
            backgroundColor: ["#059669", "#0284c7"],
            borderRadius: 10
          }];
        } else {
          labelsChart = bucketLabels;
          datasetsChart = [
            {
              label: "Almacén Físico",
              data: bucketKeys.map((k) => Number((serieAlm.get(k) || 0).toFixed(2))),
              borderColor: "#059669",
              backgroundColor: "rgba(5, 150, 105, 0.14)",
              tension: 0.3,
              fill: true
            },
            {
              label: "Planta",
              data: bucketKeys.map((k) => Number((seriePla.get(k) || 0).toFixed(2))),
              borderColor: "#0284c7",
              backgroundColor: "rgba(2, 132, 199, 0.14)",
              tension: 0.3,
              fill: true
            }
          ];
        }
      } else if (modoComparacion === "proveedores") {
        const totalesPorProv = new Map();
        const seriesPorProv = new Map();

        for (const l of lineasFiltradas) {
          const val = valorMetrica(l);
          const b = obtenerClaveBucket(l.ts, l.fechaIso, granularidad);
          totalesPorProv.set(l.proveedor, (totalesPorProv.get(l.proveedor) || 0) + val);
          if (!seriesPorProv.has(l.proveedor)) seriesPorProv.set(l.proveedor, new Map());
          const m = seriesPorProv.get(l.proveedor);
          m.set(b.key, (m.get(b.key) || 0) + val);
        }

        const rankingProvs = Array.from(totalesPorProv.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8);

        if (rankingProvs.length >= 2) {
          const [p1, v1] = rankingProvs[0];
          const [p2, v2] = rankingProvs[1];
          const diffPct = v2 > 0 ? Math.round(((v1 - v2) / v2) * 100) : 100;
          insightEl.innerHTML = `Lidera <strong>${escaparHtml(p1)}</strong> con <strong>${formatearValorMetrica(v1)}</strong>, superando en un <strong>${diffPct}%</strong> a <strong>${escaparHtml(p2)}</strong> (${formatearValorMetrica(v2)}).`;
        } else if (rankingProvs.length === 1) {
          const [p1, v1] = rankingProvs[0];
          insightEl.innerHTML = `<strong>${escaparHtml(p1)}</strong> acumula <strong>${formatearValorMetrica(v1)}</strong> en el período seleccionado.`;
        }

        if (tipoChart === "bar") {
          labelsChart = rankingProvs.map(([nom]) => nom);
          datasetsChart = [{
            label: metricaActiva.toUpperCase(),
            data: rankingProvs.map(([, val]) => Number(val.toFixed(2))),
            backgroundColor: rankingProvs.map((_, i) => PALETA_PROVEEDORES[i % PALETA_PROVEEDORES.length]),
            borderRadius: 10
          }];
        } else {
          labelsChart = bucketLabels;
          datasetsChart = rankingProvs.map(([nom], idx) => {
            const color = PALETA_PROVEEDORES[idx % PALETA_PROVEEDORES.length];
            const mapaBucket = seriesPorProv.get(nom) || new Map();
            return {
              label: nom,
              data: bucketKeys.map((k) => Number((mapaBucket.get(k) || 0).toFixed(2))),
              borderColor: color,
              backgroundColor: color,
              tension: 0.3,
              fill: false
            };
          });
        }
      } else {
        // Evolución del negocio: Ventas vs Inversión vs Ganancia
        const sVentas = new Map();
        const sCosto = new Map();
        const sGanancia = new Map();
        let sumV = 0;
        let sumC = 0;
        let sumG = 0;

        for (const l of lineasFiltradas) {
          const b = obtenerClaveBucket(l.ts, l.fechaIso, granularidad);
          sVentas.set(b.key, (sVentas.get(b.key) || 0) + l.ventaUsd);
          sCosto.set(b.key, (sCosto.get(b.key) || 0) + l.costoUsd);
          sGanancia.set(b.key, (sGanancia.get(b.key) || 0) + l.gananciaUsd);
          sumV += l.ventaUsd;
          sumC += l.costoUsd;
          sumG += l.gananciaUsd;
        }

        const retornoPct = sumC > 0 ? ((sumG / sumC) * 100).toFixed(1) : "0.0";
        insightEl.innerHTML = `De cada <strong>$100</strong> invertidos en mercancía se generaron <strong>$${(100 + Number(retornoPct)).toFixed(1)}</strong> en ventas (retorno sobre costo: <strong>+${retornoPct}%</strong>).`;

        if (tipoChart === "bar") {
          labelsChart = ["Ventas ($)", "Inversión / Costo ($)", "Ganancia Neta ($)"];
          datasetsChart = [{
            label: "Totales USD",
            data: [Number(sumV.toFixed(2)), Number(sumC.toFixed(2)), Number(sumG.toFixed(2))],
            backgroundColor: ["#0f172a", "#0284c7", "#059669"],
            borderRadius: 10
          }];
        } else {
          labelsChart = bucketLabels;
          datasetsChart = [
            {
              label: "Ventas ($)",
              data: bucketKeys.map((k) => Number((sVentas.get(k) || 0).toFixed(2))),
              borderColor: "#0f172a",
              backgroundColor: "rgba(15, 23, 42, 0.08)",
              tension: 0.3,
              fill: true
            },
            {
              label: "Inversión / Costo ($)",
              data: bucketKeys.map((k) => Number((sCosto.get(k) || 0).toFixed(2))),
              borderColor: "#0284c7",
              backgroundColor: "rgba(2, 132, 199, 0.08)",
              tension: 0.3,
              fill: false
            },
            {
              label: "Ganancia ($)",
              data: bucketKeys.map((k) => Number((sGanancia.get(k) || 0).toFixed(2))),
              borderColor: "#059669",
              backgroundColor: "rgba(5, 150, 105, 0.12)",
              tension: 0.3,
              fill: true
            }
          ];
        }
      }
    }

    // Dibujar Chart.js
    try {
      const ChartLib = await cargarChartJS();
      if (!wrapEl.isConnected) return;
      const canvas = root.querySelector("#canvasAnaliticaPrincipal");
      if (chartInstance) {
        chartInstance.destroy();
        chartInstance = null;
      }

      if (lineasFiltradas.length) {
        const esUnidades = modoComparacion !== "evolucion" && metricaActiva === "unidades";
        chartInstance = new ChartLib(canvas, {
          type: tipoChart,
          data: { labels: labelsChart, datasets: datasetsChart },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: "index", intersect: false },
            plugins: {
              legend: {
                display: datasetsChart.length > 1,
                position: "bottom",
                labels: { boxWidth: 10, font: { size: 11, weight: "bold" } }
              },
              tooltip: {
                callbacks: {
                  label(ctx) {
                    const val = Number(ctx.parsed.y || 0);
                    return esUnidades
                      ? `${ctx.dataset.label}: ${Math.round(val)} und`
                      : `${ctx.dataset.label}: $${val.toFixed(2)}`;
                  }
                }
              }
            },
            scales: {
              x: {
                grid: { display: false },
                ticks: { font: { size: 10, weight: "bold" }, maxRotation: 0 }
              },
              y: {
                beginAtZero: true,
                ticks: {
                  font: { size: 10, weight: "bold" },
                  callback(val) {
                    return esUnidades ? `${val}` : `$${val}`;
                  }
                }
              }
            }
          }
        });
      }
    } catch (err) {
      console.warn("Chart.js:", err);
    }

    // Ranking Top Productos de la selección actual
    const mapaProds = new Map();
    for (const l of lineasFiltradas) {
      const key = `${l.proveedor}__${l.codigo}`;
      if (!mapaProds.has(key)) {
        mapaProds.set(key, {
          codigo: l.codigo,
          descripcion: l.descripcion,
          proveedor: l.proveedor,
          undAlm: 0,
          undPla: 0,
          cantidad: 0,
          costoUsd: 0,
          ventaUsd: 0,
          gananciaUsd: 0
        });
      }
      const p = mapaProds.get(key);
      if (l.origen === "almacen") p.undAlm += l.cantidad;
      else p.undPla += l.cantidad;
      p.cantidad += l.cantidad;
      p.costoUsd += l.costoUsd;
      p.ventaUsd += l.ventaUsd;
      p.gananciaUsd += l.gananciaUsd;
    }

    const topProds = Array.from(mapaProds.values())
      .sort((a, b) => {
        if (metricaActiva === "unidades") return b.cantidad - a.cantidad;
        if (metricaActiva === "inversion") return b.costoUsd - a.costoUsd;
        if (metricaActiva === "ganancia") return b.gananciaUsd - a.gananciaUsd;
        return b.ventaUsd - a.ventaUsd;
      })
      .slice(0, 12);

    root.querySelector("#badgeTopProductos").textContent = String(mapaProds.size);
    root.querySelector("#listaTopProductos").innerHTML = topProds.length
      ? topProds.map((p, idx) => `
        <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="w-5 h-5 rounded-full bg-slate-900 text-white text-[10px] font-extrabold inline-flex items-center justify-center shrink-0">${idx + 1}</span>
              <span class="font-mono-ve font-extrabold text-slate-950">${escaparHtml(p.codigo)}</span>
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-50 border border-sky-200 text-sky-900">${escaparHtml(p.proveedor)}</span>
              ${p.undAlm > 0 ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">Alm: ${p.undAlm}</span>` : ""}
              ${p.undPla > 0 ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-100 text-sky-800">Planta: ${p.undPla}</span>` : ""}
            </div>
            <div class="text-[11px] font-semibold text-slate-700 truncate mt-1">${escaparHtml(p.descripcion)}</div>
          </div>
          <div class="text-right font-mono-ve shrink-0">
            <div class="text-xs font-extrabold text-slate-950">${p.cantidad} und • $${p.ventaUsd.toFixed(2)}</div>
            <div class="text-[10px] font-bold text-slate-500">
              Costo: $${p.costoUsd.toFixed(2)} • <span class="text-emerald-700">Gan: +$${p.gananciaUsd.toFixed(2)}</span>
            </div>
          </div>
        </div>
      `).join("")
      : `<div class="text-xs text-slate-400 py-6 text-center">Sin productos vendidos en este filtro.</div>`;
  }

  function pintarRankingCartera() {
    if (!wrapEl.isConnected) return;
    const ahora = Date.now();
    const porCliente = new Map();

    for (const n of todasNotas) {
      if (n.anulada) continue;
      const saldo = Number(n.saldoPendienteUsd ?? (n.esCredito ? n.totalUsd : 0) ?? 0);
      const fueCredito = Boolean(n.esCredito) || Number(n.diasCredito || 0) > 0 || saldo > 0.01 || (Array.isArray(n.abonos) && n.abonos.length > 0);
      if (!fueCredito) continue;

      const docId = normalizarIdVE(n.cliente?.documento || "") || "V-00000000";
      const nombre = (n.cliente?.nombre || "").trim() || "Consumidor Final";
      const plazo = Math.max(1, Number(n.diasCredito || 15));
      const inicioTs = Number(n.creadoTs || 0);

      let finReferenciaTs = ahora;
      if (saldo <= 0.01) {
        const ultimoAbonoTs = Array.isArray(n.abonos) && n.abonos.length
          ? Math.max(...n.abonos.map((a) => Number(a.ts || 0)))
          : 0;
        finReferenciaTs = Number(n.saldadaTs || ultimoAbonoTs || n.venceTs || inicioTs);
      }

      const diasTomados = diasEntre(inicioTs, finReferenciaTs);
      const diferenciaDias = Number((diasTomados - plazo).toFixed(1));

      if (!porCliente.has(docId)) {
        porCliente.set(docId, {
          documento: docId,
          nombre,
          totalCreditoUsd: 0,
          saldoPendienteUsd: 0,
          operaciones: 0,
          vecesPasado: 0,
          sumaExcesoDias: 0,
          sumaDiasTomados: 0,
          sumaPlazos: 0
        });
      }

      const c = porCliente.get(docId);
      c.totalCreditoUsd += Number(n.totalUsd || 0);
      c.saldoPendienteUsd += saldo;
      c.operaciones += 1;
      c.sumaDiasTomados += diasTomados;
      c.sumaPlazos += plazo;
      if (diferenciaDias > 0.5) {
        c.vecesPasado += 1;
        c.sumaExcesoDias += diferenciaDias;
      }
    }

    const evaluados = Array.from(porCliente.values()).map((c) => {
      const promDias = c.operaciones ? (c.sumaDiasTomados / c.operaciones).toFixed(1) : "0.0";
      const promPlazo = c.operaciones ? (c.sumaPlazos / c.operaciones).toFixed(0) : "15";
      const promExceso = c.vecesPasado ? (c.sumaExcesoDias / c.vecesPasado).toFixed(1) : "0.0";
      const scoreAtraso = c.sumaExcesoDias + (c.saldoPendienteUsd > 0.01 && c.vecesPasado > 0 ? 15 : 0);
      return { ...c, promDias, promPlazo, promExceso, scoreAtraso };
    });

    const peores = evaluados.filter((c) => c.vecesPasado > 0).sort((a, b) => b.scoreAtraso - a.scoreAtraso);
    const mejores = evaluados.filter((c) => c.vecesPasado === 0).sort((a, b) => b.totalCreditoUsd - a.totalCreditoUsd);

    root.querySelector("#badgePeores").textContent = String(peores.length);
    root.querySelector("#badgeMejores").textContent = String(mejores.length);

    root.querySelector("#listaPeoresClientes").innerHTML = peores.length
      ? peores.map((c) => `
        <div class="p-3 rounded-xl bg-rose-50/60 border border-rose-200 flex items-center justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="text-xs font-extrabold text-slate-900 truncate">${escaparHtml(c.nombre)} <span class="font-mono-ve text-[10px] text-slate-500">(${escaparHtml(c.documento)})</span></div>
            <div class="text-[11px] text-rose-800 font-semibold mt-0.5">
              Se pasó en <strong>${c.vecesPasado}</strong> de ${c.operaciones} crédito(s) • Prom. exceso: <strong>+${c.promExceso}d</strong> (tarda ~${c.promDias}d vs plazo ${c.promPlazo}d)
            </div>
          </div>
          <div class="text-right shrink-0">
            <div class="font-mono-ve text-xs font-extrabold text-rose-700">$${c.totalCreditoUsd.toFixed(2)}</div>
            ${c.saldoPendienteUsd > 0.01 ? `<div class="font-mono-ve text-[10px] font-bold text-rose-900">Debe: $${c.saldoPendienteUsd.toFixed(2)}</div>` : `<div class="text-[10px] font-bold text-slate-500">Al día hoy</div>`}
          </div>
        </div>
      `).join("")
      : `<div class="text-xs text-slate-400 py-6 text-center">Ningún cliente se ha pasado de sus días de crédito.</div>`;

    root.querySelector("#listaMejoresClientes").innerHTML = mejores.length
      ? mejores.map((c) => `
        <div class="p-3 rounded-xl bg-emerald-50/60 border border-emerald-200 flex items-center justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="text-xs font-extrabold text-slate-900 truncate">${escaparHtml(c.nombre)} <span class="font-mono-ve text-[10px] text-slate-500">(${escaparHtml(c.documento)})</span></div>
            <div class="text-[11px] text-emerald-800 font-semibold mt-0.5">
              <strong>100% puntual</strong> en ${c.operaciones} crédito(s) • Prom. pago: <strong>${c.promDias}d</strong> (plazo ${c.promPlazo}d)
            </div>
          </div>
          <div class="text-right shrink-0">
            <div class="font-mono-ve text-xs font-extrabold text-emerald-800">$${c.totalCreditoUsd.toFixed(2)}</div>
            ${c.saldoPendienteUsd > 0.01 ? `<div class="font-mono-ve text-[10px] font-bold text-amber-800">Pendiente: $${c.saldoPendienteUsd.toFixed(2)}</div>` : `<div class="text-[10px] font-bold text-emerald-700">Pagado</div>`}
          </div>
        </div>
      `).join("")
      : `<div class="text-xs text-slate-400 py-6 text-center">Aún no hay clientes con historial puntual a crédito.</div>`;
  }

  function actualizarBotonesPresetUI() {
    root.querySelectorAll(".btn-preset").forEach((b) => {
      const act = b.dataset.preset === presetActivo;
      b.className = act
        ? "btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-preset px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer";
    });
    btnLimpiarFechas.classList.toggle("hidden", presetActivo !== "custom");
  }

  root.querySelector("#filtroPresetBtns").addEventListener("click", async (e) => {
    const btn = e.target.closest(".btn-preset");
    if (!btn) return;
    presetActivo = btn.dataset.preset;
    fechaDesdeIso = "";
    fechaHastaIso = "";
    inpDesde.value = "";
    inpHasta.value = "";
    actualizarBotonesPresetUI();

    if (presetActivo === "todo" && !archivoCompletoCargado) {
      await cargarDatos(true);
    } else {
      await pintarGraficaYRanking();
    }
  });

  async function manejarCambioFechaManual() {
    fechaDesdeIso = inpDesde.value;
    fechaHastaIso = inpHasta.value;
    if (!fechaDesdeIso && !fechaHastaIso) {
      presetActivo = "mes";
      actualizarBotonesPresetUI();
      await pintarGraficaYRanking();
      return;
    }

    presetActivo = "custom";
    actualizarBotonesPresetUI();

    const desdeTs = parseFechaLocalInicioTs(fechaDesdeIso);
    const hace90 = Date.now() - DIAS_90_MS;
    if (!archivoCompletoCargado && (!desdeTs || desdeTs < hace90)) {
      await cargarDatos(true);
    } else {
      await pintarGraficaYRanking();
    }
  }

  inpDesde.addEventListener("change", manejarCambioFechaManual);
  inpHasta.addEventListener("change", manejarCambioFechaManual);

  btnLimpiarFechas.addEventListener("click", async () => {
    fechaDesdeIso = "";
    fechaHastaIso = "";
    inpDesde.value = "";
    inpHasta.value = "";
    presetActivo = "mes";
    actualizarBotonesPresetUI();
    await pintarGraficaYRanking();
  });

  root.querySelector("#grupoModoComp").addEventListener("click", async (e) => {
    const btn = e.target.closest(".btn-comp");
    if (!btn) return;
    modoComparacion = btn.dataset.comp;
    root.querySelectorAll(".btn-comp").forEach((b) => {
      const act = b.dataset.comp === modoComparacion;
      b.className = act
        ? "btn-comp py-2 px-3 rounded-xl border-2 text-xs font-extrabold cursor-pointer transition bg-slate-950 text-white border-slate-950"
        : "btn-comp py-2 px-3 rounded-xl border text-xs font-extrabold cursor-pointer transition bg-white text-slate-700 border-slate-300 hover:border-slate-500";
    });
    renderSubFiltros();
    await pintarGraficaYRanking();
  });

  root.querySelector("#chipsSubFiltro").addEventListener("click", async (e) => {
    const btnSubProv = e.target.closest("[data-sub-prov]");
    if (btnSubProv) {
      provFiltroEnOrigen = decodeURIComponent(btnSubProv.dataset.subProv || "");
      renderSubFiltros();
      await pintarGraficaYRanking();
      return;
    }

    const btnToggleProv = e.target.closest("[data-toggle-prov]");
    if (btnToggleProv) {
      const val = decodeURIComponent(btnToggleProv.dataset.toggleProv || "");
      if (val === "__TODOS__") {
        proveedoresSeleccionados.clear();
      } else if (proveedoresSeleccionados.has(val)) {
        proveedoresSeleccionados.delete(val);
      } else {
        proveedoresSeleccionados.add(val);
      }
      renderSubFiltros();
      await pintarGraficaYRanking();
      return;
    }

    const btnOri = e.target.closest("[data-ori-prov]");
    if (btnOri) {
      origenFiltroEnProv = btnOri.dataset.oriProv || "todos";
      renderSubFiltros();
      await pintarGraficaYRanking();
    }
  });

  root.querySelector("#grupoMetrica").addEventListener("click", async (e) => {
    const btn = e.target.closest(".btn-met");
    if (!btn) return;
    metricaActiva = btn.dataset.met;
    root.querySelectorAll(".btn-met").forEach((b) => {
      const act = b.dataset.met === metricaActiva;
      b.className = act
        ? "btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-emerald-700 text-white border-emerald-700"
        : "btn-met py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300";
    });
    await pintarGraficaYRanking();
  });

  root.querySelector("#grupoTipoChart").addEventListener("click", async (e) => {
    const btn = e.target.closest(".btn-tipo");
    if (!btn) return;
    tipoChart = btn.dataset.tipo;
    root.querySelectorAll(".btn-tipo").forEach((b) => {
      const act = b.dataset.tipo === tipoChart;
      b.className = act
        ? "btn-tipo py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-slate-950 text-white border-slate-950"
        : "btn-tipo py-1.5 px-2.5 rounded-xl border text-xs font-extrabold cursor-pointer bg-white text-slate-700 border-slate-300";
    });
    await pintarGraficaYRanking();
  });

  async function cargarDatos(cargarTodo = false) {
    const hace90Dias = Date.now() - DIAS_90_MS;

    const [listaCat, listaProv] = await Promise.all([
      typeof state.obtenerCatalogo === "function"
        ? state.obtenerCatalogo()
        : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
      typeof state.obtenerProveedores === "function"
        ? state.obtenerProveedores()
        : getDocs(refs.proveedores()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
    ]);

    mapaProvPorProdId = new Map();
    for (const p of listaCat) {
      const prov = String(p.proveedor || "").trim().toUpperCase();
      if (p.id && prov) mapaProvPorProdId.set(p.id, prov);
    }
    listaProveedoresDisponibles = listaProv;

    if (cargarTodo) {
      const snapNotas = await getDocs(refs.notasEntrega());
      todasNotas = snapNotas.docs.map((d) => ({ id: d.id, ...d.data() }));
      archivoCompletoCargado = true;
    } else {
      const [snapRecientes, snapDeudas] = await Promise.all([
        getDocs(query(refs.notasEntrega(), where("creadoTs", ">=", hace90Dias))),
        getDocs(query(refs.notasEntrega(), where("saldoPendienteUsd", ">", 0)))
      ]);
      const mapaNotas = new Map();
      for (const s of [snapRecientes, snapDeudas]) {
        s.forEach((d) => mapaNotas.set(d.id, { id: d.id, ...d.data() }));
      }
      todasNotas = Array.from(mapaNotas.values());
    }

    renderSubFiltros();
    await pintarGraficaYRanking();
    pintarRankingCartera();
  }

  await cargarDatos(false);

  return () => {
    if (chartInstance) {
      try { chartInstance.destroy(); } catch {}
      chartInstance = null;
    }
  };
}
