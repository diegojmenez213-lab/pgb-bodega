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

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const usaDobleInventario = state.empresa?.modulos?.dobleInventario !== false;
  const esModoCalzado = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );

  const opcionesAgrupacionHtml = usaDobleInventario
    ? `
      <option value="ubicacion">Por Ubicación</option>
      <option value="proveedor">Por Proveedor</option>
    `
    : `
      <option value="modelo" ${esModoCalzado ? "selected" : ""}>Por Modelo</option>
      <option value="categoria" ${!esModoCalzado ? "selected" : ""}>Por Categoría</option>
      <option value="marca">Por Marca</option>
    `;

  root.innerHTML = `
    <div id="conteoWrap" class="space-y-4 max-w-6xl mx-auto pb-8">
      <div class="ve-card p-3.5 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 class="text-base font-extrabold text-slate-900">Auditoría de Stock</h1>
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

        <div class="${usaDobleInventario ? "hidden" : "space-y-1.5 pt-1 border-t border-slate-100"}">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
            Control por Categoría (toca una para contar)
          </div>
          <div id="chipsCategoriasConteo" class="flex flex-wrap gap-1.5"></div>
        </div>

        <div class="${usaDobleInventario ? "space-y-1.5 pt-1 border-t border-slate-100" : "hidden"}">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
            Control por Proveedor (toca uno para contar su lista)
          </div>
          <div id="chipsProveedores" class="flex flex-wrap gap-1.5"></div>
        </div>

        <div class="${usaDobleInventario ? "space-y-1.5 pt-2 border-t border-slate-100" : "hidden"}">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
            Control por Ubicación (toca un estante o fila para contarlo)
          </div>
          <div id="chipsUbicacionesConteo" class="flex flex-wrap gap-1.5"></div>
        </div>
      </div>

      <div class="ve-card p-3 space-y-2.5">
        <div class="grid grid-cols-1 sm:grid-cols-12 gap-2">
          <input id="busqConteo" type="text" placeholder="${usaDobleInventario ? "Buscar por código, descripción, marca, medida o ubicación..." : "Buscar por código, descripción, marca, medida o color..."}" class="${usaDobleInventario ? "sm:col-span-4" : "sm:col-span-9"} bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />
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

        <div class="flex flex-wrap gap-1.5" id="filtrosEstadoConteo">
          <button type="button" data-est="pendientes" class="btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer">Pendientes</button>
          <button type="button" data-est="todos" class="btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Todos</button>
          <button type="button" data-est="contados" class="btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Contados ✓</button>
          <button type="button" data-est="con_stock" class="btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Con Stock (&gt;0)</button>
        </div>
      </div>

      <div id="listaConteo" class="space-y-2.5">
        <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">Cargando productos para auditoría...</div>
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
              <input
                id="inpNuevaUbicConteo"
                type="text"
                maxlength="60"
                placeholder="Ej: Estante 1 - Fila 2"
                class="flex-1 bg-white border border-slate-300 focus:border-slate-950 rounded-xl px-3 py-2 text-xs font-extrabold uppercase outline-none"
              />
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
  let provSeleccionado = "";
  let ubicSeleccionada = "";
  let catSeleccionada = "";
  let estadoFiltro = "pendientes";
  let modoAgrupacion = usaDobleInventario ? "ubicacion" : (esModoCalzado ? "modelo" : "categoria");
  let cargando = false;
  let moviendoUbic = false;
  let reiniciandoCiclo = false;
  let renderPendiente = false;
  let moverProdIdActual = "";

  const guardandoIds = new Set();
  const borradoresStock = new Map();
  const stockBasePorId = new Map();
  const gruposCerrados = new Set();
  const limitesPorGrupo = new Map();

  const chipsCatEl = root.querySelector("#chipsCategoriasConteo");
  const chipsEl = root.querySelector("#chipsProveedores");
  const chipsUbicEl = root.querySelector("#chipsUbicacionesConteo");
  const selProvEl = root.querySelector("#selProvConteo");
  const selUbicEl = root.querySelector("#selUbicConteo");
  const selAgrupEl = root.querySelector("#selAgruparConteo");
  const busqEl = root.querySelector("#busqConteo");
  const listaEl = root.querySelector("#listaConteo");
  const btnRecargarEl = root.querySelector("#btnRecargarConteo");

  const modalMoverEl = root.querySelector("#modalMoverConteo");
  const inpNuevaUbicEl = root.querySelector("#inpNuevaUbicConteo");
  const listaDestinosEl = root.querySelector("#listaDestinosConteo");

  function capturarStockBaseSiFalta(prodId) {
    if (stockBasePorId.has(prodId)) return;
    const prod = productos.find((p) => p.id === prodId);
    if (prod) {
      stockBasePorId.set(prodId, Math.max(0, Number(prod.stockAlmacen || 0)));
    }
  }

  function obtenerUbicacionesUnicas() {
    const set = new Set();
    for (const u of ubicacionesGuardadas) {
      const n = normalizarUbicacion(u);
      if (n) set.add(n);
    }
    for (const p of productos) {
      const n = normalizarUbicacion(p.ubicacion);
      if (n) set.add(n);
    }
    return Array.from(set).sort(ordenarNatural);
  }

  function claveGrupoDeProducto(p) {
    if (!usaDobleInventario) {
      if (modoAgrupacion === "modelo") return normalizarGrupo(p.descripcion, "SIN MODELO");
      if (modoAgrupacion === "marca") return normalizarGrupo(p.marca, "GENÉRICO");
      return normalizarGrupo(p.categoria, "SIN CATEGORÍA");
    }
    if (modoAgrupacion === "proveedor") {
      return normalizarGrupo(p.proveedor, "SIN PROVEEDOR");
    }
    return normalizarUbicacion(p.ubicacion) || "SIN UBICACIÓN";
  }

  function obtenerCategoriasStats() {
    const mapa = new Map();
    for (const p of productos) {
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
    const stats = obtenerCategoriasStats();
    const totalGlobal = productos.length;
    const contadosGlobal = productos.filter((p) => p.contado).length;

    if (catSeleccionada && !stats.some((s) => s.nombre === catSeleccionada)) {
      catSeleccionada = "";
    }

    const chipTodas = `
      <button type="button" data-cat="" class="btn-chip-cat px-3 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${
        !catSeleccionada
          ? "bg-slate-950 text-white"
          : "bg-slate-100 text-slate-700 hover:bg-slate-200"
      }">
        Todas (${contadosGlobal}/${totalGlobal})
      </button>
    `;

    const chipsCats = stats.map((s) => {
      const act = catSeleccionada === s.nombre;
      const completo = s.total > 0 && s.contados === s.total;
      return `
        <button type="button" data-cat="${encodeURIComponent(s.nombre)}" class="btn-chip-cat px-3 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition flex items-center gap-1.5 ${
          act
            ? "bg-violet-700 text-white"
            : (completo
              ? "bg-emerald-50 border border-emerald-300 text-emerald-900 hover:bg-emerald-100"
              : "bg-white border border-slate-300 text-slate-800 hover:bg-slate-50")
        }">
          <span>${escaparHtml(s.nombre)}</span>
          <span class="font-mono-ve opacity-85">${s.contados}/${s.total}${completo ? " ✓" : ""}</span>
        </button>
      `;
    }).join("");

    chipsCatEl.innerHTML = chipTodas + chipsCats;
  }

  function obtenerProveedoresUnicos() {
    const mapa = new Map();
    for (const pr of proveedores) {
      const nom = normalizarGrupo(pr.nombre || pr.id, "GENERAL");
      if (!mapa.has(nom)) {
        mapa.set(nom, { nombre: nom, total: 0, contados: 0, stockTotal: 0 });
      }
    }
    for (const p of productos) {
      const nom = normalizarGrupo(p.proveedor, "SIN PROVEEDOR");
      if (!mapa.has(nom)) {
        mapa.set(nom, { nombre: nom, total: 0, contados: 0, stockTotal: 0 });
      }
      const stat = mapa.get(nom);
      stat.total += 1;
      if (p.contado) stat.contados += 1;
      stat.stockTotal += Math.max(0, Number(p.stockAlmacen || 0));
    }
    return Array.from(mapa.values())
      .filter((x) => x.total > 0)
      .sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
  }

  function obtenerStatsUbicaciones() {
    const universoProv = provSeleccionado
      ? productos.filter((p) => normalizarGrupo(p.proveedor, "SIN PROVEEDOR") === provSeleccionado)
      : productos;

    const mapa = new Map();
    for (const u of obtenerUbicacionesUnicas()) {
      mapa.set(u, { nombre: u, total: 0, contados: 0 });
    }

    let sinTotal = 0;
    let sinContados = 0;
    const totalGlobal = universoProv.length;
    let contadosGlobal = 0;

    for (const p of universoProv) {
      if (p.contado) contadosGlobal += 1;
      const u = normalizarUbicacion(p.ubicacion);
      if (!u) {
        sinTotal += 1;
        if (p.contado) sinContados += 1;
      } else {
        if (!mapa.has(u)) mapa.set(u, { nombre: u, total: 0, contados: 0 });
        const st = mapa.get(u);
        st.total += 1;
        if (p.contado) st.contados += 1;
      }
    }

    return {
      totalGlobal,
      contadosGlobal,
      sinUbic: { total: sinTotal, contados: sinContados },
      lista: Array.from(mapa.values()).sort((a, b) => ordenarNatural(a.nombre, b.nombre))
    };
  }

  function renderChipsYSelectProveedores() {
    if (!usaDobleInventario) return;
    const stats = obtenerProveedoresUnicos();
    const totalGlobal = productos.length;
    const contadosGlobal = productos.filter((p) => p.contado).length;

    if (provSeleccionado && !stats.some((s) => s.nombre === provSeleccionado)) {
      provSeleccionado = "";
    }

    selProvEl.innerHTML =
      `<option value="">Todos los Proveedores (${stats.length})</option>` +
      stats.map((s) => {
        const nomEsc = escaparHtml(s.nombre);
        return `<option value="${nomEsc}" ${provSeleccionado === s.nombre ? "selected" : ""}>${nomEsc} (${s.contados}/${s.total})</option>`;
      }).join("");

    const chipTodos = `
      <button type="button" data-prov="" class="btn-chip-prov px-3 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${
        !provSeleccionado
          ? "bg-slate-950 text-white"
          : "bg-slate-100 text-slate-700 hover:bg-slate-200"
      }">
        Todos (${contadosGlobal}/${totalGlobal})
      </button>
    `;

    const chipsProvs = stats.map((s) => {
      const act = provSeleccionado === s.nombre;
      const completo = s.total > 0 && s.contados === s.total;
      return `
        <button type="button" data-prov="${encodeURIComponent(s.nombre)}" class="btn-chip-prov px-3 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition flex items-center gap-1.5 ${
          act
            ? "bg-sky-900 text-white"
            : (completo
              ? "bg-emerald-50 border border-emerald-300 text-emerald-900 hover:bg-emerald-100"
              : "bg-white border border-slate-300 text-slate-800 hover:bg-slate-50")
        }">
          <span>${escaparHtml(s.nombre)}</span>
          <span class="font-mono-ve opacity-85">${s.contados}/${s.total}${completo ? " ✓" : ""}</span>
        </button>
      `;
    }).join("");

    chipsEl.innerHTML = chipTodos + chipsProvs;
  }

  function renderChipsYSelectUbicaciones() {
    if (!usaDobleInventario) return;
    const { totalGlobal, contadosGlobal, sinUbic, lista } = obtenerStatsUbicaciones();

    if (
      ubicSeleccionada &&
      ubicSeleccionada !== "__SIN_UBIC__" &&
      !lista.some((u) => u.nombre === ubicSeleccionada)
    ) {
      ubicSeleccionada = "";
    }

    selUbicEl.innerHTML =
      `<option value="">Todas las Ubicaciones (${lista.length})</option>` +
      `<option value="__SIN_UBIC__" ${ubicSeleccionada === "__SIN_UBIC__" ? "selected" : ""}>Sin ubicación (${sinUbic.contados}/${sinUbic.total})</option>` +
      lista.map((u) => {
        const nomEsc = escaparHtml(u.nombre);
        return `<option value="${nomEsc}" ${ubicSeleccionada === u.nombre ? "selected" : ""}>📍 ${nomEsc} (${u.contados}/${u.total})</option>`;
      }).join("");

    const chipTodas = `
      <button type="button" data-ubic="" class="btn-chip-ubic px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${
        !ubicSeleccionada
          ? "bg-slate-950 text-white"
          : "bg-slate-100 text-slate-700 hover:bg-slate-200"
      }">
        Todas (${contadosGlobal}/${totalGlobal})
      </button>
    `;

    const chipSinUbic = `
      <button type="button" data-ubic="${encodeURIComponent("__SIN_UBIC__")}" class="btn-chip-ubic px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${
        ubicSeleccionada === "__SIN_UBIC__"
          ? "bg-slate-950 text-white"
          : "bg-white border border-slate-300 text-slate-700 hover:bg-slate-50"
      }">
        Sin ubicación (${sinUbic.contados}/${sinUbic.total})
      </button>
    `;

    const chipsUbics = lista.map((u) => {
      const act = ubicSeleccionada === u.nombre;
      const completo = u.total > 0 && u.contados === u.total;
      return `
        <button type="button" data-ubic="${encodeURIComponent(u.nombre)}" class="btn-chip-ubic px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition flex items-center gap-1.5 ${
          act
            ? "bg-emerald-700 text-white"
            : (completo
              ? "bg-emerald-50 border border-emerald-300 text-emerald-900 hover:bg-emerald-100"
              : "bg-white border border-slate-300 text-slate-800 hover:bg-slate-50")
        }">
          <span>📍 ${escaparHtml(u.nombre)}</span>
          <span class="font-mono-ve opacity-85">${u.contados}/${u.total}${completo ? " ✓" : ""}</span>
        </button>
      `;
    }).join("");

    chipsUbicEl.innerHTML = chipTodas + chipSinUbic + chipsUbics;
  }

  function obtenerUniversoActual() {
    return productos.filter((p) => {
      if (!usaDobleInventario) {
        if (catSeleccionada && normalizarGrupo(p.categoria, "SIN CATEGORÍA") !== catSeleccionada) {
          return false;
        }
        return true;
      }
      if (provSeleccionado && normalizarGrupo(p.proveedor, "SIN PROVEEDOR") !== provSeleccionado) {
        return false;
      }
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
      root.querySelector("#subConteo").textContent = catSeleccionada
        ? `Categoría: ${catSeleccionada} • ${total} variantes`
        : `Vista global: ${total} variantes en inventario`;
    } else {
      const partes = [];
      if (provSeleccionado) partes.push(`Proveedor: ${provSeleccionado}`);
      if (ubicSeleccionada === "__SIN_UBIC__") partes.push("Sin ubicación");
      else if (ubicSeleccionada) partes.push(`📍 ${ubicSeleccionada}`);

      root.querySelector("#subConteo").textContent = partes.length
        ? `${partes.join(" • ")} • ${total} productos`
        : `Vista global: ${total} productos en almacén`;
    }

    root.querySelector("#txtProgresoConteo").textContent = `${contados} de ${total} revisados (${pct}%)`;
    root.querySelector("#txtUnidadesContadas").textContent = `${unidades} und físicas`;
    root.querySelector("#barProgresoConteo").style.width = `${pct}%`;
  }

  function cumpleFiltroProducto(p) {
    const q = normalizarBusqueda(busqEl.value);

    if (!usaDobleInventario) {
      const cat = normalizarGrupo(p.categoria, "SIN CATEGORÍA");
      if (catSeleccionada && cat !== catSeleccionada) return false;
    } else {
      const prov = normalizarGrupo(p.proveedor, "SIN PROVEEDOR");
      const ubic = normalizarUbicacion(p.ubicacion);
      if (provSeleccionado && prov !== provSeleccionado) return false;
      if (ubicSeleccionada) {
        if (ubicSeleccionada === "__SIN_UBIC__" && ubic) return false;
        if (ubicSeleccionada !== "__SIN_UBIC__" && ubic !== ubicSeleccionada) return false;
      }
    }

    if (estadoFiltro === "pendientes" && p.contado) return false;
    if (estadoFiltro === "contados" && !p.contado) return false;
    if (estadoFiltro === "con_stock" && Number(p.stockAlmacen || 0) <= 0) return false;

    if (q) {
      const terminos = q.split(/\s+/).filter(Boolean);
      const txt = normalizarBusqueda(
        `${p.codigo || ""} ${p.descripcion || ""} ${p.marca || ""} ${p.categoria || ""} ${p.talla || ""} ${p.colorProducto || ""} ${p.proveedor || ""} ${p.ubicacion || ""}`
      );
      if (!terminos.every((term) => txt.includes(term))) return false;
    }
    return true;
  }

  function obtenerFiltrados() {
    return productos
      .filter(cumpleFiltroProducto)
      .sort((a, b) =>
        String(a.descripcion || "").localeCompare(String(b.descripcion || ""), "es") ||
        ordenarNatural(a.talla, b.talla)
      );
  }

  function cardProductoHTML(p) {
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
        ${ubic
          ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-900">📍 ${escaparHtml(ubic)}</span>`
          : `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-400">Sin ubicación</span>`}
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
            ${contado
              ? `<span class="badge-estado text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">✓ CONTADO</span>`
              : `<span class="badge-estado text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">PENDIENTE</span>`}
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
          <button type="button" class="btn-cero-ok px-2.5 h-8 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 text-[11px] font-extrabold cursor-pointer" title="Confirmar que hay 0 en stock">
            0 ✓
          </button>
          <button type="button" class="btn-guardar-c px-3 h-8 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">
            Guardar
          </button>
          ${usaDobleInventario ? `
            <button type="button" class="btn-mover-ubic-c w-8 h-8 rounded-lg bg-white hover:bg-slate-950 hover:text-white border border-slate-300 text-slate-800 flex items-center justify-center text-sm font-extrabold cursor-pointer transition shrink-0" title="Mover o quitar de esta ubicación">
              ➜
            </button>
          ` : ""}
        </div>
      </div>
    `;
  }

  function renderEstadoVacio() {
    listaEl.innerHTML = `
      <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">
        ${estadoFiltro === "pendientes"
          ? "¡Excelente! No quedan productos pendientes en esta vista."
          : "No hay productos que coincidan con este filtro."}
      </div>
    `;
  }

  function render() {
    if (!wrapEl.isConnected || !root.isConnected) return;
    renderPendiente = false;
    renderChipsCategorias();
    renderChipsYSelectProveedores();
    renderChipsYSelectUbicaciones();
    actualizarBarraProgreso();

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
      if (!usaDobleInventario) {
        if (modoAgrupacion === "modelo") return "📦 ";
        if (modoAgrupacion === "marca") return "✦ ";
        return "🏷️ ";
      }
      if (modoAgrupacion === "proveedor") return "🏭 ";
      return clave === "SIN UBICACIÓN" ? "⬜ " : "📍 ";
    };

    listaEl.innerHTML = clavesOrdenadas.map((clave) => {
      const items = grupos.get(clave);
      const contadosGrupo = items.filter((x) => x.contado).length;
      const limite = limitesPorGrupo.get(clave) || PASO_PAGINA;
      const visibles = items.slice(0, limite);
      const restantes = Math.max(0, items.length - visibles.length);
      const abierto = !gruposCerrados.has(clave);

      return `
        <details class="ve-card p-3" data-grupo="${encodeURIComponent(clave)}" ${abierto ? "open" : ""}>
          <summary class="cursor-pointer flex items-center justify-between gap-2 text-xs font-extrabold text-slate-900">
            <span>${iconoGrupo(clave)}${escaparHtml(clave)}</span>
            <span class="badge-conteo-grupo px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-700 font-mono-ve text-[10px]">
              ${contadosGrupo}/${items.length} contados
            </span>
          </summary>
          <div class="grupo-items mt-3 space-y-2">
            ${visibles.map(cardProductoHTML).join("")}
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

  function actualizarTrasGuardarItem(prod, rowEl) {
    if (!root.isConnected) return;
    renderChipsCategorias();
    renderChipsYSelectProveedores();
    renderChipsYSelectUbicaciones();
    actualizarBarraProgreso();

    const detailsEl = rowEl.closest("details");
    const clave = detailsEl ? decodeURIComponent(detailsEl.dataset.grupo || "") : "";

    if (!cumpleFiltroProducto(prod)) {
      rowEl.remove();
    } else {
      rowEl.outerHTML = cardProductoHTML(prod);
    }

    if (detailsEl && clave) {
      const itemsGrupo = obtenerFiltrados().filter((p) => claveGrupoDeProducto(p) === clave);
      if (!itemsGrupo.length) {
        detailsEl.remove();
      } else {
        const contadosGrupo = itemsGrupo.filter((x) => x.contado).length;
        const badge = detailsEl.querySelector(".badge-conteo-grupo");
        if (badge) badge.textContent = `${contadosGrupo}/${itemsGrupo.length} contados`;

        const visiblesDom = detailsEl.querySelectorAll(".fila-conteo").length;
        const restantes = Math.max(0, itemsGrupo.length - visiblesDom);
        const wrapVerMas = detailsEl.querySelector(".wrap-ver-mas");

        if (restantes > 0) {
          if (wrapVerMas) {
            const btnMas = wrapVerMas.querySelector(".btn-ver-mas");
            if (btnMas) {
              btnMas.textContent = `Mostrar ${Math.min(PASO_PAGINA, restantes)} más (${restantes} restantes)`;
            }
          }
        } else if (wrapVerMas) {
          wrapVerMas.remove();
        }

        if (visiblesDom === 0 && restantes > 0) {
          render();
          return;
        }
      }
    }

    if (!listaEl.querySelector("details")) {
      renderEstadoVacio();
    }
  }

  function cerrarModalMover() {
    modalMoverEl.classList.add("hidden");
    moverProdIdActual = "";
  }

  function abrirModalMoverConteo(prodId) {
    if (!usaDobleInventario) return;
    const prod = productos.find((p) => p.id === prodId);
    if (!prod) return;

    moverProdIdActual = prod.id;
    const ubicActual = normalizarUbicacion(prod.ubicacion);
    root.querySelector("#subModalMoverConteo").textContent =
      `${prod.codigo || prod.id} — ${prod.descripcion || ""}${ubicActual ? ` (Actual: ${ubicActual})` : ""}`;

    inpNuevaUbicEl.value = "";
    const { lista } = obtenerStatsUbicaciones();

    if (!lista.length) {
      listaDestinosEl.innerHTML = `
        <div class="text-xs text-slate-400 font-bold text-center py-4">
          Aún no hay ubicaciones creadas. Escribe una arriba para crearla y mover este producto.
        </div>
      `;
    } else {
      listaDestinosEl.innerHTML = lista.map((u) => {
        const esActual = Boolean(ubicActual && ubicActual === u.nombre);
        return `
          <button
            type="button"
            data-destino="${encodeURIComponent(u.nombre)}"
            class="btn-dest-conteo w-full p-2.5 rounded-xl border text-left flex items-center justify-between gap-2 cursor-pointer transition ${
              esActual
                ? "bg-emerald-50 border-emerald-300 text-emerald-950"
                : "bg-white border-slate-200 hover:border-slate-950 hover:bg-slate-50 text-slate-900"
            }"
          >
            <span class="text-xs font-extrabold truncate">📍 ${escaparHtml(u.nombre)}</span>
            <span class="text-[10px] font-bold shrink-0 ${esActual ? "text-emerald-700" : "text-slate-500"}">
              ${esActual ? "Ubicación actual" : `${u.total} ítems ➜`}
            </span>
          </button>
        `;
      }).join("");
    }

    if (ubicActual) {
      listaDestinosEl.innerHTML += `
        <button
          type="button"
          data-destino=""
          class="btn-dest-conteo w-full p-2.5 rounded-xl border border-rose-200 bg-rose-50/70 hover:bg-rose-100 text-rose-800 text-xs font-extrabold text-center cursor-pointer mt-2"
        >
          Sacar de ${escaparHtml(ubicActual)} (dejar Sin ubicación)
        </button>
      `;
    }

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
          await setDoc(
            refs.empresaRef,
            { ubicacionesAlmacen: nuevaLista, actualizadoEn: serverTimestamp() },
            { merge: true }
          );
          ubicacionesGuardadas = nuevaLista;
          if (state.empresa) state.empresa.ubicacionesAlmacen = nuevaLista;
        }
      }

      await setDoc(
        doc(refs.catalogo(), prod.id),
        { ubicacion: destino, actualizadoEn: serverTimestamp() },
        { merge: true }
      );

      prod.ubicacion = destino;
      cerrarModalMover();
      render();
      return true;
    } catch (err) {
      alert("No se pudo cambiar la ubicación: " + err.message);
      return false;
    } finally {
      moviendoUbic = false;
    }
  }

  root.querySelector("#btnCerrarModalMoverConteo").addEventListener("click", cerrarModalMover);
  modalMoverEl.addEventListener("click", (e) => {
    if (e.target === modalMoverEl) cerrarModalMover();
  });

  listaDestinosEl.addEventListener("click", async (e) => {
    const btn = e.target.closest(".btn-dest-conteo");
    if (!btn || !moverProdIdActual) return;
    const destino = decodeURIComponent(btn.dataset.destino || "");
    await guardarUbicacionProducto(moverProdIdActual, destino);
  });

  root.querySelector("#btnCrearYMoverConteo").addEventListener("click", async () => {
    if (!moverProdIdActual) return;
    const nombre = normalizarUbicacion(inpNuevaUbicEl.value);
    if (!nombre || nombre.length < 2) {
      return alert("Escribe el nombre de la nueva ubicación (ej: Estante 1 - Fila 2).");
    }
    await guardarUbicacionProducto(moverProdIdActual, nombre);
  });

  inpNuevaUbicEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      root.querySelector("#btnCrearYMoverConteo").click();
    }
  });

  function establecerBloqueoFila(rowEl, bloqueada) {
    if (!rowEl) return;
    rowEl.querySelectorAll("button, input").forEach((el) => {
      el.disabled = bloqueada;
    });
  }

  async function guardarConteoItem(
    prodId,
    nuevaCantidad,
    rowEl,
    btnEl = null,
    { stockEsperadoOverride = null, firmanteOverride = null } = {}
  ) {
    if (guardandoIds.has(prodId)) return;
    const prod = productos.find((x) => x.id === prodId);
    if (!prod) return;

    const cant = Math.max(0, Math.round(Number(nuevaCantidad) || 0));
    const stockEsperado = stockEsperadoOverride !== null
      ? stockEsperadoOverride
      : (stockBasePorId.has(prodId) ? stockBasePorId.get(prodId) : Math.max(0, Number(prod.stockAlmacen || 0)));

    let firmanteAuth = firmanteOverride;
    if (!firmanteAuth && cant !== stockEsperado) {
      const varTxt = [prod.talla || "", prod.colorProducto || ""].filter(Boolean).join(" • ");
      const auth = await solicitarAutorizacionPin(state, {
        modulo: "conteo-bodega",
        accion: `Ajustar stock en auditoría: ${prod.codigo || prod.id}`,
        detalle: `${prod.descripcion || ""}${varTxt ? ` (${varTxt})` : ""} • Stock ${stockEsperado} → ${cant} und`,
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
      const now = Date.now();
      const fechaIso = obtenerFechaLocalIso(now);
      const usuario = firmanteAuth?.nombre || state.sesion?.usuario || "Administrador";
      const prodRef = doc(refs.catalogo(), prod.id);

      const resultado = await runTransaction(db, async (tx) => {
        const snap = await tx.get(prodRef);
        if (!snap.exists()) {
          throw new Error("Este producto ya no existe en el catálogo.");
        }
        const dataNube = snap.data() || {};
        const stockNube = Math.max(0, Number(dataNube.stockAlmacen || 0));

        if (stockEsperadoOverride === null && stockNube !== stockEsperado) {
          return { conflicto: true, stockNube, stockEsperado };
        }

        const prevCiclo = Math.max(0, Number(dataNube.stockInicialCiclo || 0));
        const baseCiclo = cant > stockNube ? cant : Math.max(prevCiclo, cant);
        const diferencia = cant - stockNube;

        tx.set(
          prodRef,
          {
            stockAlmacen: cant,
            stockInicialCiclo: baseCiclo,
            contado: true,
            ultimoConteoTs: now,
            ultimoConteoFechaIso: fechaIso,
            ultimoConteoPor: usuario,
            actualizadoEn: serverTimestamp()
          },
          { merge: true }
        );

        if (diferencia !== 0) {
          const audId = `AUD-${now}-${String(prod.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24)}`;
          tx.set(doc(refs.conteos(), audId), {
            id: audId,
            prodId: prod.id,
            codigo: dataNube.codigo || prod.codigo || prod.id,
            descripcion: dataNube.descripcion || prod.descripcion || "",
            talla: dataNube.talla || prod.talla || "",
            colorProducto: dataNube.colorProducto || prod.colorProducto || "",
            stockAnterior: stockNube,
            stockContado: cant,
            diferencia,
            fechaIso,
            ts: now,
            usuario,
            firmanteId: firmanteAuth?.id || "sesion",
            creadoEn: serverTimestamp()
          });
        }

        return { conflicto: false, stockNube, baseCiclo, diferencia, dataNube };
      });

      if (resultado.conflicto) {
        const deltaMov = resultado.stockNube - resultado.stockEsperado;
        const sugerido = Math.max(0, cant + deltaMov);
        const detalleMov = deltaMov < 0
          ? `salieron ${Math.abs(deltaMov)} und (posible venta en Caja)`
          : `ingresaron +${deltaMov} und`;

        const forzar = confirm(
          `⚠️ El stock de "${prod.codigo || prod.id}" cambió en vivo mientras contabas:\n\n` +
          `• Stock al iniciar tu conteo: ${resultado.stockEsperado}\n` +
          `• Stock actual en el sistema: ${resultado.stockNube} (${detalleMov})\n` +
          `• Cantidad que escribiste: ${cant}\n\n` +
          `Pulsa ACEPTAR para imponer ${cant} como stock físico exacto actual.\n` +
          `Pulsa CANCELAR para actualizar el campo a ${sugerido} (ajustado por el movimiento) y revisar antes de guardar.`
        );

        prod.stockAlmacen = resultado.stockNube;
        stockBasePorId.set(prodId, resultado.stockNube);

        if (forzar) {
          reintentoConflicto = { cant, stockNube: resultado.stockNube, firmanteAuth };
        } else {
          borradoresStock.set(prodId, String(sugerido));
          if (root.isConnected) {
            establecerBloqueoFila(rowEl, false);
            if (btnEl) btnEl.textContent = textoOriginal;
            const inp = rowEl.querySelector(".inp-stock-c");
            if (inp) inp.value = String(sugerido);
          }
        }
        return;
      }

      if (resultado.diferencia !== 0) {
        const codProd = resultado.dataNube?.codigo || prod.codigo || prod.id;
        const descProd = resultado.dataNube?.descripcion || prod.descripcion || "";
        const varProd = [
          resultado.dataNube?.talla || prod.talla || "",
          resultado.dataNube?.colorProducto || prod.colorProducto || ""
        ].filter(Boolean).join(" • ");
        const ubicProd = normalizarUbicacion(resultado.dataNube?.ubicacion || prod.ubicacion || "");
        const diffSigno = resultado.diferencia > 0 ? `+${resultado.diferencia}` : `${resultado.diferencia}`;

        await registrarEventoAuditoria(state, {
          modulo: "conteo-bodega",
          categoria: "inventario",
          accion: `Diferencia en conteo físico (${diffSigno} und)`,
          resumen: `${codProd} — ${descProd}${varProd ? ` (${varProd})` : ""}${ubicProd ? ` • ${ubicProd}` : ""}.`,
          entidadId: prod.id,
          entidadCodigo: codProd,
          entidadNombre: descProd,
          cambios: [
            {
              campo: "Stock físico",
              antes: `${resultado.stockNube} und`,
              despues: `${cant} und (${diffSigno})`
            }
          ],
          firmante: firmanteAuth
        });
      }

      prod.stockAlmacen = cant;
      prod.stockInicialCiclo = resultado.baseCiclo;
      prod.contado = true;
      prod.ultimoConteoTs = now;
      prod.ultimoConteoFechaIso = fechaIso;
      borradoresStock.delete(prod.id);
      stockBasePorId.delete(prod.id);

      state.parchearStockCatalogo?.([{ id: prod.id, stockAlmacen: cant }]);

      actualizarTrasGuardarItem(prod, rowEl);
    } catch (err) {
      alert("Error guardando conteo: " + err.message);
      if (root.isConnected) {
        establecerBloqueoFila(rowEl, false);
        if (btnEl) btnEl.textContent = textoOriginal;
      }
    } finally {
      guardandoIds.delete(prodId);
    }

    if (reintentoConflicto) {
      await guardarConteoItem(prodId, reintentoConflicto.cant, rowEl, btnEl, {
        stockEsperadoOverride: reintentoConflicto.stockNube,
        firmanteOverride: reintentoConflicto.firmanteAuth
      });
    }
  }

  listaEl.addEventListener("toggle", (e) => {
    const details = e.target;
    if (details?.tagName !== "DETAILS") return;
    const clave = decodeURIComponent(details.dataset.grupo || "");
    if (!clave) return;
    if (details.open) gruposCerrados.delete(clave);
    else gruposCerrados.add(clave);
  }, true);

  listaEl.addEventListener("focusin", (e) => {
    if (!e.target.classList.contains("inp-stock-c")) return;
    const row = e.target.closest(".fila-conteo");
    if (!row) return;
    capturarStockBaseSiFalta(decodeURIComponent(row.dataset.id || ""));
  });

  listaEl.addEventListener("focusout", (e) => {
    if (!e.target.classList.contains("inp-stock-c")) return;
    if (renderPendiente) {
      setTimeout(() => {
        if (!root.isConnected) return;
        const activo = document.activeElement;
        if (!activo || !listaEl.contains(activo) || !activo.classList.contains("inp-stock-c")) {
          if (renderPendiente) render();
        }
      }, 120);
    }
  });

  listaEl.addEventListener("input", (e) => {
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
    if (!row) return;
    const prodId = decodeURIComponent(row.dataset.id || "");
    await guardarConteoItem(prodId, e.target.value, row, row.querySelector(".btn-guardar-c"));
  });

  listaEl.addEventListener("click", async (e) => {
    if (e.target.closest("#btnReintentarCarga")) {
      await cargarConteo(true, true);
      return;
    }

    const btnVerMas = e.target.closest(".btn-ver-mas");
    if (btnVerMas) {
      const clave = decodeURIComponent(btnVerMas.dataset.grupo || "");
      const actual = limitesPorGrupo.get(clave) || PASO_PAGINA;
      limitesPorGrupo.set(clave, actual + PASO_PAGINA);
      render();
      return;
    }

    const row = e.target.closest(".fila-conteo");
    if (!row) return;
    const prodId = decodeURIComponent(row.dataset.id || "");
    if (guardandoIds.has(prodId)) return;

    if (e.target.closest(".btn-mover-ubic-c")) {
      abrirModalMoverConteo(prodId);
      return;
    }

    const inp = row.querySelector(".inp-stock-c");
    if (!inp) return;

    if (e.target.closest(".btn-mas")) {
      capturarStockBaseSiFalta(prodId);
      const nuevoVal = String(Math.max(0, parseInt(inp.value, 10) || 0) + 1);
      inp.value = nuevoVal;
      borradoresStock.set(prodId, nuevoVal);
      inp.classList.add("border-amber-400", "ring-1", "ring-amber-300");
      inp.classList.remove("border-slate-300");
    } else if (e.target.closest(".btn-menos")) {
      capturarStockBaseSiFalta(prodId);
      const nuevoVal = String(Math.max(0, (parseInt(inp.value, 10) || 0) - 1));
      inp.value = nuevoVal;
      borradoresStock.set(prodId, nuevoVal);
      inp.classList.add("border-amber-400", "ring-1", "ring-amber-300");
      inp.classList.remove("border-slate-300");
    } else if (e.target.closest(".btn-cero-ok")) {
      capturarStockBaseSiFalta(prodId);
      inp.value = "0";
      borradoresStock.set(prodId, "0");
      await guardarConteoItem(prodId, 0, row, e.target.closest(".btn-cero-ok"));
    } else if (e.target.closest(".btn-guardar-c")) {
      await guardarConteoItem(prodId, inp.value, row, e.target.closest(".btn-guardar-c"));
    }
  });

  chipsCatEl?.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-chip-cat");
    if (!btn) return;
    catSeleccionada = decodeURIComponent(btn.dataset.cat || "");
    render();
  });

  chipsEl?.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-chip-prov");
    if (!btn) return;
    provSeleccionado = decodeURIComponent(btn.dataset.prov || "");
    render();
  });

  chipsUbicEl?.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-chip-ubic");
    if (!btn) return;
    ubicSeleccionada = decodeURIComponent(btn.dataset.ubic || "");
    render();
  });

  selProvEl?.addEventListener("change", () => {
    provSeleccionado = selProvEl.value;
    render();
  });

  selUbicEl?.addEventListener("change", () => {
    ubicSeleccionada = selUbicEl.value;
    render();
  });

  selAgrupEl.addEventListener("change", () => {
    modoAgrupacion = selAgrupEl.value;
    limitesPorGrupo.clear();
    gruposCerrados.clear();
    render();
  });

  root.querySelector("#filtrosEstadoConteo").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-est-c");
    if (!btn) return;
    estadoFiltro = btn.dataset.est;
    root.querySelectorAll(".btn-est-c").forEach((b) => {
      const act = b.dataset.est === estadoFiltro;
      b.className = act
        ? "btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-est-c px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer";
    });
    render();
  });

  root.querySelector("#btnReiniciarMarcas").addEventListener("click", async () => {
    if (reiniciandoCiclo) return;
    const objetivo = obtenerUniversoActual().filter((p) => p.contado);

    if (!objetivo.length) {
      return alert("No hay productos marcados como contados para reiniciar en esta vista.");
    }

    let etiqueta = "";
    if (!usaDobleInventario) {
      etiqueta = catSeleccionada ? `de la categoría ${catSeleccionada}` : "de TODO el inventario";
    } else {
      const descFiltro = [];
      if (provSeleccionado) descFiltro.push(`proveedor ${provSeleccionado}`);
      if (ubicSeleccionada === "__SIN_UBIC__") descFiltro.push("Sin ubicación");
      else if (ubicSeleccionada) descFiltro.push(`ubicación ${ubicSeleccionada}`);
      etiqueta = descFiltro.length ? `de ${descFiltro.join(" / ")}` : "de TODO el almacén";
    }

    if (!confirm(`¿Iniciar un nuevo ciclo de conteo ${etiqueta}?\n\nSe quitará la marca "Contado ✓" a ${objetivo.length} producto(s) para volver a revisarlos (sus cantidades actuales de stock NO se borran).`)) {
      return;
    }

    const auth = await solicitarAutorizacionPin(state, {
      modulo: "conteo-bodega",
      accion: `Nuevo ciclo de conteo (${objetivo.length} ítems)`,
      detalle: `Alcance: ${etiqueta}`,
      permitirLote: true
    });
    if (!auth.autorizado) return;

    reiniciandoCiclo = true;
    const btn = root.querySelector("#btnReiniciarMarcas");
    btn.disabled = true;
    btn.textContent = "Reiniciando...";

    try {
      const colRef = refs.catalogo();
      for (let i = 0; i < objetivo.length; i += LOTE_BATCH_MAX) {
        const slice = objetivo.slice(i, i + LOTE_BATCH_MAX);
        const batch = writeBatch(db);
        for (const p of slice) {
          batch.set(doc(colRef, p.id), { contado: false, actualizadoEn: serverTimestamp() }, { merge: true });
        }
        await batch.commit();
        for (const p of slice) {
          p.contado = false;
        }
      }

      await registrarEventoAuditoria(state, {
        modulo: "conteo-bodega",
        categoria: "inventario",
        accion: `Nuevo ciclo de conteo iniciado (${objetivo.length} ítems)`,
        resumen: `Se reiniciaron marcas de conteo ${etiqueta}.`,
        entidadNombre: etiqueta,
        cambios: [{ campo: "Ciclo de conteo", antes: `${objetivo.length} contados`, despues: "0 contados (nuevo ciclo)" }],
        firmante: auth.firmante
      });

      render();
      alert(`Listo: ${objetivo.length} producto(s) quedaron pendientes para el nuevo ciclo de conteo.`);
    } catch (err) {
      render();
      alert("Error al reiniciar ciclo: " + err.message);
    } finally {
      reiniciandoCiclo = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "↻ Nuevo ciclo";
      }
    }
  });

  async function cargarConteo(forzar = false, limpiarBorradores = false) {
    if (cargando) return;
    cargando = true;
    btnRecargarEl.disabled = true;
    btnRecargarEl.textContent = "...";

    try {
      const [listaCat, listaProv, snapEmp] = await Promise.all([
        typeof state.obtenerCatalogo === "function"
          ? state.obtenerCatalogo({ forzar })
          : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerProveedores === "function"
          ? state.obtenerProveedores({ forzar })
          : getDocs(refs.proveedores()).then((s) =>
              s.docs.map((d) => ({ id: d.id, ...d.data() }))
                .sort((a, b) => String(a.nombre || "").localeCompare(String(b.nombre || ""), "es"))
            ),
        getDoc(refs.empresaRef).catch(() => null)
      ]);

      if (!root.isConnected) return;

      productos = listaCat;
      proveedores = listaProv;

      const empUbics = snapEmp?.data()?.ubicacionesAlmacen;
      if (Array.isArray(empUbics)) {
        ubicacionesGuardadas = empUbics.map(normalizarUbicacion).filter(Boolean);
        if (state.empresa) state.empresa.ubicacionesAlmacen = ubicacionesGuardadas;
      }

      if (limpiarBorradores) {
        borradoresStock.clear();
        stockBasePorId.clear();
      }
      render();
    } catch (err) {
      if (!root.isConnected) return;
      root.querySelector("#subConteo").textContent = "Error al cargar inventario";
      listaEl.innerHTML = `
        <div class="ve-card text-center py-10 space-y-3">
          <div class="text-xs font-extrabold text-rose-700">No se pudo cargar el inventario para auditoría.</div>
          <div class="text-[11px] text-slate-500">${escaparHtml(err?.message || "Verifica tu conexión e intenta de nuevo.")}</div>
          <button id="btnReintentarCarga" type="button" class="px-4 py-2 rounded-xl bg-slate-950 text-white text-xs font-extrabold cursor-pointer">
            Reintentar
          </button>
        </div>
      `;
      listaEl.querySelector("#btnReintentarCarga")?.addEventListener("click", () => cargarConteo(true, true));
    } finally {
      cargando = false;
      if (root.isConnected) {
        btnRecargarEl.disabled = false;
        btnRecargarEl.textContent = "↻";
      }
    }
  }

  busqEl.addEventListener("input", render);
  btnRecargarEl.addEventListener("click", () => cargarConteo(true, true));

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["catalogo", "proveedores", "empresa"], () => {
        if (!root.isConnected) return;
        productos = state.live?.catalogo || productos;
        proveedores = state.live?.proveedores || proveedores;
        if (Array.isArray(state.empresa?.ubicacionesAlmacen)) {
          ubicacionesGuardadas = state.empresa.ubicacionesAlmacen.map(normalizarUbicacion).filter(Boolean);
        }

        const activo = document.activeElement;
        if (activo && listaEl.contains(activo) && activo.classList.contains("inp-stock-c")) {
          renderPendiente = true;
          renderChipsCategorias();
          renderChipsYSelectProveedores();
          renderChipsYSelectUbicaciones();
          actualizarBarraProgreso();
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
