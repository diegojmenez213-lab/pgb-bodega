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

const DIAS_31_MS = 31 * 86400000;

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

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const usaDobleInventario = state.empresa?.modulos?.dobleInventario !== false;
  const fDetal = Number(state.empresa?.precios?.factorDetal) || 2.5;

  const tituloSub = usaDobleInventario
    ? "Calcula reposición en vivo según ventas reales de los últimos 30 días (sin anuladas) y sincroniza Planta real con Caja."
    : "Optimiza tu capital en vivo: te dice exactamente en qué modelos y tallas conviene invertir y dónde tienes dinero estancado (últimos 30 días).";

  root.innerHTML = `
    <div class="space-y-4 max-w-6xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Pedido Sugerido Inteligente</h1>
          <p class="text-xs text-slate-500">${tituloSub}</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button id="btnExportarPedidoExcel" type="button" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">
            ↓ Exportar Pedido a Excel
          </button>
          <button id="btnRecargarSug" type="button" class="px-3 py-2 rounded-xl bg-slate-950 text-white text-xs font-extrabold cursor-pointer">
            ↻ Sincronizar
          </button>
        </div>
      </div>

      <div class="ve-card p-3.5 space-y-3">
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">${usaDobleInventario ? "Proveedor" : "Categoría"}</label>
            <select id="sugFiltroProv" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold">
              <option value="">${usaDobleInventario ? "Todos los Proveedores" : "Todas las Categorías"}</option>
            </select>
          </div>
          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Cobertura deseada</label>
            <select id="sugDiasCob" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold">
              <option value="7">7 días</option>
              <option value="15" ${usaDobleInventario ? "selected" : ""}>15 días</option>
              <option value="30" ${!usaDobleInventario ? "selected" : ""}>30 días</option>
              <option value="45">45 días</option>
              <option value="60">60 días</option>
            </select>
          </div>
          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Buscar producto</label>
            <input id="sugBusq" type="text" placeholder="${usaDobleInventario ? "Código o descripción..." : "Modelo, talla, color, marca..."}" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />
          </div>
          ${usaDobleInventario ? `
            <div class="flex items-end pb-1.5">
              <label class="flex items-center gap-2 text-xs font-extrabold text-slate-700 cursor-pointer">
                <input id="sugSoloPlanta" type="checkbox" checked />
                Solo disponibles en Planta
              </label>
            </div>
          ` : `
            <div>
              <label class="text-[10px] font-extrabold uppercase text-emerald-800 block mb-1">Presupuesto de Compra ($)</label>
              <div class="flex gap-1.5">
                <input id="sugPresupuestoUsd" type="text" inputmode="decimal" placeholder="Ej: 1.500" class="w-full bg-emerald-50/50 border border-emerald-300 rounded-xl px-2.5 py-2 text-xs font-mono-ve font-extrabold text-right text-slate-900 outline-none focus:border-emerald-700" />
                <button id="btnAplicarPresupuesto" type="button" class="px-3 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-extrabold cursor-pointer shrink-0">
                  Ajustar
                </button>
              </div>
            </div>
          `}
        </div>

        ${!usaDobleInventario ? `
          <div id="bannerPresupuestoActivo" class="hidden p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span id="txtPresupuestoActivo" class="font-bold text-emerald-950"></span>
            <button id="btnResetPresupuesto" type="button" class="text-[11px] font-extrabold text-rose-700 hover:underline cursor-pointer">
              Restaurar cantidades sugeridas
            </button>
          </div>
        ` : ""}
      </div>

      <div id="resumenExplicacionSug" class="ve-card border-sky-200 bg-sky-50/40 p-3.5 space-y-2 text-xs text-slate-800">
        <div class="font-extrabold text-sky-950">${usaDobleInventario ? "Análisis del Inventario (Últimos 30 días)" : "Asesor de Inversión y Rotación (Últimos 30 días)"}</div>
        <div id="txtExplicacionSug" class="leading-relaxed text-slate-700">Calculando rotación...</div>
        <div id="kpiGridSug" class="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1"></div>
      </div>

      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <button type="button" data-tab="pedir" class="btn-tab-sug p-2.5 rounded-xl border-2 text-left cursor-pointer bg-slate-950 text-white border-slate-950">
          <div class="text-[10px] font-extrabold uppercase opacity-80">${usaDobleInventario ? "Pedir Hoy" : "🔥 Reponer / Invertir"}</div>
          <div id="cntTabPedir" class="font-mono-ve text-base font-extrabold">0</div>
        </button>
        ${usaDobleInventario ? `
          <button type="button" data-tab="agotados_planta" class="btn-tab-sug p-2.5 rounded-xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200">
            <div class="text-[10px] font-extrabold uppercase text-rose-700">Agotados en Planta</div>
            <div id="cntTabAgotados" class="font-mono-ve text-base font-extrabold text-rose-700">0</div>
          </button>
          <button type="button" data-tab="mantener" class="btn-tab-sug p-2.5 rounded-xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200">
            <div class="text-[10px] font-extrabold uppercase text-emerald-700">Stock Saludable</div>
            <div id="cntTabMantener" class="font-mono-ve text-base font-extrabold text-emerald-700">0</div>
          </button>
          <button type="button" data-tab="sin_movimiento" class="btn-tab-sug p-2.5 rounded-xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200">
            <div class="text-[10px] font-extrabold uppercase text-slate-500">Sin Movimiento (30d)</div>
            <div id="cntTabSinMov" class="font-mono-ve text-base font-extrabold text-slate-600">0</div>
          </button>
        ` : `
          <button type="button" data-tab="estancado" class="btn-tab-sug p-2.5 rounded-xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200">
            <div class="text-[10px] font-extrabold uppercase text-rose-700">🧊 Capital Estancado</div>
            <div id="cntTabEstancado" class="font-mono-ve text-base font-extrabold text-rose-700">0</div>
          </button>
          <button type="button" data-tab="mantener" class="btn-tab-sug p-2.5 rounded-xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200">
            <div class="text-[10px] font-extrabold uppercase text-emerald-700">✓ Stock Saludable</div>
            <div id="cntTabMantener" class="font-mono-ve text-base font-extrabold text-emerald-700">0</div>
          </button>
          <button type="button" data-tab="sin_movimiento" class="btn-tab-sug p-2.5 rounded-xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200">
            <div class="text-[10px] font-extrabold uppercase text-slate-500">Agotados Sin Venta</div>
            <div id="cntTabSinMov" class="font-mono-ve text-base font-extrabold text-slate-600">0</div>
          </button>
        `}
      </div>

      <div id="listaSugerido" class="space-y-2">
        <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">Analizando ventas e inventario...</div>
      </div>
    </div>
  `;

  let catalogo = [];
  let notas = [];
  let tabActiva = "pedir";
  let cargando = false;
  let cantPedirManual = new Map();
  let presupuestoAplicadoInfo = "";
  let analisisActual = {
    pedir: [],
    agotados_planta: [],
    estancado: [],
    mantener: [],
    sin_movimiento: []
  };

  const provEl = root.querySelector("#sugFiltroProv");
  const cobEl = root.querySelector("#sugDiasCob");
  const busqEl = root.querySelector("#sugBusq");
  const soloPlantaEl = root.querySelector("#sugSoloPlanta");
  const presupuestoEl = root.querySelector("#sugPresupuestoUsd");
  const listaEl = root.querySelector("#listaSugerido");
  const btnRecargarEl = root.querySelector("#btnRecargarSug");

  if (presupuestoEl) {
    presupuestoEl.addEventListener("focus", () => fijarCursorAlFinal(presupuestoEl));
    presupuestoEl.addEventListener("click", () => fijarCursorAlFinal(presupuestoEl));
    presupuestoEl.addEventListener("input", () => {
      if (!presupuestoEl.value.trim()) return;
      formatearTextoEnInputConComa(presupuestoEl);
    });
  }

  function poblarSelectorFiltro() {
    if (!root.isConnected) return;
    const campo = usaDobleInventario ? "proveedor" : "categoria";
    const valores = Array.from(
      new Set(catalogo.map((p) => String(p[campo] || "").trim().toUpperCase()).filter((x) => x && x !== "SIN CATEGORÍA"))
    ).sort((a, b) => a.localeCompare(b, "es"));

    const prevVal = provEl.value;
    const lblTodos = usaDobleInventario
      ? `Todos los Proveedores (${valores.length})`
      : `Todas las Categorías (${valores.length})`;
    provEl.innerHTML =
      `<option value="">${lblTodos}</option>` +
      valores.map((v) => `<option value="${escaparHtml(v)}">${escaparHtml(v)}</option>`).join("");
    if (prevVal && valores.includes(prevVal)) provEl.value = prevVal;
  }

  function calcularAnalisis() {
    if (!root.isConnected) return;
    const diasCob = Math.max(1, parseInt(cobEl.value, 10) || (usaDobleInventario ? 15 : 30));
    const filtroSel = provEl.value;
    const q = normalizarTexto(busqEl.value);
    const soloDispPlanta = usaDobleInventario ? Boolean(soloPlantaEl?.checked) : false;
    const limite30d = Date.now() - 30 * 86400000;

    const prodPorId = new Map();
    const prodPorCodigo = new Map();
    for (const p of catalogo) {
      prodPorId.set(p.id, p);
      const cod = String(p.codigo || "").trim().toUpperCase();
      if (cod && !prodPorCodigo.has(cod)) prodPorCodigo.set(cod, p);
    }

    const ventasPorProd = new Map();
    let notasValidas30d = 0;

    for (const n of notas) {
      if (!n || n.anulada) continue;
      const ts = obtenerTsNota(n);
      if (ts < limite30d) continue;
      notasValidas30d++;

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
          vendidos30d: 0,
          ventasUsd30d: 0,
          utilidadUsd30d: 0,
          frecuenciaNotas: 0,
          ultimaVentaValidaTs: 0
        };

        rec.vendidos30d += cant;
        rec.ventasUsd30d = Number((rec.ventasUsd30d + ventaLinea).toFixed(2));
        rec.utilidadUsd30d = Number((rec.utilidadUsd30d + utilLinea).toFixed(2));
        if (!vistosEnEstaNota.has(pid)) {
          rec.frecuenciaNotas += 1;
          vistosEnEstaNota.add(pid);
        }
        if (ts > rec.ultimaVentaValidaTs) rec.ultimaVentaValidaTs = ts;

        ventasPorProd.set(pid, rec);
      }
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
      if (q) {
        const txt = normalizarTexto(
          `${p.codigo || ""} ${p.descripcion || ""} ${p.marca || ""} ${p.talla || ""} ${p.colorProducto || ""} ${p.categoria || ""} ${p.proveedor || ""}`
        );
        if (!txt.includes(q)) continue;
      }

      const v = ventasPorProd.get(p.id) || {
        vendidos30d: 0,
        ventasUsd30d: 0,
        utilidadUsd30d: 0,
        frecuenciaNotas: 0,
        ultimaVentaValidaTs: 0
      };

      const stockAlmacen = Math.max(0, Number(p.stockAlmacen || 0));
      const stockPlanta = Math.max(0, Number(p.stockPlanta || 0));
      const plantaSinStock = Boolean(p.plantaSinStock);
      const costoUsd = Math.max(0, Number(p.costoUsd || 0));
      const precioFijo = Number(p.precioVentaUsdt || p.precioVentaFijoUsd || 0);
      const precioVentaRef = precioFijo > 0 ? precioFijo : Number((costoUsd * fDetal).toFixed(2));
      const gananciaUnitRef = Math.max(0, Number((precioVentaRef - costoUsd).toFixed(2)));
      const capitalCongeladoUsd = Number((stockAlmacen * costoUsd).toFixed(2));

      const ritmoDiario = v.vendidos30d / 30;
      const objetivoUnidades = v.vendidos30d > 0 ? Math.ceil(ritmoDiario * diasCob) : 0;
      const pedirNecesario = Math.max(0, objetivoUnidades - stockAlmacen);
      const diasStockActual = ritmoDiario > 0 ? Number((stockAlmacen / ritmoDiario).toFixed(1)) : null;

      if (v.vendidos30d <= 0) {
        if (!usaDobleInventario && stockAlmacen > 0) {
          estancado.push({
            ...p,
            ...v,
            stockAlmacen,
            stockPlanta,
            plantaSinStock,
            costoUsd,
            precioVentaRef,
            gananciaUnitRef,
            capitalCongeladoUsd,
            ritmoDiario: 0,
            objetivoUnidades: 0,
            pedirNecesario: 0,
            pedirFinal: 0,
            diasStockActual: null,
            motivo: `Tienes ${stockAlmacen} und sin vender en 30 días ($${formatearMilesComa(capitalCongeladoUsd)} de capital congelado). No volver a pedir; conviene liquidar o promocionar.`
          });
        } else {
          sin_movimiento.push({
            ...p,
            ...v,
            stockAlmacen,
            stockPlanta,
            plantaSinStock,
            costoUsd,
            precioVentaRef,
            gananciaUnitRef,
            capitalCongeladoUsd,
            ritmoDiario: 0,
            objetivoUnidades: 0,
            pedirNecesario: 0,
            pedirFinal: 0,
            diasStockActual: null,
            motivo: stockAlmacen > 0
              ? `Sin ventas en los últimos 30 días (${stockAlmacen} und en Almacén). No requiere reposición.`
              : `Agotado (0 stock) y sin ventas registradas en los últimos 30 días.`
          });
        }
        continue;
      }

      if (pedirNecesario <= 0) {
        mantener.push({
          ...p,
          ...v,
          stockAlmacen,
          stockPlanta,
          plantaSinStock,
          costoUsd,
          precioVentaRef,
          gananciaUnitRef,
          capitalCongeladoUsd,
          ritmoDiario,
          objetivoUnidades,
          pedirNecesario: 0,
          pedirFinal: 0,
          diasStockActual,
          motivo: `Stock saludable: vendiste ${v.vendidos30d} und en 30 días y tus ${stockAlmacen} und actuales cubren ~${diasStockActual} días (meta: ${diasCob}d).`
        });
        continue;
      }

      if (usaDobleInventario && soloDispPlanta && !plantaSinStock && stockPlanta <= 0) {
        agotados_planta.push({
          ...p,
          ...v,
          stockAlmacen,
          stockPlanta,
          plantaSinStock,
          costoUsd,
          precioVentaRef,
          gananciaUnitRef,
          capitalCongeladoUsd,
          ritmoDiario,
          objetivoUnidades,
          pedirNecesario,
          pedirFinal: 0,
          diasStockActual,
          motivo: `Necesitas ${pedirNecesario} und para cubrir ${diasCob} días (vendiste ${v.vendidos30d} und en 30d y tienes ${stockAlmacen} en Almacén), pero Planta reporta 0 disponibles.`
        });
        continue;
      }

      const sugeridoBase = usaDobleInventario && soloDispPlanta && !plantaSinStock
        ? Math.min(pedirNecesario, stockPlanta)
        : pedirNecesario;

      const cantEditada = cantPedirManual.has(p.id)
        ? Math.max(0, Number(cantPedirManual.get(p.id)))
        : sugeridoBase;

      const subtotalUsd = Number((cantEditada * costoUsd).toFixed(2));
      const gananciaProyectadaUsd = Number((cantEditada * gananciaUnitRef).toFixed(2));
      const esQuiebreUrgente = stockAlmacen <= 0;
      const scorePrioridad = (v.utilidadUsd30d > 0 ? v.utilidadUsd30d : v.vendidos30d * Math.max(1, gananciaUnitRef)) * (esQuiebreUrgente ? 1.5 : 1);

      let motivo = "";
      if (usaDobleInventario) {
        const limitadoPorPlanta = !plantaSinStock && stockPlanta > 0 && stockPlanta < pedirNecesario;
        motivo = `Vendiste ${v.vendidos30d} und en 30 días (${v.frecuenciaNotas} nota${v.frecuenciaNotas === 1 ? "" : "s"}). Almacén actual: ${stockAlmacen} und (~${diasStockActual}d). Necesitas ${pedirNecesario} und para ${diasCob}d` +
          (plantaSinStock
            ? ` (lista sin stock: confirmar disponibilidad con el proveedor).`
            : limitadoPorPlanta
              ? ` (topado a ${stockPlanta} und disponibles en Planta).`
              : stockPlanta <= 0
                ? ` (Planta en 0: consultar proveedor).`
                : `.`);
      } else {
        const tagUrgencia = esQuiebreUrgente
          ? "🚨 Agotado hoy con demanda activa."
          : `Quedan ${stockAlmacen} und (~${diasStockActual} días de cobertura).`;
        motivo = `${tagUrgencia} Vendiste ${v.vendidos30d} und en 30d (utilidad real: $${formatearMilesComa(v.utilidadUsd30d)}). Reponer ${pedirNecesario} und cubre ${diasCob}d y proyecta +$${formatearMilesComa(pedirNecesario * gananciaUnitRef)} de ganancia.`;
      }

      pedir.push({
        ...p,
        ...v,
        stockAlmacen,
        stockPlanta,
        plantaSinStock,
        costoUsd,
        precioVentaRef,
        gananciaUnitRef,
        capitalCongeladoUsd,
        ritmoDiario,
        objetivoUnidades,
        pedirNecesario,
        sugeridoBase,
        pedirFinal: cantEditada,
        subtotalUsd,
        gananciaProyectadaUsd,
        esQuiebreUrgente,
        scorePrioridad,
        diasStockActual,
        motivo
      });
    }

    if (usaDobleInventario) {
      pedir.sort((a, b) => b.vendidos30d - a.vendidos30d || b.pedirNecesario - a.pedirNecesario);
    } else {
      pedir.sort((a, b) => b.scorePrioridad - a.scorePrioridad || b.vendidos30d - a.vendidos30d);
    }
    agotados_planta.sort((a, b) => b.vendidos30d - a.vendidos30d || b.pedirNecesario - a.pedirNecesario);
    estancado.sort((a, b) => b.capitalCongeladoUsd - a.capitalCongeladoUsd || b.stockAlmacen - a.stockAlmacen);
    mantener.sort((a, b) => b.vendidos30d - a.vendidos30d);
    sin_movimiento.sort((a, b) => b.stockAlmacen - a.stockAlmacen || (a.descripcion || "").localeCompare(b.descripcion || "", "es"));

    analisisActual = { pedir, agotados_planta, estancado, mantener, sin_movimiento };

    const totalUndPedir = pedir.reduce((acc, x) => acc + Number(x.pedirFinal || 0), 0);
    const inversionEstimadaUsd = Number(
      pedir.reduce((acc, x) => acc + Number(x.pedirFinal || 0) * Number(x.costoUsd || 0), 0).toFixed(2)
    );
    const gananciaProyPedidoUsd = Number(
      pedir.reduce((acc, x) => acc + Number(x.pedirFinal || 0) * Number(x.gananciaUnitRef || 0), 0).toFixed(2)
    );
    const totalCapitalEstancadoUsd = Number(
      estancado.reduce((acc, x) => acc + Number(x.capitalCongeladoUsd || 0), 0).toFixed(2)
    );
    const totalVendidosGrupo = [...pedir, ...agotados_planta, ...mantener].reduce(
      (acc, x) => acc + Number(x.vendidos30d || 0),
      0
    );
    const top1 = [...pedir, ...agotados_planta, ...mantener].sort((a, b) => b.vendidos30d - a.vendidos30d)[0];

    root.querySelector("#cntTabPedir").textContent = String(pedir.length);
    if (usaDobleInventario) {
      root.querySelector("#cntTabAgotados").textContent = String(agotados_planta.length);
    } else {
      root.querySelector("#cntTabEstancado").textContent = String(estancado.length);
    }
    root.querySelector("#cntTabMantener").textContent = String(mantener.length);
    root.querySelector("#cntTabSinMov").textContent = String(sin_movimiento.length);

    if (usaDobleInventario) {
      const ambitoTxt = filtroSel ? `del proveedor <strong>${escaparHtml(filtroSel)}</strong>` : "de todos los proveedores";
      root.querySelector("#txtExplicacionSug").innerHTML =
        notasValidas30d === 0
          ? `Aún no hay ventas válidas registradas en los últimos 30 días. Cuando factures notas en Caja, aquí verás automáticamente qué reponer y cuánto invertir.`
          : `Se analizaron <strong>${notasValidas30d} nota(s) válida(s)</strong> de los últimos 30 días (${totalVendidosGrupo} und vendidas ${ambitoTxt}) para proyectar <strong>${diasCob} días</strong> de inventario. ` +
            `Se sugiere pedir <strong>${pedir.length} producto(s)</strong> (${totalUndPedir} und por <strong>$${formatearMilesComa(inversionEstimadaUsd)}</strong> costo)` +
            (agotados_planta.length ? `, hay <strong>${agotados_planta.length} producto(s) agotados en Planta</strong>` : "") +
            (top1 ? ` y tu mayor rotación es <strong>${escaparHtml(top1.codigo)}</strong> (${top1.vendidos30d} und).` : ".");

      root.querySelector("#kpiGridSug").innerHTML = `
        <div class="bg-white rounded-xl border border-slate-200 p-2.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Inversión Est. Pedido</div>
          <div class="font-mono-ve text-sm font-extrabold text-slate-950">$${formatearMilesComa(inversionEstimadaUsd)}</div>
        </div>
        <div class="bg-white rounded-xl border border-slate-200 p-2.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Unidades a Pedir</div>
          <div class="font-mono-ve text-sm font-extrabold text-emerald-700">${totalUndPedir} und</div>
        </div>
        <div class="bg-white rounded-xl border border-slate-200 p-2.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Agotados en Planta</div>
          <div class="font-mono-ve text-sm font-extrabold text-rose-700">${agotados_planta.length} ítems</div>
        </div>
        <div class="bg-white rounded-xl border border-slate-200 p-2.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Stock Saludable</div>
          <div class="font-mono-ve text-sm font-extrabold text-sky-900">${mantener.length} ítems</div>
        </div>
      `;
    } else {
      const bannerPres = root.querySelector("#bannerPresupuestoActivo");
      if (presupuestoAplicadoInfo) {
        root.querySelector("#txtPresupuestoActivo").textContent = presupuestoAplicadoInfo;
        bannerPres?.classList.remove("hidden");
      } else {
        bannerPres?.classList.add("hidden");
      }

      const topLabel = top1 ? `${top1.descripcion}${top1.talla ? ` T${top1.talla}` : ""}` : "";
      root.querySelector("#txtExplicacionSug").innerHTML =
        notasValidas30d === 0
          ? `Aún no hay ventas válidas registradas en los últimos 30 días. En cuanto factures en Caja, el sistema te dirá exactamente en qué modelos y tallas conviene reinvertir tu capital.`
          : `Con base en <strong>${notasValidas30d} venta(s)</strong> (${totalVendidosGrupo} und) de los últimos 30 días para cubrir <strong>${diasCob} días</strong>: conviene invertir <strong>$${formatearMilesComa(inversionEstimadaUsd)}</strong> en <strong>${totalUndPedir} und</strong> (ganancia proyectada: <strong class="text-emerald-700">+$${formatearMilesComa(gananciaProyPedidoUsd)}</strong>). ` +
            (totalCapitalEstancadoUsd > 0
              ? `Tienes <strong class="text-rose-700">$${formatearMilesComa(totalCapitalEstancadoUsd)} congelados</strong> en ${estancado.length} variante(s) sin movimiento — evita recomprar esos modelos hasta rotarlos.`
              : "") +
            (top1 ? ` Mayor rotación: <strong>${escaparHtml(topLabel)}</strong> (${top1.vendidos30d} und).` : "");

      root.querySelector("#kpiGridSug").innerHTML = `
        <div class="bg-white rounded-xl border border-slate-200 p-2.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Inversión del Pedido</div>
          <div class="font-mono-ve text-sm font-extrabold text-slate-950">$${formatearMilesComa(inversionEstimadaUsd)}</div>
        </div>
        <div class="bg-white rounded-xl border border-emerald-200 p-2.5">
          <div class="text-[10px] font-extrabold uppercase text-emerald-700">Ganancia Proyectada</div>
          <div class="font-mono-ve text-sm font-extrabold text-emerald-700">+$${formatearMilesComa(gananciaProyPedidoUsd)}</div>
        </div>
        <div class="bg-white rounded-xl border border-rose-200 p-2.5">
          <div class="text-[10px] font-extrabold uppercase text-rose-700">Capital Estancado (30d)</div>
          <div class="font-mono-ve text-sm font-extrabold text-rose-700">$${formatearMilesComa(totalCapitalEstancadoUsd)}</div>
        </div>
        <div class="bg-white rounded-xl border border-slate-200 p-2.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Unidades a Pedir</div>
          <div class="font-mono-ve text-sm font-extrabold text-sky-900">${totalUndPedir} und</div>
        </div>
      `;
    }
  }

  function actualizarTabsUI() {
    root.querySelectorAll(".btn-tab-sug").forEach((btn) => {
      const activo = btn.dataset.tab === tabActiva;
      btn.className = activo
        ? "btn-tab-sug p-2.5 rounded-xl border-2 text-left cursor-pointer bg-slate-950 text-white border-slate-950"
        : "btn-tab-sug p-2.5 rounded-xl border-2 text-left cursor-pointer bg-white text-slate-800 border-slate-200 hover:border-slate-400";
    });
  }

  function renderLista() {
    if (!root.isConnected) return;
    actualizarTabsUI();
    const items = analisisActual[tabActiva] || [];

    if (!items.length) {
      const vacios = {
        pedir: "No hay productos sugeridos para pedir con los filtros actuales.",
        agotados_planta: "No hay productos con demanda agotados en Planta.",
        estancado: "¡Excelente! No tienes capital estancado sin ventas en los últimos 30 días.",
        mantener: "No hay productos en estado de stock saludable en este filtro.",
        sin_movimiento: "No hay productos agotados sin movimiento en este filtro."
      };
      listaEl.innerHTML = `<div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">${vacios[tabActiva] || "Sin registros."}</div>`;
      return;
    }

    const mostrarInputPedir = tabActiva === "pedir";
    const mostrarInputPlanta = usaDobleInventario && (tabActiva === "pedir" || tabActiva === "agotados_planta");

    listaEl.innerHTML = items.slice(0, 150).map((it) => {
      let bloquePlanta = "";
      if (usaDobleInventario) {
        bloquePlanta = it.plantaSinStock
          ? `
            <div class="text-center px-2.5 py-1 rounded-lg bg-sky-50/70 border border-sky-200">
              <div class="text-[9px] font-extrabold uppercase text-sky-800">Planta</div>
              <div class="text-[11px] font-extrabold text-sky-700 whitespace-nowrap">Sin stock</div>
            </div>
          `
          : (mostrarInputPlanta
              ? `
                <div class="text-center px-2 py-1 rounded-lg bg-sky-50/70 border border-sky-200">
                  <label class="text-[9px] font-extrabold uppercase text-sky-900 block">Planta Real</label>
                  <input
                    type="number"
                    inputmode="numeric"
                    min="0"
                    value="${it.stockPlanta}"
                    title="Al cambiar este número se guarda en tu catálogo para Caja y Cotizaciones"
                    class="inp-planta-real w-14 bg-white border border-sky-300 rounded-md px-1 py-0.5 text-xs font-mono-ve font-extrabold text-center text-sky-950"
                  />
                </div>
              `
              : `
                <div class="text-center px-2 py-1 rounded-lg bg-sky-50/50 border border-sky-200">
                  <div class="text-[9px] font-extrabold uppercase text-sky-800">Planta</div>
                  <div class="font-mono-ve text-xs font-extrabold text-sky-900">${it.stockPlanta}</div>
                </div>
              `);
      }

      const bloqueEstancado = !usaDobleInventario && tabActiva === "estancado"
        ? `
          <div class="text-right px-2.5 py-1 rounded-lg bg-rose-50 border border-rose-200">
            <div class="text-[9px] font-extrabold uppercase text-rose-700">Congelado</div>
            <div class="font-mono-ve text-xs font-extrabold text-rose-800">$${formatearMilesComa(it.capitalCongeladoUsd)}</div>
          </div>
        `
        : "";

      return `
        <div class="ve-card p-3.5 space-y-2 ${!usaDobleInventario && it.esQuiebreUrgente && tabActiva === "pedir" ? "border-rose-300 bg-rose-50/20" : ""}" data-pid="${encodeURIComponent(it.id)}">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="font-mono-ve text-xs font-extrabold text-slate-950">${escaparHtml(it.codigo || it.id)}</span>
                ${it.talla ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-100 text-violet-900">Talla: ${escaparHtml(it.talla)}</span>` : ""}
                ${it.colorProducto ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(it.colorProducto)}</span>` : ""}
                ${usaDobleInventario && it.proveedor ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-50 border border-sky-200 text-sky-900">${escaparHtml(it.proveedor)}</span>` : ""}
                ${!usaDobleInventario && it.categoria && it.categoria !== "SIN CATEGORÍA" ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">${escaparHtml(it.categoria)}</span>` : ""}
                <span class="text-[10px] font-mono-ve font-extrabold px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-900">Costo: $${formatearMilesComa(it.costoUsd)}</span>
                ${!usaDobleInventario ? `<span class="text-[10px] font-mono-ve font-bold px-2 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-900">Venta: $${formatearMilesComa(it.precioVentaRef)}</span>` : ""}
                ${it.vendidos30d > 0 ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">Vendidos 30d: ${it.vendidos30d}</span>` : ""}
              </div>
              <div class="text-xs font-bold text-slate-800 mt-0.5">${escaparHtml(it.descripcion || "")}</div>
              <div class="text-[11px] text-slate-600 mt-1 leading-snug">${escaparHtml(it.motivo)}</div>
            </div>

            <div class="flex flex-wrap items-center gap-2 shrink-0">
              <div class="text-center px-2 py-1 rounded-lg bg-slate-50 border border-slate-200">
                <div class="text-[9px] font-extrabold uppercase text-slate-400">${usaDobleInventario ? "Almacén" : "Stock"}</div>
                <div class="font-mono-ve text-xs font-extrabold ${it.stockAlmacen > 0 ? "text-emerald-700" : "text-rose-600"}">${it.stockAlmacen}</div>
              </div>

              ${bloquePlanta}
              ${bloqueEstancado}

              ${mostrarInputPedir ? `
                <div class="text-center px-2 py-1 rounded-lg bg-emerald-50 border border-emerald-300">
                  <label class="text-[9px] font-extrabold uppercase text-emerald-900 block">Pedir</label>
                  <input
                    type="number"
                    inputmode="numeric"
                    min="0"
                    value="${it.pedirFinal}"
                    class="inp-cant-pedir w-14 bg-white border border-emerald-400 rounded-md px-1 py-0.5 text-xs font-mono-ve font-extrabold text-center text-emerald-950"
                  />
                </div>
                <div class="text-right min-w-[74px]">
                  <div class="text-[9px] font-extrabold uppercase text-slate-400">Inversión</div>
                  <div class="txt-sub-pedir font-mono-ve text-xs font-extrabold text-slate-950">$${formatearMilesComa(it.subtotalUsd)}</div>
                  ${!usaDobleInventario ? `<div class="txt-gan-pedir font-mono-ve text-[10px] font-bold text-emerald-700">+$${formatearMilesComa(it.gananciaProyectadaUsd)}</div>` : ""}
                </div>
              ` : ""}
            </div>
          </div>
          <div class="msg-sync-planta hidden text-[10px] font-extrabold text-emerald-700"></div>
        </div>
      `;
    }).join("") +
    (items.length > 150 ? `<div class="text-[11px] text-center text-slate-400 font-bold py-2">Mostrando 150 de ${items.length}. Usa el filtro o el buscador.</div>` : "");
  }

  function recalcularYRenderizar() {
    if (!root.isConnected) return;
    calcularAnalisis();
    renderLista();
  }

  if (!usaDobleInventario) {
    root.querySelector("#btnAplicarPresupuesto")?.addEventListener("click", () => {
      const maxPresupuesto = parsearNumeroConComa(presupuestoEl?.value);
      if (maxPresupuesto <= 0) {
        return alert("Ingresa un presupuesto en USD mayor a 0 (ej. 1.500).");
      }

      cantPedirManual.clear();
      calcularAnalisis();
      const candidatos = analisisActual.pedir || [];
      if (!candidatos.length) {
        return alert("No hay productos sugeridos en 'Reponer / Invertir' para distribuir el presupuesto.");
      }

      let restante = maxPresupuesto;
      let totalUndsAsig = 0;
      let totalProdsAsig = 0;

      for (const it of candidatos) {
        const costo = Number(it.costoUsd || 0);
        const deseado = Math.max(0, Number(it.pedirNecesario || 0));
        if (costo <= 0 || deseado <= 0) {
          cantPedirManual.set(it.id, 0);
          continue;
        }
        const maxPuede = Math.floor(restante / costo);
        const asignar = Math.min(deseado, maxPuede);
        cantPedirManual.set(it.id, asignar);
        if (asignar > 0) {
          restante = Number((restante - asignar * costo).toFixed(2));
          totalUndsAsig += asignar;
          totalProdsAsig++;
        }
      }

      const invertido = Number((maxPresupuesto - restante).toFixed(2));
      presupuestoAplicadoInfo = `💰 Presupuesto de $${formatearMilesComa(maxPresupuesto)} distribuido: $${formatearMilesComa(invertido)} en ${totalProdsAsig} variante(s) (${totalUndsAsig} und) priorizando mayor ganancia y urgencia.`;
      tabActiva = "pedir";
      recalcularYRenderizar();
    });

    root.querySelector("#btnResetPresupuesto")?.addEventListener("click", () => {
      cantPedirManual.clear();
      presupuestoAplicadoInfo = "";
      if (presupuestoEl) presupuestoEl.value = "";
      recalcularYRenderizar();
    });
  }

  listaEl.addEventListener("input", (e) => {
    const card = e.target.closest("[data-pid]");
    if (!card) return;
    const pid = decodeURIComponent(card.dataset.pid || "");

    if (e.target.classList.contains("inp-cant-pedir")) {
      const val = Math.max(0, parseInt(e.target.value, 10) || 0);
      cantPedirManual.set(pid, val);
      const item = analisisActual.pedir.find((x) => x.id === pid);
      if (item) {
        item.pedirFinal = val;
        item.subtotalUsd = Number((val * item.costoUsd).toFixed(2));
        item.gananciaProyectadaUsd = Number((val * item.gananciaUnitRef).toFixed(2));
        const subEl = card.querySelector(".txt-sub-pedir");
        if (subEl) subEl.textContent = `$${formatearMilesComa(item.subtotalUsd)}`;
        const ganEl = card.querySelector(".txt-gan-pedir");
        if (ganEl) ganEl.textContent = `+$${formatearMilesComa(item.gananciaProyectadaUsd)}`;
      }
      calcularAnalisis();
    }
  });

  listaEl.addEventListener("change", async (e) => {
    if (!usaDobleInventario || !e.target.classList.contains("inp-planta-real")) return;
    const card = e.target.closest("[data-pid]");
    if (!card) return;
    const pid = decodeURIComponent(card.dataset.pid || "");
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

  root.querySelector("#btnExportarPedidoExcel").addEventListener("click", async () => {
    const listaExport = (analisisActual.pedir || []).filter((x) => Number(x.pedirFinal || 0) > 0);
    if (!listaExport.length) {
      return alert("No hay productos con cantidad mayor a 0 para exportar.");
    }

    try {
      const XLSX = await cargarSheetJS();
      const totalUnd = listaExport.reduce((acc, x) => acc + Number(x.pedirFinal || 0), 0);
      const totalCosto = Number(
        listaExport.reduce((acc, x) => acc + Number(x.pedirFinal || 0) * Number(x.costoUsd || 0), 0).toFixed(2)
      );
      const totalGanProy = Number(
        listaExport.reduce((acc, x) => acc + Number(x.pedirFinal || 0) * Number(x.gananciaUnitRef || 0), 0).toFixed(2)
      );

      let filas = [];
      if (usaDobleInventario) {
        filas = listaExport.map((it) => ({
          Proveedor: it.proveedor || "GENERAL",
          Codigo: it.codigo || it.id,
          Descripcion: it.descripcion || "",
          "Costo USD": Number(it.costoUsd.toFixed(2)),
          "Vendidos 30d": it.vendidos30d,
          "Stock Almacen": it.stockAlmacen,
          "Planta Real": it.plantaSinStock ? "Sin stock" : it.stockPlanta,
          "Cantidad a Pedir": it.pedirFinal,
          "Subtotal Costo USD": Number((it.pedirFinal * it.costoUsd).toFixed(2))
        }));
        filas.push({
          Proveedor: "TOTAL",
          Codigo: "",
          Descripcion: `${listaExport.length} producto(s)`,
          "Costo USD": "",
          "Vendidos 30d": "",
          "Stock Almacen": "",
          "Planta Real": "",
          "Cantidad a Pedir": totalUnd,
          "Subtotal Costo USD": totalCosto
        });
      } else {
        filas = listaExport.map((it) => ({
          Categoria: it.categoria || "",
          Marca: it.marca || "",
          Modelo: it.descripcion || "",
          Talla: it.talla || "",
          Color: it.colorProducto || "",
          Codigo: it.codigo || it.id,
          "Costo USD": Number(it.costoUsd.toFixed(2)),
          "Venta USD": Number(it.precioVentaRef.toFixed(2)),
          "Vendidos 30d": it.vendidos30d,
          "Stock Actual": it.stockAlmacen,
          "Cantidad a Pedir": it.pedirFinal,
          "Inversion Costo USD": Number((it.pedirFinal * it.costoUsd).toFixed(2)),
          "Ganancia Proyectada USD": Number((it.pedirFinal * it.gananciaUnitRef).toFixed(2))
        }));
        filas.push({
          Categoria: "TOTAL",
          Marca: "",
          Modelo: `${listaExport.length} variante(s)`,
          Talla: "",
          Color: "",
          Codigo: "",
          "Costo USD": "",
          "Venta USD": "",
          "Vendidos 30d": "",
          "Stock Actual": "",
          "Cantidad a Pedir": totalUnd,
          "Inversion Costo USD": totalCosto,
          "Ganancia Proyectada USD": totalGanProy
        });
      }

      const ws = XLSX.utils.json_to_sheet(filas);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Pedido Sugerido");

      const tag = (provEl.value || "TODOS").replace(/[^A-Z0-9]+/gi, "_");
      XLSX.writeFile(wb, `Pedido_Sugerido_${tag}_${obtenerFechaLocalIso()}.xlsx`);
    } catch (err) {
      alert("Error generando el Excel: " + err.message);
    }
  });

  provEl.addEventListener("change", () => {
    cantPedirManual.clear();
    presupuestoAplicadoInfo = "";
    recalcularYRenderizar();
  });
  cobEl.addEventListener("change", () => {
    cantPedirManual.clear();
    presupuestoAplicadoInfo = "";
    recalcularYRenderizar();
  });
  busqEl.addEventListener("input", recalcularYRenderizar);
  soloPlantaEl?.addEventListener("change", recalcularYRenderizar);
  btnRecargarEl.addEventListener("click", () => cargarDatos(true));

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["catalogo", "notasEntrega"], () => {
        if (!root.isConnected) return;
        catalogo = state.live?.catalogo || catalogo;
        const hace31Dias = Date.now() - DIAS_31_MS;
        notas = (state.live?.notasEntrega || []).filter((n) => obtenerTsNota(n) >= hace31Dias);
        poblarSelectorFiltro();
        recalcularYRenderizar();
      })
    : null;

  async function cargarDatos(forzar = false) {
    if (cargando) return;
    cargando = true;
    btnRecargarEl.disabled = true;
    btnRecargarEl.textContent = "↻ ...";

    try {
      const hace31Dias = Date.now() - DIAS_31_MS;
      const [listaCat, listaNotasRaw] = await Promise.all([
        typeof state.obtenerCatalogo === "function"
          ? state.obtenerCatalogo({ forzar })
          : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerNotas === "function"
          ? state.obtenerNotas({ forzar })
          : getDocs(query(refs.notasEntrega(), where("creadoTs", ">=", hace31Dias))).then((s) =>
              s.docs.map((d) => ({ id: d.id, ...d.data() }))
            )
      ]);

      if (!root.isConnected) return;

      catalogo = listaCat;
      notas = listaNotasRaw.filter((n) => obtenerTsNota(n) >= hace31Dias);
      cantPedirManual.clear();
      presupuestoAplicadoInfo = "";
      poblarSelectorFiltro();
      recalcularYRenderizar();
    } catch (err) {
      if (!root.isConnected) return;
      root.querySelector("#txtExplicacionSug").textContent = "Error al cargar ventas e inventario.";
      listaEl.innerHTML = `
        <div class="ve-card text-center py-10 space-y-3">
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
        btnRecargarEl.textContent = "↻ Sincronizar";
      }
    }
  }

  await cargarDatos(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
  };
}
