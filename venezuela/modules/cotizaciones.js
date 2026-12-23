// venezuela/modules/cotizaciones.js
import {
  db,
  getTenantRefs,
  doc,
  getDocs,
  deleteDoc,
  runTransaction,
  normalizarIdVE,
  serverTimestamp,
  obtenerFechaLocalIso,
  sumarDiasLocalIso
} from "../core/db.js";
import { abrirDocumentoPDF } from "./documentos-pdf.js";
import {
  solicitarAutorizacionPin,
  registrarEventoAuditoria
} from "../core/pin-audit.js";

const EXPIRACION_COT_MS = 3 * 24 * 60 * 60 * 1000; // 3 días exactos

const MONEDAS_COT = [
  { id: "USD", label: "$ USD" },
  { id: "BS", label: "Bs. BCV" },
  { id: "USDT", label: "USDT" },
  { id: "EUR", label: "€ EUR" }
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

function normalizarTextoComparacion(str = "") {
  return String(str || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function normalizarDocSeguro(raw = "") {
  if (typeof normalizarIdVE === "function") {
    const res = normalizarIdVE(raw);
    if (res) return res;
  }
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "")
    .trim();
}

function esDocumentoReal(docVal = "") {
  const d = normalizarDocSeguro(docVal);
  return Boolean(d && d !== "V-00000000" && !d.startsWith("CLI-"));
}

function construirClaveVariantePrecio(item = {}) {
  const cod = String(item.codigo || item.prodId || item.id || "").trim().toUpperCase();
  const talla = String(item.talla || "").trim().toUpperCase();
  const color = String(item.colorProducto || "").trim().toUpperCase();
  return [cod, talla, color].filter(Boolean).join("__");
}

function extraerBaseUsdtDesdePrecioYCanal(precio, canal = "USDT", recargoBcv = 10, recargoEur = 5) {
  const p = Number(precio || 0);
  if (p <= 0) return 0;
  if (canal === "BCV") return Math.max(0, redondear2(p - recargoBcv));
  if (canal === "EUR") return Math.max(0, redondear2(p - recargoEur));
  return redondear2(p);
}

function calcularPrecioDesdeBaseUsdt(baseUsdt, canal = "USDT", recargoBcv = 10, recargoEur = 5) {
  const b = Number(baseUsdt || 0);
  if (canal === "BCV") return redondear2(b + recargoBcv);
  if (canal === "EUR") return redondear2(b + recargoEur);
  return redondear2(b);
}

function esCotizacionVencida(cot, ahora = Date.now()) {
  const creado = Number(cot?.creadoTs || 0);
  const expira = Number(cot?.expiraTs || (creado > 0 ? creado + EXPIRACION_COT_MS : 0));
  return expira > 0 && ahora > expira;
}

function textoVigenciaCotizacion(cot, ahora = Date.now()) {
  const creado = Number(cot?.creadoTs || 0);
  const expira = Number(cot?.expiraTs || (creado > 0 ? creado + EXPIRACION_COT_MS : 0));
  if (!expira) return "Vigente 3 días";
  const restMs = Math.max(0, expira - ahora);
  const horas = Math.ceil(restMs / 3600000);
  if (horas <= 0) return "Vencida";
  if (horas < 24) return `Vence en ${horas}h`;
  const dias = Math.floor(horas / 24);
  const hRem = horas % 24;
  return hRem > 0 ? `Vence en ${dias}d ${hRem}h` : `Vence en ${dias}d`;
}

function getTasaActiva(state) {
  const t = state.tasas || {};
  const bcv = state.modoTasaBCV === "manana" && t.bcvManana ? t.bcvManana : t.bcvHoy;
  return {
    ...t,
    bcvActiva: Number(bcv || 0),
    usdtActiva: Number(t.usdt || 0),
    eurActiva: Number(t.eur || 0),
    etiquetaProxima: t.etiquetaProxima || "BCV Mañana"
  };
}

function parseMultiplicadorTexto(raw) {
  const limpio = String(raw || "").replace(",", ".").trim();
  if (!limpio || limpio === "." || limpio.endsWith(".")) return null;
  const num = Number(limpio);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num;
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

function normalizarBusquedaTexto(txt) {
  return String(txt || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9/.\-]+/g, " ")
    .trim();
}

function stockDisponibleCot(prod, usaDobleInventario = true) {
  const dispAlm = Math.max(0, Number(prod?.stockAlmacen || 0));
  if (!usaDobleInventario) return dispAlm;
  if (dispAlm > 0) return dispAlm;
  if (prod?.plantaSinStock) return 9999;
  return Math.max(0, Number(prod?.stockPlanta || 0));
}

function cumpleFiltroBusqueda(prod, queryRaw, usaDobleInventario = true) {
  if (stockDisponibleCot(prod, usaDobleInventario) <= 0) return false;

  const qNorm = normalizarBusquedaTexto(queryRaw);
  if (!qNorm) return true;

  const campoCompleto = normalizarBusquedaTexto(
    `${prod.codigo || ""} ${prod.descripcion || ""} ${prod.marca || ""} ${prod.talla || ""} ${prod.colorProducto || ""} ${prod.categoria || ""} ${prod.proveedor || ""}`
  );
  const terminos = qNorm.split(/\s+/).filter(Boolean);
  return terminos.every((t) => campoCompleto.includes(t));
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const fMayor = Number(state.empresa?.precios?.factorMayor) || 2.0;
  const fDetal = Number(state.empresa?.precios?.factorDetal) || 2.5;
  const recargoBcv = Number(state.empresa?.precios?.recargoBcv ?? 10);
  const recargoEur = Number(state.empresa?.precios?.recargoEur ?? 5);

  const usaDobleInventario = state.empresa?.modulos?.dobleInventario !== false;
  const esLegacyModa = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );
  const usaPrecioDirecto = state.empresa?.precios?.modo
    ? state.empresa.precios.modo === "precio_directo"
    : esLegacyModa;

  const lblAlm = usaDobleInventario ? (esLegacyModa ? "Tienda" : "Almacén") : "Stock";
  const lblPla = esLegacyModa ? "Depósito" : "Planta";

  root.innerHTML = `
    <div id="cotizacionesWrap" class="space-y-4 max-w-7xl mx-auto pb-8">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Cotizaciones</h1>
          <p class="text-xs text-slate-500">Presupuestos PDF en vivo. Se conservan 3 días y pasan directo a Caja con un toque.</p>
        </div>
        <div class="flex items-center gap-2">
          <div class="text-xs font-extrabold px-3 py-1.5 rounded-xl bg-slate-100 text-slate-800 font-mono-ve whitespace-nowrap">
            Próxima: #<span id="nextCotFolioTxt">---</span>
          </div>
          <button id="btnRecargarCot" type="button" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-xs font-bold cursor-pointer" title="Sincronizar con servidor">
            ↻
          </button>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <div class="lg:col-span-7 space-y-3">
          <div id="boxClienteCot" class="ve-card p-3.5 bg-white space-y-2.5 relative">
            <div class="grid grid-cols-12 gap-2">
              <div class="col-span-7">
                <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Nombre / Razón Social</label>
                <input id="cotCliNom" type="text" autocomplete="off" placeholder="Nombre del cliente..." class="w-full bg-slate-50 border border-slate-300 focus:border-slate-950 focus:bg-white rounded-xl px-2.5 py-2 text-xs font-bold outline-none" />
              </div>
              <div class="col-span-5">
                <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Cédula / RIF</label>
                <input id="cotCliDoc" type="text" autocomplete="off" placeholder="V-12345678" class="w-full bg-slate-50 border border-slate-300 focus:border-slate-950 focus:bg-white rounded-xl px-2.5 py-2 text-xs font-mono-ve font-bold uppercase outline-none" />
              </div>
            </div>

            <div class="${usaPrecioDirecto ? "hidden" : "flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-100"}">
              <div id="segTarifaCot" class="inline-flex bg-slate-100 p-0.5 rounded-xl border border-slate-200">
                <button type="button" data-tar="detal" class="btn-tar-std px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer">Detal (×${fDetal})</button>
                <button type="button" data-tar="mayor" class="btn-tar-std px-2.5 py-1 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer">Mayor (×${fMayor})</button>
                <button type="button" data-tar="custom" class="btn-tar-std px-2.5 py-1 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer">Mult.</button>
              </div>
              <div class="flex items-center gap-1.5">
                <span class="text-[10px] font-extrabold uppercase text-slate-400">Factor:</span>
                <input
                  id="cotMult"
                  type="text"
                  inputmode="decimal"
                  value="${fDetal}"
                  title="Multiplicador libre sobre costo"
                  class="w-20 bg-white border border-slate-300 focus:border-slate-950 rounded-xl px-2 py-1 text-xs font-mono-ve font-extrabold text-center outline-none"
                />
              </div>
            </div>

            <div id="sugerenciasCliCot" class="hidden bg-white border border-slate-300 rounded-xl shadow-lg max-h-44 overflow-y-auto divide-y divide-slate-100"></div>
          </div>

          <div class="ve-card p-3.5 bg-white space-y-2.5">
            <div class="flex items-center gap-2">
              <input id="cotBusq" type="text" autocomplete="off" placeholder="Buscar por código, descripción, marca, medida o color..." class="flex-1 bg-slate-50 border border-slate-300 focus:border-slate-950 focus:bg-white rounded-xl px-3 py-2.5 text-xs font-bold outline-none" />
              <button id="btnLimpiarBusqCot" type="button" class="hidden px-2 py-2 text-[11px] font-extrabold text-rose-600 hover:underline cursor-pointer shrink-0">Limpiar</button>
              <button id="btnToggleBusqCot" type="button" class="px-3 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer shrink-0">
                Disponibles
              </button>
            </div>
            <div id="cotResultados" class="space-y-1.5 max-h-72 overflow-y-auto">
              <div class="text-xs text-slate-400 text-center py-6">Sincronizando catálogo...</div>
            </div>
          </div>
        </div>

        <div class="lg:col-span-5 space-y-3">
          <div class="ve-card p-4 bg-white space-y-3">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-sm font-extrabold text-slate-900">Ítems Cotizados (<span id="cotCantItemsBadge">0</span> und)</h2>
              <button id="btnLimpiarCot" type="button" class="text-[11px] font-extrabold text-rose-600 hover:underline cursor-pointer">Limpiar</button>
            </div>

            <div id="cotCarrito" class="space-y-2 max-h-72 overflow-y-auto">
              <div class="text-xs text-slate-400 text-center py-6">Sin productos en la cotización.</div>
            </div>

            ${usaPrecioDirecto ? `
              <div class="pt-2.5 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Tarifa Base</span>
                <div class="grid grid-cols-3 gap-1 bg-slate-100 p-0.5 rounded-xl">
                  <button type="button" data-cottarifa="USDT" class="btn-cot-tarifa px-2.5 py-1 rounded-lg text-[10px] font-extrabold bg-slate-950 text-white cursor-pointer">USDT</button>
                  <button type="button" data-cottarifa="BCV" class="btn-cot-tarifa px-2.5 py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer">BCV (+${recargoBcv})</button>
                  <button type="button" data-cottarifa="EUR" class="btn-cot-tarifa px-2.5 py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer">EUR (+${recargoEur})</button>
                </div>
              </div>
            ` : ""}

            <div class="pt-3 border-t border-slate-200 space-y-2">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
                  Mostrar en Cotización
                </span>
                <button id="btnTodasMonedasCot" type="button" class="text-[10px] font-extrabold text-slate-700 hover:underline cursor-pointer">
                  Seleccionar todas
                </button>
              </div>
              <div id="cotSelectorMonedas" class="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                ${MONEDAS_COT.map((m) => `
                  <button
                    type="button"
                    data-mon="${m.id}"
                    class="btn-mon-cot py-1.5 px-1.5 rounded-xl border text-[11px] font-extrabold transition cursor-pointer text-center whitespace-nowrap"
                  >
                    ${m.label}
                  </button>
                `).join("")}
              </div>
            </div>

            <div id="cotTotalesWrap" class="pt-2.5 border-t border-slate-200 space-y-1.5"></div>

            <button id="btnGuardarCot" type="button" class="w-full py-3.5 rounded-2xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold uppercase tracking-wider cursor-pointer shadow-sm transition">
              Guardar Cotización (3 días) y Generar PDF
            </button>
          </div>
        </div>
      </div>

      <div class="space-y-2.5 pt-2">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 class="text-sm font-extrabold text-slate-900">Cotizaciones Vigentes (máx. 3 días)</h2>
            <p class="text-[11px] text-slate-500">También disponibles en Archivo → Cotizaciones. Las no confirmadas expiran automáticamente a los 3 días.</p>
          </div>
          <input id="busqCotGuardadas" type="text" autocomplete="off" placeholder="Buscar cotización..." class="w-full sm:w-64 bg-white border border-slate-300 focus:border-slate-950 rounded-xl px-3 py-2 text-xs font-bold outline-none" />
        </div>
        <div id="listaCotizaciones" class="space-y-2">
          <div class="ve-card bg-white text-center py-8 text-xs text-slate-500 font-bold">Cargando cotizaciones...</div>
        </div>
      </div>
    </div>
  `;

  const wrapEl = root.querySelector("#cotizacionesWrap");
  let catalogo = [];
  let clientes = [];
  let cotizaciones = [];
  let carrito = [];
  let monedasActivas = new Set(["USD", "BS", "USDT", "EUR"]);
  let tarifaVentaModo = usaPrecioDirecto ? "USDT" : "BCV";
  let tarifaStdModo = "detal"; // "detal" | "mayor" | "custom"
  let factorActual = fDetal;
  let ultimoFolioCot = Number(state.empresa?.correlativos?.cotizacionActual || 0);
  let busqAbierta = false;
  let guardando = false;
  let cargando = false;
  let ultimoClienteAplicadoId = "";
  const eliminandoCotIds = new Set();

  const docEl = root.querySelector("#cotCliDoc");
  const nomEl = root.querySelector("#cotCliNom");
  const sugCliEl = root.querySelector("#sugerenciasCliCot");
  const multEl = root.querySelector("#cotMult");
  const busqEl = root.querySelector("#cotBusq");
  const btnLimpiarBusqEl = root.querySelector("#btnLimpiarBusqCot");
  const resEl = root.querySelector("#cotResultados");
  const cartEl = root.querySelector("#cotCarrito");
  const monWrapEl = root.querySelector("#cotSelectorMonedas");
  const totalesWrapEl = root.querySelector("#cotTotalesWrap");

  function buscarClientePorDocumentoFlexible(rawDoc) {
    const limpio = String(rawDoc || "").trim().toUpperCase();
    if (!limpio) return null;
    const norm = normalizarDocSeguro(limpio);
    const soloDigitos = limpio.replace(/\D/g, "");

    return (
      clientes.find((c) => {
        const cid = String(c.id || "").trim().toUpperCase();
        const cdoc = String(c.documento || "").trim().toUpperCase();
        const cNorm = normalizarDocSeguro(cdoc || cid);
        if (esDocumentoReal(norm) && (cid === norm || cdoc === norm || cNorm === norm)) return true;
        if (soloDigitos.length >= 6 && (cid.replace(/\D/g, "") === soloDigitos || cdoc.replace(/\D/g, "") === soloDigitos)) {
          return true;
        }
        return false;
      }) || null
    );
  }

  function obtenerClienteActivoActual() {
    const docId = normalizarDocSeguro(docEl.value);
    if (!esDocumentoReal(docId)) return null;
    return buscarClientePorDocumentoFlexible(docId);
  }

  function obtenerPreciosCatalogoItem(prodOItem) {
    const costo = Number(prodOItem?.costoUsd || 0);
    const baseUsdt = Number(prodOItem?.precioVentaUsdt || prodOItem?.precioVentaFijoUsd || 0);
    const usdt = baseUsdt > 0 ? baseUsdt : costo;
    const bcv = Number(prodOItem?.precioVentaBcvUsd || 0) > 0
      ? Number(prodOItem.precioVentaBcvUsd)
      : (baseUsdt > 0 ? redondear2(baseUsdt + recargoBcv) : costo);
    const eur = Number(prodOItem?.precioVentaEurBcv || 0) > 0
      ? Number(prodOItem.precioVentaEurBcv)
      : (baseUsdt > 0 ? redondear2(baseUsdt + recargoEur) : costo);
    return {
      usdt: redondear2(usdt),
      bcv: redondear2(bcv),
      eur: redondear2(eur)
    };
  }

  function resolverBaseUsdtEfectivaParaCliente(prodOItem, cliObj = obtenerClienteActivoActual()) {
    const baseCatalogo = obtenerPreciosCatalogoItem(prodOItem).usdt;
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

  function calcularPrecioParaItemManual(it, canalObjetivo = tarifaVentaModo) {
    if (it.precioManualCanal && it.precioManualCanal === canalObjetivo && Number.isFinite(Number(it.precioManualValor))) {
      return redondear2(Number(it.precioManualValor));
    }
    const baseManual = Number.isFinite(Number(it.baseManualUsdt))
      ? Number(it.baseManualUsdt)
      : extraerBaseUsdtDesdePrecioYCanal(it.precioUsd, it.precioManualCanal || "USDT", recargoBcv, recargoEur);
    return calcularPrecioDesdeBaseUsdt(baseManual, canalObjetivo, recargoBcv, recargoEur);
  }

  function calcularPrecioUnitarioItem(prodOItem, tarifaModo = tarifaStdModo, factor = factorActual, canal = tarifaVentaModo, cliObj = obtenerClienteActivoActual()) {
    const costo = Number(prodOItem?.costoUsd || 0);
    const fijo = Number(prodOItem?.precioVentaFijoUsd || 0);
    if (usaPrecioDirecto) {
      const baseEfectiva = resolverBaseUsdtEfectivaParaCliente(prodOItem, cliObj);
      return calcularPrecioDesdeBaseUsdt(baseEfectiva, canal, recargoBcv, recargoEur);
    }
    if (tarifaModo === "detal" && fijo > 0) {
      return redondear2(fijo);
    }
    return redondear2(costo * factor);
  }

  function buscarProdCatalogo(itemCarrito) {
    return catalogo.find(
      (x) => x.id === itemCarrito.prodId || x.id === itemCarrito.id || x.codigo === itemCarrito.codigo
    );
  }

  function recalcularPreciosCarritoPorClienteYTarifa() {
    if (!usaPrecioDirecto || !carrito.length) return;
    const cliObj = obtenerClienteActivoActual();

    carrito = carrito.map((it) => {
      const prod = buscarProdCatalogo(it) || it;
      const baseEfectiva = resolverBaseUsdtEfectivaParaCliente(prod, cliObj);
      const preciosEfectivos = {
        usdt: baseEfectiva,
        bcv: calcularPrecioDesdeBaseUsdt(baseEfectiva, "BCV", recargoBcv, recargoEur),
        eur: calcularPrecioDesdeBaseUsdt(baseEfectiva, "EUR", recargoBcv, recargoEur)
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

      return {
        ...it,
        precioVentaUsdt: preciosEfectivos.usdt,
        precioVentaBcvUsd: preciosEfectivos.bcv,
        precioVentaEurBcv: preciosEfectivos.eur,
        precioUsd: calcularPrecioDesdeBaseUsdt(baseEfectiva, tarifaVentaModo, recargoBcv, recargoEur)
      };
    });
  }

  function actualizarBotonesTarifaCotUI() {
    root.querySelectorAll(".btn-cot-tarifa").forEach((btn) => {
      const act = btn.dataset.cottarifa === tarifaVentaModo;
      btn.className = act
        ? "btn-cot-tarifa px-2.5 py-1 rounded-lg text-[10px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-cot-tarifa px-2.5 py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer";
    });
  }

  function actualizarBotonesTarifaStdUI() {
    if (usaPrecioDirecto) return;
    root.querySelectorAll(".btn-tar-std").forEach((btn) => {
      const act = btn.dataset.tar === tarifaStdModo;
      btn.className = act
        ? "btn-tar-std px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-tar-std px-2.5 py-1 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer";
    });
  }

  root.querySelectorAll(".btn-cot-tarifa").forEach((btn) => {
    btn.addEventListener("click", () => {
      tarifaVentaModo = ["USDT", "BCV", "EUR"].includes(btn.dataset.cottarifa) ? btn.dataset.cottarifa : "USDT";
      actualizarBotonesTarifaCotUI();
      if (carrito.length) {
        recalcularPreciosCarritoPorClienteYTarifa();
        renderCarrito();
      }
      if (busqAbierta || busqEl.value.trim()) renderBusqueda();
    });
  });

  function obtenerMonedasOrdenadas() {
    const lista = MONEDAS_COT.map((m) => m.id).filter((id) => monedasActivas.has(id));
    return lista.length ? lista : ["USD"];
  }

  function renderSelectorMonedas() {
    if (!root.isConnected) return;
    monWrapEl.querySelectorAll(".btn-mon-cot").forEach((btn) => {
      const id = btn.dataset.mon;
      const activa = monedasActivas.has(id);
      const info = MONEDAS_COT.find((m) => m.id === id);
      btn.textContent = activa ? `✓ ${info.label}` : info.label;
      btn.className = activa
        ? "btn-mon-cot py-1.5 px-1.5 rounded-xl border text-[11px] font-extrabold transition cursor-pointer text-center whitespace-nowrap bg-slate-950 text-white border-slate-950"
        : "btn-mon-cot py-1.5 px-1.5 rounded-xl border text-[11px] font-bold transition cursor-pointer text-center whitespace-nowrap bg-white text-slate-600 border-slate-300 hover:bg-slate-50";
    });
  }

  monWrapEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-mon-cot");
    if (!btn) return;
    const id = btn.dataset.mon;
    if (monedasActivas.has(id)) {
      if (monedasActivas.size <= 1) return;
      monedasActivas.delete(id);
    } else {
      monedasActivas.add(id);
    }
    renderSelectorMonedas();
    renderTotales();
  });

  root.querySelector("#btnTodasMonedasCot").addEventListener("click", () => {
    MONEDAS_COT.forEach((m) => monedasActivas.add(m.id));
    renderSelectorMonedas();
    renderTotales();
  });

  function actualizarFolioUI() {
    if (!root.isConnected) return;
    root.querySelector("#nextCotFolioTxt").textContent = String(ultimoFolioCot + 1).padStart(5, "0");
  }

  function sincronizarTarifaStdConFactor(val) {
    if (Math.abs(val - fMayor) < 0.001) {
      tarifaStdModo = "mayor";
      tarifaVentaModo = "MAYOR";
    } else if (Math.abs(val - fDetal) < 0.001) {
      tarifaStdModo = "detal";
      tarifaVentaModo = "BCV";
    } else {
      tarifaStdModo = "custom";
      tarifaVentaModo = "BCV";
    }
    actualizarBotonesTarifaStdUI();
  }

  function aplicarFactorCot(nuevoFactor, sincronizarInput = false) {
    if (usaPrecioDirecto) return;
    const val = parseMultiplicadorTexto(nuevoFactor);
    if (val === null) return;
    factorActual = val;
    if (sincronizarInput) {
      multEl.value = String(val);
      sincronizarTarifaStdConFactor(val);
    }
    if (carrito.length) {
      carrito = carrito.map((it) => {
        if (it.precioEditadoManual) return it;
        const prod = buscarProdCatalogo(it);
        const fijo = Number(it.precioVentaFijoUsd ?? prod?.precioVentaFijoUsd ?? 0);
        return {
          ...it,
          precioVentaFijoUsd: fijo,
          precioUsd: calcularPrecioUnitarioItem({ ...it, precioVentaFijoUsd: fijo }, tarifaStdModo, factorActual, tarifaVentaModo)
        };
      });
      renderCarrito();
    }
    if (busqAbierta || busqEl.value.trim()) renderBusqueda();
  }

  function aplicarClienteDetectado(cli, { rellenarDoc = true, rellenarNom = true, forzar = false } = {}) {
    if (!cli) return;
    const docReal = esDocumentoReal(cli.documento || cli.id)
      ? normalizarDocSeguro(cli.documento || cli.id)
      : "";
    if (rellenarDoc && docReal && (forzar || !docEl.value.trim() || normalizarDocSeguro(docEl.value) === docReal)) {
      docEl.value = docReal;
    }
    if (rellenarNom && cli.nombre && (forzar || !nomEl.value.trim())) {
      nomEl.value = cli.nombre;
    }

    if (ultimoClienteAplicadoId !== cli.id) {
      ultimoClienteAplicadoId = cli.id;
      if (!usaPrecioDirecto) {
        const fCli =
          Number(cli.ultimoMultiplicador) ||
          Number(cli.factorPersonalizado) ||
          (cli.tarifa === "mayor" ? fMayor : fDetal);
        aplicarFactorCot(fCli, true);
      }
    }

    if (usaPrecioDirecto && carrito.length) {
      recalcularPreciosCarritoPorClienteYTarifa();
      renderCarrito();
    }
    if (busqAbierta || busqEl.value.trim()) renderBusqueda();
  }

  function renderSugerenciasCliente(textoRaw) {
    const q = normalizarBusquedaTexto(textoRaw);
    if (!q || q.length < 2) {
      sugCliEl.classList.add("hidden");
      return;
    }

    const matches = clientes.filter((c) => {
      const docReal = normalizarDocSeguro(c.documento || c.id);
      if (!esDocumentoReal(docReal)) return false;
      const nom = normalizarBusquedaTexto(c.nombre || "");
      const docNorm = normalizarBusquedaTexto(docReal);
      return nom.includes(q) || docNorm.includes(q);
    }).slice(0, 8);

    if (!matches.length) {
      sugCliEl.classList.add("hidden");
      return;
    }

    sugCliEl.innerHTML = matches.map((c) => {
      const docReal = normalizarDocSeguro(c.documento || c.id);
      const multGuardado = Number(c.ultimoMultiplicador || c.factorPersonalizado || 0);
      return `
        <button type="button" class="btn-pick-cli-cot w-full text-left px-3 py-2 text-xs hover:bg-slate-100 flex items-center justify-between gap-2 cursor-pointer" data-clid="${encodeURIComponent(c.id)}">
          <div class="min-w-0 truncate">
            <span class="font-extrabold text-slate-900">${escaparHtml(c.nombre || docReal)}</span>
            <span class="font-mono-ve text-[10px] text-slate-500 ml-1">${escaparHtml(docReal)}</span>
          </div>
          ${!usaPrecioDirecto && multGuardado > 0 ? `<span class="font-mono-ve text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 shrink-0">×${multGuardado}</span>` : ""}
        </button>
      `;
    }).join("");
    sugCliEl.classList.remove("hidden");
  }

  sugCliEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-pick-cli-cot");
    if (!btn) return;
    const clid = decodeURIComponent(btn.dataset.clid || "");
    const cli = clientes.find((c) => c.id === clid);
    sugCliEl.classList.add("hidden");
    if (cli) aplicarClienteDetectado(cli, { rellenarDoc: true, rellenarNom: true, forzar: true });
  });

  root.addEventListener("click", (e) => {
    if (!e.target.closest("#boxClienteCot")) {
      sugCliEl.classList.add("hidden");
    }
  });

  function buscarClientePorNombreExacto(texto) {
    const norm = normalizarBusquedaTexto(texto);
    if (!norm || norm.length < 3) return null;
    return clientes.find((c) => normalizarBusquedaTexto(c.nombre || "") === norm) || null;
  }

  docEl.addEventListener("input", () => {
    renderSugerenciasCliente(docEl.value);
    const cli = buscarClientePorDocumentoFlexible(docEl.value);
    if (cli) {
      aplicarClienteDetectado(cli, { rellenarDoc: false, rellenarNom: true, forzar: true });
      sugCliEl.classList.add("hidden");
    } else {
      ultimoClienteAplicadoId = "";
      if (usaPrecioDirecto && carrito.length) {
        recalcularPreciosCarritoPorClienteYTarifa();
        renderCarrito();
      }
      if (busqAbierta || busqEl.value.trim()) renderBusqueda();
    }
  });

  docEl.addEventListener("blur", () => {
    const cli = buscarClientePorDocumentoFlexible(docEl.value);
    if (cli) aplicarClienteDetectado(cli, { rellenarDoc: true, rellenarNom: true, forzar: true });
  });

  nomEl.addEventListener("input", () => {
    renderSugerenciasCliente(nomEl.value);
    const cli = buscarClientePorNombreExacto(nomEl.value);
    if (cli) {
      aplicarClienteDetectado(cli, { rellenarDoc: true, rellenarNom: false, forzar: true });
      sugCliEl.classList.add("hidden");
    }
  });

  nomEl.addEventListener("blur", () => {
    const cli = buscarClientePorNombreExacto(nomEl.value);
    if (cli) aplicarClienteDetectado(cli, { rellenarDoc: true, rellenarNom: false, forzar: true });
  });

  root.querySelector("#segTarifaCot")?.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-tar-std");
    if (!btn) return;
    const t = btn.dataset.tar || "detal";
    tarifaStdModo = t;
    actualizarBotonesTarifaStdUI();
    if (t === "mayor") aplicarFactorCot(fMayor, true);
    else if (t === "detal") aplicarFactorCot(fDetal, true);
    else multEl.focus();
  });

  multEl?.addEventListener("input", () => {
    tarifaStdModo = "custom";
    actualizarBotonesTarifaStdUI();
    aplicarFactorCot(multEl.value, false);
  });

  multEl?.addEventListener("blur", () => {
    const val = parseMultiplicadorTexto(multEl.value);
    if (val !== null) {
      multEl.value = String(val);
      sincronizarTarifaStdConFactor(val);
      aplicarFactorCot(val, false);
    } else {
      multEl.value = String(factorActual);
    }
  });

  function renderTotales() {
    if (!root.isConnected) return;
    const totalBase = redondear2(carrito.reduce((acc, it) => acc + it.cantidad * Number(it.precioUsd || 0), 0));

    const totalUsdtCanal = redondear2(
      carrito.reduce((acc, it) => {
        const unitUsdt = it.precioEditadoManual
          ? calcularPrecioParaItemManual(it, "USDT")
          : Number(it.precioVentaUsdt || it.precioUsd || 0);
        return acc + it.cantidad * unitUsdt;
      }, 0)
    );
    const totalBcvCanal = redondear2(
      carrito.reduce((acc, it) => {
        const unitBcv = it.precioEditadoManual
          ? calcularPrecioParaItemManual(it, "BCV")
          : Number(it.precioVentaBcvUsd || it.precioUsd || 0);
        return acc + it.cantidad * unitBcv;
      }, 0)
    );
    const totalEurCanal = redondear2(
      carrito.reduce((acc, it) => {
        const unitEur = it.precioEditadoManual
          ? calcularPrecioParaItemManual(it, "EUR")
          : Number(it.precioVentaEurBcv || it.precioUsd || 0);
        return acc + it.cantidad * unitEur;
      }, 0)
    );

    const tasas = getTasaActiva(state);
    const seleccionadas = obtenerMonedasOrdenadas();
    const etiquetaBcv = state.modoTasaBCV === "manana" && tasas.bcvManana
      ? (tasas.etiquetaProxima || "BCV Mañana")
      : "BCV";

    const filas = seleccionadas.map((mon, idx) => {
      const esPrincipal = idx === 0;
      const cls = esPrincipal
        ? "flex items-center justify-between gap-2 text-base font-extrabold text-slate-950"
        : "flex items-center justify-between gap-2 text-xs font-bold text-slate-600";

      if (mon === "USD") {
        const montoUsdMostrar = usaPrecioDirecto
          ? (tarifaVentaModo === "BCV" ? totalBcvCanal : totalUsdtCanal)
          : totalBase;
        return `
          <div class="${cls}">
            <span>${usaPrecioDirecto && tarifaVentaModo === "BCV" ? "TOTAL USD (BCV)" : "TOTAL USD"}</span>
            <span class="font-mono-ve">$${formatearMilesComa(montoUsdMostrar)}</span>
          </div>
        `;
      }

      if (mon === "BS") {
        const montoParaBs = usaPrecioDirecto ? totalBcvCanal : totalBase;
        const valBs = tasas.bcvActiva ? `Bs. ${formatearMilesComa(montoParaBs * tasas.bcvActiva)}` : "Bs. --";
        const tasaTxt = tasas.bcvActiva ? ` (${etiquetaBcv} ${formatearMilesComa(tasas.bcvActiva)})` : ` (${etiquetaBcv})`;
        return `
          <div class="${cls}">
            <span>Total Bs.<span class="text-[10px] font-semibold text-slate-400">${tasaTxt}</span></span>
            <span class="font-mono-ve">${valBs}</span>
          </div>
        `;
      }

      if (mon === "USDT") {
        const valUsdt = usaPrecioDirecto
          ? `${formatearMilesComa(totalUsdtCanal)} USDT`
          : ((tasas.bcvActiva > 0 && tasas.usdtActiva > 0)
              ? `${formatearMilesComa((totalBase * tasas.bcvActiva) / tasas.usdtActiva)} USDT`
              : `${formatearMilesComa(totalBase)} USDT`);
        const tasaTxt = tasas.usdtActiva ? ` (${formatearMilesComa(tasas.usdtActiva)} Bs)` : "";
        return `
          <div class="${cls}">
            <span>Total USDT<span class="text-[10px] font-semibold text-slate-400">${tasaTxt}</span></span>
            <span class="font-mono-ve">${valUsdt}</span>
          </div>
        `;
      }

      if (mon === "EUR") {
        const valEur = usaPrecioDirecto
          ? `€ ${formatearMilesComa(totalEurCanal)}`
          : ((tasas.bcvActiva > 0 && tasas.eurActiva > 0)
              ? `€ ${formatearMilesComa((totalBase * tasas.bcvActiva) / tasas.eurActiva)}`
              : "€ --");
        const tasaTxt = tasas.eurActiva ? ` (${formatearMilesComa(tasas.eurActiva)} Bs)` : "";
        return `
          <div class="${cls}">
            <span>Total EUR<span class="text-[10px] font-semibold text-slate-400">${tasaTxt}</span></span>
            <span class="font-mono-ve">${valEur}</span>
          </div>
        `;
      }

      return "";
    });

    totalesWrapEl.innerHTML = filas.join("");
    root.querySelector("#cotCantItemsBadge").textContent = String(
      carrito.reduce((acc, it) => acc + Number(it.cantidad || 0), 0)
    );
  }

  function renderCarrito() {
    if (!root.isConnected) return;
    const simbolo = usaPrecioDirecto && tarifaVentaModo === "EUR" ? "€" : "$";
    if (!carrito.length) {
      cartEl.innerHTML = `<div class="text-xs text-slate-400 text-center py-6">Sin productos en la cotización.</div>`;
    } else {
      cartEl.innerHTML = carrito.map((it, idx) => {
        const prodVivo = buscarProdCatalogo(it);
        const disp = prodVivo ? stockDisponibleCot(prodVivo, usaDobleInventario) : null;
        const excedeStock = disp !== null && disp < 9999 && it.cantidad > disp;
        return `
          <div class="p-2.5 rounded-xl bg-slate-50 border ${excedeStock ? "border-amber-300" : "border-slate-200"} space-y-2" data-cidx="${idx}">
            <div class="flex items-start justify-between gap-2">
              <div class="flex items-start gap-2 min-w-0 flex-1">
                ${it.fotoUrl ? `<img src="${escaparHtml(it.fotoUrl)}" alt="" class="w-9 h-9 rounded-lg object-cover border border-slate-200 shrink-0" />` : ""}
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="font-mono-ve text-[11px] font-extrabold text-slate-900">${escaparHtml(it.codigo)}</span>
                    ${it.talla ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-900">${escaparHtml(it.talla)}</span>` : ""}
                    ${it.colorProducto ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(it.colorProducto)}</span>` : ""}
                    ${excedeStock ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-900">⚠️ Stock disp: ${disp}</span>` : ""}
                  </div>
                  <div class="text-[11px] font-semibold text-slate-600 truncate">${escaparHtml(it.descripcion)}</div>
                </div>
              </div>
              <button type="button" class="btn-rm-cot text-xs font-bold text-rose-600 cursor-pointer px-1.5 shrink-0">✕</button>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-1">
                <button type="button" class="btn-menos-cot w-7 h-7 rounded-lg bg-white border border-slate-300 text-xs font-extrabold cursor-pointer">−</button>
                <input type="number" min="1" value="${it.cantidad}" class="inp-cant-cot w-12 h-7 bg-white border border-slate-300 rounded-lg px-1 text-xs font-extrabold text-center font-mono-ve" />
                <button type="button" class="btn-mas-cot w-7 h-7 rounded-lg bg-slate-950 text-white text-xs font-extrabold cursor-pointer">+</button>
              </div>
              <div class="flex items-center gap-1.5">
                <div class="flex items-center gap-1">
                  <span class="text-[10px] font-bold text-slate-500">${simbolo}</span>
                  <input type="text" inputmode="decimal" value="${formatearMilesComa(it.precioUsd)}" class="inp-prec-cot w-20 sm:w-24 h-7 bg-white border border-slate-300 focus:border-slate-950 rounded-lg px-1.5 text-xs font-bold text-right font-mono-ve outline-none" />
                </div>
                <div class="item-sub-cot font-mono-ve text-xs font-extrabold text-slate-950 min-w-[60px] text-right">${simbolo}${formatearMilesComa(it.cantidad * it.precioUsd)}</div>
              </div>
            </div>
          </div>
        `;
      }).join("");
    }
    renderTotales();
  }

  function renderBusqueda() {
    if (!root.isConnected) return;
    const q = busqEl.value.trim();
    btnLimpiarBusqEl.classList.toggle("hidden", !q);

    if (!q && !busqAbierta) {
      resEl.innerHTML = `<div class="text-xs text-slate-400 text-center py-6">Escribe o toca "Disponibles" para agregar productos con stock...</div>`;
      return;
    }

    const disponibles = catalogo.filter((p) => cumpleFiltroBusqueda(p, q, usaDobleInventario)).slice(0, 25);
    if (!disponibles.length) {
      const msgVacio = usaDobleInventario
        ? `No disponible / Sin stock en ${lblAlm} ni en ${lblPla}.`
        : "No disponible / Sin stock en inventario.";
      resEl.innerHTML = `<div class="text-xs text-slate-500 font-bold text-center py-6">${msgVacio}</div>`;
      return;
    }

    const simbolo = usaPrecioDirecto && tarifaVentaModo === "EUR" ? "€" : "$";
    const cliObj = obtenerClienteActivoActual();

    resEl.innerHTML = disponibles.map((p) => {
      const dispAlm = Math.max(0, Number(p.stockAlmacen || 0));
      const dispPla = Math.max(0, Number(p.stockPlanta || 0));
      const esSinStock = Boolean(p.plantaSinStock);
      const precio = calcularPrecioUnitarioItem(p, tarifaStdModo, factorActual, tarifaVentaModo, cliObj);
      const foto = p.fotoUrl || p.fotoBase64 || "";

      const badgeDisp = !usaDobleInventario
        ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800">Stock: ${dispAlm}</span>`
        : (dispAlm > 0
            ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800">${lblAlm}: ${dispAlm}</span>`
            : (esSinStock
                ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-900">${lblPla}: Disp.</span>`
                : `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-900">${lblPla}: ${dispPla}</span>`));

      return `
        <div class="p-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 flex items-center justify-between gap-2 cursor-pointer select-none transition" data-pid="${encodeURIComponent(p.id)}">
          ${foto ? `<img src="${escaparHtml(foto)}" alt="" class="w-10 h-10 rounded-lg object-cover border border-slate-200 shrink-0 pointer-events-none" />` : ""}
          <div class="min-w-0 flex-1 pointer-events-none">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(p.codigo || p.id)}</span>
              ${p.talla ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-900">${escaparHtml(p.talla)}</span>` : ""}
              ${p.colorProducto ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(p.colorProducto)}</span>` : ""}
              ${badgeDisp}
              ${p.marca && p.marca !== "GENÉRICO" ? `<span class="text-[9px] font-bold text-slate-500">${escaparHtml(p.marca)}</span>` : ""}
              ${usaDobleInventario && p.proveedor ? `<span class="text-[9px] font-bold text-slate-400">${escaparHtml(p.proveedor)}</span>` : ""}
            </div>
            <div class="text-[11px] font-semibold text-slate-600 truncate mt-0.5">${escaparHtml(p.descripcion || "")}</div>
          </div>
          <button type="button" class="px-3 py-1.5 rounded-xl bg-slate-950 text-white text-xs font-extrabold cursor-pointer shrink-0">+ ${simbolo}${formatearMilesComa(precio)}</button>
        </div>
      `;
    }).join("");
  }

  root.querySelector("#btnToggleBusqCot").addEventListener("click", () => {
    busqAbierta = !busqAbierta;
    renderBusqueda();
  });

  btnLimpiarBusqEl.addEventListener("click", () => {
    busqEl.value = "";
    busqAbierta = false;
    renderBusqueda();
  });

  busqEl.addEventListener("input", () => {
    busqAbierta = Boolean(busqEl.value.trim());
    renderBusqueda();
  });

  resEl.addEventListener("click", (e) => {
    const row = e.target.closest("[data-pid]");
    if (!row) return;
    const prodId = decodeURIComponent(row.dataset.pid || "");
    const p = catalogo.find((x) => x.id === prodId);
    if (!p) return;

    const dispAlm = Math.max(0, Number(p.stockAlmacen || 0));
    const origenInicial = (!usaDobleInventario || dispAlm > 0) ? "almacen" : "planta";
    const cliObj = obtenerClienteActivoActual();
    const baseEfectiva = usaPrecioDirecto ? resolverBaseUsdtEfectivaParaCliente(p, cliObj) : 0;
    const preciosEfectivos = usaPrecioDirecto
      ? {
          usdt: baseEfectiva,
          bcv: calcularPrecioDesdeBaseUsdt(baseEfectiva, "BCV", recargoBcv, recargoEur),
          eur: calcularPrecioDesdeBaseUsdt(baseEfectiva, "EUR", recargoBcv, recargoEur)
        }
      : obtenerPreciosCatalogoItem(p);

    const ex = carrito.find((x) => x.prodId === p.id);
    if (ex) {
      ex.cantidad += 1;
      if (usaPrecioDirecto && !ex.precioEditadoManual) {
        ex.precioVentaUsdt = preciosEfectivos.usdt;
        ex.precioVentaBcvUsd = preciosEfectivos.bcv;
        ex.precioVentaEurBcv = preciosEfectivos.eur;
        ex.precioUsd = calcularPrecioUnitarioItem(p, tarifaStdModo, factorActual, tarifaVentaModo, cliObj);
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
        precioUsd: calcularPrecioUnitarioItem(p, tarifaStdModo, factorActual, tarifaVentaModo, cliObj),
        precioEditadoManual: false,
        baseManualUsdt: null,
        precioManualValor: null,
        precioManualCanal: null,
        cantidad: 1,
        origen: origenInicial
      });
    }
    busqAbierta = false;
    busqEl.value = "";
    renderBusqueda();
    renderCarrito();
  });

  cartEl.addEventListener("focusin", (e) => {
    if (e.target.classList.contains("inp-prec-cot")) fijarCursorAlFinal(e.target);
  });

  cartEl.addEventListener("input", (e) => {
    const row = e.target.closest("[data-cidx]");
    if (!row) return;
    const idx = Number(row.dataset.cidx);
    const simbolo = usaPrecioDirecto && tarifaVentaModo === "EUR" ? "€" : "$";
    if (e.target.classList.contains("inp-cant-cot")) {
      carrito[idx].cantidad = Math.max(1, parseInt(e.target.value, 10) || 1);
    } else if (e.target.classList.contains("inp-prec-cot")) {
      const res = formatearTextoEnInputConComa(e.target);
      carrito[idx].precioEditadoManual = true;
      carrito[idx].precioUsd = res.valor;
      carrito[idx].precioManualValor = res.valor;
      carrito[idx].precioManualCanal = tarifaVentaModo;
      carrito[idx].baseManualUsdt = extraerBaseUsdtDesdePrecioYCanal(res.valor, tarifaVentaModo, recargoBcv, recargoEur);
    }
    const sub = row.querySelector(".item-sub-cot");
    if (sub) sub.textContent = `${simbolo}${formatearMilesComa(carrito[idx].cantidad * carrito[idx].precioUsd)}`;
    renderTotales();
  });

  cartEl.addEventListener("click", (e) => {
    if (e.target.classList.contains("inp-prec-cot")) {
      fijarCursorAlFinal(e.target);
      return;
    }
    const row = e.target.closest("[data-cidx]");
    if (!row) return;
    const idx = Number(row.dataset.cidx);
    if (e.target.closest(".btn-rm-cot")) {
      carrito.splice(idx, 1);
      renderCarrito();
    } else if (e.target.closest(".btn-mas-cot")) {
      carrito[idx].cantidad += 1;
      renderCarrito();
    } else if (e.target.closest(".btn-menos-cot")) {
      if (carrito[idx].cantidad > 1) carrito[idx].cantidad -= 1;
      else carrito.splice(idx, 1);
      renderCarrito();
    }
  });

  root.querySelector("#btnLimpiarCot").addEventListener("click", () => {
    docEl.value = "";
    nomEl.value = "";
    busqEl.value = "";
    busqAbierta = false;
    carrito = [];
    ultimoClienteAplicadoId = "";
    tarifaVentaModo = usaPrecioDirecto ? "USDT" : "BCV";
    tarifaStdModo = "detal";
    factorActual = fDetal;
    if (multEl) multEl.value = String(fDetal);
    sugCliEl.classList.add("hidden");
    actualizarBotonesTarifaCotUI();
    actualizarBotonesTarifaStdUI();
    renderBusqueda();
    renderCarrito();
  });

  root.querySelector("#btnGuardarCot").addEventListener("click", async () => {
    if (guardando) return;
    if (!carrito.length) return alert("Agrega al menos un producto a la cotización.");

    const docNormalizado = normalizarDocSeguro(docEl.value);
    const docCli = esDocumentoReal(docNormalizado) ? docNormalizado : "V-00000000";
    const nomCli = nomEl.value.trim() || "Consumidor Final";
    const cliRegistrado = esDocumentoReal(docCli) ? buscarClientePorDocumentoFlexible(docCli) : null;

    if (cliRegistrado && cliRegistrado.nombre) {
      if (normalizarTextoComparacion(nomCli) !== normalizarTextoComparacion(cliRegistrado.nombre)) {
        return alert(
          `El nombre del cliente no corresponde a la cédula registrada.\n\n` +
          `• Cédula / RIF: ${cliRegistrado.documento || cliRegistrado.id}\n` +
          `• Nombre registrado: ${cliRegistrado.nombre}`
        );
      }
    }

    const clienteIdDestino = cliRegistrado?.id || docCli;

    const itemsGuardar = carrito.map((it) => {
      const pRed = redondear2(it.precioUsd);
      const baseGuardar = it.precioEditadoManual && Number.isFinite(Number(it.baseManualUsdt))
        ? Number(it.baseManualUsdt)
        : extraerBaseUsdtDesdePrecioYCanal(pRed, tarifaVentaModo, recargoBcv, recargoEur);
      return {
        ...it,
        precioUsd: pRed,
        precioCanal: pRed,
        baseManualUsdt: redondear2(baseGuardar)
      };
    });

    const totalUsd = redondear2(itemsGuardar.reduce((acc, it) => acc + it.cantidad * it.precioUsd, 0));
    const tasas = getTasaActiva(state);
    const etiquetaTasaBcv = state.modoTasaBCV === "manana" && tasas.bcvManana
      ? (tasas.etiquetaProxima || "BCV Mañana")
      : "BCV";
    const monedasElegidas = obtenerMonedasOrdenadas();
    const now = Date.now();
    const expiraTs = now + EXPIRACION_COT_MS;
    const fechaLocalHoy = obtenerFechaLocalIso(now);
    const venceIso = sumarDiasLocalIso(3, now);

    guardando = true;
    const btn = root.querySelector("#btnGuardarCot");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      const { cotGuardada, nuevoNum } = await runTransaction(db, async (tx) => {
        const empSnap = await tx.get(refs.empresaRef);
        const empData = empSnap.exists() ? empSnap.data() : {};
        const actual = Number(empData?.correlativos?.cotizacionActual || 0);
        const sigNum = actual + 1;
        const sigFolio = String(sigNum).padStart(5, "0");

        const payload = {
          id: sigFolio,
          folio: sigFolio,
          numero: sigNum,
          fechaIso: fechaLocalHoy,
          venceIso,
          validezDias: 3,
          creadoTs: now,
          expiraTs,
          cliente: { id: clienteIdDestino, documento: docCli, nombre: nomCli },
          items: itemsGuardar,
          totalUsd,
          tarifaVentaModo,
          multiplicador: usaPrecioDirecto ? 1 : factorActual,
          tasaBcvUsada: tasas.bcvActiva,
          tasaUsdtUsada: tasas.usdtActiva,
          tasaEurUsada: tasas.eurActiva,
          modoTasaBCV: state.modoTasaBCV || "hoy",
          etiquetaTasaBcv,
          monedas: monedasElegidas,
          usuario: state.sesion.usuario || "Administrador",
          creadoEn: serverTimestamp()
        };

        tx.set(doc(refs.cotizaciones(), sigFolio), payload);
        tx.set(
          refs.empresaRef,
          {
            correlativos: {
              ...(empData?.correlativos || {}),
              cotizacionActual: sigNum
            }
          },
          { merge: true }
        );

        if (esDocumentoReal(docCli)) {
          tx.set(
            doc(refs.clientes(), clienteIdDestino),
            {
              id: clienteIdDestino,
              documento: docCli,
              nombre: nomCli,
              ...(usaPrecioDirecto ? {} : { ultimoMultiplicador: factorActual }),
              actualizadoEn: serverTimestamp()
            },
            { merge: true }
          );
        }

        return { cotGuardada: payload, nuevoNum: sigNum };
      });

      ultimoFolioCot = nuevoNum;
      if (state.empresa) {
        state.empresa.correlativos = { ...(state.empresa.correlativos || {}), cotizacionActual: nuevoNum };
      }
      actualizarFolioUI();

      docEl.value = "";
      nomEl.value = "";
      carrito = [];
      ultimoClienteAplicadoId = "";
      renderCarrito();
      abrirDocumentoPDF("cotizacion", cotGuardada, state);
    } catch (err) {
      alert("Error guardando cotización: " + err.message);
    } finally {
      guardando = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "Guardar Cotización (3 días) y Generar PDF";
      }
    }
  });

  function renderListaCotizaciones() {
    if (!root.isConnected) return;
    const ahora = Date.now();
    const q = normalizarBusquedaTexto(root.querySelector("#busqCotGuardadas").value);
    const terminos = q ? q.split(/\s+/).filter(Boolean) : [];
    const cont = root.querySelector("#listaCotizaciones");

    const vigentes = cotizaciones.filter((c) => !esCotizacionVencida(c, ahora));
    if (vigentes.length < cotizaciones.length) {
      state.purgarCotizacionesVencidas?.(cotizaciones);
    }

    const filtradas = vigentes.filter((c) => {
      if (!terminos.length) return true;
      const txt = normalizarBusquedaTexto(
        `${c.folio || ""} ${c.cliente?.nombre || ""} ${c.cliente?.documento || ""}`
      );
      return terminos.every((t) => txt.includes(t));
    });

    if (!filtradas.length) {
      cont.innerHTML = `<div class="ve-card bg-white text-center py-8 text-xs text-slate-500 font-bold">No hay cotizaciones vigentes.</div>`;
      return;
    }

    cont.innerHTML = filtradas.map((c) => {
      const mons = Array.isArray(c.monedas) && c.monedas.length ? c.monedas : ["USD", "BS"];
      const canalCot = c.tarifaVentaModo || (usaPrecioDirecto ? "USDT" : "BCV");
      const vigenciaTxt = textoVigenciaCotizacion(c, ahora);
      const docCliVis = esDocumentoReal(c.cliente?.documento) ? c.cliente.documento : "";
      return `
        <div class="ve-card p-3.5 bg-white flex flex-col sm:flex-row sm:items-center justify-between gap-2.5" data-cotid="${escaparHtml(c.id)}">
          <div class="min-w-0 flex-1 space-y-0.5">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve text-xs font-extrabold text-slate-950">#${escaparHtml(c.folio || c.id)}</span>
              <span class="text-[10px] font-bold text-slate-500">${escaparHtml(c.fechaIso || "---")}</span>
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">⏳ ${escaparHtml(vigenciaTxt)}</span>
              ${usaPrecioDirecto ? `<span class="text-[10px] font-mono-ve font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">${escaparHtml(canalCot)}</span>` : ""}
              ${!usaPrecioDirecto && c.multiplicador ? `<span class="text-[10px] font-mono-ve font-extrabold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">×${c.multiplicador}</span>` : ""}
              <span class="text-[10px] font-mono-ve font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">${escaparHtml(mons.join(" · "))}</span>
            </div>
            <div class="text-xs font-extrabold text-slate-800 truncate">
              ${escaparHtml(c.cliente?.nombre || "Consumidor Final")}${docCliVis ? ` <span class="font-mono-ve text-[11px] font-bold text-slate-500">(${escaparHtml(docCliVis)})</span>` : ""}
            </div>
          </div>

          <div class="flex items-center justify-between sm:justify-end gap-2 pt-2 sm:pt-0 border-t sm:border-t-0 border-slate-100 shrink-0">
            <div class="text-left sm:text-right mr-1">
              <div class="font-mono-ve text-sm font-extrabold text-slate-950">${canalCot === "EUR" ? "€" : "$"}${formatearMilesComa(c.totalUsd)}</div>
              <div class="font-mono-ve text-[10px] text-slate-500">${(c.items || []).length} ítem(s)</div>
            </div>
            <div class="flex items-center gap-1.5">
              <button type="button" class="btn-conv-cot px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer whitespace-nowrap">
                Generar Venta →
              </button>
              <button type="button" class="btn-pdf-cot px-3 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
                PDF
              </button>
              <button type="button" class="btn-del-cot px-2.5 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold cursor-pointer">
                ✕
              </button>
            </div>
          </div>
        </div>
      `;
    }).join("");
  }

  root.querySelector("#listaCotizaciones").addEventListener("click", async (e) => {
    const card = e.target.closest("[data-cotid]");
    if (!card) return;
    const cot = cotizaciones.find((x) => x.id === card.dataset.cotid);
    if (!cot) return;

    if (e.target.closest(".btn-conv-cot")) {
      if (esCotizacionVencida(cot)) {
        renderListaCotizaciones();
        return alert("Esta cotización ya superó su vigencia de 3 días.");
      }
      state.cotizacionPendiente = cot;
      if (typeof window.NEXUS_VE_NAV === "function") {
        window.NEXUS_VE_NAV("caja-pos");
      }
    } else if (e.target.closest(".btn-pdf-cot")) {
      abrirDocumentoPDF("cotizacion", cot, state);
    } else if (e.target.closest(".btn-del-cot")) {
      const btnDel = e.target.closest(".btn-del-cot");
      if (eliminandoCotIds.has(cot.id)) return;
      if (!confirm(`¿Eliminar la cotización #${cot.folio || cot.id}?`)) return;

      const auth = await solicitarAutorizacionPin(state, {
        modulo: "cotizaciones",
        accion: `Eliminar cotización #${cot.folio || cot.id}`,
        detalle: `${cot.cliente?.nombre || "Consumidor Final"} • $${formatearMilesComa(cot.totalUsd)}`,
        permitirLote: true
      });
      if (!auth.autorizado) return;

      eliminandoCotIds.add(cot.id);
      btnDel.disabled = true;
      btnDel.textContent = "...";

      try {
        await deleteDoc(doc(refs.cotizaciones(), cot.id));
        await registrarEventoAuditoria(state, {
          modulo: "cotizaciones",
          categoria: "ventas",
          accion: `Cotización #${cot.folio || cot.id} eliminada`,
          resumen: `Cliente: ${cot.cliente?.nombre || "Consumidor Final"} • Total: $${formatearMilesComa(cot.totalUsd)}.`,
          entidadId: cot.id,
          entidadCodigo: `#${cot.folio || cot.id}`,
          entidadNombre: cot.cliente?.nombre || "Consumidor Final",
          firmante: auth.firmante
        });
      } catch (err) {
        alert("No se pudo eliminar la cotización: " + err.message);
        if (root.isConnected) {
          btnDel.disabled = false;
          btnDel.textContent = "✕";
        }
      } finally {
        eliminandoCotIds.delete(cot.id);
      }
    }
  });

  root.querySelector("#busqCotGuardadas").addEventListener("input", renderListaCotizaciones);

  const onTasaChanged = () => {
    if (!root.isConnected) return;
    renderTotales();
  };
  window.addEventListener("ve-tasa-changed", onTasaChanged);

  function aplicarEstadoLive(clave) {
    if (!root.isConnected) return;
    if (clave === "empresa") {
      ultimoFolioCot = Number(state.empresa?.correlativos?.cotizacionActual || ultimoFolioCot);
      actualizarFolioUI();
    }
    if (clave === "catalogo") {
      catalogo = state.live?.catalogo || catalogo;
      if (usaPrecioDirecto && carrito.length) {
        recalcularPreciosCarritoPorClienteYTarifa();
        renderCarrito();
      }
      if (busqAbierta || busqEl.value.trim()) renderBusqueda();
    }
    if (clave === "clientes") {
      clientes = state.live?.clientes || clientes;
      if (usaPrecioDirecto && carrito.length) {
        recalcularPreciosCarritoPorClienteYTarifa();
        renderCarrito();
      }
      if (busqAbierta || busqEl.value.trim()) renderBusqueda();
    }
    if (clave === "cotizaciones") {
      cotizaciones = [...(state.live?.cotizaciones || [])].sort(
        (a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0)
      );
      renderListaCotizaciones();
    }
  }

  async function cargarDatosCot(forzar = false) {
    if (cargando) return;
    cargando = true;
    const btnRec = root.querySelector("#btnRecargarCot");
    if (btnRec) {
      btnRec.disabled = true;
      btnRec.textContent = "...";
    }
    try {
      const [listaCat, listaCli, listaCot] = await Promise.all([
        typeof state.obtenerCatalogo === "function"
          ? state.obtenerCatalogo({ forzar })
          : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerClientes === "function"
          ? state.obtenerClientes({ forzar })
          : getDocs(refs.clientes()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerCotizaciones === "function"
          ? state.obtenerCotizaciones({ forzar })
          : getDocs(refs.cotizaciones()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
      ]);
      if (!wrapEl.isConnected) return;
      catalogo = listaCat;
      clientes = listaCli;
      cotizaciones = [...listaCot].sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0));
      state.purgarCotizacionesVencidas?.(cotizaciones);
      renderBusqueda();
      renderListaCotizaciones();
      renderCarrito();
    } catch (err) {
      if (wrapEl.isConnected) {
        alert("No se pudo sincronizar Cotizaciones: " + (err?.message || err));
      }
    } finally {
      cargando = false;
      if (btnRec && root.isConnected) {
        btnRec.disabled = false;
        btnRec.textContent = "↻";
      }
    }
  }

  root.querySelector("#btnRecargarCot").addEventListener("click", () => cargarDatosCot(true));

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["catalogo", "clientes", "cotizaciones", "empresa"], aplicarEstadoLive)
    : null;

  actualizarFolioUI();
  actualizarBotonesTarifaCotUI();
  actualizarBotonesTarifaStdUI();
  renderSelectorMonedas();
  await cargarDatosCot(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
  };
}
