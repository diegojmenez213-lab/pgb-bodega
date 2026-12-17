// venezuela/modules/caja-pos.js
import {
  db,
  getTenantRefs,
  doc,
  getDocs,
  setDoc,
  query,
  where,
  runTransaction,
  increment,
  normalizarIdVE,
  serverTimestamp,
  obtenerFechaLocalIso,
  procesarArchivoComprobante
} from "../core/db.js";

const BORRADOR_POS_MEMORIA = new Map();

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

function normalizarTextoComparacion(str = "") {
  return String(str || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function construirClaveVariantePrecio(item = {}) {
  const cod = String(item.codigo || item.prodId || item.id || "").trim().toUpperCase();
  const talla = String(item.talla || "").trim().toUpperCase();
  const color = String(item.colorProducto || "").trim().toUpperCase();
  return [cod, talla, color].filter(Boolean).join("__");
}

function extraerBaseUsdtDesdePrecioYCanal(precio, canal = "USDT") {
  const p = Number(precio || 0);
  if (p <= 0) return 0;
  if (canal === "BCV") return Math.max(0, redondear2(p - 10));
  if (canal === "EUR") return Math.max(0, redondear2(p - 5));
  return redondear2(p);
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

function esMetodoEfectivoUsd(metodo = "") {
  return String(metodo || "").toLowerCase() === "efectivo usd";
}

function esMetodoDivisaUsd(metodo = "") {
  const m = String(metodo || "").toLowerCase();
  return m === "efectivo usd" || m === "zelle" || m === "binance usdt" || m === "usdt";
}

function tasaCanalVentaBs(canal, tasas) {
  const bcv = Number(tasas.bcvActiva || tasas.bcvHoy || 0);
  const usdt = Number(tasas.usdtActiva || tasas.usdt || 0);
  const eur = Number(tasas.eurActiva || tasas.eur || 0);
  if (canal === "EUR") return eur > 0 ? eur : (bcv || usdt);
  if (canal === "BCV") return bcv > 0 ? bcv : usdt;
  return usdt > 0 ? usdt : bcv;
}

function tasaModoBsEspecifico(modoBs, canalDefault, tasas) {
  const bcv = Number(tasas.bcvActiva || tasas.bcvHoy || 0);
  const usdt = Number(tasas.usdtActiva || tasas.usdt || 0);
  const eur = Number(tasas.eurActiva || tasas.eur || 0);
  const modo = modoBs || canalDefault || "BCV";
  if (modo === "EUR") return eur > 0 ? eur : (bcv || usdt);
  if (modo === "USDT") return usdt > 0 ? usdt : bcv;
  return bcv > 0 ? bcv : usdt;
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
  const bcv = Number(tasas.bcvActiva || tasas.bcvHoy || 0);
  const usdt = Number(tasas.usdtActiva || tasas.usdt || 0);
  const eur = Number(tasas.eurActiva || tasas.eur || 0);
  if (origenModo === "USDT") return usdt > 0 ? usdt : bcv;
  if (origenModo === "EUR") return eur > 0 ? eur : bcv;
  return bcv > 0 ? bcv : usdt;
}

function convertirEntreModosTasa(monto, modoOrigen, modoDestino, tasas) {
  const val = Math.max(0, Number(monto || 0));
  if (val <= 0 || modoOrigen === modoDestino) return redondear2(val);
  const tOrig = tasaOrigenFavorEnBs(modoOrigen, tasas);
  const tDest = tasaOrigenFavorEnBs(modoDestino, tasas);
  if (tOrig > 0 && tDest > 0) {
    return redondear2((val * tOrig) / tDest);
  }
  return redondear2(val);
}

function convertirFavorAUnidadCanalVenta(montoFavor, origenModo, canalVenta, tasas) {
  return convertirEntreModosTasa(montoFavor, origenModo, canalVenta, tasas);
}

function convertirDescuentoCanalAUnidadFavor(descuentoCanal, origenModo, canalVenta, tasas) {
  return convertirEntreModosTasa(descuentoCanal, canalVenta, origenModo, tasas);
}

function formatearSaldoFavorSegunOrigen(montoUsd, monedaVista, tasas, origenTasaModo = "USDT") {
  const usd = Number(montoUsd || 0);
  const eur = Number(tasas.eurActiva || tasas.eur || 0);
  const usdt = Number(tasas.usdtActiva || tasas.usdt || 0);
  const tasaOrigen = tasaOrigenFavorEnBs(origenTasaModo, tasas);
  const bsBase = tasaOrigen > 0 ? usd * tasaOrigen : 0;

  if (monedaVista === "BS") {
    if (!bsBase) return { ok: false, texto: "Bs. --" };
    return { ok: true, texto: `Bs. ${formatearMilesComa(bsBase)}` };
  }
  if (monedaVista === "USDT") {
    if (origenTasaModo === "USDT") {
      return { ok: true, texto: `${formatearMilesComa(usd)} USDT` };
    }
    const val = (bsBase > 0 && usdt > 0) ? (bsBase / usdt) : usd;
    return { ok: true, texto: `${formatearMilesComa(val)} USDT` };
  }
  if (monedaVista === "EUR") {
    if (!eur || !bsBase) return { ok: false, texto: "€ --" };
    return { ok: true, texto: `€ ${formatearMilesComa(bsBase / eur)}` };
  }
  if (origenTasaModo === "USDT") {
    return { ok: true, texto: `${formatearMilesComa(usd)} USDT` };
  }
  if (origenTasaModo === "EUR") {
    return { ok: true, texto: `€${formatearMilesComa(usd)}` };
  }
  return { ok: true, texto: `$${formatearMilesComa(usd)}` };
}

function parseMultiplicadorTexto(raw) {
  const limpio = String(raw || "").replace(",", ".").trim();
  if (!limpio || limpio === "." || limpio.endsWith(".")) return null;
  const num = Number(limpio);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num;
}

function normalizarBusquedaTexto(txt) {
  return String(txt || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9/.\-]+/g, " ")
    .trim();
}

function cumpleFiltroEstricto(prod, queryRaw, usaDobleInventario = true) {
  const dispAlm = Math.max(0, Number(prod.stockAlmacen || 0));
  if (!usaDobleInventario) {
    if (dispAlm <= 0) return false;
  } else {
    const dispPla = Math.max(0, Number(prod.stockPlanta || 0));
    const esSinStock = Boolean(prod.plantaSinStock);
    if (dispAlm <= 0 && dispPla <= 0 && !esSinStock) return false;
  }

  const qNorm = normalizarBusquedaTexto(queryRaw);
  if (!qNorm) return true;

  const codigo = normalizarBusquedaTexto(prod.codigo || prod.id || "");
  const campoCompleto = normalizarBusquedaTexto(
    `${prod.codigo || ""} ${prod.descripcion || ""} ${prod.marca || ""} ${prod.talla || ""} ${prod.colorProducto || ""} ${prod.categoria || ""} ${prod.proveedor || ""}`
  );
  const tokensCampo = campoCompleto.split(/\s+/).filter(Boolean);
  const terminos = qNorm.split(/\s+/).filter(Boolean);

  if (terminos.length === 1 && terminos[0].length < 5) {
    const t = terminos[0];
    return codigo.startsWith(t) || tokensCampo.some((w) => w.startsWith(t));
  }

  return terminos.every((t) => {
    if (codigo.includes(t)) return true;
    return tokensCampo.some((w) => w === t || (t.length >= 4 && w.startsWith(t)));
  });
}

function placeholderReferenciaPorMetodo(metodo = "") {
  const m = String(metodo || "").toLowerCase();
  if (m.includes("usdt") || m.includes("binance")) return "Hash / ID orden";
  if (m.includes("zelle")) return "Titular / Correo";
  if (m.includes("móvil") || m.includes("movil")) return "Ref. Pago Móvil";
  if (m.includes("transferencia")) return "N° Transferencia";
  if (m.includes("punto")) return "Lote / Aprob.";
  return "Ref. (opc.)";
}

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

const AGENCIAS_ENVIO = ["MRW", "Zoom", "Tealca"];

const CATEGORIAS_GASTO_DEFAULT = [
  { id: "bolsas", label: "🛍️ Bolsas", tipoGasto: "directo" },
  { id: "tecnologia_contenido", label: "📱 Tecnología para la creación de contenido", tipoGasto: "directo" },
  { id: "delivery", label: "🛵 Delivery", tipoGasto: "operativo" },
  { id: "publicidad", label: "📣 Publicidad", tipoGasto: "operativo" },
  { id: "gasolina_moto", label: "⛽ Gasolina moto delivery", tipoGasto: "operativo" }
];

function inferirTipoGastoPorDefecto(id = "", label = "") {
  const cid = String(id || "").toLowerCase();
  const clbl = String(label || "").toLowerCase();
  if (
    cid === "delivery" ||
    cid === "gasolina_moto" ||
    cid === "gasolina_delivery" ||
    cid === "publicidad" ||
    clbl.includes("delivery") ||
    clbl.includes("gasolina") ||
    clbl.includes("publicidad") ||
    clbl.includes("operativ")
  ) {
    return "operativo";
  }
  return "directo";
}

function normalizarTipoGasto(tipo, id = "", label = "") {
  const t = String(tipo || "").toLowerCase();
  if (t === "operativo" || t === "directo") return t;
  return inferirTipoGastoPorDefecto(id, label);
}

function obtenerCategoriasGastoEmpresa(emp) {
  if (Array.isArray(emp?.categoriasGasto) && emp.categoriasGasto.length) {
    return emp.categoriasGasto
      .map((c, idx) => {
        const id = String(c.id || `cat_${idx}`).trim();
        const label = String(c.label || "").trim();
        return {
          id,
          label,
          tipoGasto: normalizarTipoGasto(c.tipoGasto, id, label)
        };
      })
      .filter((c) => c.label);
  }
  return CATEGORIAS_GASTO_DEFAULT.map((c) => ({ ...c }));
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const claveBorrador = `${state.sesion.tenantId || "default"}__${state.sesion.usuario || "user"}`;
  const claveStorage = `NEXUS_VE_BORRADOR_POS_${claveBorrador}`;

  const fMayor = Number(state.empresa?.precios?.factorMayor) || 2.0;
  const fDetal = Number(state.empresa?.precios?.factorDetal) || 2.5;
  const usaDobleInventario = state.empresa?.modulos?.dobleInventario !== false;
  const esModoCalzado = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );
  const esEnviosActivos = Boolean(
    state.empresa?.enviosNacionales || state.empresa?.modulos?.enviosNacionales
  );
  const esCapturesActivos = Boolean(
    state.empresa?.capturesPagos || state.empresa?.modulos?.capturesPagos || esModoCalzado
  );

  const lblAlm = usaDobleInventario ? (esModoCalzado ? "Tienda" : "Almacén") : "Stock";
  const lblPla = esModoCalzado ? "Depósito" : "Planta";

  const placeholderBusqPos = esModoCalzado
    ? "Buscar modelo, código, talla, color o marca (F1)..."
    : (usaDobleInventario
        ? `Buscar producto disponible (${lblAlm} o ${lblPla}) (F1)...`
        : "Buscar producto disponible en inventario (F1)...");

  root.innerHTML = `
    <div class="space-y-3 w-full">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-3">
          <h1 class="text-lg font-extrabold text-slate-900">Caja / Nota de Entrega</h1>
          <span class="text-[11px] text-slate-500 hidden xl:inline">
            Atajos PC: <strong class="font-mono-ve">F1</strong> Buscar • <strong class="font-mono-ve">F2</strong> Cliente${esModoCalzado ? "" : ` • <strong class="font-mono-ve">F4</strong> Tarifa`} • <strong class="font-mono-ve">F8</strong> Limpiar • <strong class="font-mono-ve">F9</strong> Emitir Nota
          </span>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          ${esCapturesActivos ? `
            <button id="btnAbrirGastoRapidoPos" type="button" class="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold cursor-pointer">
              − Registrar Gasto
            </button>
          ` : ""}
          <div class="text-xs font-extrabold px-3 py-1.5 rounded-xl bg-slate-100 text-slate-700 font-mono-ve">
            Próximo Folio: #<span id="nextFolioTxt">---</span>
          </div>
        </div>
      </div>

      <div id="alertaDeudaCliente" class="hidden ve-card border-rose-300 bg-rose-50/80 p-3 flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2.5 text-xs">
          <span class="text-lg">⚠️</span>
          <div>
            <div id="txtAlertaDeuda" class="font-extrabold text-rose-900"></div>
            <div id="subAlertaDeuda" class="text-[11px] text-rose-700 font-semibold"></div>
          </div>
        </div>
        <button id="btnVerDeudaCliente" type="button" class="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold cursor-pointer">
          Ver cuenta →
        </button>
      </div>

      <div id="panelLimiteCredito" class="hidden ve-card border-amber-300 bg-amber-50/60 p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="font-extrabold text-amber-950">Límite de Crédito:</span>
          <span id="txtLimiteActual" class="font-mono-ve font-extrabold text-amber-900">Sin límite</span>
          <span id="txtCupoDisponible" class="text-[11px] font-bold text-slate-600"></span>
        </div>
        <div class="flex items-center gap-1.5">
          <button id="btnEditarLimitePos" type="button" class="px-2.5 py-1 rounded-lg bg-white border border-amber-300 text-amber-900 text-[11px] font-extrabold cursor-pointer">
            Configurar límite
          </button>
          <div id="wrapEditLimitePos" class="hidden flex items-center gap-1.5">
            <input id="inpLimitePos" type="text" inputmode="decimal" value="0" class="w-24 bg-white border border-amber-400 rounded-lg px-2 py-1 text-xs font-mono-ve font-bold text-right" title="0 = Sin límite" />
            <button id="btnGuardarLimitePos" type="button" class="px-2.5 py-1 rounded-lg bg-amber-600 text-white text-[11px] font-extrabold cursor-pointer">
              Guardar
            </button>
          </div>
        </div>
      </div>

      <div id="panelSaldoFavor" class="hidden ve-card border-emerald-300 bg-emerald-50/80 p-3 space-y-2">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="text-xs space-y-0.5">
            <div id="txtSaldoFavor" class="font-extrabold text-emerald-950"></div>
            <div id="equivSaldoFavor" class="font-mono-ve text-[11px] font-bold text-emerald-900"></div>
            <div id="subSaldoFavor" class="text-[11px] text-emerald-800 font-semibold"></div>
          </div>
          <div class="flex items-center gap-1.5">
            <label class="text-[10px] font-extrabold uppercase text-emerald-900">Ver en:</label>
            <select id="selMonedaFavor" class="bg-white border border-emerald-300 rounded-lg px-2 py-1 text-xs font-extrabold text-emerald-950">
              <option value="USD">USD ($)</option>
              <option value="BS">Bolívares (Bs.)</option>
              <option value="USDT">USDT</option>
              <option value="EUR">EUR (€)</option>
            </select>
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 bg-emerald-100/80 p-1 rounded-xl">
          <button type="button" id="btnDecidirUsarFavor" class="py-1.5 px-2.5 rounded-lg text-xs font-extrabold bg-emerald-700 text-white cursor-pointer">
            ✓ Restar saldo a favor del total
          </button>
          <button type="button" id="btnDecidirGuardarFavor" class="py-1.5 px-2.5 rounded-lg text-xs font-extrabold bg-white text-emerald-950 border border-emerald-300 cursor-pointer">
            Guardar aparte y pagar nota completa
          </button>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-start">
        <div class="lg:col-span-6 space-y-3">
          <div id="boxClientePos" class="ve-card p-3 space-y-2 relative">
            <div class="grid grid-cols-1 ${esModoCalzado ? "sm:grid-cols-2" : "sm:grid-cols-3"} gap-2">
              <input id="posCliDoc" type="text" autocomplete="off" placeholder="Cédula / RIF (F2)" class="bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold uppercase" />
              <input id="posCliNom" type="text" autocomplete="off" placeholder="Nombre / Razón Social" class="bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold" />
              <div class="${esModoCalzado ? "hidden" : "flex"} gap-1.5">
                <select id="posTarifa" class="flex-1 bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold">
                  <option value="detal">Detal (×${fDetal})</option>
                  <option value="mayor">Mayor (×${fMayor})</option>
                  <option value="custom">Mult.</option>
                </select>
                <input
                  id="posMult"
                  type="text"
                  inputmode="decimal"
                  value="${fDetal}"
                  title="Multiplicador libre sobre costo"
                  class="w-20 bg-white border border-slate-300 rounded-xl px-2 py-2 text-xs font-mono-ve font-extrabold text-center"
                />
              </div>
            </div>
            <div id="sugerenciasCliPos" class="hidden bg-white border border-slate-300 rounded-xl shadow-lg max-h-44 overflow-y-auto divide-y divide-slate-100"></div>
          </div>

          <div class="ve-card p-3 space-y-2">
            <div class="flex items-center gap-2">
              <input id="posBusq" type="text" placeholder="${placeholderBusqPos}" class="flex-1 bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />
              <button id="btnToggleBusqPos" type="button" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer shrink-0">
                Disponibles
              </button>
            </div>
            <div id="posResultados" class="space-y-1.5 max-h-80 lg:max-h-[58vh] overflow-y-auto">
              <div class="text-xs text-slate-400 text-center py-6">Sincronizando catálogo...</div>
            </div>
          </div>
        </div>

        <div id="posCarritoCard" class="lg:col-span-6 space-y-3">
          <div class="ve-card p-3.5 space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-sm font-extrabold text-slate-900">Ítems de la Nota (<span id="posCantItemsBadge">0</span> und)</h2>
              <button id="btnLimpiarPos" type="button" class="text-[11px] font-bold text-rose-600 cursor-pointer shrink-0">Limpiar (F8)</button>
            </div>

            <div id="avisoCostoCotizacion" class="hidden p-2.5 rounded-xl bg-rose-50 border border-rose-300 text-[11px] text-rose-900 space-y-1">
              <div class="font-extrabold">📈 Aviso: el costo subió desde que se hizo esta cotización</div>
              <div id="txtAvisoCostoCotizacion" class="font-semibold leading-snug"></div>
            </div>

            <div id="avisoExcesoAlmacen" class="hidden p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-[11px] text-amber-950 space-y-1">
              <div class="font-extrabold">⚠️ ${usaDobleInventario ? `Cantidad superior al stock de ${lblAlm}` : "Cantidad superior al stock disponible"}</div>
              <div id="txtAvisoExcesoAlmacen" class="font-semibold leading-snug"></div>
            </div>

            <div id="posCarrito" class="space-y-2 max-h-72 lg:max-h-56 overflow-y-auto">
              <div class="text-xs text-slate-400 text-center py-4">Carrito vacío.</div>
            </div>

            <div class="pt-2.5 border-t border-slate-200 space-y-1">
              <div class="flex flex-wrap items-center justify-between gap-2 pb-1">
                <span class="text-[10px] font-extrabold uppercase text-slate-500 whitespace-nowrap">Tarifa de Venta</span>
                <div class="inline-grid grid-cols-3 gap-1 bg-slate-100 p-0.5 rounded-xl shrink-0">
                  <button type="button" data-tarifaventa="USDT" class="btn-tarifa-venta px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer whitespace-nowrap">
                    USDT
                  </button>
                  <button type="button" data-tarifaventa="BCV" class="btn-tarifa-venta px-2.5 py-1 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer whitespace-nowrap">
                    BCV (+10)
                  </button>
                  <button type="button" data-tarifaventa="EUR" class="btn-tarifa-venta px-2.5 py-1 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer whitespace-nowrap">
                    EUR (+5)
                  </button>
                </div>
              </div>

              <div id="filaSubtotalProductos" class="hidden flex justify-between text-xs font-bold text-slate-600">
                <span>Subtotal productos</span>
                <span id="posSubtotalProdUsd" class="font-mono-ve">$0</span>
              </div>
              <div id="filaCargoEnvio" class="hidden flex justify-between text-xs font-bold text-sky-800">
                <span id="lblCargoEnvio">Delivery / Envío</span>
                <span id="posCargoEnvioUsd" class="font-mono-ve">+$0</span>
              </div>
              <div class="flex items-baseline justify-between gap-2 text-base font-extrabold text-slate-950">
                <span id="lblTotalPrincipal" class="whitespace-nowrap">TOTAL USD (USDT)</span>
                <span id="posTotalUsd" class="font-mono-ve text-lg">$0</span>
              </div>
              <div id="filaDescuentoFavor" class="hidden flex justify-between text-xs font-bold text-emerald-700">
                <span>Saldo a favor descontado</span>
                <span id="posDescuentoFavor" class="font-mono-ve">-$0</span>
              </div>
              <div id="filaNetoPagar" class="hidden flex justify-between text-sm font-extrabold text-slate-900">
                <span>A PAGAR EN ESTA NOTA</span>
                <span id="posNetoPagar" class="font-mono-ve">$0</span>
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-1 pt-1 text-[11px] font-bold text-slate-500">
                <div class="flex sm:block justify-between bg-slate-50 px-2 py-1 rounded-lg">
                  <span class="block text-[9px] uppercase text-slate-400">Bs. (<span id="lblTasaBcvPos">USDT</span>)</span>
                  <span id="posTotalBs" class="font-mono-ve text-slate-800">Bs. 0</span>
                </div>
                <div class="flex sm:block justify-between bg-slate-50 px-2 py-1 rounded-lg">
                  <span class="block text-[9px] uppercase text-slate-400">Ref. USDT</span>
                  <span id="posTotalUsdt" class="font-mono-ve text-slate-800">0 USDT</span>
                </div>
                <div class="flex sm:block justify-between bg-slate-50 px-2 py-1 rounded-lg">
                  <span class="block text-[9px] uppercase text-slate-400">Ref. EUR (BCV)</span>
                  <span id="posTotalEur" class="font-mono-ve text-slate-800">€ 0</span>
                </div>
              </div>
            </div>

            <div id="bloqueLogisticaEnvios" class="${esEnviosActivos ? "" : "hidden "}pt-2 border-t border-slate-200 space-y-2">
              <div class="flex items-center justify-between">
                <span class="text-[11px] font-extrabold uppercase text-slate-500">Registro de Entrega (Interno)</span>
                <span id="badgeTipoEntrega" class="text-[10px] font-extrabold text-slate-600">Retiro en tienda</span>
              </div>

              <div class="grid grid-cols-3 gap-1.5 bg-slate-100 p-1 rounded-xl">
                <button type="button" data-entrega="retiro" class="btn-tipo-entrega py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer">
                  🏪 Tienda
                </button>
                <button type="button" data-entrega="delivery" class="btn-tipo-entrega py-1.5 px-2 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer">
                  🛵 Delivery
                </button>
                <button type="button" data-entrega="nacional" class="btn-tipo-entrega py-1.5 px-2 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer">
                  🚚 Nacional
                </button>
              </div>

              <div id="panelDeliveryLocal" class="hidden p-2.5 rounded-xl bg-sky-50/70 border border-sky-200 space-y-2">
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  <input id="delDestinatario" type="text" placeholder="Nombre quien recibe" class="bg-white border border-sky-300 rounded-lg px-2.5 py-1.5 text-xs font-bold" />
                  <input id="delTelefono" type="text" placeholder="Teléfono (ej. 0414...)" class="bg-white border border-sky-300 rounded-lg px-2.5 py-1.5 text-xs font-bold" />
                </div>
                <input id="delDireccion" type="text" placeholder="Zona / Dirección exacta del delivery *" class="w-full bg-white border border-sky-300 rounded-lg px-2.5 py-1.5 text-xs font-bold" />
                <div class="flex items-center justify-between gap-2">
                  <label class="text-[11px] font-extrabold text-sky-950">Monto Delivery (va a caja):</label>
                  <input id="delCostoUsd" type="text" inputmode="decimal" value="0" class="w-24 bg-white border border-sky-300 rounded-lg px-2 py-1 text-xs font-mono-ve font-extrabold text-right" />
                </div>
              </div>

              <div id="panelEnvioNacional" class="hidden p-2.5 rounded-xl bg-indigo-50/70 border border-indigo-200 space-y-2">
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  <div id="wrapNacAgencia" class="relative">
                    <button type="button" id="btnToggleNacAgencia" class="w-full bg-white border border-indigo-300 rounded-lg px-2.5 py-1.5 text-xs font-extrabold text-indigo-950 flex items-center justify-between gap-1 cursor-pointer">
                      <span id="lblNacAgencia">MRW</span>
                      <span class="text-[10px] text-indigo-600">▾</span>
                    </button>
                    <div id="menuNacAgencia" class="hidden absolute left-0 right-0 mt-1 bg-white border border-indigo-200 rounded-xl shadow-lg z-30 overflow-hidden divide-y divide-slate-100">
                      ${AGENCIAS_ENVIO.map((ag) => `
                        <button type="button" data-agencia="${ag}" class="btn-pick-agencia w-full text-left px-3 py-2 text-xs font-extrabold text-slate-800 hover:bg-indigo-50 cursor-pointer flex items-center justify-between">
                          <span>${ag}</span>
                          <span class="text-[10px] text-indigo-600">Seleccionar</span>
                        </button>
                      `).join("")}
                    </div>
                  </div>
                  <input id="nacDestino" type="text" placeholder="Estado / Ciudad / Oficina *" class="bg-white border border-indigo-300 rounded-lg px-2.5 py-1.5 text-xs font-bold" />
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
                  <input id="nacDestinatario" type="text" placeholder="Quien recibe *" class="bg-white border border-indigo-300 rounded-lg px-2.5 py-1.5 text-xs font-bold" />
                  <input id="nacCedula" type="text" placeholder="Cédula / RIF" class="bg-white border border-indigo-300 rounded-lg px-2.5 py-1.5 text-xs font-bold uppercase" />
                  <input id="nacTelefono" type="text" placeholder="Teléfono *" class="bg-white border border-indigo-300 rounded-lg px-2.5 py-1.5 text-xs font-bold" />
                </div>
                <div class="grid grid-cols-2 gap-1.5">
                  <button type="button" id="btnFleteCod" class="py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-indigo-700 text-white cursor-pointer">
                    Cobro a Destino (COD)
                  </button>
                  <button type="button" id="btnFletePrepagado" class="py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-indigo-300 text-indigo-950 cursor-pointer">
                    Flete Prepagado ($)
                  </button>
                </div>
                <div id="wrapFletePrepagado" class="hidden flex items-center justify-between gap-2">
                  <label class="text-[11px] font-extrabold text-indigo-950">Monto Flete Prepagado (va a caja):</label>
                  <input id="nacCostoUsd" type="text" inputmode="decimal" value="0" class="w-24 bg-white border border-indigo-300 rounded-lg px-2 py-1 text-xs font-mono-ve font-extrabold text-right" />
                </div>
                <input id="nacGuia" type="text" placeholder="N° de Guía (opcional ahora, editable luego)" class="w-full bg-white border border-indigo-300 rounded-lg px-2.5 py-1.5 text-xs font-mono-ve font-bold uppercase" />
              </div>
            </div>

            <div class="pt-2 border-t border-slate-200 space-y-2">
              <div class="grid grid-cols-2 gap-1.5 bg-slate-100 p-1 rounded-xl">
                <button type="button" id="btnModoContado" class="py-1.5 rounded-lg text-xs font-extrabold bg-slate-950 text-white cursor-pointer">
                  Contado
                </button>
                <button type="button" id="btnModoCredito" class="py-1.5 rounded-lg text-xs font-extrabold text-slate-700 cursor-pointer">
                  Crédito
                </button>
              </div>

              <div id="panelCredito" class="hidden p-2.5 rounded-xl bg-amber-50/80 border border-amber-200 space-y-2.5">
                <div class="space-y-1">
                  <div class="text-[10px] font-extrabold uppercase text-amber-900">Moneda de la Deuda</div>
                  <div class="grid grid-cols-3 gap-1.5">
                    <button type="button" data-moncred="USDT" class="btn-mon-cred py-1.5 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer">USDT</button>
                    <button type="button" data-moncred="USD_BCV" class="btn-mon-cred py-1.5 rounded-lg text-[11px] font-extrabold bg-white border border-amber-300 text-amber-950 cursor-pointer">USD BCV</button>
                    <button type="button" data-moncred="EUR_BCV" class="btn-mon-cred py-1.5 rounded-lg text-[11px] font-extrabold bg-white border border-amber-300 text-amber-950 cursor-pointer">EUR BCV</button>
                  </div>
                </div>

                <div class="flex items-center justify-between">
                  <span class="text-[11px] font-extrabold text-amber-900">Plazo del Crédito</span>
                  <span id="resumenPlazoTxt" class="text-[11px] font-mono-ve font-extrabold text-amber-800">15 días</span>
                </div>
                <div class="grid grid-cols-4 gap-1.5">
                  <button type="button" data-dias="7" class="btn-dias py-1.5 rounded-lg text-xs font-extrabold bg-white border border-amber-300 text-amber-900 cursor-pointer">7d</button>
                  <button type="button" data-dias="15" class="btn-dias py-1.5 rounded-lg text-xs font-extrabold bg-amber-600 text-white border border-amber-600 cursor-pointer">15d</button>
                  <button type="button" data-dias="30" class="btn-dias py-1.5 rounded-lg text-xs font-extrabold bg-white border border-amber-300 text-amber-900 cursor-pointer">30d</button>
                  <button type="button" id="btnDiasManual" class="py-1.5 rounded-lg text-xs font-extrabold bg-white border border-slate-300 text-slate-800 cursor-pointer">Manual</button>
                </div>
                <div id="wrapDiasManual" class="hidden flex items-center gap-2 pt-1">
                  <label class="text-[11px] font-bold text-amber-900">Días exactos:</label>
                  <input id="inpDiasManual" type="number" min="1" max="365" value="10" class="w-24 bg-white border border-amber-300 rounded-lg px-2.5 py-1 text-xs font-mono-ve font-extrabold" />
                </div>
                <div id="alertaExcesoLimite" class="hidden p-2 rounded-lg bg-rose-100 border border-rose-300 text-[11px] font-extrabold text-rose-900"></div>
              </div>
            </div>

            <div class="pt-2 border-t border-slate-200 space-y-2">
              <div class="flex items-center justify-between gap-2">
                <span id="tituloPagosLbl" class="text-[11px] font-extrabold uppercase text-slate-500">Método de Pago (máx. 4)</span>
                <span id="badgeCountMetodos" class="text-[10px] font-mono-ve font-extrabold text-slate-500">0 / 4 seleccionados</span>
              </div>

              <div id="selectorBotonesPago" class="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                ${METODOS_PAGO.map((m) => `
                  <button type="button" data-metbtn="${escaparHtml(m)}" class="btn-met-toggle py-1.5 px-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-[11px] font-extrabold cursor-pointer truncate transition">
                    ${escaparHtml(m)}
                  </button>
                `).join("")}
              </div>

              <div id="posPagos" class="space-y-2"></div>

              <div id="filaRestante" class="flex justify-between text-[11px] font-bold">
                <span id="lblRestante" class="text-slate-500">Restante por cubrir:</span>
                <span id="posRestante" class="font-mono-ve text-rose-600">$0</span>
              </div>

              <div id="panelVueltoCambio" class="hidden p-2.5 rounded-xl bg-sky-50 border border-sky-200 space-y-2">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-[11px] font-extrabold text-sky-950">Cambio / Vuelto:</span>
                  <div class="text-right">
                    <div id="posVueltoUsd" class="font-mono-ve text-sm font-extrabold text-sky-900">$0</div>
                    <div id="posVueltoBs" class="font-mono-ve text-[10px] font-bold text-sky-700">Bs. 0</div>
                  </div>
                </div>
                <div class="grid grid-cols-2 gap-1.5">
                  <button type="button" id="btnExcedenteVuelto" class="py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-sky-700 text-white cursor-pointer">
                    💵 Entregar Vuelto
                  </button>
                  <button type="button" id="btnExcedenteFavor" class="py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer">
                    💾 Dejar Saldo a Favor
                  </button>
                </div>
              </div>
            </div>

            <button id="btnEmitirNota" type="button" class="w-full py-3 rounded-2xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold uppercase tracking-wider cursor-pointer">
              Confirmar Venta y Ver Archivo (F9)
            </button>
          </div>
        </div>
      </div>
    </div>

    <div id="modalPreviewCapturePos" class="hidden fixed inset-0 z-[75] bg-slate-950/65 backdrop-blur-[1px] flex items-center justify-center p-3">
      <div class="bg-white w-full max-w-lg max-h-[90vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-3.5 border-b border-slate-200 flex items-center justify-between gap-2">
          <div id="titPreviewCapturePos" class="text-xs font-extrabold text-slate-900 truncate">Comprobante de Pago</div>
          <button type="button" id="btnCerrarPreviewCapPos" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer">✕</button>
        </div>
        <div id="bodyPreviewCapturePos" class="p-3 overflow-y-auto flex-1 flex items-center justify-center bg-slate-100"></div>
      </div>
    </div>

    <div id="modalGastoRapidoPos" class="hidden fixed inset-0 z-[75] bg-slate-950/60 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-2.5 sm:p-4">
      <div class="bg-white w-full max-w-md max-h-[92dvh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0">
          <div>
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-amber-700">Salida de Dinero • Movimiento</div>
            <h3 class="text-sm font-extrabold text-slate-950">Registrar Gasto Operativo</h3>
          </div>
          <button type="button" id="btnCerrarGastoPos" class="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-600 flex items-center justify-center cursor-pointer">✕</button>
        </div>

        <form id="formGastoRapidoPos" class="p-4 space-y-3.5 overflow-y-auto flex-1 text-xs">
          <div class="space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">1. Categoría del Gasto</label>
              <button type="button" id="btnToggleEditCatsGastoPos" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[10px] font-extrabold cursor-pointer">
                ⚙ Editar / Añadir
              </button>
            </div>

            <div id="gridCatsGastoPos" class="grid grid-cols-2 gap-1.5"></div>

            <div id="panelEditCatsGastoPos" class="hidden p-2.5 rounded-xl bg-slate-100 border border-slate-300 space-y-2">
              <div class="text-[10px] font-extrabold uppercase text-slate-600">Define si cada categoría es Operativa o Directa/Neta</div>
              <div id="listaEditCatsGastoPos" class="space-y-1.5 max-h-48 overflow-y-auto"></div>
              <div class="flex flex-wrap items-center gap-1.5 pt-1">
                <input id="inpNuevaCatGastoPos" type="text" maxlength="48" placeholder="Nueva categoría (ej. Alquiler, Agua...)" class="flex-1 min-w-[140px] bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-bold outline-none focus:border-slate-950" />
                <select id="selTipoNuevaCatGastoPos" class="bg-white border border-slate-300 rounded-lg px-2 py-1.5 text-[11px] font-extrabold text-slate-800">
                  <option value="directo">Gasto Directo / Neto</option>
                  <option value="operativo">Gasto Operativo</option>
                </select>
                <button type="button" id="btnAddCatGastoPos" class="px-3 py-1.5 rounded-lg bg-slate-950 text-white text-[11px] font-extrabold cursor-pointer shrink-0">+ Añadir</button>
              </div>
              <div class="flex justify-end gap-1.5 pt-1 border-t border-slate-200">
                <button type="button" id="btnCerrarEditCatsGastoPos" class="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-[10px] font-bold text-slate-700 cursor-pointer">Cerrar</button>
                <button type="button" id="btnGuardarCatsGastoPos" class="px-3 py-1 rounded-lg bg-emerald-600 text-white text-[10px] font-extrabold cursor-pointer">✓ Guardar Lista</button>
              </div>
            </div>
          </div>

          <div class="space-y-1.5">
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block">2. ¿Cómo lo pagaste?</label>
            <div id="gridMetodosGastoPos" class="grid grid-cols-2 gap-1.5">
              ${METODOS_PAGO.map((m, i) => `
                <button type="button" data-gmet="${escaparHtml(m)}" class="btn-gmet-pos py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition ${i === 0 ? "bg-amber-600 border-amber-600 text-white shadow-2xs" : "bg-white border-slate-200 hover:border-slate-400 text-slate-800"}">
                  ${escaparHtml(m)}
                </button>
              `).join("")}
            </div>
          </div>

          <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <label id="lblMontoGastoPos" class="text-[10px] font-extrabold uppercase text-slate-700">3. Monto USD ($) *</label>
              <input id="posGastoMonto" type="text" inputmode="decimal" value="0" class="w-36 bg-white border border-slate-300 focus:border-slate-950 rounded-xl px-3 py-1.5 text-sm font-mono-ve font-extrabold text-right outline-none" />
            </div>
            <div id="posGastoEquivLive" class="text-[11px] font-mono-ve font-bold text-slate-500 text-right">
              Equiv. al momento: 0 USDT
            </div>
          </div>

          <div>
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block mb-1">4. Concepto / Detalle *</label>
            <input id="posGastoMotivo" type="text" required placeholder="Ej: Gasolina moto delivery / Pago publicidad Instagram..." class="w-full bg-slate-50 border border-slate-300 focus:border-slate-950 focus:bg-white rounded-xl px-3 py-2.5 font-bold outline-none" />
          </div>

          <div class="space-y-1.5">
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block">5. Origen de los Fondos</label>
            <div id="gridOrigenGastoPos" class="grid grid-cols-2 gap-1.5">
              <button type="button" data-gorigen="caja_operativa" class="btn-gorigen-pos py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer transition bg-slate-950 border-slate-950 text-white shadow-2xs">
                🏦 Caja Operativa
                <span class="block text-[9px] font-semibold opacity-80">Descuenta del método en caja</span>
              </button>
              <button type="button" data-gorigen="capital_externo" class="btn-gorigen-pos py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer transition bg-white border-slate-200 hover:border-slate-400 text-slate-800">
                💼 Capital Externo
                <span class="block text-[9px] font-semibold opacity-75">Suma a gastos sin restar de caja</span>
              </button>
            </div>
          </div>

          <div>
            <label class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block mb-1">6. Comprobante (Opcional)</label>
            <input id="posGastoFile" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" class="hidden" />
            <div class="flex items-center gap-2">
              <button type="button" id="btnPickGastoFile" class="flex-1 py-2.5 px-3 rounded-xl border border-dashed border-slate-300 hover:border-slate-950 bg-slate-50 text-slate-700 text-xs font-extrabold cursor-pointer flex items-center justify-center gap-1.5 transition">
                <span>📎</span> <span id="lblPickGastoFile">Adjuntar foto o PDF del recibo</span>
              </button>
              <button type="button" id="btnClearGastoFile" class="hidden px-2.5 py-2.5 rounded-xl bg-rose-50 text-rose-700 font-extrabold text-xs cursor-pointer">✕</button>
            </div>
            <div id="posGastoFileInfo" class="text-[10px] font-bold text-emerald-700 mt-1"></div>
          </div>

          <div class="flex justify-end gap-2 pt-2 border-t border-slate-200">
            <button type="button" id="btnCancelarGastoPos" class="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold cursor-pointer">Cancelar</button>
            <button id="btnGuardarGastoPos" type="submit" class="px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-extrabold cursor-pointer shadow-xs">✓ Guardar Movimiento</button>
          </div>
        </form>
      </div>
    </div>
  `;

  let catalogo = [];
  let clientes = [];
  let deudasActivas = [];
  let carrito = [];
  let pagos = [];
  let tarifaVentaModo = "USDT";
  let tarifaVentaManual = false;
  let agenciaNacional = "MRW";
  let factorActual = fDetal;
  let ultimoFolio = Number(state.empresa?.correlativos?.notaEntregaActual || 0);
  let esCredito = false;
  let monedaCredito = "USDT";
  let diasCredito = 15;
  let busqAbierta = false;
  let saldoFavorDisponible = 0;
  let saldoFavorOrigenModo = "USDT";
  let deudaActualClienteUsdt = 0;
  let limiteCreditoCliente = 0;
  let usarSaldoFavorEnNota = true;
  let modoExcedente = "vuelto";
  let monedaVistaFavor = "USD";
  let cotizacionOrigenId = null;
  let emitiendo = false;
  let ultimoClienteAplicadoId = "";

  let tipoEntrega = "retiro";
  let modalidadPagoEnvio = "cod";
  let costoEnvioUsd = 0;
  let captureGastoDraft = null;
  let categoriasGastoLista = obtenerCategoriasGastoEmpresa(state.empresa);
  let draftCatsGasto = [];
  let gastoCatSeleccionada = categoriasGastoLista[0]?.id || "bolsas";
  let gastoMetodoSeleccionado = METODOS_PAGO[0];
  let gastoOrigenSeleccionado = "caja_operativa";

  const docEl = root.querySelector("#posCliDoc");
  const nomEl = root.querySelector("#posCliNom");
  const sugCliEl = root.querySelector("#sugerenciasCliPos");
  const tarifaEl = root.querySelector("#posTarifa");
  const multEl = root.querySelector("#posMult");
  const busqEl = root.querySelector("#posBusq");
  const resEl = root.querySelector("#posResultados");
  const cartEl = root.querySelector("#posCarrito");
  const pagosEl = root.querySelector("#posPagos");
  const alertaBox = root.querySelector("#alertaDeudaCliente");
  const limiteBox = root.querySelector("#panelLimiteCredito");
  const favorBox = root.querySelector("#panelSaldoFavor");
  const selMonFavor = root.querySelector("#selMonedaFavor");
  const inpLimitePos = root.querySelector("#inpLimitePos");
  const delCostoEl = root.querySelector("#delCostoUsd");
  const nacCostoEl = root.querySelector("#nacCostoUsd");
  const modalPreviewCap = root.querySelector("#modalPreviewCapturePos");
  const modalGastoPos = root.querySelector("#modalGastoRapidoPos");

  function buscarClientePorDocumentoFlexible(rawDoc) {
    const limpio = String(rawDoc || "").trim().toUpperCase();
    if (!limpio) return null;
    const norm = normalizarIdVE(limpio);
    const soloDigitos = limpio.replace(/\D/g, "");

    return (
      clientes.find((c) => {
        const cid = String(c.id || "").trim().toUpperCase();
        const cdoc = String(c.documento || "").trim().toUpperCase();
        const cNorm = normalizarIdVE(cid || cdoc);
        if (norm && (cid === norm || cdoc === norm || cNorm === norm)) return true;
        if (soloDigitos.length >= 6 && (cid.replace(/\D/g, "") === soloDigitos || cdoc.replace(/\D/g, "") === soloDigitos)) {
          return true;
        }
        return false;
      }) || null
    );
  }

  function obtenerClienteActivoActual() {
    const docId = normalizarIdVE(docEl.value);
    if (!docId || docId === "V-00000000") return null;
    return buscarClientePorDocumentoFlexible(docId);
  }

  function obtenerBaseUsdtCatalogo(prodOItem) {
    const precios = obtenerPreciosCatalogoItem(prodOItem);
    return Number(precios.usdt || 0);
  }

  function resolverBaseUsdtEfectivaParaCliente(prodOItem, cliObj = obtenerClienteActivoActual()) {
    const baseCatalogo = obtenerBaseUsdtCatalogo(prodOItem);
    if (!cliObj) return baseCatalogo;

    const mapaPrecios = cliObj.preciosPorVariante && typeof cliObj.preciosPorVariante === "object"
      ? cliObj.preciosPorVariante
      : null;
    if (!mapaPrecios) return baseCatalogo;

    const clave = construirClaveVariantePrecio(prodOItem);
    const registro = clave ? mapaPrecios[clave] : null;
    const precioHistoricoUsdt = Number(registro?.precioUsdt ?? registro?.precioUsd ?? 0);
    if (precioHistoricoUsdt <= 0) return baseCatalogo;

    return redondear2(Math.max(baseCatalogo, precioHistoricoUsdt));
  }

  function calcularPrecioDesdeBaseUsdt(baseUsdt, canal = tarifaVentaModo) {
    const b = Number(baseUsdt || 0);
    if (canal === "BCV") return redondear2(b + 10);
    if (canal === "EUR") return redondear2(b + 5);
    return redondear2(b);
  }

  function calcularPrecioParaItemManual(it, canalObjetivo = tarifaVentaModo) {
    if (it.precioManualCanal && it.precioManualCanal === canalObjetivo && Number.isFinite(Number(it.precioManualValor))) {
      return redondear2(Number(it.precioManualValor));
    }
    const baseManual = Number.isFinite(Number(it.baseManualUsdt))
      ? Number(it.baseManualUsdt)
      : extraerBaseUsdtDesdePrecioYCanal(it.precioUsd, it.precioManualCanal || "USDT");
    return calcularPrecioDesdeBaseUsdt(baseManual, canalObjetivo);
  }

  function recalcularPreciosCarritoPorClienteYTarifa() {
    if (!esModoCalzado || !carrito.length) return;
    const cliObj = obtenerClienteActivoActual();

    carrito = carrito.map((it) => {
      const prod = buscarProdCatalogo(it) || it;
      const baseEfectiva = resolverBaseUsdtEfectivaParaCliente(prod, cliObj);
      const preciosEfectivos = {
        usdt: baseEfectiva,
        bcv: calcularPrecioDesdeBaseUsdt(baseEfectiva, "BCV"),
        eur: calcularPrecioDesdeBaseUsdt(baseEfectiva, "EUR")
      };

      if (it.precioEditadoManual) {
        const nuevoPrecioManual = calcularPrecioParaItemManual(it, tarifaVentaModo);
        return {
          ...it,
          precioVentaUsdt: preciosEfectivos.usdt,
          precioVentaBcvUsd: preciosEfectivos.bcv,
          precioVentaEurBcv: preciosEfectivos.eur,
          precioUsd: nuevoPrecioManual
        };
      }

      const nuevoPrecio = calcularPrecioDesdeBaseUsdt(baseEfectiva, tarifaVentaModo);

      return {
        ...it,
        precioVentaUsdt: preciosEfectivos.usdt,
        precioVentaBcvUsd: preciosEfectivos.bcv,
        precioVentaEurBcv: preciosEfectivos.eur,
        precioUsd: nuevoPrecio
      };
    });
  }

  function serializarBorradorActual() {
    return {
      guardadoEnTs: Date.now(),
      clienteDoc: docEl.value || "",
      clienteNombre: nomEl.value || "",
      carrito: carrito.map((it) => ({ ...it })),
      pagos: pagos.map((p) => ({
        ...p,
        capture: p.capture ? { ...p.capture } : null
      })),
      tarifaVentaModo,
      tarifaVentaManual,
      agenciaNacional,
      factorActual,
      tarifaSelect: tarifaEl.value,
      multInput: multEl.value,
      esCredito,
      monedaCredito,
      diasCredito,
      usarSaldoFavorEnNota,
      modoExcedente,
      monedaVistaFavor,
      cotizacionOrigenId,
      ultimoClienteAplicadoId,
      tipoEntrega,
      modalidadPagoEnvio,
      costoEnvioUsd,
      envioCampos: esEnviosActivos ? {
        delDestinatario: root.querySelector("#delDestinatario")?.value || "",
        delTelefono: root.querySelector("#delTelefono")?.value || "",
        delDireccion: root.querySelector("#delDireccion")?.value || "",
        nacDestino: root.querySelector("#nacDestino")?.value || "",
        nacDestinatario: root.querySelector("#nacDestinatario")?.value || "",
        nacCedula: root.querySelector("#nacCedula")?.value || "",
        nacTelefono: root.querySelector("#nacTelefono")?.value || "",
        nacGuia: root.querySelector("#nacGuia")?.value || ""
      } : null
    };
  }

  function persistirBorradorPos() {
    const tieneAlgo = Boolean(
      carrito.length ||
      pagos.length ||
      docEl.value.trim() ||
      nomEl.value.trim() ||
      tipoEntrega !== "retiro" ||
      esCredito
    );
    if (!tieneAlgo) return;

    const snap = serializarBorradorActual();
    BORRADOR_POS_MEMORIA.set(claveBorrador, snap);
    try {
      const sinDataUrls = {
        ...snap,
        pagos: snap.pagos.map((p) => ({ ...p, capture: null }))
      };
      sessionStorage.setItem(claveStorage, JSON.stringify(sinDataUrls));
    } catch {}
  }

  function limpiarBorradorPersistido() {
    BORRADOR_POS_MEMORIA.delete(claveBorrador);
    try {
      sessionStorage.removeItem(claveStorage);
    } catch {}
  }

  function cargarBorradorPos() {
    let borrador = BORRADOR_POS_MEMORIA.get(claveBorrador);
    if (!borrador) {
      try {
        const raw = sessionStorage.getItem(claveStorage);
        if (raw) borrador = JSON.parse(raw);
      } catch {}
    }
    if (!borrador || (!Array.isArray(borrador.carrito) && !Array.isArray(borrador.pagos) && !borrador.clienteDoc && !borrador.clienteNombre)) {
      return false;
    }

    docEl.value = borrador.clienteDoc || "";
    nomEl.value = borrador.clienteNombre || "";
    carrito = Array.isArray(borrador.carrito) ? borrador.carrito.map((it) => ({ ...it })) : [];
    pagos = Array.isArray(borrador.pagos) ? borrador.pagos.map((p) => ({ ...p })) : [];
    tarifaVentaModo = ["USDT", "BCV", "EUR"].includes(borrador.tarifaVentaModo) ? borrador.tarifaVentaModo : "USDT";
    tarifaVentaManual = Boolean(borrador.tarifaVentaManual);
    agenciaNacional = AGENCIAS_ENVIO.includes(borrador.agenciaNacional) ? borrador.agenciaNacional : "MRW";
    factorActual = Number(borrador.factorActual) || fDetal;
    if (!esModoCalzado) {
      if (borrador.multInput !== undefined) multEl.value = String(borrador.multInput);
      else multEl.value = String(factorActual);
      if (borrador.tarifaSelect) tarifaEl.value = borrador.tarifaSelect;
      else sincronizarSelectTarifaConFactor(factorActual);
    }
    esCredito = Boolean(borrador.esCredito);
    monedaCredito = ["USDT", "USD_BCV", "EUR_BCV"].includes(borrador.monedaCredito) ? borrador.monedaCredito : "USDT";
    diasCredito = Math.max(1, Number(borrador.diasCredito) || 15);
    usarSaldoFavorEnNota = borrador.usarSaldoFavorEnNota !== false;
    modoExcedente = borrador.modoExcedente === "favor" ? "favor" : "vuelto";
    monedaVistaFavor = borrador.monedaVistaFavor || "USD";
    if (selMonFavor) selMonFavor.value = monedaVistaFavor;
    cotizacionOrigenId = borrador.cotizacionOrigenId || null;
    ultimoClienteAplicadoId = borrador.ultimoClienteAplicadoId || "";
    tipoEntrega = ["retiro", "delivery", "nacional"].includes(borrador.tipoEntrega) ? borrador.tipoEntrega : "retiro";
    modalidadPagoEnvio = borrador.modalidadPagoEnvio === "prepagado" ? "prepagado" : "cod";
    costoEnvioUsd = Math.max(0, Number(borrador.costoEnvioUsd || 0));

    if (esEnviosActivos && borrador.envioCampos) {
      const f = borrador.envioCampos;
      if (root.querySelector("#delDestinatario")) root.querySelector("#delDestinatario").value = f.delDestinatario || "";
      if (root.querySelector("#delTelefono")) root.querySelector("#delTelefono").value = f.delTelefono || "";
      if (root.querySelector("#delDireccion")) root.querySelector("#delDireccion").value = f.delDireccion || "";
      if (root.querySelector("#nacDestino")) root.querySelector("#nacDestino").value = f.nacDestino || "";
      if (root.querySelector("#nacDestinatario")) root.querySelector("#nacDestinatario").value = f.nacDestinatario || "";
      if (root.querySelector("#nacCedula")) root.querySelector("#nacCedula").value = f.nacCedula || "";
      if (root.querySelector("#nacTelefono")) root.querySelector("#nacTelefono").value = f.nacTelefono || "";
      if (root.querySelector("#nacGuia")) root.querySelector("#nacGuia").value = f.nacGuia || "";
      delCostoEl.value = formatearMilesComa(costoEnvioUsd);
      nacCostoEl.value = formatearMilesComa(costoEnvioUsd);
    }

    const esPlazoPreset = [7, 15, 30].includes(diasCredito);
    const wrapManual = root.querySelector("#wrapDiasManual");
    const inpManual = root.querySelector("#inpDiasManual");
    if (!esPlazoPreset) {
      if (inpManual) inpManual.value = String(diasCredito);
      wrapManual?.classList.remove("hidden");
    } else {
      wrapManual?.classList.add("hidden");
    }
    seleccionarDiasCredito(diasCredito, !esPlazoPreset);

    actualizarBotonesTarifaVentaUI();
    actualizarEstadoCreditoUI();
    if (esEnviosActivos) actualizarLogisticaUI();
    return true;
  }

  function simboloCanalActual() {
    return tarifaVentaModo === "EUR" ? "€" : "$";
  }

  function sincronizarConversionesPago(p, tasas = getTasaActiva(state)) {
    const montoCanal = Number(p.montoUsd || 0);
    const tCanal = tasaCanalVentaBs(tarifaVentaModo, tasas);
    const tEur = Number(tasas.eurActiva || 0);

    if (esMetodoBs(p.metodo)) {
      p.tasaBsModo = tarifaVentaModo;
      const tBs = tasaModoBsEspecifico(tarifaVentaModo, tarifaVentaModo, tasas);
      if (p.manualBs) {
        p.montoUsd = tBs > 0 ? redondear2(Number(p.montoBs || 0) / tBs) : 0;
      } else {
        p.montoBs = tBs > 0 ? redondear2(montoCanal * tBs) : 0;
      }
      return;
    }

    if (esMetodoEur(p.metodo)) {
      if (tarifaVentaModo === "EUR") {
        p.montoEur = montoCanal;
        p.montoBs = tEur > 0 ? redondear2(montoCanal * tEur) : 0;
      } else if (tCanal > 0 && tEur > 0) {
        const bsEquiv = redondear2(montoCanal * tCanal);
        p.montoBs = bsEquiv;
        p.montoEur = redondear2(bsEquiv / tEur);
      } else {
        p.montoEur = montoCanal;
        p.montoBs = 0;
      }
      return;
    }

    p.montoBs = tCanal > 0 ? redondear2(montoCanal * tCanal) : 0;
  }

  function actualizarAutoLlenadoUnicoSiAplica() {
    if (esCredito || pagos.length !== 1 || !pagos[0].autoLlenado) return;
    const tasas = getTasaActiva(state);
    const objetivo = montoObjetivoHoy(tasas);
    pagos[0].montoUsd = objetivo;
    pagos[0].manualBs = false;
    sincronizarConversionesPago(pagos[0], tasas);
  }

  function establecerAgenciaNacional(nuevaAgencia) {
    agenciaNacional = AGENCIAS_ENVIO.includes(nuevaAgencia) ? nuevaAgencia : "MRW";
    const lbl = root.querySelector("#lblNacAgencia");
    if (lbl) lbl.textContent = agenciaNacional;
    root.querySelector("#menuNacAgencia")?.classList.add("hidden");
    if (tipoEntrega === "nacional" && montoEnvioActual() > 0) {
      actualizarAutoLlenadoUnicoSiAplica();
      recalcularYRenderPagos(true);
    }
    persistirBorradorPos();
  }

  root.querySelector("#btnToggleNacAgencia")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const menu = root.querySelector("#menuNacAgencia");
    const vaAAbrir = menu?.classList.contains("hidden");
    root.querySelector("#menuNacAgencia")?.classList.add("hidden");
    if (vaAAbrir) menu?.classList.remove("hidden");
  });

  root.querySelector("#menuNacAgencia")?.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-pick-agencia");
    if (!btn) return;
    establecerAgenciaNacional(btn.dataset.agencia || "MRW");
  });

  function obtenerPreciosCatalogoItem(prodOItem) {
    const costo = Number(prodOItem?.costoUsd || 0);
    const baseUsdt = Number(prodOItem?.precioVentaUsdt || prodOItem?.precioVentaFijoUsd || 0);
    const usdt = baseUsdt > 0 ? baseUsdt : costo;
    const bcv = Number(prodOItem?.precioVentaBcvUsd || 0) > 0
      ? Number(prodOItem.precioVentaBcvUsd)
      : (baseUsdt > 0 ? redondear2(baseUsdt + 10) : costo);
    const eur = Number(prodOItem?.precioVentaEurBcv || 0) > 0
      ? Number(prodOItem.precioVentaEurBcv)
      : (baseUsdt > 0 ? redondear2(baseUsdt + 5) : costo);
    return {
      usdt: redondear2(usdt),
      bcv: redondear2(bcv),
      eur: redondear2(eur)
    };
  }

  function calcularPrecioUnitarioItem(prodOItem, tarifaModo = tarifaEl.value, factor = factorActual, canal = tarifaVentaModo, cliObj = obtenerClienteActivoActual()) {
    const costo = Number(prodOItem?.costoUsd || 0);
    const fijo = Number(prodOItem?.precioVentaFijoUsd || 0);
    if (esModoCalzado) {
      const baseEfectiva = resolverBaseUsdtEfectivaParaCliente(prodOItem, cliObj);
      return calcularPrecioDesdeBaseUsdt(baseEfectiva, canal);
    }
    if (tarifaModo === "detal" && fijo > 0) {
      return redondear2(fijo);
    }
    return redondear2(costo * factor);
  }

  function detectarTarifaPorMetodosSeleccionados() {
    if (!pagos.length) return "USDT";
    const tieneUsdtODivisa = pagos.some(
      (p) => esMetodoDivisaUsd(p.metodo) || (esMetodoBs(p.metodo) && p.tasaBsModo === "USDT")
    );
    if (tieneUsdtODivisa) return "USDT";
    const todosEur = pagos.every((p) => esMetodoEur(p.metodo) || (esMetodoBs(p.metodo) && p.tasaBsModo === "EUR"));
    if (todosEur) return "EUR";
    const todosBcv = pagos.every((p) => esMetodoBs(p.metodo) && (p.tasaBsModo || "BCV") === "BCV");
    if (todosBcv) return "BCV";
    return "USDT";
  }

  function aplicarTarifaVenta(nuevaTarifa, { manual = false, refrescar = true } = {}) {
    tarifaVentaModo = ["USDT", "BCV", "EUR"].includes(nuevaTarifa) ? nuevaTarifa : "USDT";
    if (manual) tarifaVentaManual = true;
    actualizarBotonesTarifaVentaUI();

    if (esModoCalzado && carrito.length) {
      recalcularPreciosCarritoPorClienteYTarifa();
    }

    const tasas = getTasaActiva(state);
    pagos.forEach((p) => {
      if (esMetodoBs(p.metodo)) {
        p.tasaBsModo = tarifaVentaModo;
      }
      sincronizarConversionesPago(p, tasas);
    });
    actualizarAutoLlenadoUnicoSiAplica();

    if (refrescar) {
      renderCarrito();
      if (busqAbierta || busqEl.value.trim()) renderBusqueda();
    }
    persistirBorradorPos();
  }

  function actualizarBotonesTarifaVentaUI() {
    root.querySelectorAll(".btn-tarifa-venta").forEach((btn) => {
      const act = btn.dataset.tarifaventa === tarifaVentaModo;
      btn.className = act
        ? "btn-tarifa-venta px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer whitespace-nowrap"
        : "btn-tarifa-venta px-2.5 py-1 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer whitespace-nowrap";
    });
  }

  root.querySelectorAll(".btn-tarifa-venta").forEach((btn) => {
    btn.addEventListener("click", () => {
      aplicarTarifaVenta(btn.dataset.tarifaventa || "USDT", { manual: true, refrescar: true });
    });
  });

  function abrirPreviewCapture(capObj, titulo = "Comprobante de Pago") {
    if (!capObj?.dataUrl) return;
    root.querySelector("#titPreviewCapturePos").textContent = `${titulo} (${capObj.nombreArchivo || ""})`;
    const body = root.querySelector("#bodyPreviewCapturePos");
    if (capObj.tipo === "pdf") {
      body.innerHTML = `<iframe src="${capObj.dataUrl}" class="w-full h-[65vh] rounded-xl border border-slate-300 bg-white"></iframe>`;
    } else {
      body.innerHTML = `<img src="${capObj.dataUrl}" alt="Comprobante" class="max-h-[68vh] w-auto object-contain rounded-xl shadow" />`;
    }
    modalPreviewCap.classList.remove("hidden");
  }

  root.querySelector("#btnCerrarPreviewCapPos").addEventListener("click", () => {
    modalPreviewCap.classList.add("hidden");
  });
  modalPreviewCap.addEventListener("click", (e) => {
    if (e.target === modalPreviewCap) modalPreviewCap.classList.add("hidden");
  });

  if (esCapturesActivos) {
    const posGastoMontoEl = root.querySelector("#posGastoMonto");
    const posGastoFileEl = root.querySelector("#posGastoFile");
    const posGastoFileInfoEl = root.querySelector("#posGastoFileInfo");
    const posGastoEquivEl = root.querySelector("#posGastoEquivLive");
    const lblMontoGastoPos = root.querySelector("#lblMontoGastoPos");
    const gridCatsGastoPos = root.querySelector("#gridCatsGastoPos");
    const panelEditCatsPos = root.querySelector("#panelEditCatsGastoPos");
    const listaEditCatsPos = root.querySelector("#listaEditCatsGastoPos");
    const inpNuevaCatPos = root.querySelector("#inpNuevaCatGastoPos");
    const selTipoNuevaCatPos = root.querySelector("#selTipoNuevaCatGastoPos");
    const btnPickGastoFile = root.querySelector("#btnPickGastoFile");
    const lblPickGastoFile = root.querySelector("#lblPickGastoFile");
    const btnClearGastoFile = root.querySelector("#btnClearGastoFile");

    function renderCategoriasGastoPosUI() {
      if (!categoriasGastoLista.some((c) => c.id === gastoCatSeleccionada)) {
        gastoCatSeleccionada = categoriasGastoLista[0]?.id || "";
      }
      gridCatsGastoPos.innerHTML = categoriasGastoLista.map((c) => {
        const act = c.id === gastoCatSeleccionada;
        const tipoTag = c.tipoGasto === "operativo" ? "Op." : "Directo";
        return `
          <button type="button" data-gcat="${escaparHtml(c.id)}" title="${escaparHtml(c.label)} (${tipoTag})" class="btn-gcat-pos py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition ${act ? "bg-slate-950 border-slate-950 text-white shadow-2xs" : "bg-slate-50 border-slate-200 hover:border-slate-400 text-slate-800"}">
            ${escaparHtml(c.label)}
          </button>
        `;
      }).join("");
    }

    function renderListaEditorCatsPos() {
      listaEditCatsPos.innerHTML = draftCatsGasto.map((c, idx) => `
        <div class="flex items-center gap-1.5" data-ecatg-idx="${idx}">
          <input type="text" value="${escaparHtml(c.label)}" class="inp-edit-catg flex-1 min-w-0 bg-white border border-slate-300 rounded-lg px-2 py-1 text-xs font-bold text-slate-900" />
          <select class="sel-edit-tipo-catg bg-white border border-slate-300 rounded-lg px-1.5 py-1 text-[10px] font-extrabold text-slate-800 shrink-0">
            <option value="directo" ${c.tipoGasto !== "operativo" ? "selected" : ""}>Directo / Neto</option>
            <option value="operativo" ${c.tipoGasto === "operativo" ? "selected" : ""}>Operativo</option>
          </select>
          ${draftCatsGasto.length > 1 ? `<button type="button" class="btn-rm-catg px-2 py-1 rounded-lg bg-rose-100 text-rose-700 text-xs font-extrabold cursor-pointer">✕</button>` : ""}
        </div>
      `).join("");
    }

    root.querySelector("#btnToggleEditCatsGastoPos").addEventListener("click", () => {
      const abrir = panelEditCatsPos.classList.contains("hidden");
      if (abrir) {
        draftCatsGasto = categoriasGastoLista.map((c) => ({ ...c }));
        renderListaEditorCatsPos();
        panelEditCatsPos.classList.remove("hidden");
      } else {
        panelEditCatsPos.classList.add("hidden");
      }
    });

    root.querySelector("#btnCerrarEditCatsGastoPos").addEventListener("click", () => {
      panelEditCatsPos.classList.add("hidden");
    });

    listaEditCatsPos.addEventListener("input", (e) => {
      if (!e.target.classList.contains("inp-edit-catg")) return;
      const idx = Number(e.target.closest("[data-ecatg-idx]")?.dataset.ecatgIdx);
      if (draftCatsGasto[idx]) draftCatsGasto[idx].label = e.target.value;
    });

    listaEditCatsPos.addEventListener("change", (e) => {
      if (!e.target.classList.contains("sel-edit-tipo-catg")) return;
      const idx = Number(e.target.closest("[data-ecatg-idx]")?.dataset.ecatgIdx);
      if (draftCatsGasto[idx]) {
        draftCatsGasto[idx].tipoGasto = e.target.value === "operativo" ? "operativo" : "directo";
      }
    });

    listaEditCatsPos.addEventListener("click", (e) => {
      const btnRm = e.target.closest(".btn-rm-catg");
      if (!btnRm) return;
      const idx = Number(btnRm.closest("[data-ecatg-idx]")?.dataset.ecatgIdx);
      draftCatsGasto.splice(idx, 1);
      renderListaEditorCatsPos();
    });

    root.querySelector("#btnAddCatGastoPos").addEventListener("click", () => {
      const txt = inpNuevaCatPos.value.trim();
      if (!txt) return;
      const tipoElegido = selTipoNuevaCatPos?.value === "operativo" ? "operativo" : "directo";
      draftCatsGasto.push({ id: `cat_${Date.now()}`, label: txt, tipoGasto: tipoElegido });
      inpNuevaCatPos.value = "";
      renderListaEditorCatsPos();
    });

    root.querySelector("#btnGuardarCatsGastoPos").addEventListener("click", async () => {
      const limpias = draftCatsGasto
        .map((c, idx) => {
          const id = c.id || `cat_${idx}_${Date.now()}`;
          const label = String(c.label || "").trim();
          const tipoGasto = c.tipoGasto === "operativo" ? "operativo" : "directo";
          return { id, label, tipoGasto };
        })
        .filter((c) => c.label.length > 0);
      if (!limpias.length) return alert("Deja al menos una categoría.");
      const btn = root.querySelector("#btnGuardarCatsGastoPos");
      btn.disabled = true;
      try {
        await setDoc(refs.empresaRef, { categoriasGasto: limpias, actualizadoEn: serverTimestamp() }, { merge: true });
        categoriasGastoLista = limpias;
        if (state.empresa) state.empresa.categoriasGasto = limpias;
        renderCategoriasGastoPosUI();
        panelEditCatsPos.classList.add("hidden");
      } catch (err) {
        alert("No se pudieron guardar las categorías: " + err.message);
      } finally {
        btn.disabled = false;
      }
    });

    function actualizarBotonesOrigenGastoPosUI() {
      root.querySelectorAll(".btn-gorigen-pos").forEach((btn) => {
        const act = btn.dataset.gorigen === gastoOrigenSeleccionado;
        btn.className = act
          ? "btn-gorigen-pos py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer transition bg-slate-950 border-slate-950 text-white shadow-2xs"
          : "btn-gorigen-pos py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer transition bg-white border-slate-200 hover:border-slate-400 text-slate-800";
      });
    }

    function actualizarBotonesModalGastoUI() {
      renderCategoriasGastoPosUI();
      root.querySelectorAll(".btn-gmet-pos").forEach((btn) => {
        const act = btn.dataset.gmet === gastoMetodoSeleccionado;
        btn.className = act
          ? "btn-gmet-pos py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition bg-amber-600 border-amber-600 text-white shadow-2xs"
          : "btn-gmet-pos py-2 px-2.5 rounded-xl border text-left text-[11px] font-extrabold cursor-pointer truncate transition bg-white border-slate-200 hover:border-slate-400 text-slate-800";
      });

      if (esMetodoBs(gastoMetodoSeleccionado)) {
        lblMontoGastoPos.textContent = "3. Monto gastado en Bs. *";
      } else if (esMetodoEur(gastoMetodoSeleccionado)) {
        lblMontoGastoPos.textContent = "3. Monto gastado en EUR (€) *";
      } else if (gastoMetodoSeleccionado.toLowerCase().includes("usdt")) {
        lblMontoGastoPos.textContent = "3. Monto gastado en USDT *";
      } else {
        lblMontoGastoPos.textContent = "3. Monto gastado en USD ($) *";
      }
      actualizarBotonesOrigenGastoPosUI();
    }

    function calcularConversionGasto(montoIngresado, metodo, tasas) {
      const m = Number(montoIngresado || 0);
      const bcv = Number(tasas.bcvActiva || 0);
      const usdt = Number(tasas.usdtActiva || 0);
      const eur = Number(tasas.eurActiva || 0);

      if (esMetodoBs(metodo)) {
        const montoBs = redondear2(m);
        const montoUsd = bcv > 0 ? redondear2(montoBs / bcv) : 0;
        const montoUsdt = usdt > 0 ? redondear2(montoBs / usdt) : montoUsd;
        return { montoUsd, montoUsdt, montoBs };
      }

      if (esMetodoEur(metodo)) {
        const montoEur = redondear2(m);
        const montoBs = eur > 0 ? redondear2(montoEur * eur) : (bcv > 0 ? redondear2(montoEur * bcv) : 0);
        const montoUsd = bcv > 0 && montoBs > 0 ? redondear2(montoBs / bcv) : montoEur;
        const montoUsdt = usdt > 0 && montoBs > 0 ? redondear2(montoBs / usdt) : montoUsd;
        return { montoUsd, montoUsdt, montoBs };
      }

      if (metodo.toLowerCase().includes("usdt")) {
        const montoUsdt = redondear2(m);
        const montoBs = usdt > 0 ? redondear2(montoUsdt * usdt) : 0;
        const montoUsd = bcv > 0 && montoBs > 0 ? redondear2(montoBs / bcv) : montoUsdt;
        return { montoUsd, montoUsdt, montoBs };
      }

      const montoUsd = redondear2(m);
      const montoBs = usdt > 0 ? redondear2(montoUsd * usdt) : (bcv > 0 ? redondear2(montoUsd * bcv) : 0);
      return { montoUsd, montoUsdt: montoUsd, montoBs };
    }

    function actualizarEquivalenciaGastoLive() {
      const montoIngresado = parsearNumeroConComa(posGastoMontoEl.value);
      const tasas = getTasaActiva(state);
      const conv = calcularConversionGasto(montoIngresado, gastoMetodoSeleccionado, tasas);

      if (esMetodoBs(gastoMetodoSeleccionado)) {
        posGastoEquivEl.textContent = `Al momento: $${formatearMilesComa(conv.montoUsd)} BCV • ${formatearMilesComa(conv.montoUsdt)} USDT`;
      } else {
        posGastoEquivEl.textContent = `Al momento: ${formatearMilesComa(conv.montoUsdt)} USDT${conv.montoBs > 0 ? ` • Bs. ${formatearMilesComa(conv.montoBs)}` : ""}`;
      }
    }

    gridCatsGastoPos.addEventListener("click", (e) => {
      const btn = e.target.closest(".btn-gcat-pos");
      if (!btn) return;
      gastoCatSeleccionada = btn.dataset.gcat || categoriasGastoLista[0]?.id || "";
      renderCategoriasGastoPosUI();
    });

    root.querySelector("#gridMetodosGastoPos").addEventListener("click", (e) => {
      const btn = e.target.closest(".btn-gmet-pos");
      if (!btn) return;
      gastoMetodoSeleccionado = btn.dataset.gmet || METODOS_PAGO[0];
      actualizarBotonesModalGastoUI();
      actualizarEquivalenciaGastoLive();
    });

    root.querySelector("#gridOrigenGastoPos").addEventListener("click", (e) => {
      const btn = e.target.closest(".btn-gorigen-pos");
      if (!btn) return;
      gastoOrigenSeleccionado = btn.dataset.gorigen === "capital_externo" ? "capital_externo" : "caja_operativa";
      actualizarBotonesOrigenGastoPosUI();
    });

    posGastoMontoEl.addEventListener("focus", () => fijarCursorAlFinal(posGastoMontoEl));
    posGastoMontoEl.addEventListener("click", () => fijarCursorAlFinal(posGastoMontoEl));
    posGastoMontoEl.addEventListener("input", () => {
      formatearTextoEnInputConComa(posGastoMontoEl);
      actualizarEquivalenciaGastoLive();
    });

    btnPickGastoFile.addEventListener("click", () => posGastoFileEl.click());
    btnClearGastoFile.addEventListener("click", () => {
      captureGastoDraft = null;
      posGastoFileEl.value = "";
      posGastoFileInfoEl.textContent = "";
      lblPickGastoFile.textContent = "Adjuntar foto o PDF del recibo";
      btnClearGastoFile.classList.add("hidden");
    });

    root.querySelector("#btnAbrirGastoRapidoPos").addEventListener("click", () => {
      captureGastoDraft = null;
      categoriasGastoLista = obtenerCategoriasGastoEmpresa(state.empresa);
      gastoCatSeleccionada = categoriasGastoLista[0]?.id || "bolsas";
      gastoMetodoSeleccionado = METODOS_PAGO[0];
      gastoOrigenSeleccionado = "caja_operativa";
      posGastoMontoEl.value = "0";
      root.querySelector("#posGastoMotivo").value = "";
      posGastoFileEl.value = "";
      posGastoFileInfoEl.textContent = "";
      lblPickGastoFile.textContent = "Adjuntar foto o PDF del recibo";
      btnClearGastoFile.classList.add("hidden");
      panelEditCatsPos.classList.add("hidden");
      actualizarBotonesModalGastoUI();
      actualizarEquivalenciaGastoLive();
      modalGastoPos.classList.remove("hidden");
      setTimeout(() => {
        posGastoMontoEl.focus();
        fijarCursorAlFinal(posGastoMontoEl);
      }, 40);
    });

    const cerrarModalGasto = () => {
      captureGastoDraft = null;
      modalGastoPos.classList.add("hidden");
    };
    root.querySelector("#btnCerrarGastoPos").addEventListener("click", cerrarModalGasto);
    root.querySelector("#btnCancelarGastoPos").addEventListener("click", cerrarModalGasto);
    modalGastoPos.addEventListener("click", (e) => {
      if (e.target === modalGastoPos) cerrarModalGasto();
    });

    posGastoFileEl.addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      if (!f) {
        captureGastoDraft = null;
        posGastoFileInfoEl.textContent = "";
        lblPickGastoFile.textContent = "Adjuntar foto o PDF del recibo";
        btnClearGastoFile.classList.add("hidden");
        return;
      }
      try {
        posGastoFileInfoEl.textContent = "Procesando archivo...";
        const res = await procesarArchivoComprobante(f);
        captureGastoDraft = res;
        lblPickGastoFile.textContent = res.nombreArchivo;
        posGastoFileInfoEl.textContent = `✓ Listo: ${res.nombreArchivo} (${res.kb} KB)`;
        btnClearGastoFile.classList.remove("hidden");
      } catch (err) {
        captureGastoDraft = null;
        posGastoFileEl.value = "";
        posGastoFileInfoEl.textContent = "";
        lblPickGastoFile.textContent = "Adjuntar foto o PDF del recibo";
        btnClearGastoFile.classList.add("hidden");
        alert(err.message);
      }
    });

    root.querySelector("#formGastoRapidoPos").addEventListener("submit", async (e) => {
      e.preventDefault();
      const montoIngresado = parsearNumeroConComa(posGastoMontoEl.value);
      const motivo = root.querySelector("#posGastoMotivo").value.trim();
      const metodo = gastoMetodoSeleccionado;
      const catObj = categoriasGastoLista.find((c) => c.id === gastoCatSeleccionada) || categoriasGastoLista[0] || { id: "otros", label: "Otros", tipoGasto: "directo" };
      const tipoGastoCat = normalizarTipoGasto(catObj.tipoGasto, catObj.id, catObj.label);
      const esExterno = gastoOrigenSeleccionado === "capital_externo";

      if (montoIngresado <= 0) return alert("Ingresa un monto mayor a 0.");
      if (!motivo) return alert("Escribe el concepto del gasto.");

      const btn = root.querySelector("#btnGuardarGastoPos");
      btn.disabled = true;
      btn.textContent = "Guardando...";

      try {
        const now = Date.now();
        const tasas = getTasaActiva(state);
        const conv = calcularConversionGasto(montoIngresado, metodo, tasas);
        const montoOriginal = redondear2(montoIngresado);
        const gastoId = `GAS-${now}`;
        const fechaIso = obtenerFechaLocalIso(now);
        const fechaHoraTxt = new Intl.DateTimeFormat("es-VE", {
          timeZone: "America/Caracas",
          day: "2-digit", month: "2-digit", year: "numeric",
          hour: "2-digit", minute: "2-digit", hour12: true
        }).format(new Date(now));

        const monedaOriginal = esMetodoBs(metodo) ? "BS" : (esMetodoEur(metodo) ? "EUR" : (metodo.toLowerCase().includes("usdt") ? "USDT" : "USD"));

        let comprobanteId = "";
        if (captureGastoDraft?.dataUrl) {
          comprobanteId = `COMP-GAS-${now}`;
          await setDoc(doc(refs.comprobantes(), comprobanteId), {
            id: comprobanteId,
            origenTipo: "gasto",
            gastoId,
            origenFondos: gastoOrigenSeleccionado,
            tipoGasto: tipoGastoCat,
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
          tipoGasto: tipoGastoCat,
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
        const detalleMonto = monedaOriginal === "BS"
          ? `-Bs. ${formatearMilesComa(montoOriginal)} (Equiv.: $${formatearMilesComa(conv.montoUsd)} BCV / ${formatearMilesComa(conv.montoUsdt)} USDT)`
          : `-$${formatearMilesComa(conv.montoUsd)} (${formatearMilesComa(conv.montoUsdt)} USDT${conv.montoBs > 0 ? ` / Bs. ${formatearMilesComa(conv.montoBs)}` : ""})`;

        alert(
          `✓ Movimiento de Gasto Registrado\n\n` +
          `• Clasificación: ${tipoGastoCat === "operativo" ? "Gasto Operativo" : "Gasto Directo / Neto"}\n` +
          `• Origen: ${esExterno ? "Capital Externo (no resta de caja)" : "Caja Operativa"}\n` +
          `• Categoría: ${catObj.label}\n` +
          `• Concepto: ${motivo}\n` +
          `• Pagado con: ${metodo}\n` +
          `• Monto: ${detalleMonto}\n` +
          `• Fecha y hora: ${fechaHoraTxt}`
        );
      } catch (err) {
        alert("Error guardando gasto: " + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "✓ Guardar Movimiento";
      }
    });
  }

  function buscarProdCatalogo(itemCarrito) {
    return catalogo.find(
      (x) => x.id === itemCarrito.prodId || x.id === itemCarrito.id || x.codigo === itemCarrito.codigo
    );
  }

  function refrescarAvisoExcesoAlmacen() {
    if (!root.isConnected) return;
    const box = root.querySelector("#avisoExcesoAlmacen");
    const txt = root.querySelector("#txtAvisoExcesoAlmacen");
    const mensajes = [];

    for (const it of carrito) {
      const prod = buscarProdCatalogo(it);
      const dispAlm = Math.max(0, Number(prod?.stockAlmacen || 0));

      if (!usaDobleInventario) {
        if (it.cantidad > dispAlm) {
          mensajes.push(
            `<strong>${escaparHtml(it.codigo)}</strong>: estás facturando <strong>${it.cantidad} und</strong>, pero solo hay <strong>${dispAlm} und</strong> en inventario.`
          );
        }
        continue;
      }

      const dispPla = Math.max(0, Number(prod?.stockPlanta || 0));
      const esSinStock = Boolean(prod?.plantaSinStock);
      const notaPlanta = esSinStock
        ? ` (${lblPla}: sin stock)`
        : (dispPla > 0 ? ` (disponibles en ${lblPla}: ${dispPla})` : "");

      if (it.origen === "almacen" && it.cantidad > dispAlm) {
        const excedente = it.cantidad - dispAlm;
        if (dispAlm > 0) {
          mensajes.push(
            `<strong>${escaparHtml(it.codigo)}</strong>: solo hay <strong>${dispAlm} und</strong> en ${lblAlm}; se tomarán <strong>${dispAlm} und de ${lblAlm}</strong> y <strong>${excedente} und de ${lblPla}</strong>${notaPlanta}.`
          );
        } else {
          mensajes.push(
            `<strong>${escaparHtml(it.codigo)}</strong>: no hay stock en ${lblAlm} (0 und); las <strong>${it.cantidad} und</strong> se tomarán de <strong>${lblPla}</strong>${notaPlanta}.`
          );
        }
      }
    }

    if (!mensajes.length) {
      box.classList.add("hidden");
      return;
    }

    txt.innerHTML = mensajes.join("<br>");
    box.classList.remove("hidden");
  }

  function sincronizarSelectTarifaConFactor(val) {
    if (Math.abs(val - fMayor) < 0.001) tarifaEl.value = "mayor";
    else if (Math.abs(val - fDetal) < 0.001) tarifaEl.value = "detal";
    else tarifaEl.value = "custom";
  }

  function aplicarFactorPos(nuevoFactor, sincronizarInput = false, recalcularCarrito = true) {
    if (esModoCalzado) return;
    const val = parseMultiplicadorTexto(nuevoFactor);
    if (val === null) return;
    factorActual = val;
    if (sincronizarInput) {
      multEl.value = String(val);
      sincronizarSelectTarifaConFactor(val);
    }
    if (recalcularCarrito && carrito.length) {
      carrito = carrito.map((it) => {
        if (it.precioEditadoManual) return it;
        const prod = buscarProdCatalogo(it);
        const fijo = Number(it.precioVentaFijoUsd ?? prod?.precioVentaFijoUsd ?? 0);
        return {
          ...it,
          precioVentaFijoUsd: fijo,
          precioUsd: calcularPrecioUnitarioItem({ ...it, precioVentaFijoUsd: fijo }, tarifaEl.value, factorActual, tarifaVentaModo)
        };
      });
      renderCarrito();
    }
    if (busqAbierta || busqEl.value.trim()) renderBusqueda();
    persistirBorradorPos();
  }

  function aplicarClienteDetectado(cli, { rellenarDoc = true, rellenarNom = true, forzar = false } = {}) {
    if (!cli) return;
    if (rellenarDoc && cli.id && (forzar || !docEl.value.trim() || normalizarIdVE(docEl.value) === cli.id)) {
      docEl.value = cli.id;
    }
    if (rellenarNom && cli.nombre && (forzar || !nomEl.value.trim())) {
      nomEl.value = cli.nombre;
    }

    if (ultimoClienteAplicadoId !== cli.id) {
      ultimoClienteAplicadoId = cli.id;
      if (!esModoCalzado) {
        const fCli =
          Number(cli.ultimoMultiplicador) ||
          Number(cli.factorPersonalizado) ||
          (cli.tarifa === "mayor" ? fMayor : fDetal);
        aplicarFactorPos(fCli, true, false);
      }
    }

    if (esModoCalzado && carrito.length) {
      recalcularPreciosCarritoPorClienteYTarifa();
      renderCarrito();
    }
    if (busqAbierta || busqEl.value.trim()) renderBusqueda();

    usarSaldoFavorEnNota = true;
    refrescarEstadoClienteActual();
    persistirBorradorPos();
  }

  function renderSugerenciasCliente(textoRaw) {
    const q = normalizarBusquedaTexto(textoRaw);
    if (!q || q.length < 2) {
      sugCliEl.classList.add("hidden");
      return;
    }

    const matches = clientes.filter((c) => {
      if (!c.id || c.id === "V-00000000") return false;
      const nom = normalizarBusquedaTexto(c.nombre || "");
      const docNorm = normalizarBusquedaTexto(c.id || "");
      return nom.includes(q) || docNorm.includes(q);
    }).slice(0, 8);

    if (!matches.length) {
      sugCliEl.classList.add("hidden");
      return;
    }

    sugCliEl.innerHTML = matches.map((c) => {
      const multGuardado = Number(c.ultimoMultiplicador || c.factorPersonalizado || 0);
      return `
        <button type="button" class="btn-pick-cli-pos w-full text-left px-3 py-2 text-xs hover:bg-slate-100 flex items-center justify-between gap-2 cursor-pointer" data-clid="${encodeURIComponent(c.id)}">
          <div class="min-w-0 truncate">
            <span class="font-extrabold text-slate-900">${escaparHtml(c.nombre || c.id)}</span>
            <span class="font-mono-ve text-[10px] text-slate-500 ml-1">${escaparHtml(c.id)}</span>
          </div>
          ${!esModoCalzado && multGuardado > 0 ? `<span class="font-mono-ve text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 shrink-0">×${multGuardado}</span>` : ""}
        </button>
      `;
    }).join("");
    sugCliEl.classList.remove("hidden");
  }

  sugCliEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-pick-cli-pos");
    if (!btn) return;
    const clid = decodeURIComponent(btn.dataset.clid || "");
    const cli = clientes.find((c) => c.id === clid);
    sugCliEl.classList.add("hidden");
    if (cli) aplicarClienteDetectado(cli, { rellenarDoc: true, rellenarNom: true, forzar: true });
  });

  root.addEventListener("click", (e) => {
    if (!e.target.closest("#boxClientePos")) {
      sugCliEl.classList.add("hidden");
    }
    if (!e.target.closest("#wrapNacAgencia")) {
      root.querySelector("#menuNacAgencia")?.classList.add("hidden");
    }
  });

  function actualizarFolioUI() {
    if (!root.isConnected) return;
    root.querySelector("#nextFolioTxt").textContent = String(ultimoFolio + 1).padStart(5, "0");
  }

  function subtotalProductos() {
    const base = carrito.reduce((acc, it) => acc + it.cantidad * it.precioUsd, 0);
    return redondear2(base);
  }

  function montoEnvioActual() {
    if (!esEnviosActivos || tipoEntrega === "retiro") return 0;
    if (tipoEntrega === "delivery") return Math.max(0, Number(costoEnvioUsd || 0));
    if (tipoEntrega === "nacional" && modalidadPagoEnvio === "prepagado") {
      return Math.max(0, Number(costoEnvioUsd || 0));
    }
    return 0;
  }

  function totalVenta() {
    return redondear2(subtotalProductos() + montoEnvioActual());
  }

  function montoDescuentoFavorActual(tasas = getTasaActiva(state)) {
    if (saldoFavorDisponible <= 0.01 || !usarSaldoFavorEnNota) return 0;
    const favorEnCanal = convertirFavorAUnidadCanalVenta(
      saldoFavorDisponible,
      saldoFavorOrigenModo,
      tarifaVentaModo,
      tasas
    );
    return redondear2(Math.min(favorEnCanal, totalVenta()));
  }

  function montoObjetivoHoy(tasas = getTasaActiva(state)) {
    return Math.max(0, redondear2(totalVenta() - montoDescuentoFavorActual(tasas)));
  }

  function actualizarLogisticaUI() {
    if (!esEnviosActivos) return;
    root.querySelectorAll(".btn-tipo-entrega").forEach((btn) => {
      const act = btn.dataset.entrega === tipoEntrega;
      btn.className = act
        ? "btn-tipo-entrega py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-tipo-entrega py-1.5 px-2 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer";
    });

    const badge = root.querySelector("#badgeTipoEntrega");
    const panelDel = root.querySelector("#panelDeliveryLocal");
    const panelNac = root.querySelector("#panelEnvioNacional");

    panelDel.classList.toggle("hidden", tipoEntrega !== "delivery");
    panelNac.classList.toggle("hidden", tipoEntrega !== "nacional");

    if (tipoEntrega === "retiro") {
      badge.textContent = "Retiro en tienda";
      costoEnvioUsd = 0;
    } else if (tipoEntrega === "delivery") {
      badge.textContent = "Delivery local";
      costoEnvioUsd = parsearNumeroConComa(delCostoEl.value);
      const delDest = root.querySelector("#delDestinatario");
      if (!delDest.value.trim() && nomEl.value.trim()) delDest.value = nomEl.value.trim();
    } else {
      badge.textContent = "Envío nacional";
      const lblAg = root.querySelector("#lblNacAgencia");
      if (lblAg) lblAg.textContent = agenciaNacional;
      const btnCod = root.querySelector("#btnFleteCod");
      const btnPre = root.querySelector("#btnFletePrepagado");
      const wrapPre = root.querySelector("#wrapFletePrepagado");
      if (modalidadPagoEnvio === "cod") {
        btnCod.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-indigo-700 text-white cursor-pointer";
        btnPre.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-indigo-300 text-indigo-950 cursor-pointer";
        wrapPre.classList.add("hidden");
        costoEnvioUsd = 0;
      } else {
        btnPre.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-indigo-700 text-white cursor-pointer";
        btnCod.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-indigo-300 text-indigo-950 cursor-pointer";
        wrapPre.classList.remove("hidden");
        costoEnvioUsd = parsearNumeroConComa(nacCostoEl.value);
      }
      const nacDest = root.querySelector("#nacDestinatario");
      const nacCed = root.querySelector("#nacCedula");
      if (!nacDest.value.trim() && nomEl.value.trim()) nacDest.value = nomEl.value.trim();
      if (!nacCed.value.trim() && docEl.value.trim()) nacCed.value = docEl.value.trim();
    }

    actualizarAutoLlenadoUnicoSiAplica();
    recalcularYRenderPagos(false);
    persistirBorradorPos();
  }

  if (esEnviosActivos) {
    root.querySelectorAll(".btn-tipo-entrega").forEach((btn) => {
      btn.addEventListener("click", () => {
        tipoEntrega = btn.dataset.entrega || "retiro";
        actualizarLogisticaUI();
      });
    });

    root.querySelector("#btnFleteCod").addEventListener("click", () => {
      modalidadPagoEnvio = "cod";
      actualizarLogisticaUI();
    });

    root.querySelector("#btnFletePrepagado").addEventListener("click", () => {
      modalidadPagoEnvio = "prepagado";
      actualizarLogisticaUI();
    });

    [delCostoEl, nacCostoEl].forEach((inp) => {
      inp.addEventListener("focus", () => fijarCursorAlFinal(inp));
      inp.addEventListener("click", () => fijarCursorAlFinal(inp));
      inp.addEventListener("input", () => {
        const res = formatearTextoEnInputConComa(inp);
        costoEnvioUsd = res.valor;
        actualizarAutoLlenadoUnicoSiAplica();
        recalcularYRenderPagos(true);
        persistirBorradorPos();
      });
    });

    ["#delDestinatario", "#delTelefono", "#delDireccion", "#nacDestino", "#nacDestinatario", "#nacCedula", "#nacTelefono", "#nacGuia"].forEach((sel) => {
      root.querySelector(sel)?.addEventListener("input", persistirBorradorPos);
    });
  }

  function actualizarBotonesExcedente() {
    const btnV = root.querySelector("#btnExcedenteVuelto");
    const btnF = root.querySelector("#btnExcedenteFavor");
    if (modoExcedente === "vuelto") {
      btnV.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-sky-700 text-white cursor-pointer";
      btnF.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer";
    } else {
      btnF.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-emerald-700 text-white cursor-pointer";
      btnV.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer";
    }
  }

  root.querySelector("#btnExcedenteVuelto").addEventListener("click", () => {
    modoExcedente = "vuelto";
    actualizarBotonesExcedente();
    persistirBorradorPos();
  });

  root.querySelector("#btnExcedenteFavor").addEventListener("click", () => {
    modoExcedente = "favor";
    actualizarBotonesExcedente();
    persistirBorradorPos();
  });

  function actualizarBotonesDecisionFavor() {
    const btnUsar = root.querySelector("#btnDecidirUsarFavor");
    const btnGuardar = root.querySelector("#btnDecidirGuardarFavor");
    if (usarSaldoFavorEnNota) {
      btnUsar.className = "py-1.5 px-2.5 rounded-lg text-xs font-extrabold bg-emerald-700 text-white cursor-pointer";
      btnGuardar.className = "py-1.5 px-2.5 rounded-lg text-xs font-extrabold bg-white text-emerald-950 border border-emerald-300 cursor-pointer";
    } else {
      btnGuardar.className = "py-1.5 px-2.5 rounded-lg text-xs font-extrabold bg-emerald-700 text-white cursor-pointer";
      btnUsar.className = "py-1.5 px-2.5 rounded-lg text-xs font-extrabold bg-white text-emerald-950 border border-emerald-300 cursor-pointer";
    }
  }

  function convertirSaldoDeudaAUsdt(saldo, monedaDeuda = "USDT", tasas = getTasaActiva(state)) {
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

  function refrescarEstadoClienteActual() {
    if (!root.isConnected) return;
    const docId = normalizarIdVE(docEl.value);
    if (!docId || docId.length < 5 || docId === "V-00000000") {
      alertaBox.classList.add("hidden");
      limiteBox.classList.add("hidden");
      favorBox.classList.add("hidden");
      saldoFavorDisponible = 0;
      saldoFavorOrigenModo = "USDT";
      deudaActualClienteUsdt = 0;
      limiteCreditoCliente = 0;
      actualizarAutoLlenadoUnicoSiAplica();
      renderTotalesYRestante();
      return;
    }

    const cli = buscarClientePorDocumentoFlexible(docId);
    const tasas = getTasaActiva(state);
    saldoFavorDisponible = Number(cli?.saldoAFavorUsd || 0);
    saldoFavorOrigenModo = obtenerOrigenFavorModo(cli || {});
    limiteCreditoCliente = Number(cli?.limiteCreditoUsd || 0);

    const pendientes = deudasActivas.filter((n) => {
      if (n.anulada) return false;
      if (normalizarIdVE(n.cliente?.documento || "") !== docId) return false;
      return Number(n.saldoPendienteUsd || 0) > 0.01;
    });

    deudaActualClienteUsdt = redondear2(
      pendientes.reduce((acc, n) => acc + convertirSaldoDeudaAUsdt(n.saldoPendienteUsd || 0, n.monedaCredito || "USDT", tasas), 0)
    );

    limiteBox.classList.remove("hidden");
    if (limiteCreditoCliente > 0) {
      const cupo = redondear2(limiteCreditoCliente - deudaActualClienteUsdt);
      root.querySelector("#txtLimiteActual").textContent = `$${formatearMilesComa(limiteCreditoCliente)}`;
      root.querySelector("#txtCupoDisponible").textContent = cupo >= 0
        ? `(Cupo disponible: ${formatearMilesComa(cupo)} USDT)`
        : `(Excedido en ${formatearMilesComa(Math.abs(cupo))} USDT)`;
    } else {
      root.querySelector("#txtLimiteActual").textContent = "Sin límite";
      root.querySelector("#txtCupoDisponible").textContent = "";
    }
    inpLimitePos.value = formatearMilesComa(limiteCreditoCliente);

    if (saldoFavorDisponible > 0.01) {
      const cliNombre = nomEl.value.trim() || cli?.nombre || docId;
      const metOrigen = cli?.saldoFavorMetodo || "";
      const origenModo = saldoFavorOrigenModo;
      const etiquetaOrigen = metOrigen || (origenModo === "USDT" ? "Binance USDT" : (origenModo === "EUR" ? "Efectivo EUR" : "Pago Móvil Bs."));

      const tasaDiaOrigen = tasaOrigenFavorEnBs(origenModo, tasas);
      const bsActualizados = tasaDiaOrigen > 0 ? redondear2(saldoFavorDisponible * tasaDiaOrigen) : 0;

      const convFavor = formatearSaldoFavorSegunOrigen(saldoFavorDisponible, monedaVistaFavor, tasas, origenModo);
      const montoBaseEtiqueta = origenModo === "USDT"
        ? `${formatearMilesComa(saldoFavorDisponible)} USDT`
        : (origenModo === "EUR" ? `€${formatearMilesComa(saldoFavorDisponible)}` : `$${formatearMilesComa(saldoFavorDisponible)}`);

      root.querySelector("#txtSaldoFavor").textContent =
        `${cliNombre} tiene un saldo a favor de ${montoBaseEtiqueta} por ${etiquetaOrigen} (${convFavor.texto}).`;
      root.querySelector("#equivSaldoFavor").textContent =
        `Equivalencia a tasa ${origenModo} del día: ${bsActualizados > 0 ? `Bs. ${formatearMilesComa(bsActualizados)}` : "Bs. --"}`;
      root.querySelector("#subSaldoFavor").textContent = usarSaldoFavorEnNota
        ? "Se descontará automáticamente del total de esta nota."
        : "Quedará intacto para después y se cobrará la nota aparte.";
      actualizarBotonesDecisionFavor();
      favorBox.classList.remove("hidden");
    } else {
      favorBox.classList.add("hidden");
    }

    if (!pendientes.length) {
      alertaBox.classList.add("hidden");
    } else {
      const nombreCli = nomEl.value.trim() || pendientes[0]?.cliente?.nombre || docId;
      root.querySelector("#txtAlertaDeuda").textContent =
        `${nombreCli} (${docId}) tiene una deuda total de ${formatearMilesComa(deudaActualClienteUsdt)} USDT.`;
      root.querySelector("#subAlertaDeuda").textContent = pendientes.length === 1
        ? `Corresponde a 1 nota pendiente (${formatearMilesComa(deudaActualClienteUsdt)} USDT ref.).`
        : `Suma de ${pendientes.length} notas pendientes (${formatearMilesComa(deudaActualClienteUsdt)} USDT ref.).`;
      alertaBox.classList.remove("hidden");
    }

    actualizarAutoLlenadoUnicoSiAplica();
    renderTotalesYRestante(tasas);
  }

  root.querySelector("#btnEditarLimitePos").addEventListener("click", () => {
    const wrap = root.querySelector("#wrapEditLimitePos");
    wrap.classList.toggle("hidden");
    if (!wrap.classList.contains("hidden")) {
      inpLimitePos.focus();
      fijarCursorAlFinal(inpLimitePos);
    }
  });

  inpLimitePos.addEventListener("input", () => formatearTextoEnInputConComa(inpLimitePos));
  inpLimitePos.addEventListener("click", () => fijarCursorAlFinal(inpLimitePos));

  root.querySelector("#btnGuardarLimitePos").addEventListener("click", async () => {
    const docId = normalizarIdVE(docEl.value);
    if (!docId || docId === "V-00000000") return;
    const nuevoLim = Math.max(0, parsearNumeroConComa(inpLimitePos.value));
    const nomCli = nomEl.value.trim() || clientes.find((c) => c.id === docId)?.nombre || docId;

    await setDoc(doc(refs.clientes(), docId), {
      documento: docId,
      nombre: nomCli,
      limiteCreditoUsd: nuevoLim,
      actualizadoEn: serverTimestamp()
    }, { merge: true });

    const ex = clientes.find((c) => c.id === docId);
    if (ex) ex.limiteCreditoUsd = nuevoLim;
    else clientes.push({ id: docId, documento: docId, nombre: nomCli, limiteCreditoUsd: nuevoLim });

    root.querySelector("#wrapEditLimitePos").classList.add("hidden");
    refrescarEstadoClienteActual();
  });

  selMonFavor.addEventListener("change", () => {
    monedaVistaFavor = selMonFavor.value;
    refrescarEstadoClienteActual();
    persistirBorradorPos();
  });

  root.querySelector("#btnDecidirUsarFavor").addEventListener("click", () => {
    usarSaldoFavorEnNota = true;
    refrescarEstadoClienteActual();
    recalcularYRenderPagos(false);
    persistirBorradorPos();
  });

  root.querySelector("#btnDecidirGuardarFavor").addEventListener("click", () => {
    usarSaldoFavorEnNota = false;
    refrescarEstadoClienteActual();
    recalcularYRenderPagos(false);
    persistirBorradorPos();
  });

  root.querySelector("#btnVerDeudaCliente").addEventListener("click", () => {
    persistirBorradorPos();
    if (typeof window.NEXUS_VE_NAV === "function") window.NEXUS_VE_NAV("deudores");
  });

  function renderTotalesYRestante(tasas = getTasaActiva(state)) {
    if (!root.isConnected) return;
    const subProd = subtotalProductos();
    const envioUsd = montoEnvioActual();
    const total = totalVenta();
    const descuento = montoDescuentoFavorActual(tasas);
    const objetivo = montoObjetivoHoy(tasas);
    const sim = simboloCanalActual();

    const bcv = Number(tasas.bcvActiva || tasas.bcvHoy || 0);
    const usdt = Number(tasas.usdtActiva || tasas.usdt || 0);
    const eur = Number(tasas.eurActiva || tasas.eur || 0);
    const tCanal = tasaCanalVentaBs(tarifaVentaModo, tasas);

    const filaSubProd = root.querySelector("#filaSubtotalProductos");
    const filaEnvio = root.querySelector("#filaCargoEnvio");
    if (envioUsd > 0.005) {
      filaSubProd.classList.remove("hidden");
      filaEnvio.classList.remove("hidden");
      root.querySelector("#posSubtotalProdUsd").textContent = `${sim}${formatearMilesComa(subProd)}`;
      root.querySelector("#lblCargoEnvio").textContent = tipoEntrega === "delivery"
        ? "Delivery local"
        : `Flete ${agenciaNacional}`;
      root.querySelector("#posCargoEnvioUsd").textContent = `+${sim}${formatearMilesComa(envioUsd)}`;
    } else {
      filaSubProd.classList.add("hidden");
      filaEnvio.classList.add("hidden");
    }

    const lblBcv = root.querySelector("#lblTasaBcvPos");
    const lblTotalPrincipal = root.querySelector("#lblTotalPrincipal");

    let totalBsCalculado = 0;
    let refUsdtCalculado = 0;
    let refEurCalculado = 0;
    let etiquetaTasaVuelto = tasas.etiquetaBcv || "BCV Hoy";

    if (tarifaVentaModo === "EUR") {
      if (lblBcv) lblBcv.textContent = "EUR";
      if (lblTotalPrincipal) lblTotalPrincipal.textContent = "TOTAL EUR (+5)";
      etiquetaTasaVuelto = "EUR";
      root.querySelector("#posTotalUsd").textContent = `€${formatearMilesComa(total)}`;
      totalBsCalculado = eur > 0 ? redondear2(total * eur) : 0;
      refEurCalculado = redondear2(total);
      refUsdtCalculado = (totalBsCalculado > 0 && usdt > 0)
        ? redondear2(totalBsCalculado / usdt)
        : redondear2(total);
    } else if (tarifaVentaModo === "BCV") {
      if (lblBcv) lblBcv.textContent = tasas.etiquetaBcv || "BCV Hoy";
      if (lblTotalPrincipal) lblTotalPrincipal.textContent = `TOTAL (${tasas.etiquetaBcv || "BCV"})`;
      etiquetaTasaVuelto = tasas.etiquetaBcv || "BCV Hoy";
      root.querySelector("#posTotalUsd").textContent = `$${formatearMilesComa(total)}`;
      totalBsCalculado = bcv > 0 ? redondear2(total * bcv) : 0;
      refUsdtCalculado = (totalBsCalculado > 0 && usdt > 0)
        ? redondear2(totalBsCalculado / usdt)
        : redondear2(total);
      refEurCalculado = (totalBsCalculado > 0 && eur > 0)
        ? redondear2(totalBsCalculado / eur)
        : 0;
    } else {
      if (lblBcv) lblBcv.textContent = usdt > 0 ? "USDT" : (tasas.etiquetaBcv || "BCV Hoy");
      if (lblTotalPrincipal) lblTotalPrincipal.textContent = "TOTAL USD (USDT)";
      etiquetaTasaVuelto = usdt > 0 ? "USDT" : (tasas.etiquetaBcv || "BCV Hoy");
      root.querySelector("#posTotalUsd").textContent = `$${formatearMilesComa(total)}`;
      const tasaUsdtBase = usdt > 0 ? usdt : bcv;
      totalBsCalculado = tasaUsdtBase > 0 ? redondear2(total * tasaUsdtBase) : 0;
      refUsdtCalculado = redondear2(total);
      refEurCalculado = (totalBsCalculado > 0 && eur > 0)
        ? redondear2(totalBsCalculado / eur)
        : 0;
    }

    const tieneTasaBs = tarifaVentaModo === "EUR"
      ? eur > 0
      : (tarifaVentaModo === "BCV" ? bcv > 0 : (usdt > 0 || bcv > 0));

    root.querySelector("#posTotalBs").textContent = tieneTasaBs
      ? `Bs. ${formatearMilesComa(totalBsCalculado)}`
      : "Bs. --";
    root.querySelector("#posTotalUsdt").textContent = `${formatearMilesComa(refUsdtCalculado)} USDT`;
    root.querySelector("#posTotalEur").textContent = (tarifaVentaModo === "EUR" || (totalBsCalculado > 0 && eur > 0))
      ? `€ ${formatearMilesComa(refEurCalculado)}`
      : "€ --";

    const filaDesc = root.querySelector("#filaDescuentoFavor");
    const filaNeto = root.querySelector("#filaNetoPagar");
    if (descuento > 0.01) {
      filaDesc.classList.remove("hidden");
      filaNeto.classList.remove("hidden");
      root.querySelector("#posDescuentoFavor").textContent = `-${sim}${formatearMilesComa(descuento)}`;
      root.querySelector("#posNetoPagar").textContent = `${sim}${formatearMilesComa(objetivo)}`;
    } else {
      filaDesc.classList.add("hidden");
      filaNeto.classList.add("hidden");
    }

    const cubierto = redondear2(pagos.reduce((acc, p) => acc + Number(p.montoUsd || 0), 0));
    const restante = Math.max(0, redondear2(objetivo - cubierto));
    const excedente = Math.max(0, redondear2(cubierto - objetivo));

    const restEl = root.querySelector("#posRestante");
    restEl.textContent = `${sim}${formatearMilesComa(restante)}`;
    restEl.className = esCredito
      ? "font-mono-ve text-amber-800"
      : (restante <= 0.01 ? "font-mono-ve text-emerald-700" : "font-mono-ve text-rose-600");

    const panelVuelto = root.querySelector("#panelVueltoCambio");
    if (excedente > 0.01) {
      panelVuelto.classList.remove("hidden");
      root.querySelector("#posVueltoUsd").textContent = `${sim}${formatearMilesComa(excedente)}`;
      root.querySelector("#posVueltoBs").textContent = tCanal > 0
        ? `Bs. ${formatearMilesComa(excedente * tCanal)} (${etiquetaTasaVuelto})`
        : "Bs. --";
      actualizarBotonesExcedente();
    } else {
      panelVuelto.classList.add("hidden");
    }

    const alertaLim = root.querySelector("#alertaExcesoLimite");
    if (esCredito && limiteCreditoCliente > 0 && (deudaActualClienteUsdt + restante) > limiteCreditoCliente + 0.01) {
      const proyectada = redondear2(deudaActualClienteUsdt + restante);
      alertaLim.textContent = `⚠️ Supera el límite de crédito ($${formatearMilesComa(limiteCreditoCliente)}). La deuda total quedaría en ${formatearMilesComa(proyectada)} USDT.`;
      alertaLim.classList.remove("hidden");
    } else {
      alertaLim.classList.add("hidden");
    }
  }

  function actualizarMonedaCreditoUI() {
    root.querySelectorAll(".btn-mon-cred").forEach((b) => {
      const act = b.dataset.moncred === monedaCredito;
      b.className = act
        ? "btn-mon-cred py-1.5 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-mon-cred py-1.5 rounded-lg text-[11px] font-extrabold bg-white border border-amber-300 text-amber-950 cursor-pointer";
    });
  }

  root.querySelectorAll(".btn-mon-cred").forEach((btn) => {
    btn.addEventListener("click", () => {
      monedaCredito = btn.dataset.moncred || "USDT";
      actualizarMonedaCreditoUI();
      persistirBorradorPos();
    });
  });

  function actualizarEstadoCreditoUI() {
    const btnCon = root.querySelector("#btnModoContado");
    const btnCre = root.querySelector("#btnModoCredito");
    const panelCre = root.querySelector("#panelCredito");
    const lblRest = root.querySelector("#lblRestante");
    const titPag = root.querySelector("#tituloPagosLbl");

    if (!esCredito) {
      btnCon.className = "py-1.5 rounded-lg text-xs font-extrabold bg-slate-950 text-white cursor-pointer";
      btnCre.className = "py-1.5 rounded-lg text-xs font-extrabold text-slate-700 cursor-pointer";
      panelCre.classList.add("hidden");
      titPag.textContent = "Método de Pago (máx. 4)";
      lblRest.textContent = "Restante por cubrir:";
      actualizarAutoLlenadoUnicoSiAplica();
    } else {
      btnCre.className = "py-1.5 rounded-lg text-xs font-extrabold bg-amber-600 text-white cursor-pointer";
      btnCon.className = "py-1.5 rounded-lg text-xs font-extrabold text-slate-700 cursor-pointer";
      panelCre.classList.remove("hidden");
      actualizarMonedaCreditoUI();
      titPag.textContent = "Abono Inicial / Pagos (máx. 4)";
      lblRest.textContent = "Quedará a crédito:";
    }
    recalcularYRenderPagos(false);
  }

  function seleccionarDiasCredito(dias, esManual = false) {
    diasCredito = Math.max(1, parseInt(dias, 10) || 15);
    root.querySelector("#resumenPlazoTxt").textContent = `${diasCredito} días`;
    root.querySelectorAll(".btn-dias").forEach((b) => {
      const activo = !esManual && Number(b.dataset.dias) === diasCredito;
      b.className = activo
        ? "btn-dias py-1.5 rounded-lg text-xs font-extrabold bg-amber-600 text-white border border-amber-600 cursor-pointer"
        : "btn-dias py-1.5 rounded-lg text-xs font-extrabold bg-white border border-amber-300 text-amber-900 cursor-pointer";
    });
    const btnMan = root.querySelector("#btnDiasManual");
    btnMan.className = esManual
      ? "py-1.5 rounded-lg text-xs font-extrabold bg-slate-950 text-white border border-slate-950 cursor-pointer"
      : "py-1.5 rounded-lg text-xs font-extrabold bg-white border border-slate-300 text-slate-800 cursor-pointer";
    persistirBorradorPos();
  }

  root.querySelector("#btnModoContado").addEventListener("click", () => {
    esCredito = false;
    actualizarEstadoCreditoUI();
    persistirBorradorPos();
  });

  root.querySelector("#btnModoCredito").addEventListener("click", () => {
    esCredito = true;
    pagos.forEach((p) => {
      p.montoUsd = 0;
      p.montoBs = 0;
      p.montoEur = 0;
      p.autoLlenado = false;
      p.manualBs = false;
    });
    actualizarEstadoCreditoUI();
    persistirBorradorPos();
  });

  root.querySelectorAll(".btn-dias").forEach((btn) => {
    btn.addEventListener("click", () => {
      root.querySelector("#wrapDiasManual").classList.add("hidden");
      seleccionarDiasCredito(Number(btn.dataset.dias), false);
    });
  });

  root.querySelector("#btnDiasManual").addEventListener("click", () => {
    const wrap = root.querySelector("#wrapDiasManual");
    wrap.classList.toggle("hidden");
    const inp = root.querySelector("#inpDiasManual");
    inp.focus();
    seleccionarDiasCredito(Number(inp.value) || 10, true);
  });

  root.querySelector("#inpDiasManual").addEventListener("input", (e) => {
    seleccionarDiasCredito(Number(e.target.value) || 1, true);
  });

  function actualizarBotonesSeleccionPagoUI() {
    const seleccionadas = new Set(pagos.map((p) => p.metodo));
    const badge = root.querySelector("#badgeCountMetodos");
    if (badge) badge.textContent = `${pagos.length} / 4 seleccionados`;

    root.querySelectorAll(".btn-met-toggle").forEach((btn) => {
      const met = btn.dataset.metbtn || "";
      const act = seleccionadas.has(met);
      const llena = !act && pagos.length >= 4;
      if (act) {
        btn.className = "btn-met-toggle py-1.5 px-2 rounded-xl border border-slate-950 bg-slate-950 text-white text-[11px] font-extrabold cursor-pointer truncate transition shadow-2xs";
      } else if (llena) {
        btn.className = "btn-met-toggle py-1.5 px-2 rounded-xl border border-slate-200 bg-slate-100 text-slate-400 text-[11px] font-bold cursor-not-allowed truncate transition";
      } else {
        btn.className = "btn-met-toggle py-1.5 px-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-[11px] font-extrabold cursor-pointer truncate transition";
      }
    });
  }

  root.querySelector("#selectorBotonesPago").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-met-toggle");
    if (!btn) return;
    const metodo = btn.dataset.metbtn || "";
    if (!metodo) return;

    const idxExistente = pagos.findIndex((p) => p.metodo === metodo);
    if (idxExistente >= 0) {
      pagos.splice(idxExistente, 1);
      if (!pagos.length) tarifaVentaManual = false;
      if (!tarifaVentaManual) {
        aplicarTarifaVenta(detectarTarifaPorMetodosSeleccionados(), { manual: false, refrescar: false });
      }
      renderCarrito();
      persistirBorradorPos();
      return;
    }

    if (pagos.length >= 4) {
      return alert("Solo puedes seleccionar hasta 4 formas de pago a la vez.");
    }

    const tasas = getTasaActiva(state);

    if (pagos.length === 1 && pagos[0].autoLlenado) {
      pagos[0].montoUsd = 0;
      pagos[0].montoBs = 0;
      pagos[0].montoEur = 0;
      pagos[0].autoLlenado = false;
      pagos[0].manualBs = false;
    }

    const esUnicoContado = !esCredito && pagos.length === 0;
    const tasaBsInicial = esMetodoBs(metodo)
      ? (tarifaVentaManual ? tarifaVentaModo : "BCV")
      : tarifaVentaModo;

    const nuevoPago = {
      metodo,
      montoUsd: 0,
      montoBs: 0,
      montoEur: 0,
      tasaBsModo: tasaBsInicial,
      tasaBsEditadaManual: false,
      referencia: "",
      capture: null,
      autoLlenado: esUnicoContado,
      manualBs: false
    };

    pagos.push(nuevoPago);

    if (!tarifaVentaManual) {
      aplicarTarifaVenta(detectarTarifaPorMetodosSeleccionados(), { manual: false, refrescar: false });
    }

    if (esUnicoContado) {
      nuevoPago.montoUsd = montoObjetivoHoy(tasas);
      if (esMetodoBs(metodo)) {
        nuevoPago.tasaBsModo = tarifaVentaModo;
      }
      sincronizarConversionesPago(nuevoPago, tasas);
    } else if (esMetodoBs(metodo)) {
      nuevoPago.tasaBsModo = tarifaVentaModo;
    }

    renderCarrito();
    persistirBorradorPos();
  });

  function sincronizarValoresEnDomSinDestruirFoco() {
    if (!root.isConnected) return;
    const tasas = getTasaActiva(state);
    pagos.forEach((p, idx) => {
      const row = pagosEl.querySelector(`[data-pidx="${idx}"]`);
      if (!row) return;
      const inpUsd = row.querySelector(".inp-pmonto");
      if (inpUsd && document.activeElement !== inpUsd) {
        inpUsd.value = formatearMilesComa(p.montoUsd);
      }
      const inpBs = row.querySelector(".inp-pmontobs");
      if (inpBs && document.activeElement !== inpBs) {
        inpBs.value = formatearMilesComa(p.montoBs);
      }
      const inpEur = row.querySelector(".inp-pmontoeur");
      if (inpEur && document.activeElement !== inpEur) {
        inpEur.value = formatearMilesComa(p.montoEur);
      }
    });
    renderTotalesYRestante(tasas);
  }

  function renderPagos() {
    if (!root.isConnected) return;
    actualizarBotonesSeleccionPagoUI();
    const tasas = getTasaActiva(state);
    const sim = simboloCanalActual();

    if (!pagos.length) {
      pagosEl.innerHTML = `<div class="text-[11px] text-slate-400 text-center py-2 rounded-xl border border-dashed border-slate-200">Toca arriba cómo cancela el cliente (hasta 4 formas de pago).</div>`;
      renderTotalesYRestante(tasas);
      return;
    }

    pagosEl.innerHTML = pagos.map((p, idx) => {
      const cap = p.capture || null;
      const phRef = placeholderReferenciaPorMetodo(p.metodo);
      const esBs = esMetodoBs(p.metodo);
      const esEur = esMetodoEur(p.metodo);
      const esEfecUsd = esMetodoEfectivoUsd(p.metodo);
      const tBsActual = tasaModoBsEspecifico(tarifaVentaModo, tarifaVentaModo, tasas);

      const bloqueBilletes = esEfecUsd
        ? `
          <div class="flex flex-wrap items-center gap-1 pt-0.5">
            <span class="text-[9px] font-extrabold uppercase text-slate-400 mr-0.5">Billetes:</span>
            ${[10, 20, 50, 100].map((b) => `<button type="button" data-billete="${b}" class="btn-billete-pos px-2 py-0.5 rounded-md bg-white border border-slate-300 hover:bg-slate-950 hover:text-white font-mono-ve text-[10px] font-extrabold cursor-pointer">$${b}</button>`).join("")}
          </div>
        `
        : "";

      const bloqueBs = esBs
        ? `
          <div class="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
            <div class="flex items-center gap-1.5">
              <span class="text-[10px] font-extrabold text-slate-600">Bs.:</span>
              <input type="text" inputmode="decimal" value="${formatearMilesComa(p.montoBs)}" class="inp-pmontobs w-32 bg-white border border-sky-300 rounded-lg px-2 py-1 text-xs font-mono-ve font-extrabold text-right" />
            </div>
            <span class="text-[10px] font-mono-ve font-bold text-slate-500">Tasa ${tarifaVentaModo}: ${tBsActual > 0 ? formatearMilesComa(tBsActual) : "--"} Bs</span>
          </div>
        `
        : "";

      const bloqueEur = esEur
        ? `
          <div class="flex items-center justify-between gap-1.5 pt-0.5">
            <div class="flex items-center gap-1">
              <span class="text-[10px] font-extrabold text-slate-600">€:</span>
              <input type="text" inputmode="decimal" value="${formatearMilesComa(p.montoEur)}" class="inp-pmontoeur w-24 bg-white border border-indigo-300 rounded-lg px-2 py-1 text-xs font-mono-ve font-extrabold text-right" />
            </div>
            <span class="text-[10px] font-mono-ve font-bold text-slate-500">EUR BCV: ${tasas.eurActiva ? `${formatearMilesComa(tasas.eurActiva)} Bs` : "--"}</span>
          </div>
        `
        : "";

      const bloqueCapture = esCapturesActivos
        ? `
          <div class="flex items-center justify-between gap-1.5 pt-1">
            <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" class="inp-file-cap hidden" />
            ${cap
              ? `
                <div class="flex items-center gap-1.5 min-w-0 flex-1">
                  <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900 truncate">
                    ✓ ${cap.tipo === "pdf" ? "PDF" : "Comprobante"} (${cap.kb} KB)
                  </span>
                  <button type="button" class="btn-ver-cap px-2 py-0.5 rounded-lg bg-white border border-emerald-300 text-emerald-900 text-[10px] font-extrabold cursor-pointer">
                    👁 Ver
                  </button>
                  <button type="button" class="btn-rm-cap text-[10px] font-extrabold text-rose-600 px-1 cursor-pointer">
                    Quitar
                  </button>
                </div>
              `
              : `
                <button type="button" class="btn-trig-cap inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-[10px] font-extrabold cursor-pointer">
                  📎 Adjuntar comprobante (JPG/PNG/PDF)
                </button>
              `}
          </div>
        `
        : "";

      return `
        <div class="p-2.5 rounded-xl bg-slate-50/90 border border-slate-200 space-y-1.5" data-pidx="${idx}">
          <div class="flex items-center justify-between gap-1.5">
            <span class="text-xs font-extrabold text-slate-900 truncate">${escaparHtml(p.metodo)}</span>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" class="btn-completar-restante px-2 py-0.5 rounded-md bg-white border border-slate-300 hover:bg-slate-950 hover:text-white text-[10px] font-extrabold cursor-pointer" title="Rellenar con el monto restante exacto">
                = Restante
              </button>
              <button type="button" class="btn-rm-pago text-xs font-bold text-rose-600 px-1 cursor-pointer" title="Desmarcar">✕</button>
            </div>
          </div>
          <div class="flex items-center gap-1.5">
            <input type="text" value="${escaparHtml(p.referencia || "")}" placeholder="${phRef}" class="inp-pref flex-1 min-w-0 bg-white border border-slate-300 rounded-lg px-2 py-1.5 text-[11px] font-mono-ve font-bold" />
            <div class="flex items-center bg-white border border-slate-300 rounded-lg overflow-hidden shrink-0">
              <span class="px-1.5 text-[10px] font-extrabold text-slate-500 bg-slate-50">${sim}</span>
              <input type="text" inputmode="decimal" value="${formatearMilesComa(p.montoUsd)}" class="inp-pmonto w-24 px-1.5 py-1.5 text-xs font-mono-ve font-bold text-right outline-none" />
            </div>
          </div>
          ${bloqueBilletes}
          ${bloqueBs}
          ${bloqueEur}
          ${bloqueCapture}
        </div>
      `;
    }).join("");

    renderTotalesYRestante(tasas);
  }

  function recalcularYRenderPagos(preserveFocus = false) {
    if (preserveFocus) {
      sincronizarValoresEnDomSinDestruirFoco();
    } else {
      renderPagos();
    }
  }

  function agregarProductoCaja(prodId, cantAgregar = 1) {
    const p = catalogo.find((x) => x.id === prodId || x.codigo === prodId);
    if (!p) return;
    const sum = Math.max(1, parseInt(cantAgregar, 10) || 1);
    const dispAlm = Math.max(0, Number(p.stockAlmacen || 0));
    const origenInicial = (!usaDobleInventario || dispAlm > 0) ? "almacen" : "planta";
    const cliObj = obtenerClienteActivoActual();
    const baseEfectiva = esModoCalzado ? resolverBaseUsdtEfectivaParaCliente(p, cliObj) : 0;
    const preciosEfectivos = esModoCalzado
      ? {
          usdt: baseEfectiva,
          bcv: calcularPrecioDesdeBaseUsdt(baseEfectiva, "BCV"),
          eur: calcularPrecioDesdeBaseUsdt(baseEfectiva, "EUR")
        }
      : obtenerPreciosCatalogoItem(p);

    const ex = carrito.find((x) => x.prodId === p.id && x.origen === origenInicial);
    if (ex) {
      ex.cantidad += sum;
      if (esModoCalzado && !ex.precioEditadoManual) {
        ex.precioVentaUsdt = preciosEfectivos.usdt;
        ex.precioVentaBcvUsd = preciosEfectivos.bcv;
        ex.precioVentaEurBcv = preciosEfectivos.eur;
        ex.precioUsd = calcularPrecioUnitarioItem(p, tarifaEl.value, factorActual, tarifaVentaModo, cliObj);
      }
    } else {
      carrito.push({
        id: p.id,
        prodId: p.id,
        codigo: p.codigo || p.id,
        descripcion: p.descripcion || p.codigo || p.id,
        marca: p.marca || "",
        talla: p.talla || "",
        colorProducto: p.colorProducto || "",
        categoria: p.categoria || "",
        proveedor: p.proveedor || "",
        fotoUrl: p.fotoUrl || p.fotoBase64 || "",
        costoUsd: Number(p.costoUsd || 0),
        precioVentaFijoUsd: Number(p.precioVentaFijoUsd || preciosEfectivos.usdt || 0),
        precioVentaUsdt: preciosEfectivos.usdt,
        precioVentaBcvUsd: preciosEfectivos.bcv,
        precioVentaEurBcv: preciosEfectivos.eur,
        precioUsd: calcularPrecioUnitarioItem(p, tarifaEl.value, factorActual, tarifaVentaModo, cliObj),
        precioEditadoManual: false,
        baseManualUsdt: null,
        precioManualValor: null,
        precioManualCanal: null,
        cantidad: sum,
        origen: origenInicial
      });
    }

    actualizarAutoLlenadoUnicoSiAplica();
    renderCarrito();
    persistirBorradorPos();
    busqAbierta = false;
    busqEl.value = "";
    const msgAdd = usaDobleInventario
      ? `✓ Agregado (${origenInicial === "almacen" ? lblAlm : lblPla}). Toca "Disponibles" o escribe para sumar más.`
      : `✓ Agregado al carrito. Toca "Disponibles" o escribe para sumar más.`;
    resEl.innerHTML = `<div class="text-xs text-emerald-700 font-bold text-center py-2">${msgAdd}</div>`;
    root.querySelector("#posCarritoCard")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function renderCarrito() {
    if (!root.isConnected) return;
    const totalUnds = carrito.reduce((acc, it) => acc + Number(it.cantidad || 0), 0);
    root.querySelector("#posCantItemsBadge").textContent = String(totalUnds);
    refrescarAvisoExcesoAlmacen();

    if (!carrito.length) {
      cartEl.innerHTML = `<div class="text-xs text-slate-400 text-center py-4">Carrito vacío.</div>`;
    } else {
      cartEl.innerHTML = carrito.map((it, idx) => {
        const prod = buscarProdCatalogo(it);
        const dispAlm = Math.max(0, Number(prod?.stockAlmacen || 0));
        const dispPla = Math.max(0, Number(prod?.stockPlanta || 0));
        const esSinStock = Boolean(prod?.plantaSinStock);
        const excedeAlm = (!usaDobleInventario || it.origen === "almacen") && it.cantidad > dispAlm;
        const tallaIt = it.talla || prod?.talla || "";
        const colorIt = it.colorProducto || prod?.colorProducto || "";
        const fotoIt = it.fotoUrl || prod?.fotoUrl || prod?.fotoBase64 || "";
        const precioMostrado = Number(it.precioUsd || 0);
        const simboloMoneda = simboloCanalActual();

        const badgeStockHtml = !usaDobleInventario
          ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full ${excedeAlm ? "bg-amber-200 text-amber-950" : "bg-emerald-100 text-emerald-800"}">STOCK: ${dispAlm}</span>`
          : `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full ${
              it.origen === "almacen" ? "bg-emerald-100 text-emerald-800" : "bg-sky-100 text-sky-800"
            }">${it.origen === "almacen"
              ? `${lblAlm.toUpperCase()} (disp: ${dispAlm})`
              : (esSinStock ? `${lblPla.toUpperCase()} (sin stock)` : `${lblPla.toUpperCase()} (disp: ${dispPla})`)}</span>`;

        const avisoLineaHtml = excedeAlm
          ? (usaDobleInventario
              ? `<div class="text-[10px] font-extrabold text-amber-900 mt-0.5">Se tomarán ${dispAlm} de ${lblAlm} y ${it.cantidad - dispAlm} de ${lblPla}</div>`
              : `<div class="text-[10px] font-extrabold text-amber-900 mt-0.5">⚠️ Solo hay ${dispAlm} und registradas en stock</div>`)
          : "";

        return `
          <div class="p-2.5 rounded-xl ${excedeAlm ? "bg-amber-50/70 border border-amber-300" : "bg-slate-50 border border-slate-200"} space-y-2" data-idx="${idx}">
            <div class="flex items-start justify-between gap-2">
              <div class="flex items-start gap-2 min-w-0 flex-1">
                ${fotoIt ? `<img src="${escaparHtml(fotoIt)}" alt="" class="w-9 h-9 rounded-lg object-cover border border-slate-200 shrink-0" />` : ""}
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="font-mono-ve text-[11px] font-extrabold text-slate-900">${escaparHtml(it.codigo)}</span>
                    ${tallaIt ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-900">Talla: ${escaparHtml(tallaIt)}</span>` : ""}
                    ${colorIt ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(colorIt)}</span>` : ""}
                    ${badgeStockHtml}
                  </div>
                  <div class="text-[11px] font-semibold text-slate-600 truncate">${escaparHtml(it.descripcion)}</div>
                  ${avisoLineaHtml}
                </div>
              </div>
              <button type="button" class="btn-rm text-xs font-bold text-rose-600 cursor-pointer px-1.5 py-0.5">✕</button>
            </div>
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-1">
                <button type="button" class="btn-menos w-7 h-7 rounded-lg bg-white border border-slate-300 text-xs font-extrabold text-slate-800 cursor-pointer">−</button>
                <input type="number" min="1" value="${it.cantidad}" class="inp-cant w-14 h-7 bg-white border border-slate-300 rounded-lg px-1 text-xs font-extrabold text-center font-mono-ve" />
                <button type="button" class="btn-mas w-7 h-7 rounded-lg bg-slate-950 text-white text-xs font-extrabold cursor-pointer">+</button>
              </div>
              <div class="flex items-center gap-1">
                <span class="text-[10px] font-bold text-slate-500">${simboloMoneda}</span>
                <input type="text" inputmode="decimal" value="${formatearMilesComa(precioMostrado)}" class="inp-prec w-24 h-7 bg-white border border-slate-300 rounded-lg px-1.5 text-xs font-bold text-right font-mono-ve" />
              </div>
              <div class="item-subtotal font-mono-ve text-xs font-extrabold text-slate-900">${simboloMoneda}${formatearMilesComa(it.cantidad * precioMostrado)}</div>
            </div>
          </div>
        `;
      }).join("");
    }
    actualizarAutoLlenadoUnicoSiAplica();
    recalcularYRenderPagos(false);
  }

  function renderBusqueda() {
    if (!root.isConnected) return;
    const q = busqEl.value.trim();
    if (!q && !busqAbierta) {
      resEl.innerHTML = `<div class="text-xs text-slate-400 text-center py-6">Escribe o toca "Disponibles" para agregar productos con stock...</div>`;
      return;
    }

    const disponibles = catalogo
      .filter((p) => cumpleFiltroEstricto(p, q, usaDobleInventario))
      .slice(0, 25);

    if (!disponibles.length) {
      const msgVacio = usaDobleInventario
        ? `No disponible / Sin stock en ${lblAlm} ni en ${lblPla}.`
        : "No disponible / Sin stock en inventario.";
      resEl.innerHTML = `<div class="text-xs text-slate-500 font-bold text-center py-6">${msgVacio}</div>`;
      return;
    }

    const cliObj = obtenerClienteActivoActual();

    resEl.innerHTML = disponibles.map((p) => {
      const dispAlm = Math.max(0, Number(p.stockAlmacen || 0));
      const dispPla = Math.max(0, Number(p.stockPlanta || 0));
      const esAlmacen = !usaDobleInventario || dispAlm > 0;
      const esSinStock = Boolean(p.plantaSinStock);
      const precio = calcularPrecioUnitarioItem(p, tarifaEl.value, factorActual, tarifaVentaModo, cliObj);
      const foto = p.fotoUrl || p.fotoBase64 || "";
      const simbolo = simboloCanalActual();

      const badgeDisp = !usaDobleInventario
        ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800">Stock: ${dispAlm}</span>`
        : (esAlmacen
            ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800">${lblAlm}: ${dispAlm}</span>`
            : (esSinStock
                ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-900">${lblPla}: Sin stock</span>`
                : `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-900">${lblPla}: ${dispPla}</span>`));

      return `
        <div class="fila-prod-pos p-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 active:bg-slate-100 flex items-center justify-between gap-2 cursor-pointer select-none" data-id="${encodeURIComponent(p.id)}">
          ${foto ? `<img src="${escaparHtml(foto)}" alt="" class="w-10 h-10 rounded-lg object-cover border border-slate-200 shrink-0 pointer-events-none" />` : ""}
          <div class="min-w-0 flex-1 pointer-events-none">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(p.codigo)}</span>
              ${p.talla ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-900">Talla: ${escaparHtml(p.talla)}</span>` : ""}
              ${p.colorProducto ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(p.colorProducto)}</span>` : ""}
              ${badgeDisp}
              ${p.marca && p.marca !== "GENÉRICO" ? `<span class="text-[9px] font-bold text-slate-500">${escaparHtml(p.marca)}</span>` : ""}
              ${usaDobleInventario && p.proveedor ? `<span class="text-[9px] font-bold text-slate-400">${escaparHtml(p.proveedor)}</span>` : ""}
            </div>
            <div class="text-[11px] font-semibold text-slate-600 truncate mt-0.5">${escaparHtml(p.descripcion)}</div>
          </div>
          <button type="button" class="btn-add-pos px-3 py-1.5 rounded-xl bg-slate-950 text-white text-xs font-extrabold cursor-pointer shrink-0" data-id="${encodeURIComponent(p.id)}">
            + ${simbolo}${formatearMilesComa(precio)}
          </button>
        </div>
      `;
    }).join("");
  }

  root.querySelector("#btnToggleBusqPos").addEventListener("click", () => {
    busqAbierta = !busqAbierta;
    if (!busqAbierta && !busqEl.value.trim()) {
      resEl.innerHTML = `<div class="text-xs text-slate-400 text-center py-6">Listado retraído.</div>`;
    } else {
      renderBusqueda();
    }
  });

  resEl.addEventListener("click", (e) => {
    const target = e.target.closest("[data-id]");
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    agregarProductoCaja(decodeURIComponent(target.dataset.id || ""), 1);
  });

  cartEl.addEventListener("focusin", (e) => {
    if (e.target.classList.contains("inp-prec")) fijarCursorAlFinal(e.target);
  });

  cartEl.addEventListener("input", (e) => {
    const row = e.target.closest("[data-idx]");
    if (!row) return;
    const idx = Number(row.dataset.idx);
    const simbolo = simboloCanalActual();
    if (e.target.classList.contains("inp-cant")) {
      carrito[idx].cantidad = Math.max(1, parseInt(e.target.value, 10) || 1);
      root.querySelector("#posCantItemsBadge").textContent = String(
        carrito.reduce((acc, it) => acc + Number(it.cantidad || 0), 0)
      );
      refrescarAvisoExcesoAlmacen();
    } else if (e.target.classList.contains("inp-prec")) {
      const res = formatearTextoEnInputConComa(e.target);
      carrito[idx].precioEditadoManual = true;
      carrito[idx].precioUsd = res.valor;
      carrito[idx].precioManualValor = res.valor;
      carrito[idx].precioManualCanal = tarifaVentaModo;
      carrito[idx].baseManualUsdt = extraerBaseUsdtDesdePrecioYCanal(res.valor, tarifaVentaModo);
    }
    const precioMostrado = Number(carrito[idx].precioUsd || 0);
    const subEl = row.querySelector(".item-subtotal");
    if (subEl) subEl.textContent = `${simbolo}${formatearMilesComa(carrito[idx].cantidad * precioMostrado)}`;
    actualizarAutoLlenadoUnicoSiAplica();
    recalcularYRenderPagos(true);
    persistirBorradorPos();
  });

  cartEl.addEventListener("click", (e) => {
    if (e.target.classList.contains("inp-prec")) {
      fijarCursorAlFinal(e.target);
      return;
    }
    const row = e.target.closest("[data-idx]");
    if (!row) return;
    const idx = Number(row.dataset.idx);
    if (e.target.closest(".btn-rm")) {
      carrito.splice(idx, 1);
      renderCarrito();
      persistirBorradorPos();
    } else if (e.target.closest(".btn-mas")) {
      carrito[idx].cantidad += 1;
      renderCarrito();
      persistirBorradorPos();
    } else if (e.target.closest(".btn-menos")) {
      if (carrito[idx].cantidad > 1) carrito[idx].cantidad -= 1;
      else carrito.splice(idx, 1);
      renderCarrito();
      persistirBorradorPos();
    }
  });

  pagosEl.addEventListener("focusin", (e) => {
    if (
      e.target.classList.contains("inp-pmonto") ||
      e.target.classList.contains("inp-pmontobs") ||
      e.target.classList.contains("inp-pmontoeur")
    ) {
      fijarCursorAlFinal(e.target);
    }
  });

  pagosEl.addEventListener("change", async (e) => {
    const row = e.target.closest("[data-pidx]");
    if (!row) return;
    const idx = Number(row.dataset.pidx);

    if (e.target.classList.contains("inp-file-cap")) {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const res = await procesarArchivoComprobante(file);
        pagos[idx].capture = res;
        renderPagos();
        persistirBorradorPos();
      } catch (err) {
        e.target.value = "";
        alert(err.message);
      }
    }
  });

  pagosEl.addEventListener("input", (e) => {
    const row = e.target.closest("[data-pidx]");
    if (!row) return;
    const idx = Number(row.dataset.pidx);
    const tasas = getTasaActiva(state);
    const tCanal = tasaCanalVentaBs(tarifaVentaModo, tasas);
    const tEur = Number(tasas.eurActiva || 0);

    if (e.target.classList.contains("inp-pmonto")) {
      pagos[idx].autoLlenado = false;
      pagos[idx].manualBs = false;
      const res = formatearTextoEnInputConComa(e.target);
      pagos[idx].montoUsd = res.valor;
      sincronizarConversionesPago(pagos[idx], tasas);
      recalcularYRenderPagos(true);
      persistirBorradorPos();
    } else if (e.target.classList.contains("inp-pmontobs")) {
      pagos[idx].autoLlenado = false;
      pagos[idx].manualBs = true;
      pagos[idx].tasaBsModo = tarifaVentaModo;
      const res = formatearTextoEnInputConComa(e.target);
      pagos[idx].montoBs = res.valor;
      const tBs = tasaModoBsEspecifico(tarifaVentaModo, tarifaVentaModo, tasas);
      pagos[idx].montoUsd = tBs > 0 ? redondear2(res.valor / tBs) : 0;
      recalcularYRenderPagos(true);
      persistirBorradorPos();
    } else if (e.target.classList.contains("inp-pmontoeur")) {
      pagos[idx].autoLlenado = false;
      pagos[idx].manualBs = false;
      const res = formatearTextoEnInputConComa(e.target);
      pagos[idx].montoEur = res.valor;
      if (tarifaVentaModo === "EUR") {
        pagos[idx].montoUsd = res.valor;
        pagos[idx].montoBs = tEur > 0 ? redondear2(res.valor * tEur) : 0;
      } else if (tEur > 0 && tCanal > 0) {
        const bsEquiv = redondear2(res.valor * tEur);
        pagos[idx].montoBs = bsEquiv;
        pagos[idx].montoUsd = redondear2(bsEquiv / tCanal);
      } else {
        pagos[idx].montoUsd = res.valor;
        pagos[idx].montoBs = 0;
      }
      recalcularYRenderPagos(true);
      persistirBorradorPos();
    } else if (e.target.classList.contains("inp-pref")) {
      pagos[idx].referencia = e.target.value;
      persistirBorradorPos();
    }
  });

  pagosEl.addEventListener("click", (e) => {
    if (
      e.target.classList.contains("inp-pmonto") ||
      e.target.classList.contains("inp-pmontobs") ||
      e.target.classList.contains("inp-pmontoeur")
    ) {
      fijarCursorAlFinal(e.target);
      return;
    }
    const row = e.target.closest("[data-pidx]");
    if (!row) return;
    const idx = Number(row.dataset.pidx);
    const tasas = getTasaActiva(state);

    if (e.target.closest(".btn-completar-restante")) {
      const otros = pagos.reduce((acc, p, i) => (i === idx ? acc : acc + Number(p.montoUsd || 0)), 0);
      const faltante = Math.max(0, redondear2(montoObjetivoHoy(tasas) - otros));
      pagos[idx].autoLlenado = false;
      pagos[idx].manualBs = false;
      pagos[idx].montoUsd = faltante;
      sincronizarConversionesPago(pagos[idx], tasas);
      recalcularYRenderPagos(false);
      persistirBorradorPos();
      return;
    }

    const btnBillete = e.target.closest(".btn-billete-pos");
    if (btnBillete) {
      pagos[idx].autoLlenado = false;
      pagos[idx].manualBs = false;
      pagos[idx].montoUsd = Number(btnBillete.dataset.billete);
      sincronizarConversionesPago(pagos[idx], tasas);
      recalcularYRenderPagos(true);
      persistirBorradorPos();
      return;
    }

    if (e.target.closest(".btn-trig-cap")) {
      row.querySelector(".inp-file-cap")?.click();
      return;
    }
    if (e.target.closest(".btn-ver-cap")) {
      const cap = pagos[idx]?.capture;
      if (cap) abrirPreviewCapture(cap, `Comprobante (${pagos[idx].metodo})`);
      return;
    }
    if (e.target.closest(".btn-rm-cap")) {
      pagos[idx].capture = null;
      renderPagos();
      persistirBorradorPos();
      return;
    }
    if (e.target.closest(".btn-rm-pago")) {
      pagos.splice(idx, 1);
      if (!pagos.length) tarifaVentaManual = false;
      if (!tarifaVentaManual) {
        aplicarTarifaVenta(detectarTarifaPorMetodosSeleccionados(), { manual: false, refrescar: false });
        renderCarrito();
        persistirBorradorPos();
        return;
      }
      recalcularYRenderPagos(false);
      persistirBorradorPos();
    }
  });

  docEl.addEventListener("input", () => {
    renderSugerenciasCliente(docEl.value);
    const cli = buscarClientePorDocumentoFlexible(docEl.value);
    if (cli) {
      aplicarClienteDetectado(cli, { rellenarDoc: false, rellenarNom: true, forzar: true });
      sugCliEl.classList.add("hidden");
    } else {
      ultimoClienteAplicadoId = "";
      if (esModoCalzado && carrito.length) {
        recalcularPreciosCarritoPorClienteYTarifa();
        renderCarrito();
      }
      if (busqAbierta || busqEl.value.trim()) renderBusqueda();
      refrescarEstadoClienteActual();
      persistirBorradorPos();
    }
  });

  docEl.addEventListener("blur", () => {
    const cli = buscarClientePorDocumentoFlexible(docEl.value);
    if (cli) {
      aplicarClienteDetectado(cli, { rellenarDoc: true, rellenarNom: true, forzar: true });
    } else {
      usarSaldoFavorEnNota = true;
      refrescarEstadoClienteActual();
      persistirBorradorPos();
    }
  });

  function buscarClientePorNombreExacto(texto) {
    const norm = normalizarBusquedaTexto(texto);
    if (!norm || norm.length < 3) return null;
    return clientes.find((c) => normalizarBusquedaTexto(c.nombre || "") === norm) || null;
  }

  nomEl.addEventListener("input", () => {
    renderSugerenciasCliente(nomEl.value);
    const cli = buscarClientePorNombreExacto(nomEl.value);
    if (cli) {
      aplicarClienteDetectado(cli, { rellenarDoc: true, rellenarNom: false, forzar: true });
      sugCliEl.classList.add("hidden");
    } else {
      persistirBorradorPos();
    }
  });

  nomEl.addEventListener("blur", () => {
    const cli = buscarClientePorNombreExacto(nomEl.value);
    if (cli) aplicarClienteDetectado(cli, { rellenarDoc: true, rellenarNom: false, forzar: true });
  });

  tarifaEl.addEventListener("change", () => {
    if (tarifaEl.value === "mayor") aplicarFactorPos(fMayor, true, true);
    else if (tarifaEl.value === "detal") aplicarFactorPos(fDetal, true, true);
    else multEl.focus();
    persistirBorradorPos();
  });

  multEl.addEventListener("input", () => {
    tarifaEl.value = "custom";
    aplicarFactorPos(multEl.value, false, true);
  });

  multEl.addEventListener("blur", () => {
    const val = parseMultiplicadorTexto(multEl.value);
    if (val !== null) {
      multEl.value = String(val);
      sincronizarSelectTarifaConFactor(val);
      aplicarFactorPos(val, false, true);
    } else {
      multEl.value = String(factorActual);
    }
  });

  function limpiarCaja() {
    docEl.value = "";
    nomEl.value = "";
    carrito = [];
    esCredito = false;
    monedaCredito = "USDT";
    diasCredito = 15;
    usarSaldoFavorEnNota = true;
    modoExcedente = "vuelto";
    saldoFavorDisponible = 0;
    saldoFavorOrigenModo = "USDT";
    deudaActualClienteUsdt = 0;
    limiteCreditoCliente = 0;
    cotizacionOrigenId = null;
    ultimoClienteAplicadoId = "";
    tipoEntrega = "retiro";
    modalidadPagoEnvio = "cod";
    costoEnvioUsd = 0;
    tarifaVentaModo = "USDT";
    tarifaVentaManual = false;
    establecerAgenciaNacional("MRW");

    if (esEnviosActivos) {
      root.querySelector("#delDestinatario").value = "";
      root.querySelector("#delTelefono").value = "";
      root.querySelector("#delDireccion").value = "";
      delCostoEl.value = "0";
      root.querySelector("#nacDestino").value = "";
      root.querySelector("#nacDestinatario").value = "";
      root.querySelector("#nacCedula").value = "";
      root.querySelector("#nacTelefono").value = "";
      nacCostoEl.value = "0";
      root.querySelector("#nacGuia").value = "";
      actualizarLogisticaUI();
    }

    pagos = [];
    alertaBox.classList.add("hidden");
    limiteBox.classList.add("hidden");
    favorBox.classList.add("hidden");
    root.querySelector("#avisoCostoCotizacion").classList.add("hidden");
    root.querySelector("#wrapDiasManual")?.classList.add("hidden");
    seleccionarDiasCredito(15, false);
    sugCliEl.classList.add("hidden");
    limpiarBorradorPersistido();
    actualizarBotonesTarifaVentaUI();
    actualizarEstadoCreditoUI();
    renderCarrito();
  }

  root.querySelector("#btnLimpiarPos").addEventListener("click", limpiarCaja);

  function construirItemsClasificados() {
    const itemsFinales = [];
    const avisosDivision = [];

    for (const it of carrito) {
      const prod = buscarProdCatalogo(it);
      const dispAlm = Math.max(0, Number(prod?.stockAlmacen || 0));
      const cantTotal = Math.max(1, Number(it.cantidad || 1));
      const costoFresco = prod ? Number(prod.costoUsd || 0) : Number(it.costoUsd || 0);
      const precioUnitFinal = redondear2(Number(it.precioUsd || 0));
      const metaExtra = {
        marca: it.marca || prod?.marca || "",
        talla: it.talla || prod?.talla || "",
        colorProducto: it.colorProducto || prod?.colorProducto || "",
        categoria: it.categoria || prod?.categoria || "",
        precioVentaFijoUsd: Number(it.precioVentaFijoUsd ?? prod?.precioVentaFijoUsd ?? 0)
      };

      if (!usaDobleInventario) {
        itemsFinales.push({
          ...it,
          ...metaExtra,
          id: prod?.id || it.prodId || it.id,
          prodId: prod?.id || it.prodId || it.id,
          costoUsd: costoFresco,
          precioUsd: precioUnitFinal,
          cantidad: cantTotal,
          origen: "almacen"
        });
        if (cantTotal > dispAlm) {
          avisosDivision.push(`${it.codigo}: vendiendo ${cantTotal} und (stock actual: ${dispAlm} und)`);
        }
        continue;
      }

      if (it.origen === "almacen" && cantTotal > dispAlm) {
        if (dispAlm > 0) {
          const cantPlanta = cantTotal - dispAlm;
          itemsFinales.push({
            ...it,
            ...metaExtra,
            id: prod?.id || it.prodId || it.id,
            prodId: prod?.id || it.prodId || it.id,
            costoUsd: costoFresco,
            precioUsd: precioUnitFinal,
            cantidad: dispAlm,
            origen: "almacen"
          });
          itemsFinales.push({
            ...it,
            ...metaExtra,
            id: prod?.id || it.prodId || it.id,
            prodId: prod?.id || it.prodId || it.id,
            costoUsd: costoFresco,
            precioUsd: precioUnitFinal,
            cantidad: cantPlanta,
            origen: "planta"
          });
          avisosDivision.push(`${it.codigo}: ${dispAlm} und de ${lblAlm} + ${cantPlanta} und de ${lblPla}`);
        } else {
          itemsFinales.push({
            ...it,
            ...metaExtra,
            id: prod?.id || it.prodId || it.id,
            prodId: prod?.id || it.prodId || it.id,
            costoUsd: costoFresco,
            precioUsd: precioUnitFinal,
            cantidad: cantTotal,
            origen: "planta"
          });
          avisosDivision.push(`${it.codigo}: ${cantTotal} und de ${lblPla} (sin stock en ${lblAlm})`);
        }
      } else {
        itemsFinales.push({
          ...it,
          ...metaExtra,
          id: prod?.id || it.prodId || it.id,
          prodId: prod?.id || it.prodId || it.id,
          costoUsd: costoFresco,
          precioUsd: precioUnitFinal,
          cantidad: cantTotal,
          origen: it.origen || (dispAlm > 0 ? "almacen" : "planta")
        });
      }
    }

    return { itemsFinales, avisosDivision };
  }

  function validarYConstruirLogistica(now, nomCli, docCli) {
    if (!esEnviosActivos || tipoEntrega === "retiro") {
      return { ok: true, envio: null };
    }

    if (tipoEntrega === "delivery") {
      const direccion = root.querySelector("#delDireccion").value.trim();
      if (!direccion) return { ok: false, error: "Ingresa la zona o dirección exacta del Delivery." };
      const destinatario = root.querySelector("#delDestinatario").value.trim() || nomCli;
      const telefono = root.querySelector("#delTelefono").value.trim();
      const cargo = Math.max(0, Number(costoEnvioUsd || 0));

      return {
        ok: true,
        envio: {
          tipo: "delivery",
          agencia: "Delivery Local",
          destino: direccion,
          destinatario,
          cedulaDestinatario: docCli !== "V-00000000" ? docCli : "",
          telefono,
          modalidadPagoEnvio: cargo > 0 ? "prepagado" : "incluido",
          montoEnvioUsd: redondear2(cargo),
          guia: "",
          estadoEnvio: "por_despachar",
          actualizadoTs: now
        }
      };
    }

    const agencia = agenciaNacional || "MRW";
    const destino = root.querySelector("#nacDestino").value.trim();
    const destinatario = root.querySelector("#nacDestinatario").value.trim();
    const telefono = root.querySelector("#nacTelefono").value.trim();
    const cedulaDestinatario = root.querySelector("#nacCedula").value.trim().toUpperCase();
    const guia = root.querySelector("#nacGuia").value.trim().toUpperCase();

    if (!destino) return { ok: false, error: "Ingresa el Estado / Ciudad / Oficina destino del envío nacional." };
    if (!destinatario || !telefono) return { ok: false, error: "Completa el nombre y teléfono de quien recibe el envío nacional." };

    const cargo = modalidadPagoEnvio === "prepagado" ? Math.max(0, Number(costoEnvioUsd || 0)) : 0;

    return {
      ok: true,
      envio: {
        tipo: "nacional",
        agencia,
        destino,
        destinatario,
        cedulaDestinatario,
        telefono,
        modalidadPagoEnvio,
        montoEnvioUsd: redondear2(cargo),
        guia,
        estadoEnvio: guia ? "enviado" : "por_despachar",
        actualizadoTs: now
      }
    };
  }

  async function emitirNota() {
    if (emitiendo) return;
    emitiendo = true;
    const btn = root.querySelector("#btnEmitirNota");
    const textoOriginalBtn = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Guardando venta...";

    const liberarBloqueo = () => {
      emitiendo = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = textoOriginalBtn;
      }
    };

    if (!carrito.length) {
      liberarBloqueo();
      return alert("Agrega al menos un producto.");
    }

    const docCli = normalizarIdVE(docEl.value) || "V-00000000";
    const nomCli = nomEl.value.trim() || "Consumidor Final";

    if (docCli !== "V-00000000") {
      const cliRegistrado = buscarClientePorDocumentoFlexible(docCli);
      if (cliRegistrado && cliRegistrado.nombre) {
        if (normalizarTextoComparacion(nomCli) !== normalizarTextoComparacion(cliRegistrado.nombre)) {
          liberarBloqueo();
          return alert(
            `El nombre del cliente no corresponde a la cédula registrada.\n\n` +
            `• Cédula / RIF: ${cliRegistrado.id || docCli}\n` +
            `• Nombre registrado: ${cliRegistrado.nombre}`
          );
        }
      }
    }

    const now = Date.now();
    const tasas = getTasaActiva(state);
    const tCanal = tasaCanalVentaBs(tarifaVentaModo, tasas);
    const sim = simboloCanalActual();

    const logisticaRes = validarYConstruirLogistica(now, nomCli, docCli);
    if (!logisticaRes.ok) {
      liberarBloqueo();
      return alert(logisticaRes.error);
    }

    const { itemsFinales, avisosDivision } = construirItemsClasificados();
    if (avisosDivision.length) {
      const msgConfirm = usaDobleInventario
        ? `Aviso de clasificación ${lblAlm} / ${lblPla}:\n\n• ${avisosDivision.join("\n• ")}\n\n¿Confirmar la nota con esta clasificación?`
        : `⚠️ Stock registrado insuficiente:\n\n• ${avisosDivision.join("\n• ")}\n\nEl stock quedará en 0. ¿Confirmar la venta de todas formas?`;
      if (!confirm(msgConfirm)) {
        liberarBloqueo();
        return;
      }
    }

    const subtotalProductosUsd = redondear2(
      itemsFinales.reduce((acc, it) => acc + it.cantidad * it.precioUsd, 0)
    );
    const costoTotalUsd = redondear2(
      itemsFinales.reduce((acc, it) => acc + it.cantidad * Number(it.costoUsd || 0), 0)
    );
    const cargoEnvioUsd = redondear2(Number(logisticaRes.envio?.montoEnvioUsd || 0));
    const totalUsd = redondear2(subtotalProductosUsd + cargoEnvioUsd);
    const utilidadUsd = redondear2(subtotalProductosUsd - costoTotalUsd);

    const descuentoSolicitado = montoDescuentoFavorActual(tasas);
    const objetivoSolicitado = Math.max(0, redondear2(totalUsd - descuentoSolicitado));

    let pagosValidos = pagos
      .filter((p) => Number(p.montoUsd) > 0 || Boolean(p.capture))
      .map((p) => {
        const usd = redondear2(Number(p.montoUsd || 0));
        let bsReal = 0;
        if (esMetodoBs(p.metodo)) {
          const tBs = tasaModoBsEspecifico(tarifaVentaModo, tarifaVentaModo, tasas);
          bsReal = Number(p.montoBs || 0) > 0
            ? redondear2(Number(p.montoBs))
            : (tBs > 0 ? redondear2(usd * tBs) : 0);
        } else if (esMetodoEur(p.metodo) && Number(p.montoEur || 0) > 0 && tasas.eurActiva > 0) {
          bsReal = redondear2(Number(p.montoEur) * tasas.eurActiva);
        } else {
          bsReal = tCanal > 0 ? redondear2(usd * tCanal) : 0;
        }
        const obj = {
          metodo: p.metodo,
          montoUsd: usd,
          montoBs: bsReal,
          referencia: String(p.referencia || "").trim(),
          _captureDraft: p.capture || null
        };
        if (esMetodoBs(p.metodo)) obj.tasaBsModo = tarifaVentaModo;
        if (esMetodoEur(p.metodo) && Number(p.montoEur || 0) > 0) obj.montoEur = redondear2(Number(p.montoEur));
        return obj;
      });

    const totalEntregadoHoy = redondear2(pagosValidos.reduce((acc, p) => acc + p.montoUsd, 0));
    const restanteSolicitado = Math.max(0, redondear2(objetivoSolicitado - totalEntregadoHoy));
    const excedenteSolicitado = Math.max(0, redondear2(totalEntregadoHoy - objetivoSolicitado));

    if (!esCredito && restanteSolicitado > 0.01) {
      liberarBloqueo();
      return alert(`Faltan ${sim}${formatearMilesComa(restanteSolicitado)} por cubrir en Método de Pago. Usa "= Restante" o completa el monto, o cambia a Crédito.`);
    }
    if (excedenteSolicitado > 0.01 && modoExcedente === "favor" && docCli === "V-00000000") {
      liberarBloqueo();
      return alert(`Para dejar +${sim}${formatearMilesComa(excedenteSolicitado)} como Saldo a Favor debes ingresar la Cédula/RIF real del cliente (o selecciona "Entregar Vuelto").`);
    }
    if (esCredito && restanteSolicitado > 0.01 && docCli === "V-00000000") {
      liberarBloqueo();
      return alert("Para emitir una nota a Crédito debes ingresar la Cédula o RIF del cliente.");
    }

    if (esCredito && limiteCreditoCliente > 0 && (deudaActualClienteUsdt + restanteSolicitado) > limiteCreditoCliente + 0.01) {
      const proyectada = redondear2(deudaActualClienteUsdt + restanteSolicitado);
      if (!confirm(`⚠️ ${nomCli} supera su límite de crédito ($${formatearMilesComa(limiteCreditoCliente)}).\nSu deuda total quedaría en ${formatearMilesComa(proyectada)} USDT.\n\n¿Autorizar y emitir esta nota de todas formas?`)) {
        liberarBloqueo();
        return;
      }
    }

    try {
      const fechaHoyLocal = obtenerFechaLocalIso(now);
      const jornadaId = state.empresa?.jornadaActivaId || fechaHoyLocal;
      const cotIdAEliminar = cotizacionOrigenId;

      const { nuevoNum, cambiosStock } = await runTransaction(db, async (tx) => {
        const empSnap = await tx.get(refs.empresaRef);
        const actual = Number(empSnap.data()?.correlativos?.notaEntregaActual || 0);
        const sigNum = actual + 1;
        const sigFolio = String(sigNum).padStart(5, "0");

        let cotSnap = null;
        if (cotIdAEliminar) {
          cotSnap = await tx.get(doc(refs.cotizaciones(), cotIdAEliminar));
        }

        let cliFavorFresco = 0;
        let cliOrigenFavorFresco = "USDT";
        let cliFavorMetodoFresco = "";
        let cliLimiteFresco = limiteCreditoCliente;
        let cliPreciosPrevios = {};
        if (docCli !== "V-00000000") {
          const cliSnap = await tx.get(doc(refs.clientes(), docCli));
          const cliData = cliSnap.data() || {};
          cliFavorFresco = Number(cliData.saldoAFavorUsd || 0);
          cliOrigenFavorFresco = obtenerOrigenFavorModo(cliData);
          cliFavorMetodoFresco = cliData.saldoFavorMetodo || "";
          if (cliData.limiteCreditoUsd !== undefined) {
            cliLimiteFresco = Number(cliData.limiteCreditoUsd || 0);
          }
          if (cliData.preciosPorVariante && typeof cliData.preciosPorVariante === "object") {
            cliPreciosPrevios = { ...cliData.preciosPorVariante };
          }
        }

        const favorEnCanalFresco = usarSaldoFavorEnNota && docCli !== "V-00000000"
          ? convertirFavorAUnidadCanalVenta(cliFavorFresco, cliOrigenFavorFresco, tarifaVentaModo, tasas)
          : 0;
        const descuentoRealCanal = redondear2(Math.min(favorEnCanalFresco, totalUsd));
        const descuentoRealUnidadFavor = redondear2(
          Math.min(cliFavorFresco, convertirDescuentoCanalAUnidadFavor(descuentoRealCanal, cliOrigenFavorFresco, tarifaVentaModo, tasas))
        );
        const objetivoReal = Math.max(0, redondear2(totalUsd - descuentoRealCanal));
        const restanteReal = Math.max(0, redondear2(objetivoReal - totalEntregadoHoy));
        const excedenteReal = Math.max(0, redondear2(totalEntregadoHoy - objetivoReal));

        if (!esCredito && restanteReal > 0.01) {
          throw new Error(`El saldo a favor cambió en línea: faltan ${sim}${formatearMilesComa(restanteReal)} por cubrir.`);
        }

        if (esCredito && cliLimiteFresco > 0 && (deudaActualClienteUsdt + restanteReal) > cliLimiteFresco + 0.01) {
          throw new Error(`Límite de crédito excedido ($${formatearMilesComa(cliLimiteFresco)}). Revisa el saldo del cliente antes de confirmar.`);
        }

        const vueltoEntregadoUsd = excedenteReal > 0.01 && modoExcedente === "vuelto" ? excedenteReal : 0;
        const sobrepagoGeneradoCanal = excedenteReal > 0.01 && modoExcedente === "favor" && docCli !== "V-00000000"
          ? excedenteReal
          : 0;

        let pagosAjustados = pagosValidos.map((p) => ({ ...p }));
        if (vueltoEntregadoUsd > 0.01 && pagosAjustados.length) {
          let porRestar = vueltoEntregadoUsd;
          const ordenIndices = pagosAjustados
            .map((p, idx) => ({ idx, esEfectivo: p.metodo.toLowerCase().includes("efectivo") }))
            .sort((a, b) => Number(b.esEfectivo) - Number(a.esEfectivo))
            .map((x) => x.idx);

          for (const i of ordenIndices) {
            if (porRestar <= 0.005) break;
            const desc = Math.min(pagosAjustados[i].montoUsd, porRestar);
            pagosAjustados[i].recibidoUsd = pagosAjustados[i].montoUsd;
            pagosAjustados[i].montoUsd = redondear2(pagosAjustados[i].montoUsd - desc);
            if (esMetodoBs(pagosAjustados[i].metodo)) {
              const tBs = tasaModoBsEspecifico(pagosAjustados[i].tasaBsModo || tarifaVentaModo, tarifaVentaModo, tasas);
              pagosAjustados[i].montoBs = tBs > 0 ? redondear2(pagosAjustados[i].montoUsd * tBs) : 0;
            } else if (esMetodoEur(pagosAjustados[i].metodo)) {
              const tEur = Number(tasas.eurActiva || 0);
              if (tarifaVentaModo === "EUR") {
                pagosAjustados[i].montoEur = pagosAjustados[i].montoUsd;
                pagosAjustados[i].montoBs = tEur > 0 ? redondear2(pagosAjustados[i].montoUsd * tEur) : 0;
              } else if (tCanal > 0 && tEur > 0) {
                pagosAjustados[i].montoBs = redondear2(pagosAjustados[i].montoUsd * tCanal);
                pagosAjustados[i].montoEur = redondear2(pagosAjustados[i].montoBs / tEur);
              }
            } else {
              pagosAjustados[i].montoBs = tCanal > 0 ? redondear2(pagosAjustados[i].montoUsd * tCanal) : 0;
            }
            porRestar = redondear2(porRestar - desc);
          }
        }

        let sobrepagoMetodo = "";
        let sobrepagoTasaModo = tarifaVentaModo;
        let sobrepagoAcreditadoOriginal = 0;
        if (sobrepagoGeneradoCanal > 0.01 && pagosAjustados.length) {
          const pagoOrigenSobrepago =
            [...pagosAjustados].reverse().find((p) => Number(p.montoUsd || 0) > 0) || pagosAjustados[0];
          sobrepagoMetodo = pagoOrigenSobrepago?.metodo || "Efectivo USD";
          sobrepagoTasaModo = esMetodoBs(sobrepagoMetodo)
            ? (pagoOrigenSobrepago?.tasaBsModo || tarifaVentaModo || "BCV")
            : (String(sobrepagoMetodo).toLowerCase().includes("usdt")
                ? "USDT"
                : (esMetodoEur(sobrepagoMetodo) ? "EUR" : tarifaVentaModo));
          sobrepagoAcreditadoOriginal = convertirEntreModosTasa(
            sobrepagoGeneradoCanal,
            tarifaVentaModo,
            sobrepagoTasaModo,
            tasas
          );
        }

        const deltasPorProd = new Map();
        for (const it of itemsFinales) {
          const pid = it.prodId || it.id;
          if (!pid) continue;
          const cant = Number(it.cantidad || 0);
          if (cant <= 0) continue;
          const acc = deltasPorProd.get(pid) || { almacen: 0, planta: 0, codigo: it.codigo || pid };
          if (!usaDobleInventario || it.origen === "almacen") acc.almacen += cant;
          else acc.planta += cant;
          deltasPorProd.set(pid, acc);
        }

        const prodSnaps = new Map();
        for (const [pid, delta] of deltasPorProd.entries()) {
          if (delta.almacen > 0) {
            const snap = await tx.get(doc(refs.catalogo(), pid));
            const dispReal = Math.max(0, Number(snap.data()?.stockAlmacen || 0));
            if (dispReal < delta.almacen) {
              throw new Error(`Error: sin stock para ${delta.codigo} (disponible: ${dispReal}, solicitado: ${delta.almacen}).`);
            }
            prodSnaps.set(pid, snap);
          }
        }

        const pagosParaNota = [];
        let pagosConCaptureCount = 0;

        pagosAjustados.forEach((p, idx) => {
          const { _captureDraft, ...limpioPago } = p;
          if (_captureDraft?.dataUrl) {
            const compId = `COMP-${sigFolio}-P${idx + 1}-${now}`;
            pagosConCaptureCount++;
            limpioPago.tieneCapture = true;
            limpioPago.comprobanteId = compId;
            limpioPago.captureTipo = _captureDraft.tipo;
            limpioPago.captureNombre = _captureDraft.nombreArchivo;

            tx.set(doc(refs.comprobantes(), compId), {
              id: compId,
              origenTipo: "nota_entrega",
              notaId: sigFolio,
              folio: sigFolio,
              pagoIndex: idx,
              metodo: limpioPago.metodo,
              montoUsd: limpioPago.montoUsd,
              referencia: limpioPago.referencia || "",
              tipoArchivo: _captureDraft.tipo,
              nombreArchivo: _captureDraft.nombreArchivo,
              kb: _captureDraft.kb,
              dataUrl: _captureDraft.dataUrl,
              clienteNombre: nomCli,
              clienteDoc: docCli,
              creadoTs: now,
              fechaIso: fechaHoyLocal,
              usuario: state.sesion.usuario || "Administrador",
              creadoEn: serverTimestamp()
            });
          } else {
            limpioPago.tieneCapture = false;
            limpioPago.comprobanteId = "";
          }
          pagosParaNota.push(limpioPago);
        });

        const saldoPendienteUsd = esCredito ? restanteReal : 0;
        const monedas = tarifaVentaModo === "EUR" ? ["EUR", "BS"] : ["USD", "BS"];
        if (
          tarifaVentaModo === "USDT" ||
          pagosParaNota.some((p) => p.metodo.toLowerCase().includes("usdt")) ||
          (esCredito && monedaCredito === "USDT")
        ) {
          if (!monedas.includes("USDT")) monedas.push("USDT");
        }
        if (
          pagosParaNota.some((p) => esMetodoEur(p.metodo)) ||
          (esCredito && monedaCredito === "EUR_BCV")
        ) {
          if (!monedas.includes("EUR")) monedas.push("EUR");
        }

        const notaDoc = {
          folio: sigFolio,
          numero: sigNum,
          fechaIso: fechaHoyLocal,
          jornadaId,
          cierreId: null,
          anulada: false,
          creadoTs: now,
          cliente: { documento: docCli, nombre: nomCli },
          items: itemsFinales,
          pagos: pagosParaNota,
          tieneCapturePago: pagosConCaptureCount > 0,
          pagosConCaptureCount,
          vueltoEntregadoUsd,
          saldoFavorAplicadoUsd: descuentoRealCanal,
          saldoFavorDescontadoOriginal: descuentoRealUnidadFavor,
          saldoFavorOrigenModoUsado: descuentoRealUnidadFavor > 0.01 ? cliOrigenFavorFresco : "",
          saldoFavorDejadoAparte: !usarSaldoFavorEnNota && cliFavorFresco > 0.01,
          sobrepagoUsd: sobrepagoGeneradoCanal,
          sobrepagoAcreditadoOriginal,
          sobrepagoMetodo,
          sobrepagoTasaModo,
          esCredito: esCredito && saldoPendienteUsd > 0.01,
          monedaCredito: esCredito && saldoPendienteUsd > 0.01 ? monedaCredito : "USDT",
          diasCredito: esCredito ? diasCredito : 0,
          venceTs: esCredito ? now + diasCredito * 86400000 : now,
          saldoPendienteUsd,
          subtotalProductosUsd,
          montoEnvioUsd: cargoEnvioUsd,
          totalUsd,
          costoTotalUsd,
          utilidadUsd,
          tarifaVentaModo,
          multiplicador: esModoCalzado ? 1 : factorActual,
          modoTasaBCV: tasas.modoTasaBCV,
          etiquetaTasaBcv: tasas.etiquetaBcv,
          tasaBcvUsada: tasas.bcvActiva,
          tasaUsdtUsada: Number(tasas.usdtActiva || 0),
          tasaEurUsada: Number(tasas.eurActiva || 0),
          monedas,
          usuario: state.sesion.usuario || "Administrador",
          creadoEn: serverTimestamp()
        };

        if (logisticaRes.envio) notaDoc.envio = logisticaRes.envio;

        tx.set(doc(refs.notasEntrega(), sigFolio), notaDoc);
        tx.set(refs.empresaRef, { correlativos: { notaEntregaActual: sigNum } }, { merge: true });

        if (docCli !== "V-00000000") {
          const favorRestantePrevio = Math.max(0, redondear2(cliFavorFresco - descuentoRealUnidadFavor));
          let nuevoSaldoFavorCli = favorRestantePrevio;
          let finalFavorModo = cliOrigenFavorFresco;
          let finalFavorMetodo = cliFavorMetodoFresco;

          if (sobrepagoAcreditadoOriginal > 0.01) {
            const previoConvertido = favorRestantePrevio > 0.01
              ? convertirEntreModosTasa(favorRestantePrevio, cliOrigenFavorFresco, sobrepagoTasaModo, tasas)
              : 0;
            nuevoSaldoFavorCli = redondear2(previoConvertido + sobrepagoAcreditadoOriginal);
            finalFavorModo = sobrepagoTasaModo;
            finalFavorMetodo = sobrepagoMetodo;
          }

          if (esModoCalzado) {
            for (const it of itemsFinales) {
              const claveVar = construirClaveVariantePrecio(it);
              if (!claveVar) continue;
              const precioItem = Number(it.precioUsd || 0);
              if (precioItem <= 0) continue;
              const baseUsdtItem = extraerBaseUsdtDesdePrecioYCanal(precioItem, tarifaVentaModo);
              if (baseUsdtItem <= 0) continue;

              // Guarda siempre el ÚLTIMO precio vendido en base USDT para esta variante
              cliPreciosPrevios[claveVar] = {
                codigo: it.codigo || "",
                talla: it.talla || "",
                colorProducto: it.colorProducto || "",
                precioUsdt: baseUsdtItem,
                precioUsd: baseUsdtItem,
                folio: sigFolio,
                actualizadoTs: now
              };
            }
          }

          const payloadCli = {
            documento: docCli,
            nombre: nomCli,
            saldoAFavorUsd: nuevoSaldoFavorCli,
            ultimoMultiplicador: esModoCalzado ? 1 : factorActual,
            actualizadoEn: serverTimestamp()
          };
          if (esModoCalzado && Object.keys(cliPreciosPrevios).length) {
            payloadCli.preciosPorVariante = cliPreciosPrevios;
          }
          if (nuevoSaldoFavorCli > 0.01) {
            payloadCli.saldoFavorMetodo = finalFavorMetodo;
            payloadCli.saldoFavorTasaModo = finalFavorModo;
          } else {
            payloadCli.saldoFavorMetodo = "";
            payloadCli.saldoFavorTasaModo = "";
          }
          tx.set(doc(refs.clientes(), docCli), payloadCli, { merge: true });
        }

        const stockActualizado = [];
        for (const [pid, delta] of deltasPorProd.entries()) {
          const updateProd = { ultimaVentaTs: now };
          if (delta.almacen > 0) {
            const pData = prodSnaps.get(pid)?.data() || {};
            const nuevoAlm = Math.max(0, Number(pData.stockAlmacen || 0) - delta.almacen);
            updateProd.stockAlmacen = nuevoAlm;
            stockActualizado.push({ id: pid, stockAlmacen: nuevoAlm });
          }
          if (usaDobleInventario && delta.planta > 0) {
            updateProd.pedidosPlantaCount = increment(delta.planta);
          }
          tx.set(doc(refs.catalogo(), pid), updateProd, { merge: true });
        }

        if (cotIdAEliminar && cotSnap?.exists()) {
          tx.delete(doc(refs.cotizaciones(), cotIdAEliminar));
        }

        return { folio: sigFolio, nuevoNum: sigNum, cambiosStock: stockActualizado };
      });

      state.parchearStockCatalogo?.(cambiosStock);

      ultimoFolio = nuevoNum;
      if (state.empresa?.correlativos) state.empresa.correlativos.notaEntregaActual = nuevoNum;
      actualizarFolioUI();

      if (typeof window.NEXUS_VE_REFRESH_ALERTAS === "function") {
        window.NEXUS_VE_REFRESH_ALERTAS();
      }

      limpiarCaja();
      liberarBloqueo();

      if (typeof window.NEXUS_VE_NAV === "function") {
        window.NEXUS_VE_NAV("archivo");
      }
    } catch (err) {
      liberarBloqueo();
      alert(err.message || "Error emitiendo Nota de Entrega.");
    }
  }

  root.querySelector("#btnEmitirNota").addEventListener("click", emitirNota);

  const posKeyHandler = (e) => {
    if (state.rutaActual !== "caja-pos" || !root.isConnected) return;
    if (e.key === "F1") { e.preventDefault(); busqEl.focus(); }
    else if (e.key === "F2") { e.preventDefault(); docEl.focus(); }
    else if (e.key === "F4" && !esModoCalzado) {
      e.preventDefault();
      tarifaEl.value = tarifaEl.value === "detal" ? "mayor" : "detal";
      tarifaEl.dispatchEvent(new Event("change"));
    }
    else if (e.key === "F8") { e.preventDefault(); limpiarCaja(); }
    else if (e.key === "F9") { e.preventDefault(); emitirNota(); }
  };
  window.addEventListener("keydown", posKeyHandler);

  const posTasaHandler = () => {
    if (state.rutaActual !== "caja-pos" || !root.isConnected) return;
    const tasas = getTasaActiva(state);
    pagos.forEach((p) => sincronizarConversionesPago(p, tasas));
    refrescarEstadoClienteActual();
    renderCarrito();
    if (busqAbierta || busqEl.value.trim()) renderBusqueda();
  };
  window.addEventListener("ve-tasa-changed", posTasaHandler);

  busqEl.addEventListener("input", () => {
    busqAbierta = Boolean(busqEl.value.trim());
    renderBusqueda();
  });

  function aplicarEstadoLive(clave) {
    if (!root.isConnected) return;
    if (clave === "empresa") {
      ultimoFolio = Number(state.empresa?.correlativos?.notaEntregaActual || ultimoFolio);
      categoriasGastoLista = obtenerCategoriasGastoEmpresa(state.empresa);
      actualizarFolioUI();
    }
    if (clave === "catalogo") {
      catalogo = state.live?.catalogo || catalogo;
      if (esModoCalzado && carrito.length) {
        recalcularPreciosCarritoPorClienteYTarifa();
        renderCarrito();
      }
      refrescarAvisoExcesoAlmacen();
      if (busqAbierta || busqEl.value.trim()) renderBusqueda();
    }
    if (clave === "clientes" || clave === "notasEntrega") {
      clientes = state.live?.clientes || clientes;
      const todas = state.live?.notasEntrega || [];
      deudasActivas = todas.filter((n) => !n.anulada && Number(n.saldoPendienteUsd || 0) > 0.01);
      if (esModoCalzado && carrito.length) {
        recalcularPreciosCarritoPorClienteYTarifa();
        renderCarrito();
      }
      refrescarEstadoClienteActual();
    }
  }

  actualizarFolioUI();
  actualizarBotonesTarifaVentaUI();
  const [listaCat, listaCli, listaNotas] = await Promise.all([
    typeof state.obtenerCatalogo === "function"
      ? state.obtenerCatalogo()
      : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
    typeof state.obtenerClientes === "function"
      ? state.obtenerClientes()
      : getDocs(refs.clientes()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
    typeof state.obtenerNotas === "function"
      ? state.obtenerNotas()
      : getDocs(query(refs.notasEntrega(), where("saldoPendienteUsd", ">", 0))).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
  ]);

  if (!root.isConnected) {
    window.removeEventListener("keydown", posKeyHandler);
    window.removeEventListener("ve-tasa-changed", posTasaHandler);
    return;
  }

  catalogo = listaCat;
  clientes = listaCli;
  deudasActivas = listaNotas.filter((n) => !n.anulada && Number(n.saldoPendienteUsd || 0) > 0.01);

  resEl.innerHTML = `<div class="text-xs text-slate-400 text-center py-6">Escribe o toca "Disponibles" para agregar productos con stock...</div>`;

  if (state.cotizacionPendiente) {
    const cot = state.cotizacionPendiente;
    state.cotizacionPendiente = null;
    limpiarBorradorPersistido();
    cotizacionOrigenId = cot.id || cot.folio || null;
    docEl.value = cot.cliente?.documento && cot.cliente.documento !== "V-00000000" ? cot.cliente.documento : "";
    nomEl.value = cot.cliente?.nombre && cot.cliente.nombre !== "Consumidor Final" ? cot.cliente.nombre : "";

    const docNormCot = normalizarIdVE(docEl.value);
    if (docNormCot && docNormCot !== "V-00000000") ultimoClienteAplicadoId = docNormCot;

    const canalCot = ["USDT", "BCV", "EUR"].includes(cot.tarifaVentaModo) ? cot.tarifaVentaModo : "USDT";
    tarifaVentaModo = canalCot;
    tarifaVentaManual = false;
    actualizarBotonesTarifaVentaUI();

    if (cot.multiplicador && !esModoCalzado) aplicarFactorPos(cot.multiplicador, true, false);

    const alertasCosto = [];
    carrito = (cot.items || []).map((it) => {
      const prod = catalogo.find((x) => x.id === it.prodId || x.id === it.id || x.codigo === it.codigo);
      const costoPrevio = Number(it.costoUsd || 0);
      const costoActual = prod ? Number(prod.costoUsd || 0) : costoPrevio;
      if (prod && costoPrevio > 0 && costoActual > costoPrevio + 0.009) {
        alertasCosto.push(
          `<strong>${escaparHtml(it.codigo || prod.codigo)}</strong>: costo $${formatearMilesComa(costoPrevio)} → $${formatearMilesComa(costoActual)} (precio cotizado: $${formatearMilesComa(it.precioUsd)})`
        );
      }
      const dispAlm = Math.max(0, Number(prod?.stockAlmacen || 0));
      const origenActualizado = !usaDobleInventario ? "almacen" : (dispAlm > 0 ? "almacen" : (it.origen || "planta"));
      const precios = obtenerPreciosCatalogoItem(prod || it);
      const baseCotUsdt = Number.isFinite(Number(it.baseManualUsdt))
        ? Number(it.baseManualUsdt)
        : extraerBaseUsdtDesdePrecioYCanal(it.precioUsd, canalCot);
      const precioFinalCot = esModoCalzado
        ? calcularPrecioDesdeBaseUsdt(Math.max(precios.usdt, baseCotUsdt), canalCot)
        : Number(it.precioUsd || 0);

      return {
        ...it,
        id: prod?.id || it.prodId || it.id,
        prodId: prod?.id || it.prodId || it.id,
        marca: it.marca || prod?.marca || "",
        talla: it.talla || prod?.talla || "",
        colorProducto: it.colorProducto || prod?.colorProducto || "",
        categoria: it.categoria || prod?.categoria || "",
        fotoUrl: it.fotoUrl || prod?.fotoUrl || prod?.fotoBase64 || "",
        precioVentaFijoUsd: Number(prod?.precioVentaFijoUsd ?? it.precioVentaFijoUsd ?? precios.usdt ?? 0),
        precioVentaUsdt: precios.usdt,
        precioVentaBcvUsd: precios.bcv,
        precioVentaEurBcv: precios.eur,
        precioUsd: precioFinalCot,
        precioEditadoManual: true,
        baseManualUsdt: Math.max(precios.usdt, baseCotUsdt),
        precioManualValor: precioFinalCot,
        precioManualCanal: canalCot,
        costoUsd: costoActual,
        origen: origenActualizado
      };
    });

    if (alertasCosto.length) {
      root.querySelector("#txtAvisoCostoCotizacion").innerHTML = alertasCosto.join("<br>");
      root.querySelector("#avisoCostoCotizacion").classList.remove("hidden");
    }

    pagos = [];
    refrescarEstadoClienteActual();
    persistirBorradorPos();
  } else {
    cargarBorradorPos();
    if (esModoCalzado && carrito.length) {
      recalcularPreciosCarritoPorClienteYTarifa();
    }
    refrescarEstadoClienteActual();
  }

  renderCarrito();

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["catalogo", "clientes", "notasEntrega", "empresa"], (clave) => {
        aplicarEstadoLive(clave);
      })
    : null;

  return () => {
    persistirBorradorPos();
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("keydown", posKeyHandler);
    window.removeEventListener("ve-tasa-changed", posTasaHandler);
  };
}
