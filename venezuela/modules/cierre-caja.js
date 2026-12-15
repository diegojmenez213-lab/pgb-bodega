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
  obtenerFechaLocalIso,
  procesarArchivoComprobante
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
  const bcv = state.modoTasaBCV === "manana" && t.bcvManana ? t.bcvManana : t.bcvHoy;
  return {
    ...t,
    bcvActiva: Number(bcv || 0),
    usdtActiva: Number(t.usdt || 0),
    eurActiva: Number(t.eur || 0)
  };
}

function esMetodoDigital(metodo = "") {
  const m = String(metodo || "").toLowerCase();
  return (
    m.includes("móvil") ||
    m.includes("movil") ||
    m.includes("transferencia") ||
    m.includes("zelle") ||
    m.includes("binance") ||
    m.includes("usdt") ||
    m.includes("punto")
  );
}

function esMetodoBs(metodo = "") {
  return String(metodo || "").toLowerCase().includes("bs");
}

function esMetodoEur(metodo = "") {
  return String(metodo || "").toLowerCase().includes("eur");
}

function formatearEntradaMoneda(inputEl) {
  const digitos = String(inputEl.value || "").replace(/\D/g, "");
  const centavos = parseInt(digitos || "0", 10);
  const valor = Number((centavos / 100).toFixed(2));
  const texto = valor.toFixed(2);
  inputEl.value = texto;
  requestAnimationFrame(() => {
    try {
      inputEl.setSelectionRange(texto.length, texto.length);
    } catch {}
  });
  return valor;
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

async function commitOperacionesEnLotes(operaciones) {
  for (let i = 0; i < operaciones.length; i += LOTE_BATCH_MAX) {
    const slice = operaciones.slice(i, i + LOTE_BATCH_MAX);
    const batch = writeBatch(db);
    for (const op of slice) {
      if (op.merge) batch.set(op.ref, op.data, { merge: true });
      else batch.set(op.ref, op.data);
    }
    await batch.commit();
  }
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const esModoCalzado = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );
  const esCapturesActivos = Boolean(
    state.empresa?.capturesPagos || state.empresa?.modulos?.capturesPagos || esModoCalzado
  );

  root.innerHTML = `
    <div id="cierreCajaWrap" class="space-y-4 max-w-6xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Cierre de Caja (Jornada Actual)</h1>
          <p class="text-xs text-slate-500">
            Arqueo en vivo de hoy (Pagos de Notas + Deliveries/Fletes + Abonos − Salidas). Toca cada método para auditar sus movimientos y comprobantes.
          </p>
        </div>
        <div class="flex flex-wrap gap-2">
          <button id="btnIrArchivoCierres" type="button" class="px-3 py-2.5 rounded-xl bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 text-xs font-extrabold cursor-pointer">
            📁 Ver Archivo
          </button>
          <button id="btnToggleGasto" type="button" class="px-3.5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold cursor-pointer">
            − Salida / Gasto
          </button>
          <button id="btnCerrarCaja" type="button" class="px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold cursor-pointer">
            🔒 Cerrar Caja (<span id="cntNotasAbiertas">0</span>)
          </button>
        </div>
      </div>

      <!-- Panel limpio de Salida / Gasto con botones táctiles y editor de categorías -->
      <div id="panelNuevoGasto" class="hidden ve-card border-amber-300 bg-amber-50/70 p-4 space-y-3">
        <div class="flex items-center justify-between gap-2">
          <div>
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-amber-800">Salida de Dinero • Movimiento</div>
            <div class="text-sm font-extrabold text-amber-950">Registrar Gasto Operativo</div>
          </div>
          <button type="button" id="btnCerrarPanelGasto" class="w-8 h-8 rounded-full bg-white/80 hover:bg-white text-xs font-extrabold text-amber-950 flex items-center justify-center cursor-pointer">✕</button>
        </div>

        <div class="space-y-1.5">
          <div class="flex items-center justify-between gap-2">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-amber-900">1. Categoría del Gasto</div>
            <button type="button" id="btnToggleEditCatsGastoCierre" class="px-2.5 py-1 rounded-lg bg-white hover:bg-amber-100 border border-amber-300 text-amber-950 text-[10px] font-extrabold cursor-pointer">
              ⚙ Editar / Añadir
            </button>
          </div>
          <div id="gridCatsGastoCierre" class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-1.5"></div>

          <div id="panelEditCatsGastoCierre" class="hidden p-2.5 rounded-xl bg-white border border-amber-300 space-y-2">
            <div class="text-[10px] font-extrabold uppercase text-slate-600">Modificar o añadir categorías de gasto</div>
            <div id="listaEditCatsGastoCierre" class="space-y-1.5 max-h-40 overflow-y-auto"></div>
            <div class="flex items-center gap-1.5 pt-1">
              <input id="inpNuevaCatGastoCierre" type="text" maxlength="48" placeholder="Nueva categoría (ej. Alquiler, Agua...)" class="flex-1 min-w-0 bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-bold outline-none focus:border-slate-950" />
              <button type="button" id="btnAddCatGastoCierre" class="px-3 py-1.5 rounded-lg bg-slate-950 text-white text-[11px] font-extrabold cursor-pointer shrink-0">+ Añadir</button>
            </div>
            <div class="flex justify-end gap-1.5 pt-1 border-t border-slate-200">
              <button type="button" id="btnCerrarEditCatsGastoCierre" class="px-2.5 py-1 rounded-lg bg-slate-100 text-[10px] font-bold text-slate-700 cursor-pointer">Cerrar</button>
              <button type="button" id="btnGuardarCatsGastoCierre" class="px-3 py-1 rounded-lg bg-emerald-600 text-white text-[10px] font-extrabold cursor-pointer">✓ Guardar Lista</button>
            </div>
          </div>
        </div>

        <div class="space-y-1.5">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-amber-900">2. ¿Cómo lo pagaste?</div>
          <div id="gridMetodosGastoCierre" class="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
            ${METODOS_PAGO.map((m, i) => `
              <button type="button" data-gmet="${escaparHtml(m)}" class="btn-gmet-cierre py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition ${i === 0 ? "bg-amber-600 border-amber-600 text-white shadow-2xs" : "bg-white border-amber-200 hover:border-amber-500 text-slate-800"}">
                ${escaparHtml(m)}
              </button>
            `).join("")}
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-12 gap-2.5 pt-1">
          <div class="sm:col-span-5 p-2.5 rounded-xl bg-white border border-amber-200 flex flex-col justify-center">
            <div class="flex items-center justify-between gap-2">
              <label id="lblMontoGastoCierre" class="text-[10px] font-extrabold uppercase text-slate-600">Monto USD ($)</label>
              <input id="gastoMonto" type="text" inputmode="numeric" value="0.00" class="w-32 bg-slate-50 border border-amber-300 focus:border-slate-950 rounded-lg px-2.5 py-1 text-sm font-mono-ve font-extrabold text-right outline-none" />
            </div>
            <div id="gastoEquivLive" class="text-[10px] font-mono-ve font-bold text-slate-500 text-right mt-1">
              Al momento: 0.00 USDT
            </div>
          </div>

          <div class="sm:col-span-7 flex flex-col justify-between gap-2">
            <input id="gastoMotivo" type="text" placeholder="Concepto (ej. Gasolina moto delivery, pago publicidad...)" class="w-full bg-white border border-amber-300 focus:border-slate-950 rounded-xl px-3 py-2.5 text-xs font-bold outline-none" />
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2 flex-wrap">
                ${esCapturesActivos ? `
                  <input id="gastoFileCap" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" class="hidden" />
                  <button type="button" id="btnAdjuntarCapGasto" class="px-3 py-1.5 rounded-xl bg-white hover:bg-amber-100 border border-amber-300 text-amber-950 text-[11px] font-extrabold cursor-pointer">
                    📎 Adjuntar comprobante
                  </button>
                  <span id="lblCapGastoInfo" class="text-[11px] font-bold text-emerald-800"></span>
                ` : ""}
              </div>
              <button id="btnGuardarGasto" type="button" class="px-4 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
                ✓ Guardar Movimiento
              </button>
            </div>
          </div>
        </div>
      </div>

      <div class="ve-card p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div class="flex items-center gap-2">
          <span class="w-2 h-2 rounded-full bg-emerald-500 inline-block"></span>
          <span class="font-extrabold text-slate-800">Jornada Abierta en Vivo</span>
        </div>
        <div id="infoCierreReciente" class="text-[11px] font-bold text-slate-500"></div>
      </div>

      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Ventas Hoy (Facturado)</div>
          <div id="kpiVentasUsd" class="font-mono-ve text-lg font-extrabold text-slate-900 mt-1">$0.00</div>
          <div id="kpiVentasBs" class="font-mono-ve text-[11px] font-bold text-slate-500 mt-0.5">Bs. 0.00</div>
        </div>

        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Abonos Hoy</div>
          <div id="kpiAbonosUsd" class="font-mono-ve text-lg font-extrabold text-sky-700 mt-1">$0.00</div>
          <div id="kpiAbonosCount" class="text-[11px] font-bold text-slate-500 mt-0.5">0 abonos</div>
        </div>

        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Salidas / Gastos Hoy</div>
          <div id="kpiGastosUsd" class="font-mono-ve text-lg font-extrabold text-amber-700 mt-1">-$0.00</div>
          <div id="kpiGastosCount" class="text-[11px] font-bold text-slate-500 mt-0.5">0 salidas</div>
        </div>

        <div class="ve-card p-3.5 border-emerald-200 bg-emerald-50/40">
          <div class="text-[10px] font-extrabold uppercase text-emerald-800">Neto Real en Caja</div>
          <div id="kpiCajaTotalUsd" class="font-mono-ve text-lg font-extrabold text-emerald-700 mt-1">$0.00</div>
          <div id="kpiNotasSub" class="text-[11px] font-bold text-slate-500 mt-0.5">0 notas emitidas</div>
        </div>
      </div>

      <div class="ve-card p-4 space-y-2.5 border-emerald-200">
        <div>
          <h2 class="text-xs font-extrabold uppercase tracking-wider text-emerald-900">
            Cuadre Real por Método de Pago (Pagos de Notas + Deliveries/Fletes + Abonos − Salidas)
          </h2>
          <p class="text-[11px] text-slate-500">
            Toca cualquier método para desplegar los movimientos de hoy y revisar sus comprobantes.
          </p>
        </div>
        <div id="gridMetodosCaja" class="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          <div class="text-xs text-slate-400 py-3 col-span-full text-center">Sin movimientos registrados en la jornada actual.</div>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <details class="ve-card p-4 border-sky-200" open>
          <summary class="cursor-pointer flex items-center justify-between gap-2">
            <div>
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-sky-900">Abonos Cobrados Hoy</h2>
              <p class="text-[11px] text-slate-500">Cliente, nota, método, referencia y comprobante.</p>
            </div>
            <span id="badgeAbonosCaja" class="px-2.5 py-0.5 rounded-full bg-sky-100 text-sky-900 text-[11px] font-extrabold">0</span>
          </summary>
          <div id="listaAbonosCaja" class="mt-3 space-y-1.5 max-h-72 overflow-y-auto">
            <div class="text-xs text-slate-400 py-4 text-center">Sin abonos cobrados en esta jornada.</div>
          </div>
        </details>

        <details class="ve-card p-4 border-amber-200" open>
          <summary class="cursor-pointer flex items-center justify-between gap-2">
            <div>
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-amber-900">Salidas / Gastos de Hoy</h2>
              <p class="text-[11px] text-slate-500">Movimientos descontados con fecha, hora y equivalente USDT.</p>
            </div>
            <span id="badgeGastosCaja" class="px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[11px] font-extrabold">0</span>
          </summary>
          <div id="listaGastosCaja" class="mt-3 space-y-1.5 max-h-72 overflow-y-auto">
            <div class="text-xs text-slate-400 py-4 text-center">Sin salidas registradas en esta jornada.</div>
          </div>
        </details>
      </div>
    </div>

    <div id="modalVisorCapCaja" class="hidden fixed inset-0 z-[80] bg-slate-950/65 backdrop-blur-[1px] flex items-center justify-center p-3">
      <div class="bg-white w-full max-w-lg max-h-[90vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-3.5 border-b border-slate-200 flex items-center justify-between gap-2">
          <div id="titVisorCapCaja" class="text-xs font-extrabold text-slate-900 truncate">Comprobante</div>
          <div class="flex items-center gap-2 shrink-0">
            <a id="btnDescargarCapCaja" href="#" download="comprobante" class="px-2.5 py-1 rounded-lg bg-slate-950 text-white text-[10px] font-extrabold">⬇ Descargar</a>
            <button type="button" id="btnCerrarVisorCapCaja" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer">✕</button>
          </div>
        </div>
        <div id="bodyVisorCapCaja" class="p-3 overflow-y-auto flex-1 flex items-center justify-center bg-slate-100"></div>
      </div>
    </div>
  `;

  const wrapEl = root.querySelector("#cierreCajaWrap");
  let todasNotas = [];
  let todosGastos = [];
  let cierres = [];
  let captureGastoDraft = null;
  let categoriasGastoLista = obtenerCategoriasGastoEmpresa(state.empresa);
  let draftCatsGasto = [];
  let gastoCatSeleccionada = categoriasGastoLista[0]?.id || "bolsas";
  let gastoMetodoSeleccionado = METODOS_PAGO[0];
  const cacheComprobantes = new Map();

  const gastoMontoEl = root.querySelector("#gastoMonto");
  const gastoMotivoEl = root.querySelector("#gastoMotivo");
  const gastoEquivEl = root.querySelector("#gastoEquivLive");
  const lblMontoGastoCierre = root.querySelector("#lblMontoGastoCierre");
  const gridCatsGastoCierre = root.querySelector("#gridCatsGastoCierre");
  const panelEditCatsCierre = root.querySelector("#panelEditCatsGastoCierre");
  const listaEditCatsCierre = root.querySelector("#listaEditCatsGastoCierre");
  const inpNuevaCatCierre = root.querySelector("#inpNuevaCatGastoCierre");
  const btnGuardarGasto = root.querySelector("#btnGuardarGasto");
  const modalVisorCap = root.querySelector("#modalVisorCapCaja");

  function renderCategoriasGastoCierreUI() {
    if (!categoriasGastoLista.some((c) => c.id === gastoCatSeleccionada)) {
      gastoCatSeleccionada = categoriasGastoLista[0]?.id || "";
    }
    gridCatsGastoCierre.innerHTML = categoriasGastoLista.map((c) => {
      const act = c.id === gastoCatSeleccionada;
      return `
        <button type="button" data-gcat="${escaparHtml(c.id)}" title="${escaparHtml(c.label)}" class="btn-gcat-cierre py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition ${act ? "bg-slate-950 border-slate-950 text-white shadow-2xs" : "bg-white border-amber-200 hover:border-amber-500 text-slate-800"}">
          ${escaparHtml(c.label)}
        </button>
      `;
    }).join("");
  }

  function renderListaEditorCatsCierre() {
    listaEditCatsCierre.innerHTML = draftCatsGasto.map((c, idx) => `
      <div class="flex items-center gap-1.5" data-ecatg-idx="${idx}">
        <input type="text" value="${escaparHtml(c.label)}" class="inp-edit-catg flex-1 min-w-0 bg-slate-50 border border-slate-300 rounded-lg px-2 py-1 text-xs font-bold text-slate-900" />
        ${draftCatsGasto.length > 1 ? `<button type="button" class="btn-rm-catg px-2 py-1 rounded-lg bg-rose-100 text-rose-700 text-xs font-extrabold cursor-pointer">✕</button>` : ""}
      </div>
    `).join("");
  }

  root.querySelector("#btnToggleEditCatsGastoCierre").addEventListener("click", () => {
    const abrir = panelEditCatsCierre.classList.contains("hidden");
    if (abrir) {
      draftCatsGasto = categoriasGastoLista.map((c) => ({ ...c }));
      renderListaEditorCatsCierre();
      panelEditCatsCierre.classList.remove("hidden");
    } else {
      panelEditCatsCierre.classList.add("hidden");
    }
  });

  root.querySelector("#btnCerrarEditCatsGastoCierre").addEventListener("click", () => {
    panelEditCatsCierre.classList.add("hidden");
  });

  listaEditCatsCierre.addEventListener("input", (e) => {
    if (!e.target.classList.contains("inp-edit-catg")) return;
    const idx = Number(e.target.closest("[data-ecatg-idx]")?.dataset.ecatgIdx);
    if (draftCatsGasto[idx]) draftCatsGasto[idx].label = e.target.value;
  });

  listaEditCatsCierre.addEventListener("click", (e) => {
    const btnRm = e.target.closest(".btn-rm-catg");
    if (!btnRm) return;
    const idx = Number(btnRm.closest("[data-ecatg-idx]")?.dataset.ecatgIdx);
    draftCatsGasto.splice(idx, 1);
    renderListaEditorCatsCierre();
  });

  root.querySelector("#btnAddCatGastoCierre").addEventListener("click", () => {
    const txt = inpNuevaCatCierre.value.trim();
    if (!txt) return;
    draftCatsGasto.push({ id: `cat_${Date.now()}`, label: txt });
    inpNuevaCatCierre.value = "";
    renderListaEditorCatsCierre();
  });

  root.querySelector("#btnGuardarCatsGastoCierre").addEventListener("click", async () => {
    const limpias = draftCatsGasto
      .map((c, idx) => ({ id: c.id || `cat_${idx}_${Date.now()}`, label: String(c.label || "").trim() }))
      .filter((c) => c.label.length > 0);
    if (!limpias.length) return alert("Deja al menos una categoría.");
    const btn = root.querySelector("#btnGuardarCatsGastoCierre");
    btn.disabled = true;
    try {
      await setDoc(refs.empresaRef, { categoriasGasto: limpias, actualizadoEn: serverTimestamp() }, { merge: true });
      categoriasGastoLista = limpias;
      if (state.empresa) state.empresa.categoriasGasto = limpias;
      renderCategoriasGastoCierreUI();
      panelEditCatsCierre.classList.add("hidden");
    } catch (err) {
      alert("No se pudieron guardar las categorías: " + err.message);
    } finally {
      btn.disabled = false;
    }
  });

  function actualizarBotonesGastoCierreUI() {
    renderCategoriasGastoCierreUI();
    root.querySelectorAll(".btn-gmet-cierre").forEach((btn) => {
      const act = btn.dataset.gmet === gastoMetodoSeleccionado;
      btn.className = act
        ? "btn-gmet-cierre py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition bg-amber-600 border-amber-600 text-white shadow-2xs"
        : "btn-gmet-cierre py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition bg-white border-amber-200 hover:border-amber-500 text-slate-800";
    });

    if (esMetodoBs(gastoMetodoSeleccionado)) {
      lblMontoGastoCierre.textContent = "Monto Bs.";
    } else if (esMetodoEur(gastoMetodoSeleccionado)) {
      lblMontoGastoCierre.textContent = "Monto EUR (€)";
    } else if (gastoMetodoSeleccionado.toLowerCase().includes("usdt")) {
      lblMontoGastoCierre.textContent = "Monto USDT";
    } else {
      lblMontoGastoCierre.textContent = "Monto USD ($)";
    }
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

  function actualizarEquivalenciaGastoCierreLive() {
    const montoIngresado = parseFloat(gastoMontoEl.value || "0") || 0;
    const tasas = getTasaActiva(state);
    const conv = calcularConversionGasto(montoIngresado, gastoMetodoSeleccionado, tasas);

    if (esMetodoBs(gastoMetodoSeleccionado)) {
      gastoEquivEl.textContent = `Al momento: $${conv.montoUsd.toFixed(2)} BCV • ${conv.montoUsdt.toFixed(2)} USDT`;
    } else {
      gastoEquivEl.textContent = `Al momento: ${conv.montoUsdt.toFixed(2)} USDT${conv.montoBs > 0 ? ` • Bs. ${conv.montoBs.toFixed(2)}` : ""}`;
    }
  }

  gridCatsGastoCierre.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-gcat-cierre");
    if (!btn) return;
    gastoCatSeleccionada = btn.dataset.gcat || categoriasGastoLista[0]?.id || "";
    renderCategoriasGastoCierreUI();
  });

  root.querySelector("#gridMetodosGastoCierre").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-gmet-cierre");
    if (!btn) return;
    gastoMetodoSeleccionado = btn.dataset.gmet || METODOS_PAGO[0];
    actualizarBotonesGastoCierreUI();
    actualizarEquivalenciaGastoCierreLive();
  });

  root.querySelector("#btnIrArchivoCierres").addEventListener("click", () => {
    if (typeof window.NEXUS_VE_NAV === "function") window.NEXUS_VE_NAV("archivo");
  });

  root.querySelector("#btnCerrarVisorCapCaja").addEventListener("click", () => {
    modalVisorCap.classList.add("hidden");
  });
  modalVisorCap.addEventListener("click", (e) => {
    if (e.target === modalVisorCap) modalVisorCap.classList.add("hidden");
  });

  async function abrirVisorComprobante(compId, titulo = "Comprobante") {
    const body = root.querySelector("#bodyVisorCapCaja");
    const btnDesc = root.querySelector("#btnDescargarCapCaja");
    root.querySelector("#titVisorCapCaja").textContent = titulo;
    body.innerHTML = `<div class="py-8 text-xs font-bold text-slate-500">Cargando comprobante...</div>`;
    modalVisorCap.classList.remove("hidden");

    try {
      let data = cacheComprobantes.get(compId);
      if (!data) {
        const snap = await getDoc(doc(refs.comprobantes(), compId));
        if (!snap.exists()) {
          body.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">Comprobante no encontrado.</div>`;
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
      body.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">${escaparHtml(err.message)}</div>`;
    }
  }

  gastoMontoEl.addEventListener("focus", () => fijarCursorAlFinal(gastoMontoEl));
  gastoMontoEl.addEventListener("click", () => fijarCursorAlFinal(gastoMontoEl));
  gastoMontoEl.addEventListener("input", () => {
    formatearEntradaMoneda(gastoMontoEl);
    actualizarEquivalenciaGastoCierreLive();
  });

  if (esCapturesActivos) {
    const fileInp = root.querySelector("#gastoFileCap");
    const infoLbl = root.querySelector("#lblCapGastoInfo");
    root.querySelector("#btnAdjuntarCapGasto")?.addEventListener("click", () => fileInp?.click());
    fileInp?.addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      if (!f) {
        captureGastoDraft = null;
        infoLbl.textContent = "";
        return;
      }
      try {
        infoLbl.textContent = "Procesando...";
        const res = await procesarArchivoComprobante(f);
        captureGastoDraft = res;
        infoLbl.textContent = `✓ ${res.nombreArchivo} (${res.kb} KB)`;
      } catch (err) {
        captureGastoDraft = null;
        fileInp.value = "";
        infoLbl.textContent = "";
        alert(err.message);
      }
    });
  }

  root.querySelector("#btnToggleGasto").addEventListener("click", () => {
    const panel = root.querySelector("#panelNuevoGasto");
    panel.classList.toggle("hidden");
    if (!panel.classList.contains("hidden")) {
      categoriasGastoLista = obtenerCategoriasGastoEmpresa(state.empresa);
      panelEditCatsCierre.classList.add("hidden");
      actualizarBotonesGastoCierreUI();
      actualizarEquivalenciaGastoCierreLive();
      gastoMontoEl.focus();
      fijarCursorAlFinal(gastoMontoEl);
    }
  });

  root.querySelector("#btnCerrarPanelGasto").addEventListener("click", () => {
    root.querySelector("#panelNuevoGasto").classList.add("hidden");
  });

  btnGuardarGasto.addEventListener("click", async () => {
    const montoIngresado = parseFloat(gastoMontoEl.value || "0");
    const motivo = gastoMotivoEl.value.trim();
    const metodo = gastoMetodoSeleccionado;
    const catObj = categoriasGastoLista.find((c) => c.id === gastoCatSeleccionada) || categoriasGastoLista[0] || { id: "otros", label: "Otros" };

    if (montoIngresado <= 0) return alert("Ingresa un monto mayor a 0.00.");
    if (!motivo) return alert("Escribe el motivo o concepto de la salida.");

    btnGuardarGasto.disabled = true;
    btnGuardarGasto.textContent = "Guardando...";

    try {
      const now = Date.now();
      const tasas = getTasaActiva(state);
      const conv = calcularConversionGasto(montoIngresado, metodo, tasas);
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
          metodo,
          monedaOriginal,
          montoOriginal: Number(montoIngresado.toFixed(2)),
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
        monedaOriginal,
        montoOriginal: Number(montoIngresado.toFixed(2)),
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

      gastoMontoEl.value = "0.00";
      gastoMotivoEl.value = "";
      captureGastoDraft = null;
      const fileInp = root.querySelector("#gastoFileCap");
      const infoLbl = root.querySelector("#lblCapGastoInfo");
      if (fileInp) fileInp.value = "";
      if (infoLbl) infoLbl.textContent = "";
      actualizarEquivalenciaGastoCierreLive();

      root.querySelector("#panelNuevoGasto").classList.add("hidden");
    } catch (err) {
      alert("Error al guardar la salida: " + err.message);
    } finally {
      if (root.isConnected) {
        btnGuardarGasto.disabled = false;
        btnGuardarGasto.textContent = "✓ Guardar Movimiento";
      }
    }
  });

  function obtenerAbonosJornada(notasRaw) {
    const ultimoCierreTs = cierres[0]?.cerradoTs || 0;
    const lista = [];
    for (const n of notasRaw) {
      if (n.anulada || !Array.isArray(n.abonos)) continue;
      for (const ab of n.abonos) {
        const ts = Number(ab.ts || 0);
        const incluir = ab.cierreId === null || (ab.cierreId === undefined && (!ultimoCierreTs || ts > ultimoCierreTs));
        if (!incluir) continue;
        const montoDeuda = Number(ab.montoUsd || 0);
        const montoUsdEquiv = ab.montoUsdEquivalente !== undefined && Number(ab.montoUsdEquivalente) > 0
          ? Number(ab.montoUsdEquivalente)
          : montoDeuda;
        const sobre = Number(ab.sobrepagoUsd || 0);
        lista.push({
          notaId: n.id,
          folio: n.folio || n.id,
          clienteNombre: n.cliente?.nombre || "Consumidor Final",
          montoUsd: montoDeuda,
          montoUsdEquivalente: montoUsdEquiv,
          sobrepagoUsd: sobre,
          totalFisicoUsd: Number((montoUsdEquiv + sobre).toFixed(2)),
          montoBs: Number(ab.montoBs || 0),
          metodo: ab.metodo || "Efectivo USD",
          referencia: ab.referencia || "",
          comprobanteId: ab.comprobanteId || "",
          usandoSaldoFavor: Boolean(ab.usandoSaldoFavor),
          fechaHoraTxt: ab.fechaHoraTxt || formatearFechaHora(ts, ab.fechaIso),
          usuario: ab.usuario || "Admin",
          ts
        });
      }
    }
    return lista.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  }

  function calcularDesgloseDetallado(notasHoy, abonosHoy, gastosHoy, tasas) {
    const mapa = new Map();
    const asegurar = (met) => {
      const m = met || "Efectivo USD";
      if (!mapa.has(m)) {
        mapa.set(m, { metodo: m, totalUsd: 0, totalBs: 0, movimientos: [] });
      }
      return mapa.get(m);
    };

    for (const n of notasHoy) {
      if (!Array.isArray(n.pagos)) continue;
      const envioUsd = Number(n.envio?.montoEnvioUsd ?? n.montoEnvioUsd ?? 0);
      const etiquetaEnv = envioUsd > 0.005 ? ` (incl. $${envioUsd.toFixed(2)} ${n.envio?.tipo === "delivery" ? "delivery" : "flete"})` : "";
      for (const p of n.pagos) {
        if (p.usandoSaldoFavor || p.metodo === "Saldo a Favor") continue;
        const val = Number(p.montoUsd || 0);
        const valBs = Number(p.montoBs || 0);
        if (Math.abs(val) < 0.005 && Math.abs(valBs) < 0.01) continue;
        const entry = asegurar(p.metodo);
        entry.totalUsd = Number((entry.totalUsd + val).toFixed(2));
        if (esMetodoBs(p.metodo) && valBs > 0) entry.totalBs = Number((entry.totalBs + valBs).toFixed(2));
        entry.movimientos.push({
          tipo: "venta",
          titulo: `Nota #${n.folio || n.id} • ${n.cliente?.nombre || "Cliente"}${etiquetaEnv}`,
          referencia: p.referencia || "",
          montoUsd: val,
          montoBs: esMetodoBs(p.metodo) ? valBs : 0,
          comprobanteId: p.comprobanteId || "",
          hora: formatearFechaHora(n.creadoTs, n.fechaIso)
        });
      }
    }

    for (const a of abonosHoy) {
      if (a.usandoSaldoFavor || a.metodo === "Saldo a Favor") continue;
      const entry = asegurar(a.metodo);
      entry.totalUsd = Number((entry.totalUsd + a.totalFisicoUsd).toFixed(2));
      if (esMetodoBs(a.metodo) && a.montoBs > 0) entry.totalBs = Number((entry.totalBs + a.montoBs).toFixed(2));
      entry.movimientos.push({
        tipo: "abono",
        titulo: `Abono Nota #${a.folio} • ${a.clienteNombre}`,
        referencia: a.referencia || "",
        montoUsd: a.totalFisicoUsd,
        montoBs: esMetodoBs(a.metodo) ? a.montoBs : 0,
        comprobanteId: a.comprobanteId || "",
        hora: a.fechaHoraTxt
      });
    }

    const bcvActiva = Number(tasas?.bcvActiva || 0);
    for (const g of gastosHoy) {
      const val = Number(g.montoUsd || 0);
      if (val <= 0 && Number(g.montoBs || 0) <= 0) continue;
      const entry = asegurar(g.metodo);
      const gastoBs = esMetodoBs(g.metodo)
        ? (Number(g.montoBs || 0) > 0
            ? Number(g.montoBs)
            : (bcvActiva > 0 ? Number((val * bcvActiva).toFixed(2)) : 0))
        : 0;
      const gastoUsdt = Number(g.montoUsdt || 0) > 0 ? Number(g.montoUsdt) : val;

      entry.totalUsd = Number((entry.totalUsd - val).toFixed(2));
      if (gastoBs > 0) {
        entry.totalBs = Number((entry.totalBs - gastoBs).toFixed(2));
      }
      entry.movimientos.push({
        tipo: "gasto",
        titulo: `Gasto (${g.categoriaNombre || "Operativo"}): ${g.motivo || "Salida"}`,
        referencia: `${gastoUsdt.toFixed(2)} USDT`,
        montoUsd: -val,
        montoBs: gastoBs > 0 ? -gastoBs : 0,
        comprobanteId: g.comprobanteId || "",
        hora: g.fechaHoraTxt || formatearFechaHora(g.creadoTs, g.fechaIso)
      });
    }

    return Array.from(mapa.values()).sort((a, b) => b.totalUsd - a.totalUsd);
  }

  function pintarCierre() {
    if (!wrapEl.isConnected) return;
    const tasas = getTasaActiva(state);
    const notasHoy = todasNotas.filter((n) => !n.anulada && !n.cierreId);
    const abonosHoy = obtenerAbonosJornada(todasNotas);
    const gastosHoy = todosGastos.filter((g) => !g.cierreId);

    root.querySelector("#cntNotasAbiertas").textContent = String(notasHoy.length);

    const ultimoCierre = cierres[0];
    root.querySelector("#infoCierreReciente").textContent = ultimoCierre
      ? `Último cierre: ${ultimoCierre.fechaHoraTxt || ultimoCierre.fechaIso || ""} (Neto: $${Number(ultimoCierre.netoCajaUsd ?? ultimoCierre.totalVentasUsd ?? 0).toFixed(2)})`
      : "Aún no se ha realizado ningún cierre de caja.";

    const desglose = calcularDesgloseDetallado(notasHoy, abonosHoy, gastosHoy, tasas);

    const ventasUsd = notasHoy.reduce((acc, n) => acc + Number(n.totalUsd || 0), 0);
    const deliveriesHoyUsd = notasHoy.reduce((acc, n) => acc + Number(n.envio?.montoEnvioUsd ?? n.montoEnvioUsd ?? 0), 0);
    const pagosNotasUsd = notasHoy.reduce(
      (acc, n) => acc + (
        Array.isArray(n.pagos)
          ? n.pagos.reduce((s, p) => (p.usandoSaldoFavor || p.metodo === "Saldo a Favor" ? s : s + Number(p.montoUsd || 0)), 0)
          : 0
      ),
      0
    );
    const abonosCajaUsd = abonosHoy.filter((a) => !a.usandoSaldoFavor && a.metodo !== "Saldo a Favor").reduce((acc, a) => acc + a.totalFisicoUsd, 0);
    const gastosUsd = gastosHoy.reduce((acc, g) => acc + Number(g.montoUsd || 0), 0);
    const totalCajaRealUsd = Number((pagosNotasUsd + abonosCajaUsd - gastosUsd).toFixed(2));

    root.querySelector("#kpiVentasUsd").textContent = `$${ventasUsd.toFixed(2)}`;
    const subVentasTxt = deliveriesHoyUsd > 0.005
      ? `${tasas.bcvActiva ? `Bs. ${(ventasUsd * tasas.bcvActiva).toFixed(2)} • ` : ""}Incl. $${deliveriesHoyUsd.toFixed(2)} envío`
      : (tasas.bcvActiva ? `Bs. ${(ventasUsd * tasas.bcvActiva).toFixed(2)}` : "Bs. --");
    root.querySelector("#kpiVentasBs").textContent = subVentasTxt;
    root.querySelector("#kpiAbonosUsd").textContent = `$${abonosCajaUsd.toFixed(2)}`;
    root.querySelector("#kpiAbonosCount").textContent = `${abonosHoy.length} abono(s)`;
    root.querySelector("#kpiGastosUsd").textContent = `-$${gastosUsd.toFixed(2)}`;
    root.querySelector("#kpiGastosCount").textContent = `${gastosHoy.length} salida(s)`;
    root.querySelector("#kpiCajaTotalUsd").textContent = `$${totalCajaRealUsd.toFixed(2)}`;
    root.querySelector("#kpiNotasSub").textContent = `${notasHoy.length} nota(s) • Cobros notas: $${pagosNotasUsd.toFixed(2)}`;

    root.querySelector("#gridMetodosCaja").innerHTML = desglose.length
      ? desglose.map((d) => {
          const digital = esMetodoDigital(d.metodo);
          const faltanCap = digital
            ? d.movimientos.filter((m) => m.tipo !== "gasto" && !m.comprobanteId).length
            : 0;
          return `
            <details class="rounded-xl ${d.totalUsd >= 0 ? "bg-emerald-50/50 border-emerald-200" : "bg-rose-50/50 border-rose-200"} border p-3">
              <summary class="cursor-pointer flex items-center justify-between gap-2">
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="text-xs font-extrabold text-slate-900">${escaparHtml(d.metodo)}</span>
                    <span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-white border border-slate-200 text-slate-600">${d.movimientos.length} mov.</span>
                    ${faltanCap > 0 ? `<span class="text-[10px] font-extrabold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-900">⚠️ ${faltanCap} sin capture</span>` : ""}
                  </div>
                  ${Math.abs(d.totalBs) >= 0.01 ? `<div class="font-mono-ve text-[11px] font-bold ${d.totalBs >= 0 ? "text-slate-600" : "text-rose-700"} mt-0.5">${d.totalBs < 0 ? "-" : ""}Bs. ${Math.abs(d.totalBs).toFixed(2)}</div>` : ""}
                </div>
                <span class="font-mono-ve text-sm font-extrabold ${d.totalUsd >= 0 ? "text-emerald-800" : "text-rose-700"} shrink-0">
                  ${d.totalUsd < 0 ? "-" : ""}$${Math.abs(d.totalUsd).toFixed(2)}
                </span>
              </summary>
              <div class="mt-2.5 pt-2 border-t border-slate-200/80 space-y-1.5 max-h-56 overflow-y-auto">
                ${d.movimientos.map((m) => `
                  <div class="p-2 rounded-lg bg-white border border-slate-200 flex items-center justify-between gap-2 text-[11px]">
                    <div class="min-w-0 flex-1">
                      <div class="font-bold text-slate-900 truncate">${escaparHtml(m.titulo)}</div>
                      <div class="text-[10px] text-slate-500 font-mono-ve truncate">
                        ${escaparHtml(m.hora)}${m.referencia ? ` • ${m.tipo === "gasto" ? "" : "Ref: "}${escaparHtml(m.referencia)}` : ""}${Math.abs(m.montoBs) >= 0.01 ? ` • ${m.montoBs < 0 ? "-" : ""}Bs. ${Math.abs(m.montoBs).toFixed(2)}` : ""}
                      </div>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                      ${m.comprobanteId
                        ? `<button type="button" data-compid="${encodeURIComponent(m.comprobanteId)}" data-title="${encodeURIComponent(m.titulo)}" class="btn-ver-cap-caja px-2 py-0.5 rounded-lg bg-emerald-700 text-white text-[10px] font-extrabold cursor-pointer">👁 Ver</button>`
                        : (digital && m.tipo !== "gasto" ? `<span class="text-[10px] font-bold text-amber-700">Sin capture</span>` : "")}
                      <span class="font-mono-ve font-extrabold ${m.montoUsd >= 0 ? "text-emerald-700" : "text-rose-700"}">
                        ${m.montoUsd >= 0 ? "+" : "-"}$${Math.abs(m.montoUsd).toFixed(2)}
                      </span>
                    </div>
                  </div>
                `).join("")}
              </div>
            </details>
          `;
        }).join("")
      : `<div class="text-xs text-slate-400 py-3 col-span-full text-center">Sin movimientos registrados en la jornada actual.</div>`;

    root.querySelector("#badgeAbonosCaja").textContent = String(abonosHoy.length);
    root.querySelector("#listaAbonosCaja").innerHTML = abonosHoy.length
      ? abonosHoy.map((a) => `
        <div class="p-2.5 rounded-xl bg-sky-50/70 border border-sky-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap font-extrabold text-slate-900">
              <span>${escaparHtml(a.clienteNombre)} • <span class="font-mono-ve text-sky-900">Nota #${escaparHtml(a.folio)}</span></span>
              ${a.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(a.comprobanteId)}" data-title="${encodeURIComponent(`Abono Nota #${a.folio}`)}" class="btn-ver-cap-caja px-2 py-0.5 rounded-lg bg-white border border-sky-300 text-sky-900 text-[10px] font-extrabold cursor-pointer">👁 Comprobante</button>` : ""}
            </div>
            <div class="text-[11px] text-slate-600 font-mono-ve">
              ${escaparHtml(a.fechaHoraTxt)} • <strong>${escaparHtml(a.metodo)}</strong>${a.referencia ? ` (Ref: ${escaparHtml(a.referencia)})` : ""}${a.montoBs > 0 && esMetodoBs(a.metodo) ? ` • Bs. ${a.montoBs.toFixed(2)}` : ""}
            </div>
          </div>
          <div class="font-mono-ve text-sm font-extrabold text-emerald-700 shrink-0">+$${a.totalFisicoUsd.toFixed(2)}</div>
        </div>
      `).join("")
      : `<div class="text-xs text-slate-400 py-4 text-center">Sin abonos cobrados en esta jornada.</div>`;

    root.querySelector("#badgeGastosCaja").textContent = String(gastosHoy.length);
    root.querySelector("#listaGastosCaja").innerHTML = gastosHoy.length
      ? gastosHoy.map((g) => {
          const montoUsdVal = Number(g.montoUsd || 0);
          const montoUsdtVal = Number(g.montoUsdt || 0) > 0 ? Number(g.montoUsdt) : montoUsdVal;
          const montoBsVal = Number(g.montoBs || 0);
          const esBsOrig = g.monedaOriginal === "BS" || esMetodoBs(g.metodo);
          return `
            <div class="p-2.5 rounded-xl bg-amber-50/70 border border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex items-center gap-1.5 flex-wrap">
                  ${g.categoriaNombre ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-950">${escaparHtml(g.categoriaNombre)}</span>` : ""}
                  <span class="font-extrabold text-slate-900">${escaparHtml(g.motivo || "Salida de caja")}</span>
                  ${g.tieneCapture && g.comprobanteId ? `<button type="button" data-compid="${encodeURIComponent(g.comprobanteId)}" data-title="${encodeURIComponent(g.motivo || "Gasto")}" class="btn-ver-cap-caja px-2 py-0.5 rounded-lg bg-white border border-amber-300 text-amber-950 text-[10px] font-extrabold cursor-pointer">👁 Comprobante</button>` : ""}
                </div>
                <div class="text-[11px] text-slate-600 font-mono-ve">
                  ${escaparHtml(g.fechaHoraTxt || g.fechaIso || "")} • <strong>${escaparHtml(g.metodo)}</strong> • ${montoUsdtVal.toFixed(2)} USDT${montoBsVal > 0 ? ` • Bs. ${montoBsVal.toFixed(2)}` : ""} • por ${escaparHtml(g.usuario || "Admin")}
                </div>
              </div>
              <div class="text-right shrink-0">
                <div class="font-mono-ve text-sm font-extrabold text-rose-700">
                  ${esBsOrig && montoBsVal > 0 ? `-Bs. ${montoBsVal.toFixed(2)}` : `-$${montoUsdVal.toFixed(2)}`}
                </div>
                <div class="font-mono-ve text-[10px] font-bold text-slate-500">
                  ${esBsOrig && montoBsVal > 0 ? `-$${montoUsdVal.toFixed(2)} BCV • -${montoUsdtVal.toFixed(2)} USDT` : `-${montoUsdtVal.toFixed(2)} USDT`}
                </div>
              </div>
            </div>
          `;
        }).join("")
      : `<div class="text-xs text-slate-400 py-4 text-center">Sin salidas registradas en esta jornada.</div>`;
  }

  wrapEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-ver-cap-caja");
    if (!btn) return;
    abrirVisorComprobante(
      decodeURIComponent(btn.dataset.compid || ""),
      decodeURIComponent(btn.dataset.title || "Comprobante")
    );
  });

  root.querySelector("#btnCerrarCaja").addEventListener("click", async () => {
    const abiertas = todasNotas.filter((n) => !n.anulada && !n.cierreId);
    const abonosAbiertos = obtenerAbonosJornada(todasNotas);
    const gastosAbiertos = todosGastos.filter((g) => !g.cierreId);

    if (!abiertas.length && !abonosAbiertos.length && !gastosAbiertos.length) {
      return alert("No hay notas, abonos ni salidas abiertas en la jornada actual para cerrar.");
    }

    const tasas = getTasaActiva(state);
    const totalVentas = abiertas.reduce((acc, n) => acc + Number(n.totalUsd || 0), 0);
    const totalDeliveries = abiertas.reduce((acc, n) => acc + Number(n.envio?.montoEnvioUsd ?? n.montoEnvioUsd ?? 0), 0);
    const totalUtilidad = abiertas.reduce((acc, n) => acc + Number(n.utilidadUsd || 0), 0);
    const pagosVentas = abiertas.reduce(
      (acc, n) => acc + (
        Array.isArray(n.pagos)
          ? n.pagos.reduce((s, p) => (p.usandoSaldoFavor || p.metodo === "Saldo a Favor" ? s : s + Number(p.montoUsd || 0)), 0)
          : 0
      ),
      0
    );
    const totalAbonos = abonosAbiertos.filter((a) => !a.usandoSaldoFavor && a.metodo !== "Saldo a Favor").reduce((acc, a) => acc + a.totalFisicoUsd, 0);
    const totalGastos = gastosAbiertos.reduce((acc, g) => acc + Number(g.montoUsd || 0), 0);
    const netoCaja = Number((pagosVentas + totalAbonos - totalGastos).toFixed(2));
    const desgloseArr = calcularDesgloseDetallado(abiertas, abonosAbiertos, gastosAbiertos, tasas);
    const desglose = Object.fromEntries(desgloseArr.map((d) => [d.metodo, d.totalUsd]));

    if (!confirm(`¿Cerrar caja?\n• Notas facturadas: ${abiertas.length} ($${totalVentas.toFixed(2)}, cobros en notas: $${pagosVentas.toFixed(2)}, incl. $${totalDeliveries.toFixed(2)} entregas)\n• Abonos: ${abonosAbiertos.length} ($${totalAbonos.toFixed(2)})\n• Salidas: ${gastosAbiertos.length} (-$${totalGastos.toFixed(2)})\n• Neto real en caja: $${netoCaja.toFixed(2)}`)) {
      return;
    }

    const btn = root.querySelector("#btnCerrarCaja");
    btn.disabled = true;

    try {
      const now = Date.now();
      const fechaHoyIso = obtenerFechaLocalIso(now);
      const cierreId = `CIERRE-${fechaHoyIso}-${String(now).slice(-4)}`;
      const fechaHoraTxt = formatearFechaHora(now);
      const nuevaJornadaId = obtenerFechaLocalIso(now + 86400000);

      const operaciones = [];
      const notasConAbonosAbiertos = new Set(abonosAbiertos.map((a) => a.notaId));
      const idsNotasAActualizar = new Set([...abiertas.map((n) => n.id), ...notasConAbonosAbiertos]);

      for (const notaId of idsNotasAActualizar) {
        const nota = todasNotas.find((x) => x.id === notaId);
        if (!nota) continue;
        const patch = {};
        if (!nota.cierreId && !nota.anulada) {
          patch.cierreId = cierreId;
          patch.cerradoEnTs = now;
        }
        if (notasConAbonosAbiertos.has(notaId) && Array.isArray(nota.abonos)) {
          patch.abonos = nota.abonos.map((ab) => (ab.cierreId === null || ab.cierreId === undefined ? { ...ab, cierreId } : ab));
          patch.tieneAbonosSinCerrar = false;
        }
        if (Object.keys(patch).length) {
          operaciones.push({ ref: doc(refs.notasEntrega(), notaId), data: patch, merge: true });
        }
      }

      for (const g of gastosAbiertos) {
        operaciones.push({ ref: doc(refs.gastosCaja(), g.id), data: { cierreId, cerradoEnTs: now }, merge: true });
      }

      operaciones.push({
        ref: doc(refs.cierresCaja(), cierreId),
        data: {
          cierreId,
          fechaIso: fechaHoyIso,
          fechaHoraTxt,
          cerradoTs: now,
          cantidadNotas: abiertas.length,
          cantidadAbonos: abonosAbiertos.length,
          cantidadGastos: gastosAbiertos.length,
          totalVentasUsd: Number(totalVentas.toFixed(2)),
          totalPagosNotasUsd: Number(pagosVentas.toFixed(2)),
          totalDeliveriesUsd: Number(totalDeliveries.toFixed(2)),
          totalAbonosUsd: Number(totalAbonos.toFixed(2)),
          totalGastosUsd: Number(totalGastos.toFixed(2)),
          netoCajaUsd: netoCaja,
          totalUtilidadUsd: Number(totalUtilidad.toFixed(2)),
          desgloseMetodos: desglose,
          usuario: state.sesion?.usuario || "Administrador",
          creadoEn: serverTimestamp()
        },
        merge: false
      });

      operaciones.push({ ref: refs.empresaRef, data: { jornadaActivaId: nuevaJornadaId }, merge: true });

      await commitOperacionesEnLotes(operaciones);
      if (state.empresa) state.empresa.jornadaActivaId = nuevaJornadaId;

      alert(`Caja cerrada (${cierreId}). Puedes consultar el historial completo en 📁 Archivo.`);
    } catch (err) {
      alert("Error al cerrar caja: " + err.message);
    } finally {
      if (root.isConnected) btn.disabled = false;
    }
  });

  const onTasaChanged = () => {
    if (wrapEl.isConnected) pintarCierre();
  };
  window.addEventListener("ve-tasa-changed", onTasaChanged);

  function sincronizarDesdeLive() {
    if (!wrapEl.isConnected) return;
    todasNotas = state.live?.notasEntrega || todasNotas;
    todosGastos = state.live?.gastosCaja || todosGastos;
    cierres = [...(state.live?.cierresCaja || cierres)].sort((a, b) => Number(b.cerradoTs || 0) - Number(a.cerradoTs || 0));
    categoriasGastoLista = obtenerCategoriasGastoEmpresa(state.empresa);
    pintarCierre();
  }

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["notasEntrega", "gastosCaja", "cierresCaja", "empresa"], sincronizarDesdeLive)
    : null;

  const [notasInit, gastosInit, cierresInit] = await Promise.all([
    typeof state.obtenerNotas === "function" ? state.obtenerNotas() : getDocs(refs.notasEntrega()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
    typeof state.obtenerGastos === "function" ? state.obtenerGastos() : getDocs(refs.gastosCaja()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
    typeof state.obtenerCierres === "function" ? state.obtenerCierres() : getDocs(refs.cierresCaja()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
  ]);

  if (!wrapEl.isConnected) {
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
    return;
  }

  todasNotas = notasInit;
  todosGastos = gastosInit;
  cierres = [...cierresInit].sort((a, b) => Number(b.cerradoTs || 0) - Number(a.cerradoTs || 0));
  pintarCierre();

  return () => {
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
  };
}
