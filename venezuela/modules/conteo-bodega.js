// venezuela/modules/conteo-bodega.js
import {
  db,
  getTenantRefs,
  doc,
  getDoc,
  getDocs,
  setDoc,
  writeBatch,
  runTransaction,
  serverTimestamp,
  obtenerFechaLocalIso
} from "../core/db.js";
import {
  solicitarAutorizacionPin,
  registrarEventoAuditoria
} from "../core/pin-audit.js";

const PASO_PAGINA = 100;
const LOTE_BATCH_MAX = 400;
const TX_FACTURA_MAX = 150;

function redondear2(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

function escaparHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizarGrupo(valor, respaldo) {
  const limpio = String(valor || "").trim().toUpperCase();
  return limpio || respaldo;
}

function normalizarUbicacion(raw) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .slice(0, 60);
}

function normalizarBusqueda(txt = "") {
  return String(txt || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

function ordenarNatural(a, b) {
  return String(a || "").localeCompare(String(b || ""), "es", {
    numeric: true,
    sensitivity: "base"
  });
}

function formatearMilesComa(valor) {
  const num = Number(valor || 0);
  if (!Number.isFinite(num)) return "0";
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
  return `${negativo ? "-" : ""}${enteraFmt}`;
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const usaDobleInventario = state.empresa?.modulos?.dobleInventario !== false;
  const esLegacyModa = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );
  const usaCategoriasDinamicas = state.empresa?.modulos?.categoriasDinamicas !== undefined
    ? Boolean(state.empresa.modulos.categoriasDinamicas)
    : esLegacyModa;
  const usaCargarFactura = state.empresa?.modulos?.cargarFactura !== undefined
    ? Boolean(state.empresa.modulos.cargarFactura)
    : esLegacyModa;

  const opcionesAgrupacionHtml = usaDobleInventario
    ? `
      <option value="ubicacion">Por Ubicación</option>
      <option value="proveedor">Por Proveedor</option>
      <option value="modelo">Por Modelo</option>
    `
    : `
      <option value="modelo" ${usaCategoriasDinamicas ? "selected" : ""}>Por Modelo</option>
      <option value="categoria" ${!usaCategoriasDinamicas ? "selected" : ""}>Por Categoría</option>
      <option value="marca">Por Marca</option>
    `;

  root.innerHTML = `
    <div id="conteoWrap" class="space-y-4 max-w-6xl mx-auto pb-20">
      <!-- Selector principal: Conteo Físico vs. Cargar Factura (solo si VE-3 está encendido) -->
      <div class="${usaCargarFactura ? "grid grid-cols-2 gap-1.5 bg-slate-200/80 p-1 rounded-2xl" : "hidden"}">
        <button type="button" data-modo-aud="conteo" class="btn-modo-aud py-2.5 px-3 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer transition flex items-center justify-center gap-1.5">
          <span>✅</span>
          <span>Conteo Físico</span>
        </button>
        <button type="button" data-modo-aud="factura" class="btn-modo-aud py-2.5 px-3 rounded-xl text-xs font-extrabold text-slate-700 hover:text-slate-950 cursor-pointer transition flex items-center justify-center gap-1.5">
          <span>📥</span>
          <span>Cargar Factura</span>
          <span id="badgeItemsFacturaTab" class="hidden px-1.5 py-0.5 rounded-full bg-emerald-600 text-white font-mono-ve text-[10px] font-extrabold">0</span>
        </button>
      </div>

      <!-- Cabecera de Conteo Físico -->
      <div id="panelHeaderConteo" class="ve-card p-3.5 bg-white space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 class="text-base font-extrabold text-slate-900">Auditoría de Stock (Conteo Físico)</h1>
            <p id="subConteo" class="text-xs text-slate-500">Cargando inventario en vivo...</p>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <button id="btnReiniciarMarcas" type="button" class="px-3 py-1.5 rounded-xl bg-amber-50 hover:bg-amber-100 border border-amber-300 text-amber-900 text-[11px] font-extrabold cursor-pointer">
              ↻ Nuevo ciclo
            </button>
            <button id="btnRecargarConteo" type="button" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-xs font-bold cursor-pointer" title="Sincronizar con servidor">
              ↻
            </button>
          </div>
        </div>

        <div class="space-y-1">
          <div class="flex flex-wrap justify-between gap-2 text-[11px] font-extrabold text-slate-700">
            <span id="txtProgresoConteo">0 de 0 revisados (0%)</span>
            <span id="txtUnidadesContadas" class="font-mono-ve text-emerald-700">0 und físicas</span>
          </div>
          <div class="w-full h-2.5 bg-slate-200 rounded-full overflow-hidden">
            <div id="barProgresoConteo" class="h-full bg-emerald-600 transition-all" style="width:0%"></div>
          </div>
        </div>
      </div>

      <!-- Cabecera de Cargar Factura -->
      <div id="panelHeaderFactura" class="hidden ve-card p-3.5 bg-white border-emerald-200 space-y-3">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700">Ingreso de Mercancía • Suma Automática</div>
            <h1 class="text-base font-extrabold text-slate-950">Cargar Factura Nueva</h1>
            <p class="text-xs text-slate-500">Coloca solo lo que llegó en la factura (todo arranca en 0). Al cargar, el sistema lo suma al stock actual y deja el desglose en Bitácora.</p>
          </div>
          <button id="btnRecargarFactura" type="button" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-xs font-bold cursor-pointer shrink-0" title="Sincronizar catálogo">
            ↻
          </button>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">N° de Factura / Referencia (opcional)</label>
            <input id="inpRefFactura" type="text" placeholder="Ej: FAC-0042 o Pedido Proveedor" class="w-full bg-slate-50 border border-slate-300 focus:bg-white focus:border-slate-950 rounded-xl px-3 py-2 text-xs font-mono-ve font-extrabold uppercase outline-none" />
          </div>
          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Nota / Observación (opcional)</label>
            <input id="inpNotaFactura" type="text" placeholder="Ej: Mercancía nueva de temporada" class="w-full bg-slate-50 border border-slate-300 focus:bg-white focus:border-slate-950 rounded-xl px-3 py-2 text-xs font-semibold outline-none" />
          </div>
        </div>
      </div>

      <!-- Filtros compartidos inteligentes (Categoría, Marca / Proveedor / Ubicación + Buscador) -->
      <div class="ve-card p-3 bg-white space-y-2.5">
        <div class="${usaDobleInventario ? "hidden" : "space-y-1.5"}">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
            Categoría
          </div>
          <div id="chipsCategoriasConteo" class="flex flex-wrap gap-1.5"></div>
        </div>

        <div class="${usaDobleInventario ? "hidden" : "space-y-1.5 pt-1.5 border-t border-slate-100"}">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
            Marca
          </div>
          <div id="chipsMarcasConteo" class="flex flex-wrap gap-1.5"></div>
        </div>

        <div class="${usaDobleInventario ? "space-y-1.5" : "hidden"}">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
            Control por Proveedor
          </div>
          <div id="chipsProveedores" class="flex flex-wrap gap-1.5"></div>
        </div>

        <div class="${usaDobleInventario ? "space-y-1.5 pt-2 border-t border-slate-100" : "hidden"}">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
            Control por Ubicación
          </div>
          <div id="chipsUbicacionesConteo" class="flex flex-wrap gap-1.5"></div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-12 gap-2 pt-1.5 border-t border-slate-100">
          <div class="${usaDobleInventario ? "sm:col-span-4" : "sm:col-span-9"} flex items-center gap-1.5">
            <input id="busqConteo" type="text" autocomplete="off" placeholder="${usaDobleInventario ? "Buscar código, descripción, marca, medida o ubicación..." : "Buscar modelo, código, marca, talla o color..."}" class="flex-1 min-w-0 bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />
            <button type="button" id="btnLimpiarBusqConteo" class="hidden px-2 py-2 rounded-xl text-[11px] font-extrabold text-rose-600 hover:bg-rose-50 cursor-pointer shrink-0">✕</button>
          </div>
          <select id="selProvConteo" class="${usaDobleInventario ? "sm:col-span-3" : "hidden"} bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold">
            <option value="">Todos los Proveedores</option>
          </select>
          <select id="selUbicConteo" class="${usaDobleInventario ? "sm:col-span-3" : "hidden"} bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold">
            <option value="">Todas las Ubicaciones</option>
          </select>
          <select id="selAgruparConteo" class="${usaDobleInventario ? "sm:col-span-2" : "sm:col-span-3"} bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold">
            ${opcionesAgrupacionHtml}
          </select>
        </div>

        <!-- Filtros de estado (solo en Conteo Físico) -->
        <div id="filtrosEstadoConteo" class="flex flex-wrap gap-1.5">
          <button type="button" data-est="pendientes" class="btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer">Pendientes</button>
          <button type="button" data-est="todos" class="btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Todos</button>
          <button type="button" data-est="contados" class="btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Contados ✓</button>
          <button type="button" data-est="con_stock" class="btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Con Stock (&gt;0)</button>
        </div>

        <!-- Filtros rápidos de Cargar Factura -->
        <div id="filtrosModoFactura" class="hidden flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap gap-1.5">
            <button type="button" data-ffac="todos" class="btn-ffac px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer">Catálogo Activo</button>
            <button type="button" data-ffac="en_factura" class="btn-ffac px-3 py-1.5 rounded-xl text-xs font-extrabold bg-emerald-50 border border-emerald-300 text-emerald-900 cursor-pointer">📦 En esta factura (<span id="cntChipEnFactura">0</span>)</button>
          </div>
          <span id="txtHintFacturaActivos" class="text-[11px] font-semibold text-slate-500"></span>
        </div>
      </div>

      <!-- Listado principal (Conteo o Factura) -->
      <div id="listaConteo" class="space-y-2.5">
        <div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">Cargando productos para auditoría...</div>
      </div>

      <!-- Barra fija inferior de confirmación de Factura Nueva -->
      <div id="barraResumenFactura" class="hidden sticky bottom-20 lg:bottom-4 z-30 ve-card p-3.5 bg-slate-950 text-white border-2 border-emerald-500 shadow-2xl flex flex-wrap items-center justify-between gap-2.5">
        <div class="min-w-0">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-400">Resumen de Factura Nueva</div>
          <div id="txtResumenBarraFactura" class="font-mono-ve text-xs sm:text-sm font-extrabold text-white">0 variantes • +0 und • Costo $0</div>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <button type="button" id="btnLimpiarFacturaDraft" class="px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold cursor-pointer">
            Limpiar
          </button>
          <button type="button" id="btnCargarFacturaInventario" class="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-slate-950 text-xs font-extrabold cursor-pointer shadow-sm">
            🔐 Cargar Factura al Inventario
          </button>
        </div>
      </div>
    </div>

    <div id="modalMoverConteo" class="hidden fixed inset-0 z-[70] bg-slate-950/50 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-3">
      <div class="bg-white w-full max-w-md max-h-[85vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-start justify-between gap-2">
          <div class="min-w-0">
            <h3 class="text-sm font-extrabold text-slate-950">Mover o quitar ubicación</h3>
            <p id="subModalMoverConteo" class="text-[11px] font-semibold text-slate-600 truncate mt-0.5"></p>
          </div>
          <button type="button" id="btnCerrarModalMoverConteo" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>

        <div class="p-4 space-y-3 overflow-y-auto flex-1">
          <div class="p-3 rounded-xl bg-slate-50 border border-slate-300 space-y-2">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-600">+ Nueva ubicación (crear y mover)</div>
            <div class="flex gap-1.5">
              <input id="inpNuevaUbicConteo" type="text" maxlength="60" placeholder="Ej: Estante 1 - Fila 2" class="flex-1 bg-white border border-slate-300 focus:border-slate-950 rounded-xl px-3 py-2 text-xs font-extrabold uppercase outline-none" />
              <button id="btnCrearYMoverConteo" type="button" class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer shrink-0">
                Crear y mover
              </button>
            </div>
          </div>

          <div class="space-y-1.5">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Ubicaciones creadas</div>
            <div id="listaDestinosConteo" class="space-y-1.5"></div>
          </div>
        </div>
      </div>
    </div>
  `;

  const wrapEl = root.querySelector("#conteoWrap");
  let productos = [];
  let proveedores = [];
  let ubicacionesGuardadas = Array.isArray(state.empresa?.ubicacionesAlmacen)
    ? state.empresa.ubicacionesAlmacen.map(normalizarUbicacion).filter(Boolean)
    : [];

  let modoPantalla = "conteo"; // "conteo" | "factura"
  let provSeleccionado = "";
  let ubicSeleccionada = "";
  let catSeleccionada = "";
  let marcaSeleccionada = "";
  let estadoFiltro = "pendientes";
  let filtroFactura = "todos"; // "todos" | "en_factura"
  let modoAgrupacion = usaDobleInventario ? "ubicacion" : (usaCategoriasDinamicas ? "modelo" : "categoria");

  let cargando = false;
  let moviendoUbic = false;
  let reiniciandoCiclo = false;
  let cargandoFactura = false;
  let renderPendiente = false;
  let moverProdIdActual = "";

  const guardandoIds = new Set();
  const borradoresStock = new Map();
  const stockBasePorId = new Map();
  const facturaCantidades = new Map();
  const gruposCerrados = new Set();
  const limitesPorGrupo = new Map();

  const chipsCatEl = root.querySelector("#chipsCategoriasConteo");
  const chipsMarcaEl = root.querySelector("#chipsMarcasConteo");
  const chipsEl = root.querySelector("#chipsProveedores");
  const chipsUbicEl = root.querySelector("#chipsUbicacionesConteo");
  const selProvEl = root.querySelector("#selProvConteo");
  const selUbicEl = root.querySelector("#selUbicConteo");
  const selAgrupEl = root.querySelector("#selAgruparConteo");
  const busqEl = root.querySelector("#busqConteo");
  const btnLimpiarBusqEl = root.querySelector("#btnLimpiarBusqConteo");
  const listaEl = root.querySelector("#listaConteo");
  const btnRecargarEl = root.querySelector("#btnRecargarConteo");
  const btnRecargarFacEl = root.querySelector("#btnRecargarFactura");
  const barraFacturaEl = root.querySelector("#barraResumenFactura");

  const modalMoverEl = root.querySelector("#modalMoverConteo");
  const inpNuevaUbicEl = root.querySelector("#inpNuevaUbicConteo");
  const listaDestinosEl = root.querySelector("#listaDestinosConteo");

  function capturarStockBaseSiFalta(prodId) {
    if (stockBasePorId.has(prodId)) return;
    const prod = productos.find((p) => p.id === prodId);
    if (prod) stockBasePorId.set(prodId, Math.max(0, Number(prod.stockAlmacen || 0)));
  }

  function obtenerUbicacionesUnicas() {
    const set = new Set();
    for (const u of ubicacionesGuardadas) { const n = normalizarUbicacion(u); if (n) set.add(n); }
    for (const p of productos) { const n = normalizarUbicacion(p.ubicacion); if (n) set.add(n); }
    return Array.from(set).sort(ordenarNatural);
  }

  function claveGrupoDeProducto(p) {
    if (!usaDobleInventario) {
      if (modoAgrupacion === "modelo") return normalizarGrupo(p.descripcion, "SIN MODELO");
      if (modoAgrupacion === "marca") return normalizarGrupo(p.marca, "GENÉRICO");
      return normalizarGrupo(p.categoria, "SIN CATEGORÍA");
    }
    if (modoAgrupacion === "modelo") return normalizarGrupo(p.descripcion, "SIN MODELO");
    if (modoAgrupacion === "proveedor") return normalizarGrupo(p.proveedor, "SIN PROVEEDOR");
    return normalizarUbicacion(p.ubicacion) || "SIN UBICACIÓN";
  }

  function obtenerProductosBasePorModo() {
    if (usaCargarFactura && modoPantalla === "factura") {
      return productos.filter((p) => p && p.activoParaFactura !== false);
    }
    return productos;
  }

  function obtenerCategoriasStats() {
    const base = obtenerProductosBasePorModo();
    const mapa = new Map();
    for (const p of base) {
      const cat = normalizarGrupo(p.categoria, "SIN CATEGORÍA");
      if (!mapa.has(cat)) mapa.set(cat, { nombre: cat, total: 0, contados: 0 });
      const st = mapa.get(cat);
      st.total += 1;
      if (p.contado) st.contados += 1;
    }
    return Array.from(mapa.values()).sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
  }

  function renderChipsCategorias() {
    if (usaDobleInventario) return;
    const base = obtenerProductosBasePorModo();
    const stats = obtenerCategoriasStats();
    const totalGlobal = base.length;
    const contadosGlobal = base.filter((p) => p.contado).length;
    const esFac = usaCargarFactura && modoPantalla === "factura";

    if (catSeleccionada && !stats.some((s) => s.nombre === catSeleccionada)) catSeleccionada = "";

    const chipTodas = `
      <button type="button" data-cat="" class="btn-chip-cat px-3 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${
        !catSeleccionada ? "bg-slate-950 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"
      }">
        Todas (${esFac ? totalGlobal : `${contadosGlobal}/${totalGlobal}`})
      </button>
    `;

    const chipsCats = stats.map((s) => {
      const act = catSeleccionada === s.nombre;
      const completo = !esFac && s.total > 0 && s.contados === s.total;
      return `
        <button type="button" data-cat="${encodeURIComponent(s.nombre)}" class="btn-chip-cat px-3 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition flex items-center gap-1.5 ${
          act
            ? "bg-violet-700 text-white"
            : (completo ? "bg-emerald-50 border border-emerald-300 text-emerald-900 hover:bg-emerald-100" : "bg-white border border-slate-300 text-slate-800 hover:bg-slate-50")
        }">
          <span>${escaparHtml(s.nombre)}</span>
          <span class="font-mono-ve opacity-85">${esFac ? s.total : `${s.contados}/${s.total}${completo ? " ✓" : ""}`}</span>
        </button>
      `;
    }).join("");

    chipsCatEl.innerHTML = chipTodas + chipsCats;
  }

  function renderChipsMarcas() {
    if (usaDobleInventario) return;
    const base = obtenerProductosBasePorModo().filter((p) =>
      !catSeleccionada || normalizarGrupo(p.categoria, "SIN CATEGORÍA") === catSeleccionada
    );
    const mapa = new Map();
    for (const p of base) {
      const m = normalizarGrupo(p.marca, "GENÉRICO");
      if (m === "GENÉRICO") continue;
      mapa.set(m, (mapa.get(m) || 0) + 1);
    }
    const lista = Array.from(mapa.entries()).sort((a, b) => a[0].localeCompare(b[0], "es"));
    if (marcaSeleccionada && !mapa.has(marcaSeleccionada)) marcaSeleccionada = "";

    const chipTodas = `
      <button type="button" data-marca="" class="btn-chip-marca px-2.5 py-1 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${
        !marcaSeleccionada ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"
      }">
        Todas
      </button>
    `;

    chipsMarcaEl.innerHTML = chipTodas + lista.map(([nom, cnt]) => {
      const act = marcaSeleccionada === nom;
      return `
        <button type="button" data-marca="${encodeURIComponent(nom)}" class="btn-chip-marca px-2.5 py-1 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${
          act ? "bg-sky-800 text-white" : "bg-white border border-slate-300 text-slate-700 hover:bg-slate-50"
        }">
          ${escaparHtml(nom)} (${cnt})
        </button>
      `;
    }).join("");
  }

  function obtenerProveedoresUnicos() {
    const base = obtenerProductosBasePorModo();
    const mapa = new Map();
    for (const pr of proveedores) {
      const nom = normalizarGrupo(pr.nombre || pr.id, "GENERAL");
      if (!mapa.has(nom)) mapa.set(nom, { nombre: nom, total: 0, contados: 0, stockTotal: 0 });
    }
    for (const p of base) {
      const nom = normalizarGrupo(p.proveedor, "SIN PROVEEDOR");
      if (!mapa.has(nom)) mapa.set(nom, { nombre: nom, total: 0, contados: 0, stockTotal: 0 });
      const stat = mapa.get(nom);
      stat.total += 1;
      if (p.contado) stat.contados += 1;
      stat.stockTotal += Math.max(0, Number(p.stockAlmacen || 0));
    }
    return Array.from(mapa.values()).filter((x) => x.total > 0).sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
  }

  function obtenerStatsUbicaciones() {
    const base = obtenerProductosBasePorModo();
    const universoProv = provSeleccionado
      ? base.filter((p) => normalizarGrupo(p.proveedor, "SIN PROVEEDOR") === provSeleccionado)
      : base;

    const mapa = new Map();
    for (const u of obtenerUbicacionesUnicas()) mapa.set(u, { nombre: u, total: 0, contados: 0 });

    let sinTotal = 0, sinContados = 0, contadosGlobal = 0;
    const totalGlobal = universoProv.length;
    for (const p of universoProv) {
      if (p.contado) contadosGlobal += 1;
      const u = normalizarUbicacion(p.ubicacion);
      if (!u) { sinTotal += 1; if (p.contado) sinContados += 1; }
      else {
        if (!mapa.has(u)) mapa.set(u, { nombre: u, total: 0, contados: 0 });
        const st = mapa.get(u);
        st.total += 1;
        if (p.contado) st.contados += 1;
      }
    }
    return { totalGlobal, contadosGlobal, sinUbic: { total: sinTotal, contados: sinContados }, lista: Array.from(mapa.values()).sort((a, b) => ordenarNatural(a.nombre, b.nombre)) };
  }

  function renderChipsYSelectProveedores() {
    if (!usaDobleInventario) return;
    const base = obtenerProductosBasePorModo();
    const stats = obtenerProveedoresUnicos();
    const totalGlobal = base.length;
    const contadosGlobal = base.filter((p) => p.contado).length;
    const esFac = usaCargarFactura && modoPantalla === "factura";
    if (provSeleccionado && !stats.some((s) => s.nombre === provSeleccionado)) provSeleccionado = "";

    selProvEl.innerHTML = `<option value="">Todos los Proveedores (${stats.length})</option>` + stats.map((s) => `<option value="${escaparHtml(s.nombre)}" ${provSeleccionado === s.nombre ? "selected" : ""}>${escaparHtml(s.nombre)} (${s.total})</option>`).join("");
    chipsEl.innerHTML =
      `<button type="button" data-prov="" class="btn-chip-prov px-3 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${!provSeleccionado ? "bg-slate-950 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"}">Todos (${esFac ? totalGlobal : `${contadosGlobal}/${totalGlobal}`})</button>` +
      stats.map((s) => `<button type="button" data-prov="${encodeURIComponent(s.nombre)}" class="btn-chip-prov px-3 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition flex items-center gap-1.5 ${provSeleccionado === s.nombre ? "bg-sky-900 text-white" : "bg-white border border-slate-300 text-slate-800 hover:bg-slate-50"}"><span>${escaparHtml(s.nombre)}</span><span class="font-mono-ve opacity-85">${esFac ? s.total : `${s.contados}/${s.total}`}</span></button>`).join("");
  }

  function renderChipsYSelectUbicaciones() {
    if (!usaDobleInventario) return;
    const { totalGlobal, contadosGlobal, sinUbic, lista } = obtenerStatsUbicaciones();
    const esFac = usaCargarFactura && modoPantalla === "factura";
    if (ubicSeleccionada && ubicSeleccionada !== "__SIN_UBIC__" && !lista.some((u) => u.nombre === ubicSeleccionada)) ubicSeleccionada = "";

    selUbicEl.innerHTML = `<option value="">Todas las Ubicaciones (${lista.length})</option><option value="__SIN_UBIC__" ${ubicSeleccionada === "__SIN_UBIC__" ? "selected" : ""}>Sin ubicación (${sinUbic.total})</option>` + lista.map((u) => `<option value="${escaparHtml(u.nombre)}" ${ubicSeleccionada === u.nombre ? "selected" : ""}>📍 ${escaparHtml(u.nombre)} (${u.total})</option>`).join("");
    chipsUbicEl.innerHTML =
      `<button type="button" data-ubic="" class="btn-chip-ubic px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${!ubicSeleccionada ? "bg-slate-950 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"}">Todas (${esFac ? totalGlobal : `${contadosGlobal}/${totalGlobal}`})</button>` +
      `<button type="button" data-ubic="${encodeURIComponent("__SIN_UBIC__")}" class="btn-chip-ubic px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${ubicSeleccionada === "__SIN_UBIC__" ? "bg-slate-950 text-white" : "bg-white border border-slate-300 text-slate-700 hover:bg-slate-50"}">Sin ubicación (${sinUbic.total})</button>` +
      lista.map((u) => `<button type="button" data-ubic="${encodeURIComponent(u.nombre)}" class="btn-chip-ubic px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition flex items-center gap-1.5 ${ubicSeleccionada === u.nombre ? "bg-emerald-700 text-white" : "bg-white border border-slate-300 text-slate-800 hover:bg-slate-50"}"><span>📍 ${escaparHtml(u.nombre)}</span><span class="font-mono-ve opacity-85">${esFac ? u.total : `${u.contados}/${u.total}`}</span></button>`).join("");
  }

  function obtenerUniversoActual() {
    const base = obtenerProductosBasePorModo();
    return base.filter((p) => {
      if (!usaDobleInventario) {
        if (catSeleccionada && normalizarGrupo(p.categoria, "SIN CATEGORÍA") !== catSeleccionada) return false;
        if (marcaSeleccionada && normalizarGrupo(p.marca, "GENÉRICO") !== marcaSeleccionada) return false;
        return true;
      }
      if (provSeleccionado && normalizarGrupo(p.proveedor, "SIN PROVEEDOR") !== provSeleccionado) return false;
      if (ubicSeleccionada) {
        const u = normalizarUbicacion(p.ubicacion);
        if (ubicSeleccionada === "__SIN_UBIC__" && u) return false;
        if (ubicSeleccionada !== "__SIN_UBIC__" && u !== ubicSeleccionada) return false;
      }
      return true;
    });
  }

  function actualizarBarraProgreso() {
    const universo = obtenerUniversoActual();
    const total = universo.length;
    const contados = universo.filter((p) => p.contado).length;
    const unidades = universo.reduce((acc, p) => acc + Math.max(0, Number(p.stockAlmacen || 0)), 0);
    const pct = total ? Math.round((contados / total) * 100) : 0;

    if (!usaDobleInventario) {
      const partes = [];
      if (catSeleccionada) partes.push(catSeleccionada);
      if (marcaSeleccionada) partes.push(marcaSeleccionada);
      root.querySelector("#subConteo").textContent = partes.length
        ? `${partes.join(" • ")} • ${total} variantes`
        : `Vista global: ${total} variantes en inventario`;
    } else {
      const partes = [];
      if (provSeleccionado) partes.push(`Proveedor: ${provSeleccionado}`);
      if (ubicSeleccionada === "__SIN_UBIC__") partes.push("Sin ubicación");
      else if (ubicSeleccionada) partes.push(`📍 ${ubicSeleccionada}`);
      root.querySelector("#subConteo").textContent = partes.length ? `${partes.join(" • ")} • ${total} productos` : `Vista global: ${total} productos en almacén`;
    }

    root.querySelector("#txtProgresoConteo").textContent = `${contados} de ${total} revisados (${pct}%)`;
    root.querySelector("#txtUnidadesContadas").textContent = `${unidades} und físicas`;
    root.querySelector("#barProgresoConteo").style.width = `${pct}%`;
  }

  function actualizarBarraResumenFactura() {
    if (!usaCargarFactura) {
      barraFacturaEl.classList.add("hidden");
      return;
    }
    let itemsCount = 0;
    let totalUnds = 0;
    let totalCosto = 0;

    for (const [pid, cantRaw] of facturaCantidades.entries()) {
      const c = Math.max(0, parseInt(cantRaw, 10) || 0);
      if (c <= 0) continue;
      const p = productos.find((x) => x.id === pid);
      if (!p) continue;
      itemsCount++;
      totalUnds += c;
      totalCosto = redondear2(totalCosto + c * Number(p.costoUsd || 0));
    }

    const badgeTab = root.querySelector("#badgeItemsFacturaTab");
    if (badgeTab) {
      badgeTab.textContent = String(totalUnds);
      badgeTab.classList.toggle("hidden", totalUnds <= 0);
    }

    const cntChip = root.querySelector("#cntChipEnFactura");
    if (cntChip) cntChip.textContent = String(itemsCount);

    const mostrarBarra = modoPantalla === "factura" && itemsCount > 0;
    barraFacturaEl.classList.toggle("hidden", !mostrarBarra);
    if (mostrarBarra) {
      root.querySelector("#txtResumenBarraFactura").textContent =
        `${itemsCount} variante(s) • +${totalUnds} und • Costo est.: $${formatearMilesComa(totalCosto)}`;
    }
  }

  function cumpleFiltroProducto(p) {
    const esFac = usaCargarFactura && modoPantalla === "factura";
    if (esFac) {
      if (p.activoParaFactura === false) return false;
      if (filtroFactura === "en_factura" && (Number(facturaCantidades.get(p.id) || 0) <= 0)) return false;
    }

    if (!usaDobleInventario) {
      if (catSeleccionada && normalizarGrupo(p.categoria, "SIN CATEGORÍA") !== catSeleccionada) return false;
      if (marcaSeleccionada && normalizarGrupo(p.marca, "GENÉRICO") !== marcaSeleccionada) return false;
    } else {
      const prov = normalizarGrupo(p.proveedor, "SIN PROVEEDOR");
      const ubic = normalizarUbicacion(p.ubicacion);
      if (provSeleccionado && prov !== provSeleccionado) return false;
      if (ubicSeleccionada) {
        if (ubicSeleccionada === "__SIN_UBIC__" && ubic) return false;
        if (ubicSeleccionada !== "__SIN_UBIC__" && ubic !== ubicSeleccionada) return false;
      }
    }

    if (!esFac) {
      if (estadoFiltro === "pendientes" && p.contado) return false;
      if (estadoFiltro === "contados" && !p.contado) return false;
      if (estadoFiltro === "con_stock" && Number(p.stockAlmacen || 0) <= 0) return false;
    }

    const q = normalizarBusqueda(busqEl.value);
    if (q) {
      const terminos = q.split(/\s+/).filter(Boolean);
      const txt = normalizarBusqueda(`${p.codigo || ""} ${p.descripcion || ""} ${p.marca || ""} ${p.categoria || ""} ${p.talla || ""} ${p.colorProducto || ""} ${p.proveedor || ""} ${p.ubicacion || ""}`);
      if (!terminos.every((term) => txt.includes(term))) return false;
    }
    return true;
  }

  function obtenerFiltrados() {
    return productos
      .filter(cumpleFiltroProducto)
      .sort((a, b) =>
        String(a.descripcion || "").localeCompare(String(b.descripcion || ""), "es") ||
        ordenarNatural(a.colorProducto, b.colorProducto) ||
        ordenarNatural(a.talla, b.talla)
      );
  }

  function cardProductoConteoHTML(p) {
    const stockAlm = Math.max(0, Number(p.stockAlmacen || 0));
    const stockPla = Math.max(0, Number(p.stockPlanta || 0));
    const prov = normalizarGrupo(p.proveedor, "SIN PROVEEDOR");
    const ubic = normalizarUbicacion(p.ubicacion);
    const cat = normalizarGrupo(p.categoria, "");
    const contado = Boolean(p.contado);
    const valorInput = borradoresStock.has(p.id) ? borradoresStock.get(p.id) : String(stockAlm);
    const editado = borradoresStock.has(p.id) && String(borradoresStock.get(p.id)) !== String(stockAlm);

    const badgesExtra = usaDobleInventario
      ? `
        <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-50 border border-sky-200 text-sky-900">${escaparHtml(prov)}</span>
        ${ubic ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-900">📍 ${escaparHtml(ubic)}</span>` : `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-400">Sin ubicación</span>`}
      `
      : `
        ${cat && cat !== "SIN CATEGORÍA" ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">${escaparHtml(cat)}</span>` : ""}
        ${p.talla ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-100 text-violet-900">${escaparHtml(p.talla)}</span>` : ""}
        ${p.colorProducto ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(p.colorProducto)}</span>` : ""}
      `;

    const metaLinea = usaDobleInventario
      ? `Marca: ${escaparHtml(p.marca || "GENÉRICO")} • Sistema: <span class="font-mono-ve text-slate-700">${stockAlm}</span> • Planta: <span class="font-mono-ve text-sky-700">${p.plantaSinStock ? "Sin stock" : stockPla}</span> • Costo: <span class="font-mono-ve">$${Number(p.costoUsd || 0).toFixed(2)}</span>`
      : `Marca: ${escaparHtml(p.marca || "GENÉRICO")} • En sistema: <span class="font-mono-ve text-slate-700">${stockAlm}</span> • Costo: <span class="font-mono-ve">$${Number(p.costoUsd || 0).toFixed(2)}</span>`;

    return `
      <div class="fila-conteo p-3 rounded-xl border transition ${
        contado ? "bg-emerald-50/50 border-emerald-200" : "bg-slate-50 border-slate-200"
      } flex flex-col sm:flex-row sm:items-center justify-between gap-2.5" data-id="${encodeURIComponent(p.id)}">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5 flex-wrap">
            <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(p.codigo || p.id)}</span>
            ${badgesExtra}
            ${contado ? `<span class="badge-estado text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">✓ CONTADO</span>` : `<span class="badge-estado text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">PENDIENTE</span>`}
          </div>
          <div class="text-xs font-semibold text-slate-800 mt-0.5">${escaparHtml(p.descripcion || "")}</div>
          <div class="text-[10px] font-bold text-slate-400 mt-0.5">${metaLinea}</div>
        </div>

        <div class="flex items-center justify-between sm:justify-end gap-1.5 shrink-0">
          <div class="flex items-center gap-1">
            <button type="button" class="btn-menos w-8 h-8 rounded-lg bg-white border border-slate-300 text-sm font-extrabold text-slate-800 cursor-pointer">−</button>
            <input type="number" inputmode="numeric" min="0" value="${escaparHtml(valorInput)}" class="inp-stock-c w-16 h-8 bg-white border ${editado ? "border-amber-400 ring-1 ring-amber-300" : "border-slate-300"} rounded-lg px-1.5 text-xs font-mono-ve font-extrabold text-center" />
            <button type="button" class="btn-mas w-8 h-8 rounded-lg bg-slate-950 text-white text-sm font-extrabold cursor-pointer">+</button>
          </div>
          <button type="button" class="btn-cero-ok px-2.5 h-8 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 text-[11px] font-extrabold cursor-pointer" title="Confirmar que hay 0 en stock">0 ✓</button>
          <button type="button" class="btn-guardar-c px-3 h-8 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">Guardar</button>
          ${usaDobleInventario ? `<button type="button" class="btn-mover-ubic-c w-8 h-8 rounded-lg bg-white hover:bg-slate-950 hover:text-white border border-slate-300 text-slate-800 flex items-center justify-center text-sm font-extrabold cursor-pointer transition shrink-0" title="Mover ubicación">➜</button>` : ""}
        </div>
      </div>
    `;
  }

  function cardProductoFacturaHTML(p) {
    const cat = normalizarGrupo(p.categoria, "");
    const cantFac = Math.max(0, parseInt(facturaCantidades.get(p.id) || 0, 10) || 0);
    const activo = cantFac > 0;

    return `
      <div class="fila-factura p-3 rounded-xl border transition ${
        activo ? "bg-emerald-50/75 border-emerald-400 ring-1 ring-emerald-200" : "bg-slate-50 border-slate-200"
      } flex flex-col sm:flex-row sm:items-center justify-between gap-2.5" data-id="${encodeURIComponent(p.id)}">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5 flex-wrap">
            <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(p.codigo || p.id)}</span>
            ${cat && cat !== "SIN CATEGORÍA" ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">${escaparHtml(cat)}</span>` : ""}
            ${p.talla ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-100 text-violet-900">${escaparHtml(p.talla)}</span>` : ""}
            ${p.colorProducto ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(p.colorProducto)}</span>` : ""}
            <span class="badge-fac-qty ${activo ? "" : "hidden"} text-[10px] font-mono-ve font-extrabold px-2 py-0.5 rounded-full bg-emerald-600 text-white">+${cantFac} und</span>
          </div>
          <div class="text-xs font-semibold text-slate-800 mt-0.5">${escaparHtml(p.descripcion || "")}</div>
          <div class="text-[10px] font-bold text-slate-400 mt-0.5">
            Marca: ${escaparHtml(p.marca || "GENÉRICO")} • Costo: <span class="font-mono-ve text-slate-600">$${Number(p.costoUsd || 0).toFixed(2)}</span>
          </div>
        </div>

        <div class="flex items-center justify-end gap-1.5 shrink-0">
          <span class="text-[10px] font-extrabold uppercase text-slate-500 mr-1">Llegaron:</span>
          <button type="button" class="btn-fac-menos w-8 h-8 rounded-lg bg-white border border-slate-300 text-sm font-extrabold text-slate-800 cursor-pointer">−</button>
          <input type="number" inputmode="numeric" min="0" value="${activo ? cantFac : ""}" placeholder="0" class="inp-fac-cant w-16 h-8 bg-white border ${activo ? "border-emerald-500 text-emerald-900" : "border-slate-300 text-slate-900"} rounded-lg px-1.5 text-xs font-mono-ve font-extrabold text-center outline-none focus:border-slate-950" />
          <button type="button" class="btn-fac-mas w-8 h-8 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-extrabold cursor-pointer">+</button>
        </div>
      </div>
    `;
  }

  function renderEstadoVacio() {
    const esFac = usaCargarFactura && modoPantalla === "factura";
    listaEl.innerHTML = `
      <div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">
        ${esFac
          ? (filtroFactura === "en_factura" ? "Aún no has ingresado cantidades en esta factura." : "No hay productos activos para factura con este filtro.")
          : (estadoFiltro === "pendientes" ? "¡Excelente! No quedan productos pendientes en esta vista." : "No hay productos que coincidan con este filtro.")}
      </div>
    `;
  }

  function actualizarUIModoPantalla() {
    const esFac = usaCargarFactura && modoPantalla === "factura";
    if (!usaCargarFactura) modoPantalla = "conteo";
    root.querySelectorAll(".btn-modo-aud").forEach((b) => {
      const act = b.dataset.modoAud === modoPantalla;
      b.className = act
        ? `btn-modo-aud py-2.5 px-3 rounded-xl text-xs font-extrabold ${esFac ? "bg-emerald-700" : "bg-slate-950"} text-white cursor-pointer transition flex items-center justify-center gap-1.5 shadow-xs`
        : "btn-modo-aud py-2.5 px-3 rounded-xl text-xs font-extrabold text-slate-700 hover:text-slate-950 cursor-pointer transition flex items-center justify-center gap-1.5";
    });
    root.querySelector("#panelHeaderConteo").classList.toggle("hidden", esFac);
    root.querySelector("#panelHeaderFactura").classList.toggle("hidden", !esFac);
    root.querySelector("#filtrosEstadoConteo").classList.toggle("hidden", esFac);
    root.querySelector("#filtrosModoFactura").classList.toggle("hidden", !esFac);
    actualizarBarraResumenFactura();
  }

  function render() {
    if (!wrapEl.isConnected || !root.isConnected) return;
    renderPendiente = false;

    const qVal = busqEl.value.trim();
    btnLimpiarBusqEl.classList.toggle("hidden", !qVal);

    actualizarUIModoPantalla();
    renderChipsCategorias();
    renderChipsMarcas();
    renderChipsYSelectProveedores();
    renderChipsYSelectUbicaciones();

    const esFac = usaCargarFactura && modoPantalla === "factura";
    if (!esFac) {
      actualizarBarraProgreso();
    } else {
      const activosFac = obtenerProductosBasePorModo().length;
      const pausados = Math.max(0, productos.length - activosFac);
      root.querySelector("#txtHintFacturaActivos").textContent = pausados > 0
        ? `${activosFac} variantes activas (${pausados} pausadas ocultas)`
        : `${activosFac} variantes disponibles`;
      actualizarBarraResumenFactura();
    }

    const filtrados = obtenerFiltrados();
    if (!filtrados.length) {
      renderEstadoVacio();
      return;
    }

    const grupos = new Map();
    for (const p of filtrados) {
      const clave = claveGrupoDeProducto(p);
      if (!grupos.has(clave)) grupos.set(clave, []);
      grupos.get(clave).push(p);
    }

    const clavesOrdenadas = Array.from(grupos.keys()).sort((a, b) => {
      if (a === "SIN UBICACIÓN") return 1;
      if (b === "SIN UBICACIÓN") return -1;
      return ordenarNatural(a, b);
    });

    const iconoGrupo = (clave) => {
      if (!usaDobleInventario || modoAgrupacion === "modelo") {
        if (modoAgrupacion === "modelo") return "📦 ";
        if (modoAgrupacion === "marca") return "✦ ";
        return "🏷️ ";
      }
      if (modoAgrupacion === "proveedor") return "🏭 ";
      return clave === "SIN UBICACIÓN" ? "⬜ " : "📍 ";
    };

    listaEl.innerHTML = clavesOrdenadas.map((clave) => {
      const items = grupos.get(clave);
      const limite = limitesPorGrupo.get(clave) || PASO_PAGINA;
      const visibles = items.slice(0, limite);
      const restantes = Math.max(0, items.length - visibles.length);
      const abierto = !gruposCerrados.has(clave);

      let badgeGrupoTxt = "";
      if (esFac) {
        const sumaGrupo = items.reduce((acc, x) => acc + Math.max(0, parseInt(facturaCantidades.get(x.id) || 0, 10) || 0), 0);
        badgeGrupoTxt = sumaGrupo > 0
          ? `<span class="badge-conteo-grupo px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-900 font-mono-ve text-[10px] font-extrabold">+${sumaGrupo} und en factura</span>`
          : `<span class="badge-conteo-grupo px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-600 font-mono-ve text-[10px]">${items.length} variante(s)</span>`;
      } else {
        const contadosGrupo = items.filter((x) => x.contado).length;
        badgeGrupoTxt = `<span class="badge-conteo-grupo px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-700 font-mono-ve text-[10px]">${contadosGrupo}/${items.length} contados</span>`;
      }

      return `
        <details class="ve-card p-3 bg-white" data-grupo="${encodeURIComponent(clave)}" ${abierto ? "open" : ""}>
          <summary class="cursor-pointer flex items-center justify-between gap-2 text-xs font-extrabold text-slate-900">
            <span>${iconoGrupo(clave)}${escaparHtml(clave)}</span>
            ${badgeGrupoTxt}
          </summary>
          <div class="grupo-items mt-3 space-y-2">
            ${visibles.map((it) => (esFac ? cardProductoFacturaHTML(it) : cardProductoConteoHTML(it))).join("")}
          </div>
          ${restantes > 0 ? `
            <div class="wrap-ver-mas pt-2.5 text-center">
              <button type="button" class="btn-ver-mas px-3.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11px] font-extrabold cursor-pointer" data-grupo="${encodeURIComponent(clave)}">
                Mostrar ${Math.min(PASO_PAGINA, restantes)} más (${restantes} restantes)
              </button>
            </div>
          ` : ""}
        </details>
      `;
    }).join("");
  }

  function actualizarFilaFacturaEnSitio(rowEl, prodId, nuevaCant) {
    const val = Math.max(0, parseInt(nuevaCant, 10) || 0);
    if (val > 0) facturaCantidades.set(prodId, val);
    else facturaCantidades.delete(prodId);

    const activo = val > 0;
    const inp = rowEl.querySelector(".inp-fac-cant");
    if (inp && document.activeElement !== inp) {
      inp.value = activo ? String(val) : "";
    }
    if (inp) {
      inp.className = `inp-fac-cant w-16 h-8 bg-white border ${activo ? "border-emerald-500 text-emerald-900" : "border-slate-300 text-slate-900"} rounded-lg px-1.5 text-xs font-mono-ve font-extrabold text-center outline-none focus:border-slate-950`;
    }
    const badge = rowEl.querySelector(".badge-fac-qty");
    if (badge) {
      badge.textContent = `+${val} und`;
      badge.classList.toggle("hidden", !activo);
    }
    rowEl.className = `fila-factura p-3 rounded-xl border transition ${
      activo ? "bg-emerald-50/75 border-emerald-400 ring-1 ring-emerald-200" : "bg-slate-50 border-slate-200"
    } flex flex-col sm:flex-row sm:items-center justify-between gap-2.5`;

    const detailsEl = rowEl.closest("details");
    if (detailsEl) {
      const clave = decodeURIComponent(detailsEl.dataset.grupo || "");
      const itemsGrupo = obtenerFiltrados().filter((p) => claveGrupoDeProducto(p) === clave);
      const sumaGrupo = itemsGrupo.reduce((acc, x) => acc + Math.max(0, parseInt(facturaCantidades.get(x.id) || 0, 10) || 0), 0);
      const badgeGrp = detailsEl.querySelector(".badge-conteo-grupo");
      if (badgeGrp) {
        if (sumaGrupo > 0) {
          badgeGrp.className = "badge-conteo-grupo px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-900 font-mono-ve text-[10px] font-extrabold";
          badgeGrp.textContent = `+${sumaGrupo} und en factura`;
        } else {
          badgeGrp.className = "badge-conteo-grupo px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-600 font-mono-ve text-[10px]";
          badgeGrp.textContent = `${itemsGrupo.length} variante(s)`;
        }
      }
    }

    actualizarBarraResumenFactura();
  }

  /* ===== CARGA ATÓMICA DE FACTURA NUEVA AL INVENTARIO ===== */
  async function ejecutarCargaFactura() {
    if (!usaCargarFactura || cargandoFactura) return;
    const entradas = [];
    for (const [pid, cantRaw] of facturaCantidades.entries()) {
      const cant = Math.max(0, parseInt(cantRaw, 10) || 0);
      if (cant <= 0) continue;
      const prod = productos.find((p) => p.id === pid);
      if (prod) entradas.push({ prod, cant });
    }
    if (!entradas.length) return alert("Ingresa al menos 1 producto con cantidad mayor a 0.");

    const totalUnds = entradas.reduce((s, e) => s + e.cant, 0);
    const totalCosto = redondear2(entradas.reduce((s, e) => s + e.cant * Number(e.prod.costoUsd || 0), 0));
    const refFactura = root.querySelector("#inpRefFactura").value.trim().toUpperCase();
    const notaFactura = root.querySelector("#inpNotaFactura").value.trim();

    if (!confirm(
      `¿Cargar esta factura al inventario?\n\n` +
      `• Variantes: ${entradas.length}\n` +
      `• Unidades a sumar: +${totalUnds} und\n` +
      `• Costo estimado: $${formatearMilesComa(totalCosto)}\n` +
      `${refFactura ? `• Referencia: ${refFactura}\n` : ""}\n` +
      `Las cantidades se sumarán automáticamente al stock actual.`
    )) return;

    const auth = await solicitarAutorizacionPin(state, {
      modulo: "conteo-bodega",
      accion: `Cargar Factura Nueva (${refFactura ? `${refFactura} • ` : ""}+${totalUnds} und)`,
      detalle: `${entradas.length} variante(s) • Costo est. $${formatearMilesComa(totalCosto)}`,
      permitirLote: false
    });
    if (!auth.autorizado) return;

    cargandoFactura = true;
    const btn = root.querySelector("#btnCargarFacturaInventario");
    btn.disabled = true;
    btn.textContent = "Cargando factura...";

    try {
      const now = Date.now();
      const fechaIso = obtenerFechaLocalIso(now);
      const usuario = auth.firmante?.nombre || state.sesion?.usuario || "Administrador";
      const patchLocal = [];
      const cambiosAud = [];
      let cantNuevos = 0;
      let cantExistentes = 0;

      for (let i = 0; i < entradas.length; i += TX_FACTURA_MAX) {
        const slice = entradas.slice(i, i + TX_FACTURA_MAX);
        await runTransaction(db, async (tx) => {
          const lecturas = [];
          for (const item of slice) {
            const pRef = doc(refs.catalogo(), item.prod.id);
            const snap = await tx.get(pRef);
            if (!snap.exists()) continue;
            lecturas.push({ pRef, data: snap.data() || {}, item });
          }

          for (const { pRef, data, item } of lecturas) {
            const stockAntes = Math.max(0, Number(data.stockAlmacen || 0));
            const stockDespues = stockAntes + item.cant;
            const prevCiclo = Math.max(0, Number(data.stockInicialCiclo || 0));
            const baseCiclo = Math.max(prevCiclo, stockDespues);
            const esNuevo = stockAntes <= 0;

            tx.set(
              pRef,
              {
                stockAlmacen: stockDespues,
                stockInicialCiclo: baseCiclo,
                activoParaFactura: true,
                ultimaFacturaTs: now,
                ultimaFacturaRef: refFactura || "",
                ultimaFacturaPor: usuario,
                actualizadoEn: serverTimestamp()
              },
              { merge: true }
            );

            patchLocal.push({ id: item.prod.id, stockAlmacen: stockDespues });
            const cod = data.codigo || item.prod.codigo || item.prod.id;
            const desc = data.descripcion || item.prod.descripcion || "";
            const varTxt = [data.talla || item.prod.talla || "", data.colorProducto || item.prod.colorProducto || ""].filter(Boolean).join(" • ");
            const etiquetaProd = `${cod} — ${desc}${varTxt ? ` (${varTxt})` : ""}`;

            if (esNuevo) {
              cantNuevos++;
              cambiosAud.push({
                campo: `✨ NUEVO • ${etiquetaProd}`,
                antes: "0 und (Producto nuevo)",
                despues: `+${item.cant} und → ${stockDespues} und`
              });
            } else {
              cantExistentes++;
              cambiosAud.push({
                campo: `📦 EXISTENTE • ${etiquetaProd}`,
                antes: `Había ${stockAntes} und`,
                despues: `+${item.cant} nuevos → ${stockDespues} und`
              });
            }
          }
        });
      }

      const resumenPartes = [
        refFactura ? `Factura: ${refFactura}` : "Carga manual de factura",
        `+${totalUnds} und en ${entradas.length} variante(s)`,
        `Costo: $${formatearMilesComa(totalCosto)}`,
        cantNuevos ? `${cantNuevos} nuevo(s)` : "",
        cantExistentes ? `${cantExistentes} existente(s)` : "",
        notaFactura ? `Nota: ${notaFactura}` : ""
      ].filter(Boolean);

      await registrarEventoAuditoria(state, {
        modulo: "conteo-bodega",
        categoria: "inventario",
        accion: `📥 Factura Nueva Cargada${refFactura ? ` (${refFactura})` : ""} • +${totalUnds} und`,
        resumen: resumenPartes.join(" • "),
        entidadId: `FAC-${now}`,
        entidadCodigo: refFactura || `FAC-${fechaIso}`,
        entidadNombre: `${entradas.length} variante(s) • +${totalUnds} und`,
        cambios: cambiosAud,
        firmante: auth.firmante
      });

      if (patchLocal.length) {
        const patchMap = new Map(patchLocal.map((x) => [x.id, x.stockAlmacen]));
        for (const p of productos) {
          if (patchMap.has(p.id)) p.stockAlmacen = patchMap.get(p.id);
        }
        state.parchearStockCatalogo?.(patchLocal);
      }

      facturaCantidades.clear();
      root.querySelector("#inpRefFactura").value = "";
      root.querySelector("#inpNotaFactura").value = "";
      filtroFactura = "todos";
      actualizarBotonesFiltroFacturaUI();
      render();
      alert(`✓ Factura cargada al inventario (+${totalUnds} und en ${entradas.length} variante(s)) y firmada por ${usuario}.`);
    } catch (err) {
      alert("Error al cargar factura: " + err.message);
    } finally {
      cargandoFactura = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "🔐 Cargar Factura al Inventario";
      }
    }
  }

  function actualizarBotonesFiltroFacturaUI() {
    root.querySelectorAll(".btn-ffac").forEach((b) => {
      const act = b.dataset.ffac === filtroFactura;
      b.className = act
        ? "btn-ffac px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-ffac px-3 py-1.5 rounded-xl text-xs font-extrabold bg-emerald-50 border border-emerald-300 text-emerald-900 cursor-pointer";
    });
  }

  root.querySelectorAll(".btn-modo-aud").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!usaCargarFactura) return;
      modoPantalla = btn.dataset.modoAud === "factura" ? "factura" : "conteo";
      limitesPorGrupo.clear();
      render();
    });
  });

  root.querySelector("#filtrosModoFactura").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-ffac");
    if (!btn) return;
    filtroFactura = btn.dataset.ffac || "todos";
    actualizarBotonesFiltroFacturaUI();
    render();
  });

  root.querySelector("#btnLimpiarFacturaDraft").addEventListener("click", () => {
    if (!facturaCantidades.size) return;
    if (!confirm("¿Limpiar todas las cantidades ingresadas en esta factura?")) return;
    facturaCantidades.clear();
    filtroFactura = "todos";
    actualizarBotonesFiltroFacturaUI();
    render();
  });

  root.querySelector("#btnCargarFacturaInventario").addEventListener("click", ejecutarCargaFactura);

  function actualizarTrasGuardarItem(prod, rowEl) {
    if (!root.isConnected) return;
    renderChipsCategorias();
    renderChipsMarcas();
    renderChipsYSelectProveedores();
    renderChipsYSelectUbicaciones();
    actualizarBarraProgreso();

    const detailsEl = rowEl.closest("details");
    const clave = detailsEl ? decodeURIComponent(detailsEl.dataset.grupo || "") : "";

    if (!cumpleFiltroProducto(prod)) rowEl.remove();
    else rowEl.outerHTML = cardProductoConteoHTML(prod);

    if (detailsEl && clave) {
      const itemsGrupo = obtenerFiltrados().filter((p) => claveGrupoDeProducto(p) === clave);
      if (!itemsGrupo.length) detailsEl.remove();
      else {
        const contadosGrupo = itemsGrupo.filter((x) => x.contado).length;
        const badge = detailsEl.querySelector(".badge-conteo-grupo");
        if (badge) badge.textContent = `${contadosGrupo}/${itemsGrupo.length} contados`;
      }
    }
    if (!listaEl.querySelector("details")) renderEstadoVacio();
  }

  function cerrarModalMover() { modalMoverEl.classList.add("hidden"); moverProdIdActual = ""; }
  function abrirModalMoverConteo(prodId) {
    if (!usaDobleInventario) return;
    const prod = productos.find((p) => p.id === prodId);
    if (!prod) return;
    moverProdIdActual = prod.id;
    const ubicActual = normalizarUbicacion(prod.ubicacion);
    root.querySelector("#subModalMoverConteo").textContent = `${prod.codigo || prod.id} — ${prod.descripcion || ""}${ubicActual ? ` (Actual: ${ubicActual})` : ""}`;
    inpNuevaUbicEl.value = "";
    const { lista } = obtenerStatsUbicaciones();
    listaDestinosEl.innerHTML = !lista.length
      ? `<div class="text-xs text-slate-400 font-bold text-center py-4">Aún no hay ubicaciones creadas.</div>`
      : lista.map((u) => {
          const esActual = Boolean(ubicActual && ubicActual === u.nombre);
          return `<button type="button" data-destino="${encodeURIComponent(u.nombre)}" class="btn-dest-conteo w-full p-2.5 rounded-xl border text-left flex items-center justify-between gap-2 cursor-pointer transition ${esActual ? "bg-emerald-50 border-emerald-300 text-emerald-950" : "bg-white border-slate-200 hover:border-slate-950 hover:bg-slate-50 text-slate-900"}"><span class="text-xs font-extrabold truncate">📍 ${escaparHtml(u.nombre)}</span><span class="text-[10px] font-bold shrink-0 ${esActual ? "text-emerald-700" : "text-slate-500"}">${esActual ? "Ubicación actual" : `${u.total} ítems ➜`}</span></button>`;
        }).join("");
    if (ubicActual) listaDestinosEl.innerHTML += `<button type="button" data-destino="" class="btn-dest-conteo w-full p-2.5 rounded-xl border border-rose-200 bg-rose-50/70 hover:bg-rose-100 text-rose-800 text-xs font-extrabold text-center cursor-pointer mt-2">Sacar de ${escaparHtml(ubicActual)} (Sin ubicación)</button>`;
    modalMoverEl.classList.remove("hidden");
  }

  async function guardarUbicacionProducto(prodId, destinoRaw) {
    if (moviendoUbic) return false;
    const prod = productos.find((p) => p.id === prodId);
    if (!prod) return false;
    const destino = normalizarUbicacion(destinoRaw);
    moviendoUbic = true;
    try {
      if (destino) {
        const actuales = obtenerUbicacionesUnicas();
        if (!actuales.includes(destino)) {
          const nuevaLista = [...actuales, destino].sort(ordenarNatural);
          await setDoc(refs.empresaRef, { ubicacionesAlmacen: nuevaLista, actualizadoEn: serverTimestamp() }, { merge: true });
          ubicacionesGuardadas = nuevaLista;
          if (state.empresa) state.empresa.ubicacionesAlmacen = nuevaLista;
        }
      }
      await setDoc(doc(refs.catalogo(), prod.id), { ubicacion: destino, actualizadoEn: serverTimestamp() }, { merge: true });
      prod.ubicacion = destino;
      cerrarModalMover(); render(); return true;
    } catch (err) { alert("No se pudo cambiar la ubicación: " + err.message); return false; }
    finally { moviendoUbic = false; }
  }

  root.querySelector("#btnCerrarModalMoverConteo").addEventListener("click", cerrarModalMover);
  modalMoverEl.addEventListener("click", (e) => { if (e.target === modalMoverEl) cerrarModalMover(); });
  listaDestinosEl.addEventListener("click", async (e) => { const btn = e.target.closest(".btn-dest-conteo"); if (btn && moverProdIdActual) await guardarUbicacionProducto(moverProdIdActual, decodeURIComponent(btn.dataset.destino || "")); });
  root.querySelector("#btnCrearYMoverConteo").addEventListener("click", async () => { if (!moverProdIdActual) return; const nombre = normalizarUbicacion(inpNuevaUbicEl.value); if (!nombre || nombre.length < 2) return alert("Escribe el nombre de la nueva ubicación."); await guardarUbicacionProducto(moverProdIdActual, nombre); });
  inpNuevaUbicEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); root.querySelector("#btnCrearYMoverConteo").click(); } });

  function establecerBloqueoFila(rowEl, bloqueada) {
    if (!rowEl) return;
    rowEl.querySelectorAll("button, input").forEach((el) => { el.disabled = bloqueada; });
  }

  async function guardarConteoItem(prodId, nuevaCantidad, rowEl, btnEl = null, { stockEsperadoOverride = null, firmanteOverride = null } = {}) {
    if (guardandoIds.has(prodId)) return;
    const prod = productos.find((x) => x.id === prodId);
    if (!prod) return;

    const cant = Math.max(0, Math.round(Number(nuevaCantidad) || 0));
    const stockEsperado = stockEsperadoOverride !== null ? stockEsperadoOverride : (stockBasePorId.has(prodId) ? stockBasePorId.get(prodId) : Math.max(0, Number(prod.stockAlmacen || 0)));

    let firmanteAuth = firmanteOverride;
    if (!firmanteAuth && cant !== stockEsperado) {
      const varTxt = [prod.talla || "", prod.colorProducto || ""].filter(Boolean).join(" • ");
      const auth = await solicitarAutorizacionPin(state, {
        modulo: "conteo-bodega",
        accion: `Ajustar stock en conteo: ${prod.codigo || prod.id}`,
        detalle: `${prod.descripcion || ""}${varTxt ? ` (${varTxt})` : ""} • Había ${stockEsperado} → ${cant} und`,
        permitirLote: true
      });
      if (!auth.autorizado) return;
      firmanteAuth = auth.firmante;
    }

    const textoOriginal = btnEl ? btnEl.textContent : "";
    guardandoIds.add(prodId);
    establecerBloqueoFila(rowEl, true);
    if (btnEl) btnEl.textContent = "...";

    let reintentoConflicto = null;
    try {
      const now = Date.now(), fechaIso = obtenerFechaLocalIso(now), usuario = firmanteAuth?.nombre || state.sesion?.usuario || "Administrador";
      const prodRef = doc(refs.catalogo(), prod.id);

      const resultado = await runTransaction(db, async (tx) => {
        const snap = await tx.get(prodRef);
        if (!snap.exists()) throw new Error("Este producto ya no existe en el catálogo.");
        const dataNube = snap.data() || {}, stockNube = Math.max(0, Number(dataNube.stockAlmacen || 0));
        if (stockEsperadoOverride === null && stockNube !== stockEsperado) return { conflicto: true, stockNube, stockEsperado };

        const baseCiclo = cant > stockNube ? cant : Math.max(Math.max(0, Number(dataNube.stockInicialCiclo || 0)), cant);
        const diferencia = cant - stockNube;

        tx.set(prodRef, { stockAlmacen: cant, stockInicialCiclo: baseCiclo, contado: true, ultimoConteoTs: now, ultimoConteoFechaIso: fechaIso, ultimoConteoPor: usuario, actualizadoEn: serverTimestamp() }, { merge: true });

        if (diferencia !== 0) {
          const audId = `AUD-${now}-${String(prod.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24)}`;
          tx.set(doc(refs.conteos(), audId), {
            id: audId, prodId: prod.id, codigo: dataNube.codigo || prod.codigo || prod.id, descripcion: dataNube.descripcion || prod.descripcion || "",
            talla: dataNube.talla || prod.talla || "", colorProducto: dataNube.colorProducto || prod.colorProducto || "",
            stockAnterior: stockNube, stockContado: cant, diferencia, fechaIso, ts: now, usuario, firmanteId: firmanteAuth?.id || "sesion", creadoEn: serverTimestamp()
          });
        }
        return { conflicto: false, stockNube, baseCiclo, diferencia, dataNube };
      });

      if (resultado.conflicto) {
        const sugerido = Math.max(0, cant + (resultado.stockNube - resultado.stockEsperado));
        const forzar = confirm(`⚠️ El stock de "${prod.codigo || prod.id}" cambió en vivo:\n• Antes: ${resultado.stockEsperado}\n• Ahora en sistema: ${resultado.stockNube}\n• Contaste: ${cant}\n\nACEPTAR para guardar ${cant} o CANCELAR para revisar con ${sugerido}.`);
        prod.stockAlmacen = resultado.stockNube; stockBasePorId.set(prodId, resultado.stockNube);
        if (forzar) reintentoConflicto = { cant, stockNube: resultado.stockNube, firmanteAuth };
        else { borradoresStock.set(prodId, String(sugerido)); if (root.isConnected) { establecerBloqueoFila(rowEl, false); if (btnEl) btnEl.textContent = textoOriginal; const inp = rowEl.querySelector(".inp-stock-c"); if (inp) inp.value = String(sugerido); } }
        return;
      }

      if (resultado.diferencia !== 0) {
        const codProd = resultado.dataNube?.codigo || prod.codigo || prod.id;
        const descProd = resultado.dataNube?.descripcion || prod.descripcion || "";
        const varProd = [resultado.dataNube?.talla || prod.talla || "", resultado.dataNube?.colorProducto || prod.colorProducto || ""].filter(Boolean).join(" • ");
        const diffSigno = resultado.diferencia > 0 ? `+${resultado.diferencia}` : `${resultado.diferencia}`;

        await registrarEventoAuditoria(state, {
          modulo: "conteo-bodega",
          categoria: "inventario",
          accion: `✅ Conteo Físico: ${codProd} (${diffSigno} und)`,
          resumen: `${descProd}${varProd ? ` (${varProd})` : ""} • Había ${resultado.stockNube} und y ${usuario} lo dejó en ${cant} und.`,
          entidadId: prod.id,
          entidadCodigo: codProd,
          entidadNombre: descProd,
          cambios: [
            {
              campo: `Conteo • ${codProd}`,
              antes: `Había ${resultado.stockNube} und`,
              despues: `Quedó en ${cant} und (${diffSigno})`
            }
          ],
          firmante: firmanteAuth
        });
      }

      prod.stockAlmacen = cant; prod.stockInicialCiclo = resultado.baseCiclo; prod.contado = true;
      borradoresStock.delete(prod.id); stockBasePorId.delete(prod.id);
      state.parchearStockCatalogo?.([{ id: prod.id, stockAlmacen: cant }]);
      actualizarTrasGuardarItem(prod, rowEl);
    } catch (err) {
      alert("Error guardando conteo: " + err.message);
      if (root.isConnected) { establecerBloqueoFila(rowEl, false); if (btnEl) btnEl.textContent = textoOriginal; }
    } finally { guardandoIds.delete(prodId); }

    if (reintentoConflicto) {
      await guardarConteoItem(prodId, reintentoConflicto.cant, rowEl, btnEl, { stockEsperadoOverride: reintentoConflicto.stockNube, firmanteOverride: reintentoConflicto.firmanteAuth });
    }
  }

  listaEl.addEventListener("toggle", (e) => {
    const details = e.target;
    if (details?.tagName !== "DETAILS") return;
    const clave = decodeURIComponent(details.dataset.grupo || "");
    if (!clave) return;
    if (details.open) gruposCerrados.delete(clave); else gruposCerrados.add(clave);
  }, true);

  listaEl.addEventListener("focusin", (e) => {
    if (!e.target.classList.contains("inp-stock-c")) return;
    const row = e.target.closest(".fila-conteo");
    if (row) capturarStockBaseSiFalta(decodeURIComponent(row.dataset.id || ""));
  });

  listaEl.addEventListener("focusout", (e) => {
    if (!e.target.classList.contains("inp-stock-c") && !e.target.classList.contains("inp-fac-cant")) return;
    if (renderPendiente) {
      setTimeout(() => {
        if (!root.isConnected) return;
        const activo = document.activeElement;
        if (!activo || !listaEl.contains(activo)) { if (renderPendiente) render(); }
      }, 120);
    }
  });

  listaEl.addEventListener("input", (e) => {
    if (e.target.classList.contains("inp-fac-cant")) {
      const row = e.target.closest(".fila-factura");
      if (!row) return;
      actualizarFilaFacturaEnSitio(row, decodeURIComponent(row.dataset.id || ""), e.target.value);
      return;
    }
    if (!e.target.classList.contains("inp-stock-c")) return;
    const row = e.target.closest(".fila-conteo");
    if (!row) return;
    const prodId = decodeURIComponent(row.dataset.id || "");
    capturarStockBaseSiFalta(prodId);
    borradoresStock.set(prodId, e.target.value);
    e.target.classList.add("border-amber-400", "ring-1", "ring-amber-300");
    e.target.classList.remove("border-slate-300");
  });

  listaEl.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter" || !e.target.classList.contains("inp-stock-c")) return;
    e.preventDefault();
    const row = e.target.closest(".fila-conteo");
    if (row) await guardarConteoItem(decodeURIComponent(row.dataset.id || ""), e.target.value, row, row.querySelector(".btn-guardar-c"));
  });

  listaEl.addEventListener("click", async (e) => {
    if (e.target.closest("#btnReintentarCarga")) { await cargarConteo(true, true); return; }

    const btnVerMas = e.target.closest(".btn-ver-mas");
    if (btnVerMas) {
      const clave = decodeURIComponent(btnVerMas.dataset.grupo || "");
      limitesPorGrupo.set(clave, (limitesPorGrupo.get(clave) || PASO_PAGINA) + PASO_PAGINA);
      render();
      return;
    }

    const rowFac = e.target.closest(".fila-factura");
    if (rowFac) {
      const prodId = decodeURIComponent(rowFac.dataset.id || "");
      const actual = Math.max(0, parseInt(facturaCantidades.get(prodId) || 0, 10) || 0);
      if (e.target.closest(".btn-fac-mas")) actualizarFilaFacturaEnSitio(rowFac, prodId, actual + 1);
      else if (e.target.closest(".btn-fac-menos")) actualizarFilaFacturaEnSitio(rowFac, prodId, Math.max(0, actual - 1));
      return;
    }

    const row = e.target.closest(".fila-conteo");
    if (!row) return;
    const prodId = decodeURIComponent(row.dataset.id || "");
    if (guardandoIds.has(prodId)) return;
    if (e.target.closest(".btn-mover-ubic-c")) { abrirModalMoverConteo(prodId); return; }

    const inp = row.querySelector(".inp-stock-c");
    if (!inp) return;
    if (e.target.closest(".btn-mas")) {
      capturarStockBaseSiFalta(prodId);
      const nuevoVal = String(Math.max(0, parseInt(inp.value, 10) || 0) + 1);
      inp.value = nuevoVal; borradoresStock.set(prodId, nuevoVal);
      inp.classList.add("border-amber-400", "ring-1", "ring-amber-300"); inp.classList.remove("border-slate-300");
    } else if (e.target.closest(".btn-menos")) {
      capturarStockBaseSiFalta(prodId);
      const nuevoVal = String(Math.max(0, (parseInt(inp.value, 10) || 0) - 1));
      inp.value = nuevoVal; borradoresStock.set(prodId, nuevoVal);
      inp.classList.add("border-amber-400", "ring-1", "ring-amber-300"); inp.classList.remove("border-slate-300");
    } else if (e.target.closest(".btn-cero-ok")) {
      capturarStockBaseSiFalta(prodId);
      inp.value = "0"; borradoresStock.set(prodId, "0");
      await guardarConteoItem(prodId, 0, row, e.target.closest(".btn-cero-ok"));
    } else if (e.target.closest(".btn-guardar-c")) {
      await guardarConteoItem(prodId, inp.value, row, e.target.closest(".btn-guardar-c"));
    }
  });

  chipsCatEl?.addEventListener("click", (e) => { const btn = e.target.closest(".btn-chip-cat"); if (btn) { catSeleccionada = decodeURIComponent(btn.dataset.cat || ""); render(); } });
  chipsMarcaEl?.addEventListener("click", (e) => { const btn = e.target.closest(".btn-chip-marca"); if (btn) { marcaSeleccionada = decodeURIComponent(btn.dataset.marca || ""); render(); } });
  chipsEl?.addEventListener("click", (e) => { const btn = e.target.closest(".btn-chip-prov"); if (btn) { provSeleccionado = decodeURIComponent(btn.dataset.prov || ""); render(); } });
  chipsUbicEl?.addEventListener("click", (e) => { const btn = e.target.closest(".btn-chip-ubic"); if (btn) { ubicSeleccionada = decodeURIComponent(btn.dataset.ubic || ""); render(); } });
  selProvEl?.addEventListener("change", () => { provSeleccionado = selProvEl.value; render(); });
  selUbicEl?.addEventListener("change", () => { ubicSeleccionada = selUbicEl.value; render(); });
  selAgrupEl.addEventListener("change", () => { modoAgrupacion = selAgrupEl.value; limitesPorGrupo.clear(); gruposCerrados.clear(); render(); });

  root.querySelector("#filtrosEstadoConteo").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-est-c");
    if (!btn) return;
    estadoFiltro = btn.dataset.est;
    root.querySelectorAll(".btn-est-c").forEach((b) => { b.className = b.dataset.est === estadoFiltro ? "btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer" : "btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer"; });
    render();
  });

  root.querySelector("#btnReiniciarMarcas").addEventListener("click", async () => {
    if (reiniciandoCiclo) return;
    const objetivo = obtenerUniversoActual().filter((p) => p.contado);
    if (!objetivo.length) return alert("No hay productos marcados como contados para reiniciar en esta vista.");

    const etiqueta = !usaDobleInventario ? (catSeleccionada ? `de ${catSeleccionada}` : "de TODO el inventario") : "del almacén";
    if (!confirm(`¿Iniciar un nuevo ciclo de conteo ${etiqueta}?\n\nSe quitará la marca "Contado ✓" a ${objetivo.length} producto(s).`)) return;

    const auth = await solicitarAutorizacionPin(state, { modulo: "conteo-bodega", accion: `Nuevo ciclo de conteo (${objetivo.length} ítems)`, detalle: `Alcance: ${etiqueta}`, permitirLote: true });
    if (!auth.autorizado) return;

    reiniciandoCiclo = true;
    const btn = root.querySelector("#btnReiniciarMarcas");
    btn.disabled = true; btn.textContent = "Reiniciando...";
    try {
      const colRef = refs.catalogo();
      for (let i = 0; i < objetivo.length; i += LOTE_BATCH_MAX) {
        const slice = objetivo.slice(i, i + LOTE_BATCH_MAX), batch = writeBatch(db);
        for (const p of slice) batch.set(doc(colRef, p.id), { contado: false, actualizadoEn: serverTimestamp() }, { merge: true });
        await batch.commit();
        for (const p of slice) p.contado = false;
      }
      await registrarEventoAuditoria(state, {
        modulo: "conteo-bodega", categoria: "inventario", accion: `Nuevo ciclo de conteo iniciado (${objetivo.length} ítems)`,
        resumen: `Se reiniciaron marcas de conteo ${etiqueta}.`, entidadNombre: etiqueta,
        cambios: [{ campo: "Ciclo de conteo", antes: `${objetivo.length} contados`, despues: "0 contados (nuevo ciclo)" }], firmante: auth.firmante
      });
      render();
      alert(`Listo: ${objetivo.length} producto(s) quedaron pendientes.`);
    } catch (err) { render(); alert("Error al reiniciar ciclo: " + err.message); }
    finally { reiniciandoCiclo = false; if (root.isConnected) { btn.disabled = false; btn.textContent = "↻ Nuevo ciclo"; } }
  });

  async function cargarConteo(forzar = false, limpiarBorradores = false) {
    if (cargando) return;
    cargando = true;
    [btnRecargarEl, btnRecargarFacEl].forEach((b) => { if (b) { b.disabled = true; b.textContent = "..."; } });
    try {
      const [listaCat, listaProv, snapEmp] = await Promise.all([
        typeof state.obtenerCatalogo === "function" ? state.obtenerCatalogo({ forzar }) : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerProveedores === "function" ? state.obtenerProveedores({ forzar }) : getDocs(refs.proveedores()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => String(a.nombre || "").localeCompare(String(b.nombre || ""), "es"))),
        getDoc(refs.empresaRef).catch(() => null)
      ]);
      if (!root.isConnected) return;
      productos = listaCat; proveedores = listaProv;
      const empUbics = snapEmp?.data()?.ubicacionesAlmacen;
      if (Array.isArray(empUbics)) { ubicacionesGuardadas = empUbics.map(normalizarUbicacion).filter(Boolean); if (state.empresa) state.empresa.ubicacionesAlmacen = ubicacionesGuardadas; }
      if (limpiarBorradores) { borradoresStock.clear(); stockBasePorId.clear(); }
      render();
    } catch (err) {
      if (!root.isConnected) return;
      listaEl.innerHTML = `<div class="ve-card bg-white text-center py-10 space-y-3"><div class="text-xs font-extrabold text-rose-700">No se pudo cargar el inventario.</div><div class="text-[11px] text-slate-500">${escaparHtml(err?.message || "")}</div><button id="btnReintentarCarga" type="button" class="px-4 py-2 rounded-xl bg-slate-950 text-white text-xs font-extrabold cursor-pointer">Reintentar</button></div>`;
    } finally {
      cargando = false;
      if (root.isConnected) [btnRecargarEl, btnRecargarFacEl].forEach((b) => { if (b) { b.disabled = false; b.textContent = "↻"; } });
    }
  }

  busqEl.addEventListener("input", render);
  btnLimpiarBusqEl.addEventListener("click", () => { busqEl.value = ""; render(); });
  btnRecargarEl.addEventListener("click", () => cargarConteo(true, true));
  btnRecargarFacEl.addEventListener("click", () => cargarConteo(true, false));

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["catalogo", "proveedores", "empresa"], () => {
        if (!root.isConnected) return;
        productos = state.live?.catalogo || productos;
        proveedores = state.live?.proveedores || proveedores;
        if (Array.isArray(state.empresa?.ubicacionesAlmacen)) ubicacionesGuardadas = state.empresa.ubicacionesAlmacen.map(normalizarUbicacion).filter(Boolean);
        const activo = document.activeElement;
        if (activo && listaEl.contains(activo) && (activo.classList.contains("inp-stock-c") || activo.classList.contains("inp-fac-cant"))) {
          renderPendiente = true;
          actualizarBarraProgreso();
          actualizarBarraResumenFactura();
          return;
        }
        render();
      })
    : null;

  await cargarConteo(false, false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
  };
}
