// venezuela/modules/caja-pos.js
import {
  db,
  getTenantRefs,
  doc,
  getDoc,
  getDocs,
  runTransaction,
  normalizarIdVE,
  serverTimestamp,
  obtenerFechaLocalIso,
  procesarArchivoComprobante
} from "../core/db.js";
import * as pdfMod from "./documentos-pdf.js";
import {
  estaPinActivo,
  solicitarAutorizacionPin,
  registrarEventoAuditoria
} from "../core/pin-audit.js";

const METODOS_POS = [
  { id: "Pago Móvil Bs.", label: "Pago Móvil", icono: "📱", requiereBs: true, requiereRef: true, permiteCapture: true },
  { id: "Transferencia Bs.", label: "Transferencia", icono: "🏛️", requiereBs: true, requiereRef: true, permiteCapture: true },
  { id: "Binance USDT", label: "USDT / Binance", icono: "₮", requiereBs: false, requiereRef: true, permiteCapture: true },
  { id: "Efectivo USD", label: "Efectivo $", icono: "💵", requiereBs: false, requiereRef: false, permiteCapture: false },
  { id: "Punto de Venta Bs.", label: "Punto de Venta", icono: "💳", requiereBs: true, requiereRef: true, permiteCapture: false },
  { id: "Efectivo Bs.", label: "Efectivo Bs.", icono: "🪙", requiereBs: true, requiereRef: false, permiteCapture: false },
  { id: "Efectivo EUR", label: "Efectivo €", icono: "💶", requiereBs: false, requiereRef: false, permiteCapture: false },
  { id: "Zelle", label: "Zelle", icono: "🏦", requiereBs: false, requiereRef: true, permiteCapture: true }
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

function normalizarBusqueda(txt = "") {
  return String(txt || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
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
    return parsearNumeroConComa(texto);
  }

  const enteraNum = parseInt(raw || "0", 10) || 0;
  const texto = raw ? String(enteraNum).replace(/\B(?=(\d{3})+(?!\d))/g, ".") : "";
  inputEl.value = texto;
  return enteraNum;
}

function fijarCursorAlFinal(inputEl) {
  requestAnimationFrame(() => {
    try {
      const len = inputEl.value.length;
      inputEl.setSelectionRange(len, len);
    } catch {}
  });
}

function fmtBs(n) {
  return `Bs. ${formatearMilesComa(n, { forzarComa: false })}`;
}

function formatearCorrelativo(num) {
  const n = Math.max(1, parseInt(num || 1, 10) || 1);
  return String(n).padStart(5, "0");
}

function normalizarDocumentoCliente(docRaw) {
  if (typeof normalizarIdVE === "function") {
    const res = normalizarIdVE(docRaw);
    if (res) return res;
  }
  const limpio = String(docRaw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "")
    .trim();
  return limpio || "V-00000000";
}

function esMetodoBs(metodo = "") {
  return String(metodo || "").toLowerCase().includes("bs");
}

function esMetodoEur(metodo = "") {
  return String(metodo || "").toLowerCase().includes("eur");
}

function esMetodoDirectoUsdt(metodo = "") {
  const m = String(metodo || "").toLowerCase();
  return m.includes("binance") || m.includes("usdt");
}

function obtenerMetaMetodo(metodoId = "") {
  return METODOS_POS.find((m) => m.id === metodoId) || METODOS_POS[0];
}

function construirTextoVarianteItem(it = {}) {
  const partes = [];
  if (it.talla) partes.push(String(it.talla).trim());
  if (it.colorProducto) partes.push(String(it.colorProducto).trim());
  return partes.join(" • ");
}

function obtenerIsoCaracasHoy() {
  try {
    const partes = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Caracas",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date());
    const get = (t) => partes.find((p) => p.type === t)?.value || "";
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {
    return obtenerFechaLocalIso();
  }
}

function resolverEtiquetaBcvActual(state = {}) {
  if (state?.modoTasaBCV !== "manana") return "BCV";
  if (state?.tasas?.etiquetaProxima) return state.tasas.etiquetaProxima;
  const hoyVE = obtenerIsoCaracasHoy();
  const diaSem = new Date(`${hoyVE}T12:00:00Z`).getUTCDay();
  if (diaSem === 5 || diaSem === 6) return "BCV Lunes";
  return "BCV Mañana";
}

function getTasas(state) {
  const t = state.tasas || {};
  const bcv = state.modoTasaBCV === "manana" && t.bcvManana ? t.bcvManana : t.bcvHoy;
  return {
    ...t,
    bcvActiva: Number(bcv || 0),
    usdtActiva: Number(t.usdt || 0),
    eurActiva: Number(t.eur || 0)
  };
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

function calcularUsdtAlCobro({ montoCanal = 0, montoBs = 0, metodo = "", tasas = {} }) {
  const mCanal = Number(montoCanal || 0);
  const mBs = Number(montoBs || 0);
  const tUsdt = Number(tasas.usdtActiva || 0);

  if (esMetodoDirectoUsdt(metodo)) return redondear2(mCanal);
  if ((esMetodoBs(metodo) || esMetodoEur(metodo)) && mBs > 0 && tUsdt > 0) {
    return redondear2(mBs / tUsdt);
  }
  return redondear2(mCanal);
}

function leerSaldoFavorCliente(cli) {
  if (!cli) return 0;
  return Math.max(0, Number(cli.saldoAFavorUsd ?? cli.saldoFavorUsd ?? 0));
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

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const fMayor = Number(state.empresa?.precios?.factorMayor) || 2.0;
  const fDetal = Number(state.empresa?.precios?.factorDetal) || 2.5;
  const usaDobleInventario = state.empresa?.modulos?.dobleInventario !== false;
  const esModoCalzado = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );
  const esCapturesActivos = Boolean(
    state.empresa?.capturesPagos || state.empresa?.modulos?.capturesPagos || esModoCalzado
  );
  const monedasVisibles = Array.isArray(state.empresa?.monedasVisibles) && state.empresa.monedasVisibles.length
    ? state.empresa.monedasVisibles
    : ["USD", "BS"];

  let tarifaVentaModo = esModoCalzado ? "USDT" : "BCV";
  const lblAlm = usaDobleInventario
    ? (esModoCalzado ? "Tienda" : "Almacén")
    : "Stock";
  const lblPla = usaDobleInventario
    ? (esModoCalzado ? "Depósito" : "Planta")
    : "Catálogo";

  const tarifasSelectorHtml = esModoCalzado
    ? `
      <div class="flex flex-wrap items-center gap-1.5">
        <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 mr-1">Tarifa:</span>
        <button type="button" data-tarifa="USDT" class="btn-tarifa px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer bg-slate-950 text-white">USDT (Base)</button>
        <button type="button" data-tarifa="BCV" class="btn-tarifa px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer bg-slate-100 text-slate-700 hover:bg-slate-200">BCV (+10)</button>
        <button type="button" data-tarifa="EUR" class="btn-tarifa px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer bg-slate-100 text-slate-700 hover:bg-slate-200">EUR (+5)</button>
      </div>
    `
    : `
      <div class="flex flex-wrap items-center gap-1.5">
        <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 mr-1">Tarifa:</span>
        <button type="button" data-tarifa="BCV" class="btn-tarifa px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer bg-slate-950 text-white">Detal (BCV)</button>
        <button type="button" data-tarifa="USDT" class="btn-tarifa px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer bg-slate-100 text-slate-700 hover:bg-slate-200">USDT</button>
        <button type="button" data-tarifa="EUR" class="btn-tarifa px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer bg-slate-100 text-slate-700 hover:bg-slate-200">EUR</button>
        <button type="button" data-tarifa="MAYOR" class="btn-tarifa px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer bg-slate-100 text-slate-700 hover:bg-slate-200">Mayor</button>
      </div>
    `;

  root.innerHTML = `
    <div id="cajaPosRoot" class="space-y-4 max-w-6xl mx-auto pb-8">
      <div class="ve-card p-3 flex flex-wrap items-center justify-between gap-2 bg-white">
        ${tarifasSelectorHtml}
        <div class="flex items-center gap-2 ml-auto">
          <span id="correlativoPreview" class="font-mono-ve text-xs font-extrabold px-3 py-1 rounded-full bg-slate-100 text-slate-800 whitespace-nowrap">
            Nota #-----
          </span>
          <button type="button" id="btnRecargarPos" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-xs font-bold cursor-pointer shrink-0" title="Sincronizar con servidor">
            ↻
          </button>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <div class="lg:col-span-7 space-y-4">
          <div class="ve-card p-4 space-y-2.5 bg-white">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-500">1. Buscar Producto</h2>
              <div class="flex items-center gap-2">
                <span id="estadoCatalogoPos" class="text-[11px] font-bold text-slate-400">Cargando...</span>
                <button type="button" id="btnLimpiarBusqPos" class="hidden text-[11px] font-extrabold text-rose-600 hover:underline cursor-pointer">Limpiar</button>
              </div>
            </div>

            <input
              id="busqProducto"
              type="text"
              autocomplete="off"
              placeholder="Buscar por código, descripción, marca, medida o color..."
              class="w-full bg-slate-50 border border-slate-300 focus:border-slate-950 focus:bg-white rounded-xl px-3.5 py-2.5 text-sm font-semibold outline-none"
            />

            <div id="resultadosBusqueda" class="space-y-1.5 max-h-64 overflow-y-auto"></div>
          </div>

          <div class="ve-card p-4 space-y-3 bg-white">
            <div class="flex items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
              <div>
                <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-900">2. Carrito de Venta</h2>
                <p class="text-[11px] text-slate-400">Ajusta cantidades o edita el precio unitario si un dueño lo autoriza con PIN.</p>
              </div>
              <button type="button" id="btnVaciarCarrito" class="text-xs font-extrabold text-rose-600 hover:underline cursor-pointer shrink-0">
                Vaciar
              </button>
            </div>

            <div id="listaCarrito" class="space-y-2 min-h-[110px]">
              <div class="text-xs text-slate-400 text-center py-8">Busca y agrega productos arriba para armar la venta.</div>
            </div>

            <div id="bloqueEnvioPos" class="pt-3 border-t border-slate-100 space-y-2.5">
              <div class="flex items-center justify-between gap-2">
                <label class="flex items-center gap-2 text-xs font-extrabold text-slate-800 cursor-pointer">
                  <input id="chkActivarEnvio" type="checkbox" class="w-4 h-4 rounded cursor-pointer" />
                  <span>Delivery / Envío</span>
                </label>
                <span id="lblEnvioResumen" class="text-[11px] font-mono-ve font-bold text-slate-500"></span>
              </div>

              <div id="panelCamposEnvio" class="hidden p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5 text-xs">
                <div class="grid grid-cols-2 gap-2">
                  <button type="button" id="btnEnvioDelivery" class="py-2 px-2.5 rounded-xl border-2 font-extrabold cursor-pointer bg-slate-950 text-white border-slate-950">
                    🛵 Delivery
                  </button>
                  <button type="button" id="btnEnvioNacional" class="py-2 px-2.5 rounded-xl border-2 font-extrabold cursor-pointer bg-white text-slate-800 border-slate-200">
                    📦 Envío Nacional
                  </button>
                </div>

                <div id="camposEnvioNacional" class="hidden grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Agencia de Envío</label>
                    <input id="selAgenciaEnvio" list="dlAgenciasPos" type="text" value="MRW" class="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-bold" />
                    <datalist id="dlAgenciasPos">
                      <option value="MRW"></option>
                      <option value="Zoom"></option>
                      <option value="Tealca"></option>
                      <option value="Domesa"></option>
                      <option value="Liberty Express"></option>
                    </datalist>
                  </div>
                  <div>
                    <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">N° de Guía (opcional)</label>
                    <input id="inpGuiaEnvio" type="text" placeholder="Ej: 123456789" class="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-mono-ve font-bold" />
                  </div>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label id="lblDestinoEnvio" class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Dirección de Delivery</label>
                    <input id="inpDestinoEnvio" type="text" placeholder="Urbanización, calle, edificio..." class="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-semibold" />
                  </div>
                  <div>
                    <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Modalidad de Flete</label>
                    <div class="grid grid-cols-3 gap-1 bg-white p-1 rounded-xl border border-slate-200">
                      <button type="button" data-emod="cod" class="btn-pick-emod py-1 rounded-lg text-[10px] font-extrabold bg-slate-950 text-white cursor-pointer">COD</button>
                      <button type="button" data-emod="prepagado" class="btn-pick-emod py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer">Prepagado</button>
                      <button type="button" data-emod="cortesia" class="btn-pick-emod py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer">Cortesía</button>
                    </div>
                  </div>
                </div>

                <div id="wrapMontoEnvio" class="hidden grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label id="lblMontoEnvioInput" class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Monto del Flete</label>
                    <input id="inpMontoEnvioUsd" type="text" inputmode="decimal" value="0" class="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-mono-ve font-extrabold text-right" />
                  </div>
                  <div class="flex items-end pb-1">
                    <span id="txtEquivEnvioBs" class="text-[11px] font-mono-ve font-bold text-slate-600"></span>
                  </div>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 border-t border-slate-200/80">
                  <div>
                    <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Quien recibe</label>
                    <input id="inpDestinatarioEnvio" type="text" placeholder="Nombre del receptor" class="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-semibold" />
                  </div>
                  <div>
                    <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Cédula receptor</label>
                    <input id="inpCedulaEnvio" type="text" placeholder="V-12345678" class="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-mono-ve font-bold" />
                  </div>
                  <div>
                    <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Teléfono contacto</label>
                    <input id="inpTelefonoEnvio" type="text" placeholder="0414-0000000" class="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-mono-ve font-bold" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="lg:col-span-5 space-y-4">
          <div class="ve-card p-4 space-y-3 bg-white">
            <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-500">3. Cliente</h2>
            <div class="grid grid-cols-12 gap-2">
              <div class="col-span-7">
                <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Nombre del Cliente</label>
                <input id="cliNombre" list="dlClientesNombre" type="text" autocomplete="off" placeholder="Nombre o razón social..." class="w-full bg-slate-50 border border-slate-300 focus:border-slate-950 focus:bg-white rounded-xl px-2.5 py-2 text-xs font-bold outline-none" />
                <datalist id="dlClientesNombre"></datalist>
              </div>
              <div class="col-span-5">
                <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Cédula / RIF</label>
                <input id="cliDoc" list="dlClientesDoc" type="text" autocomplete="off" placeholder="V-12345678" class="w-full bg-slate-50 border border-slate-300 focus:border-slate-950 focus:bg-white rounded-xl px-2.5 py-2 text-xs font-mono-ve font-bold uppercase outline-none" />
                <datalist id="dlClientesDoc"></datalist>
              </div>
            </div>

            <div id="bannerSaldoFavorCli" class="hidden p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 flex items-center justify-between gap-2 text-xs">
              <div>
                <div class="font-extrabold text-emerald-950">Saldo a favor disponible</div>
                <div id="txtSaldoFavorCli" class="font-mono-ve text-[11px] font-bold text-emerald-800"></div>
              </div>
              <label class="flex items-center gap-1.5 font-extrabold text-emerald-950 cursor-pointer shrink-0">
                <input id="chkUsarSaldoFavor" type="checkbox" checked class="w-4 h-4 cursor-pointer" />
                <span>Aplicar</span>
              </label>
            </div>
          </div>

          <div class="ve-card p-4 space-y-3 bg-white">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-500">4. Facturación y Cobro</h2>
              <div id="segModoVenta" class="inline-flex bg-slate-100 p-0.5 rounded-xl border border-slate-200 shrink-0">
                <button type="button" data-mv="contado" class="btn-mv px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer">Contado</button>
                ${esModoCalzado ? `<button type="button" data-mv="abono" class="btn-mv px-2.5 py-1 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer">Abono</button>` : ""}
                <button type="button" data-mv="credito" class="btn-mv px-2.5 py-1 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer">Crédito</button>
              </div>
            </div>

            <div id="bloqueCreditoPos" class="hidden p-3 rounded-xl bg-amber-50 border border-amber-300 space-y-2 text-xs">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-extrabold text-amber-950">Plazo de crédito:</span>
                <div class="flex items-center gap-1">
                  ${[7, 15, 30].map((d) => `<button type="button" data-dias="${d}" class="btn-dias-cre px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer ${d === 15 ? "bg-amber-700 text-white" : "bg-white border border-amber-300 text-amber-950"}">${d}d</button>`).join("")}
                </div>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-extrabold text-amber-950">Moneda de deuda:</span>
                <div class="flex items-center gap-1">
                  <button type="button" data-moncre="USDT" class="btn-mon-cre px-2 py-1 rounded-lg text-[10px] font-extrabold bg-amber-700 text-white cursor-pointer">USDT</button>
                  <button type="button" data-moncre="USD_BCV" class="btn-mon-cre px-2 py-1 rounded-lg text-[10px] font-extrabold bg-white border border-amber-300 text-amber-950 cursor-pointer">USD BCV</button>
                  <button type="button" data-moncre="EUR_BCV" class="btn-mon-cre px-2 py-1 rounded-lg text-[10px] font-extrabold bg-white border border-amber-300 text-amber-950 cursor-pointer">EUR BCV</button>
                </div>
              </div>
              <div id="txtResumenCreditoPos" class="text-[11px] font-mono-ve font-bold text-amber-900"></div>
            </div>

            <div class="p-3.5 rounded-2xl bg-slate-950 text-white space-y-2">
              <div id="filaSubProdPos" class="hidden flex justify-between items-center text-xs text-slate-300">
                <span>Productos</span>
                <span id="posSubProd" class="font-mono-ve font-bold">0,00</span>
              </div>
              <div id="filaEnvioTotPos" class="hidden flex justify-between items-center text-xs text-amber-300">
                <span id="posLblEnvioTot">Flete</span>
                <span id="posValEnvioTot" class="font-mono-ve font-bold">0,00</span>
              </div>
              <div class="flex justify-between items-baseline gap-2">
                <span id="posLblTotalPrincipal" class="text-[11px] font-extrabold uppercase tracking-wider text-slate-300">TOTAL A PAGAR</span>
                <span id="posTotalPrincipal" class="font-mono-ve text-xl font-extrabold text-emerald-400">0,00</span>
              </div>
              <div id="posEquivalentes" class="text-xs font-mono-ve text-slate-200 space-y-0.5 pt-1.5 border-t border-white/10"></div>
              <div id="posDescuentoFavor" class="hidden text-xs font-mono-ve text-emerald-300"></div>
              <div id="posSaldoRestante" class="text-xs font-mono-ve font-bold text-amber-300 pt-0.5"></div>
              <div id="posVueltoInfo" class="hidden p-2 rounded-xl bg-sky-500/15 border border-sky-400/30 text-xs font-mono-ve font-extrabold text-sky-200"></div>
            </div>

            <!-- SELECTOR ÚNICO MULTISELECCIÓN -->
            <div class="space-y-2">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Métodos de pago (toca uno o varios)</span>
                <button type="button" id="btnIgualarTotalPos" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-[11px] font-extrabold text-slate-800 cursor-pointer shrink-0">
                  Monto exacto
                </button>
              </div>
              <div id="selectorMetodosPago" class="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-2 gap-1.5"></div>
            </div>

            <!-- CASILLAS COMPACTAS DE LOS MÉTODOS ACTIVOS -->
            <div id="listaPagos" class="space-y-2"></div>

            <div id="bloqueVueltoPos" class="hidden p-3 rounded-xl bg-sky-50 border border-sky-200 space-y-2 text-xs">
              <div class="flex items-center justify-between gap-2">
                <span id="txtTituloExcedentePos" class="font-extrabold text-sky-950">Excedente detectado:</span>
                <span id="valExcedentePos" class="font-mono-ve font-extrabold text-sky-900"></span>
              </div>
              <div class="grid grid-cols-2 gap-1.5">
                <button type="button" data-vtipo="vuelto" class="btn-vtipo py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-sky-700 text-white cursor-pointer">
                  💵 Entregar vuelto
                </button>
                <button type="button" data-vtipo="Saldo a favor" class="btn-vtipo py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer">
                  💾 Dejar saldo a favor
                </button>
              </div>
              <div id="wrapMetodoEntregaVuelto" class="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 pt-1">
                <span class="text-[11px] font-bold text-sky-900">¿Con qué das el vuelto?</span>
                <div class="flex flex-wrap gap-1">
                  ${["Efectivo USD", "Efectivo Bs.", "Binance USDT"].map((mv) => `
                    <button type="button" data-mvuelto="${mv}" class="btn-mvuelto px-2 py-1 rounded-lg text-[10px] font-extrabold cursor-pointer ${mv === "Efectivo USD" ? "bg-slate-900 text-white" : "bg-white border border-sky-200 text-sky-900"}">${mv}</button>
                  `).join("")}
                </div>
              </div>
            </div>

            <div id="avisoPinVentaPos" class="hidden p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-[11px] font-extrabold text-amber-950 flex items-center gap-2">
              <span>🔐</span>
              <span id="txtAvisoPinVentaPos">Esta venta requerirá PIN de dueño al emitir.</span>
            </div>

            <button type="button" id="btnEmitirNota" class="w-full py-3.5 px-4 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-sm cursor-pointer shadow-sm transition">
              ✓ Facturar / Emitir Nota
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  let catalogo = [];
  let clientes = [];
  let carrito = [];
  let pagos = [{ metodo: "Pago Móvil Bs.", monto: 0, referencia: "", captureObj: null }];
  let correlativoActual = 1;
  let envioActivo = false;
  let tipoEnvio = "delivery";
  let modalidadEnvio = "cod";
  let modoVenta = "contado"; // "contado" | "abono" | "credito"
  let diasCredito = 15;
  let monedaCredito = "USDT";
  let accionExcedente = "vuelto"; // "vuelto" | "Saldo a favor"
  let metodoVuelto = "Efectivo USD";

  const busqEl = root.querySelector("#busqProducto");
  const resEl = root.querySelector("#resultadosBusqueda");
  const cartEl = root.querySelector("#listaCarrito");
  const selectorMetodosEl = root.querySelector("#selectorMetodosPago");
  const pagosEl = root.querySelector("#listaPagos");
  const cliDocEl = root.querySelector("#cliDoc");
  const cliNomEl = root.querySelector("#cliNombre");
  const chkSaldoFavorEl = root.querySelector("#chkUsarSaldoFavor");

  const chkEnvioEl = root.querySelector("#chkActivarEnvio");
  const panelEnvioEl = root.querySelector("#panelCamposEnvio");
  const btnEnvDelEl = root.querySelector("#btnEnvioDelivery");
  const btnEnvNacEl = root.querySelector("#btnEnvioNacional");
  const camposEnvNacEl = root.querySelector("#camposEnvioNacional");
  const selAgenciaEl = root.querySelector("#selAgenciaEnvio");
  const inpGuiaEl = root.querySelector("#inpGuiaEnvio");
  const inpDestinoEl = root.querySelector("#inpDestinoEnvio");
  const wrapMontoEnvioEl = root.querySelector("#wrapMontoEnvio");
  const inpMontoEnvioEl = root.querySelector("#inpMontoEnvioUsd");
  const inpDestEnvioEl = root.querySelector("#inpDestinatarioEnvio");
  const inpCedEnvioEl = root.querySelector("#inpCedulaEnvio");
  const inpTelEnvioEl = root.querySelector("#inpTelefonoEnvio");

  inpMontoEnvioEl.addEventListener("focus", () => fijarCursorAlFinal(inpMontoEnvioEl));
  inpMontoEnvioEl.addEventListener("click", () => fijarCursorAlFinal(inpMontoEnvioEl));
  inpMontoEnvioEl.addEventListener("input", () => {
    formatearTextoEnInputConComa(inpMontoEnvioEl);
    actualizarTotales();
  });

  function simCanalActual() {
    return tarifaVentaModo === "EUR" ? "€" : "$";
  }

  function esCanalEnBs() {
    return tarifaVentaModo === "BS";
  }

  function convertirCanalAUsdBase(montoCanal, tasas) {
    const val = Math.max(0, Number(montoCanal || 0));
    if (val <= 0) return 0;
    if (esModoCalzado) return redondear2(val);
    if (tarifaVentaModo === "BS") {
      return tasas.bcvActiva > 0 ? redondear2(val / tasas.bcvActiva) : 0;
    }
    if (tarifaVentaModo === "EUR") {
      return tasas.bcvActiva > 0 && tasas.eurActiva > 0
        ? redondear2((val * tasas.eurActiva) / tasas.bcvActiva)
        : redondear2(val);
    }
    if (tarifaVentaModo === "USDT") {
      return tasas.bcvActiva > 0 && tasas.usdtActiva > 0
        ? redondear2((val * tasas.usdtActiva) / tasas.bcvActiva)
        : redondear2(val);
    }
    return redondear2(val);
  }

  function convertirCanalABs(montoCanal, tasas) {
    const val = Math.max(0, Number(montoCanal || 0));
    if (val <= 0) return 0;
    if (esCanalEnBs()) return redondear2(val);
    const tRef = tarifaVentaModo === "BCV"
      ? Number(tasas.bcvActiva || 0)
      : (tarifaVentaModo === "EUR" ? Number(tasas.eurActiva || 0) : Number(tasas.usdtActiva || 0));
    return tRef > 0 ? redondear2(val * tRef) : 0;
  }

  function actualizarEtiquetasCanalEnvio() {
    const sim = simCanalActual();
    const esBs = esCanalEnBs();
    root.querySelector("#lblMontoEnvioInput").textContent = esBs
      ? "Monto del Flete (Bs.)"
      : `Monto del Flete (${sim})`;
    actualizarTotales();
  }

  function obtenerMontoEnvioEnMonedaCanal() {
    if (!envioActivo || modalidadEnvio !== "prepagado") return 0;
    return Math.max(0, parsearNumeroConComa(inpMontoEnvioEl.value));
  }

  function obtenerMontoEnvioEnUsdBase(tasas) {
    return convertirCanalAUsdBase(obtenerMontoEnvioEnMonedaCanal(), tasas);
  }

  function construirObjetoEnvio(tasas) {
    if (!envioActivo) return null;
    const montoCanal = modalidadEnvio === "prepagado" ? obtenerMontoEnvioEnMonedaCanal() : 0;
    const montoUsd = modalidadEnvio === "prepagado" ? obtenerMontoEnvioEnUsdBase(tasas) : 0;
    return {
      tipo: tipoEnvio,
      agencia: tipoEnvio === "nacional" ? (selAgenciaEl.value.trim().toUpperCase() || "MRW") : "Delivery Local",
      guia: tipoEnvio === "nacional" ? inpGuiaEl.value.trim().toUpperCase() : "",
      destino: inpDestinoEl.value.trim(),
      modalidadPagoEnvio: modalidadEnvio,
      montoEnvioUsd: montoUsd,
      montoEnvioCanal: montoCanal,
      destinatario: inpDestEnvioEl.value.trim() || cliNomEl.value.trim() || "Consumidor Final",
      cedulaDestinatario: normalizarDocumentoCliente(inpCedEnvioEl.value || cliDocEl.value),
      telefono: inpTelEnvioEl.value.trim(),
      estadoEnvio: tipoEnvio === "nacional" && inpGuiaEl.value.trim() ? "enviado" : "por_despachar"
    };
  }

  function sincronizarUIEnvio() {
    panelEnvioEl.classList.toggle("hidden", !envioActivo);
    if (!envioActivo) {
      root.querySelector("#lblEnvioResumen").textContent = "";
      return;
    }
    const esNac = tipoEnvio === "nacional";
    btnEnvDelEl.className = !esNac
      ? "py-2 px-2.5 rounded-xl border-2 font-extrabold cursor-pointer bg-slate-950 text-white border-slate-950"
      : "py-2 px-2.5 rounded-xl border-2 font-extrabold cursor-pointer bg-white text-slate-800 border-slate-200";
    btnEnvNacEl.className = esNac
      ? "py-2 px-2.5 rounded-xl border-2 font-extrabold cursor-pointer bg-slate-950 text-white border-slate-950"
      : "py-2 px-2.5 rounded-xl border-2 font-extrabold cursor-pointer bg-white text-slate-800 border-slate-200";

    camposEnvNacEl.classList.toggle("hidden", !esNac);
    root.querySelector("#lblDestinoEnvio").textContent = esNac
      ? "Ciudad / Oficina / Dirección de Destino"
      : "Dirección de Delivery";
    inpDestinoEl.placeholder = esNac
      ? "Ej: Valencia - Oficina Zoom El Viñedo..."
      : "Urbanización, calle, edificio...";

    root.querySelectorAll(".btn-pick-emod").forEach((b) => {
      const act = b.dataset.emod === modalidadEnvio;
      b.className = act
        ? "btn-pick-emod py-1 rounded-lg text-[10px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-pick-emod py-1 rounded-lg text-[10px] font-extrabold text-slate-700 cursor-pointer";
    });

    const esPrep = modalidadEnvio === "prepagado";
    wrapMontoEnvioEl.classList.toggle("hidden", !esPrep);

    const monto = obtenerMontoEnvioEnMonedaCanal();
    const sim = simCanalActual();
    const esBs = esCanalEnBs();
    if (modalidadEnvio === "cod") {
      root.querySelector("#lblEnvioResumen").textContent = "Cobro a destino";
    } else if (modalidadEnvio === "cortesia") {
      root.querySelector("#lblEnvioResumen").textContent = "Cortesía";
    } else {
      root.querySelector("#lblEnvioResumen").textContent = monto > 0
        ? (esBs ? fmtBs(monto) : `${sim}${formatearMilesComa(monto)}`)
        : "Prepagado";
    }
  }

  function sincronizarBotonesModoYVuelto() {
    root.querySelectorAll(".btn-mv").forEach((b) => {
      const act = b.dataset.mv === modoVenta;
      b.className = act
        ? "btn-mv px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-mv px-2.5 py-1 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer";
    });

    root.querySelectorAll(".btn-vtipo").forEach((b) => {
      const act = b.dataset.vtipo === accionExcedente;
      b.className = act
        ? "btn-vtipo py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-sky-700 text-white cursor-pointer"
        : "btn-vtipo py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer";
    });

    root.querySelectorAll(".btn-mvuelto").forEach((b) => {
      const act = b.dataset.mvuelto === metodoVuelto;
      b.className = act
        ? "btn-mvuelto px-2 py-1 rounded-lg text-[10px] font-extrabold bg-slate-900 text-white cursor-pointer"
        : "btn-mvuelto px-2 py-1 rounded-lg text-[10px] font-extrabold bg-white border border-sky-200 text-sky-900 cursor-pointer";
    });
  }

  chkEnvioEl.addEventListener("change", () => {
    envioActivo = chkEnvioEl.checked;
    if (envioActivo && !inpDestEnvioEl.value.trim() && cliNomEl.value.trim()) {
      inpDestEnvioEl.value = cliNomEl.value.trim();
    }
    if (envioActivo && !inpCedEnvioEl.value.trim() && cliDocEl.value.trim()) {
      inpCedEnvioEl.value = cliDocEl.value.trim().toUpperCase();
    }
    sincronizarUIEnvio();
    actualizarTotales();
  });

  btnEnvDelEl.addEventListener("click", () => {
    tipoEnvio = "delivery";
    sincronizarUIEnvio();
    actualizarTotales();
  });

  btnEnvNacEl.addEventListener("click", () => {
    tipoEnvio = "nacional";
    sincronizarUIEnvio();
    actualizarTotales();
  });

  panelEnvioEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-pick-emod");
    if (!btn) return;
    modalidadEnvio = btn.dataset.emod || "cod";
    sincronizarUIEnvio();
    actualizarTotales();
  });

  function actualizarBotonesTarifa() {
    root.querySelectorAll(".btn-tarifa").forEach((b) => {
      const act = b.dataset.tarifa === tarifaVentaModo;
      b.className = act
        ? "btn-tarifa px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer bg-slate-950 text-white"
        : "btn-tarifa px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer bg-slate-100 text-slate-700 hover:bg-slate-200";
    });
  }

  function precioListaProducto(p) {
    const costo = Number(p.costoUsd || 0);
    if (esModoCalzado) {
      const baseUsdt = Number(p.precioVentaUsdt || p.precioVentaFijoUsd || costo || 0);
      if (baseUsdt <= 0) return 0;
      if (tarifaVentaModo === "BCV") {
        return Number(p.precioVentaBcvUsd || (baseUsdt + 10).toFixed(2));
      }
      if (tarifaVentaModo === "EUR") {
        return Number(p.precioVentaEurBcv || (baseUsdt + 5).toFixed(2));
      }
      return Number(baseUsdt.toFixed(2));
    }

    const precioFijo = Number(p.precioVentaFijoUsd || 0);
    const tasas = getTasas(state);
    if (tarifaVentaModo === "MAYOR") return Number((costo * fMayor).toFixed(2));
    const baseDetal = precioFijo > 0 ? precioFijo : Number((costo * fDetal).toFixed(2));
    if (tarifaVentaModo === "BS") {
      return tasas.bcvActiva > 0 ? Number((baseDetal * tasas.bcvActiva).toFixed(2)) : 0;
    }
    if (tarifaVentaModo === "EUR") {
      return tasas.bcvActiva > 0 && tasas.eurActiva > 0
        ? Number(((baseDetal * tasas.bcvActiva) / tasas.eurActiva).toFixed(2))
        : 0;
    }
    if (tarifaVentaModo === "USDT") {
      return tasas.bcvActiva > 0 && tasas.usdtActiva > 0
        ? Number(((baseDetal * tasas.bcvActiva) / tasas.usdtActiva).toFixed(2))
        : 0;
    }
    return baseDetal;
  }

  function precioEfectivoItem(item) {
    if (item && item.precioManual !== null && item.precioManual !== undefined) {
      return redondear2(Math.max(0, Number(item.precioManual || 0)));
    }
    return precioListaProducto(item.prod);
  }

  function esPrecioModificadoItem(item) {
    if (!item || item.precioManual === null || item.precioManual === undefined) return false;
    const lista = precioListaProducto(item.prod);
    return Math.abs(Number(item.precioManual) - Number(lista)) > 0.005;
  }

  function precioEfectivoEnUsdBase(item, tasas) {
    return convertirCanalAUsdBase(precioEfectivoItem(item), tasas);
  }

  function costoUnitarioEnUsdBase(p) {
    return redondear2(Number(p.costoUsd || 0));
  }

  function stockDisponibleItem(p) {
    if (!usaDobleInventario) {
      return Math.max(0, Number(p.stockAlmacen || 0));
    }
    const stAlm = Math.max(0, Number(p.stockAlmacen || 0));
    if (stAlm > 0) return stAlm;
    if (p.plantaSinStock) return 9999;
    return Math.max(0, Number(p.stockPlanta || 0));
  }

  function etiquetaStockItem(p) {
    if (!usaDobleInventario) {
      const st = Math.max(0, Number(p.stockAlmacen || 0));
      return `${lblAlm}: ${st}`;
    }
    const stAlm = Math.max(0, Number(p.stockAlmacen || 0));
    const stPla = Math.max(0, Number(p.stockPlanta || 0));
    if (stAlm > 0) return `${lblAlm}: ${stAlm}`;
    if (p.plantaSinStock) return `${lblPla}: Disp.`;
    if (stPla > 0) return `${lblPla}: ${stPla}`;
    return "Agotado";
  }

  function buscarClientePorDocONombre() {
    const docVal = normalizarDocumentoCliente(cliDocEl.value);
    const nomVal = cliNomEl.value.trim().toLowerCase();
    if (nomVal) {
      const porNom = clientes.find((c) => String(c.nombre || "").trim().toLowerCase() === nomVal);
      if (porNom) return porNom;
    }
    if (docVal && docVal !== "V-00000000") {
      return clientes.find((c) => normalizarDocumentoCliente(c.documento || c.id) === docVal) || null;
    }
    return null;
  }

  function actualizarBannerSaldoFavor() {
    const cli = buscarClientePorDocONombre();
    const saldoFav = leerSaldoFavorCliente(cli);
    const banner = root.querySelector("#bannerSaldoFavorCli");
    if (cli && saldoFav > 0.01) {
      banner.classList.remove("hidden");
      const sim = simCanalActual();
      root.querySelector("#txtSaldoFavorCli").textContent = `${sim}${formatearMilesComa(saldoFav)} disponibles`;
    } else {
      banner.classList.add("hidden");
      chkSaldoFavorEl.checked = false;
    }
  }

  function poblarDatalistsClientes() {
    root.querySelector("#dlClientesNombre").innerHTML = clientes
      .map((c) => `<option value="${escaparHtml(c.nombre || "")}">${escaparHtml(c.documento || c.id)}</option>`)
      .join("");
    root.querySelector("#dlClientesDoc").innerHTML = clientes
      .map((c) => `<option value="${escaparHtml(c.documento || c.id)}">${escaparHtml(c.nombre || "")}</option>`)
      .join("");
  }

  function renderResultados() {
    const q = normalizarBusqueda(busqEl.value);
    const btnLimpiar = root.querySelector("#btnLimpiarBusqPos");
    btnLimpiar?.classList.toggle("hidden", !q);

    if (!q) {
      resEl.innerHTML = "";
      return;
    }

    const terminos = q.split(/\s+/).filter(Boolean);

    const matches = catalogo.filter((p) => {
      if (stockDisponibleItem(p) <= 0) return false;
      const txt = normalizarBusqueda(
        `${p.codigo || ""} ${p.descripcion || ""} ${p.marca || ""} ${p.categoria || ""} ${p.talla || ""} ${p.colorProducto || ""} ${p.proveedor || ""} ${p.ubicacion || ""}`
      );
      return terminos.every((term) => txt.includes(term));
    }).slice(0, 20);

    if (!matches.length) {
      resEl.innerHTML = `<div class="text-xs text-slate-400 py-3 text-center">Sin coincidencias con stock disponible.</div>`;
      return;
    }

    const sim = simCanalActual();
    const esBs = esCanalEnBs();

    resEl.innerHTML = matches.map((p) => {
      const pUnit = precioListaProducto(p);
      const varTxt = construirTextoVarianteItem(p);
      const stockTxt = etiquetaStockItem(p);
      const pFmt = pUnit > 0 ? (esBs ? fmtBs(pUnit) : `${sim}${formatearMilesComa(pUnit)}`) : "Sin tasa";
      return `
        <button type="button" data-id="${encodeURIComponent(p.id)}" class="btn-add-prod w-full text-left p-2.5 rounded-xl bg-slate-50 hover:bg-slate-100 border border-slate-200 flex items-center justify-between gap-2 cursor-pointer transition">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(p.codigo || p.id)}</span>
              ${varTxt ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-100 text-violet-900">${escaparHtml(varTxt)}</span>` : ""}
              <span class="text-[10px] font-bold text-slate-500">${escaparHtml(stockTxt)}</span>
            </div>
            <div class="text-xs font-semibold text-slate-700 truncate">${escaparHtml(p.descripcion || "")}</div>
          </div>
          <span class="font-mono-ve text-xs font-extrabold text-emerald-700 shrink-0">${pFmt}</span>
        </button>
      `;
    }).join("");
  }

  function construirHtmlBadgePrecioMod(item) {
    if (!esPrecioModificadoItem(item)) return "";
    const sim = simCanalActual();
    const esBs = esCanalEnBs();
    const pLista = precioListaProducto(item.prod);
    const pEfec = precioEfectivoItem(item);
    const diff = redondear2(pEfec - pLista);
    const fmt = (v) => (esBs ? fmtBs(v) : `${sim}${formatearMilesComa(v)}`);
    return `
      <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-950 border border-amber-300">
        🔐 Lista ${fmt(pLista)} → ${fmt(pEfec)} (${diff > 0 ? "+" : ""}${formatearMilesComa(diff)})
      </span>
    `;
  }

  function renderCarrito() {
    if (!carrito.length) {
      cartEl.innerHTML = `<div class="text-xs text-slate-400 text-center py-8">Busca y agrega productos arriba para armar la venta.</div>`;
      actualizarTotales();
      return;
    }

    const sim = simCanalActual();
    const esBs = esCanalEnBs();
    const fmtP = (val) => (val > 0 ? (esBs ? fmtBs(val) : `${sim}${formatearMilesComa(val)}`) : "--");

    cartEl.innerHTML = carrito.map((item, idx) => {
      const pEfec = precioEfectivoItem(item);
      const sub = redondear2(pEfec * item.cantidad);
      const varTxt = construirTextoVarianteItem(item.prod);
      const mod = esPrecioModificadoItem(item);

      return `
        <div class="p-3 rounded-xl border space-y-2 ${mod ? "bg-amber-50/50 border-amber-300" : "bg-slate-50 border-slate-200"}" data-cidx="${idx}">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(item.prod.codigo || item.prod.id)}</span>
                ${varTxt ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-100 text-violet-900">${escaparHtml(varTxt)}</span>` : ""}
                <span data-mod-idx="${idx}">${construirHtmlBadgePrecioMod(item)}</span>
              </div>
              <div class="text-xs font-semibold text-slate-700 truncate mt-0.5">${escaparHtml(item.prod.descripcion || "")}</div>
            </div>
            <button type="button" data-idx="${idx}" class="btn-del text-rose-600 font-bold text-xs px-1 cursor-pointer shrink-0">✕</button>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-200/70">
            <div class="flex items-center gap-1.5">
              <span class="text-[10px] font-extrabold uppercase text-slate-500">Precio/u:</span>
              <div class="relative">
                <span class="absolute left-2 top-1/2 -translate-y-1/2 text-[10px] font-mono-ve font-bold text-slate-400">${esBs ? "Bs" : sim}</span>
                <input
                  type="text"
                  inputmode="decimal"
                  data-idx="${idx}"
                  value="${formatearMilesComa(pEfec)}"
                  class="inp-cart-precio w-24 rounded-lg pl-6 pr-1.5 py-1 text-xs font-mono-ve font-extrabold text-right border outline-none ${
                    mod ? "bg-amber-50 border-amber-400 text-amber-950" : "bg-white border-slate-300 text-slate-900 focus:border-slate-950"
                  }"
                />
              </div>
              <button
                type="button"
                data-idx="${idx}"
                data-reset-idx="${idx}"
                title="Restaurar precio de lista"
                class="btn-reset-precio ${mod ? "" : "hidden"} px-1.5 py-1 rounded-lg bg-white border border-amber-300 text-amber-900 text-[10px] font-extrabold cursor-pointer"
              >↺</button>
            </div>

            <div class="flex items-center gap-1.5">
              <button type="button" data-idx="${idx}" class="btn-dec w-7 h-7 rounded-lg bg-white border border-slate-300 font-bold text-xs cursor-pointer">−</button>
              <span class="font-mono-ve text-xs font-extrabold w-6 text-center">${item.cantidad}</span>
              <button type="button" data-idx="${idx}" class="btn-inc w-7 h-7 rounded-lg bg-slate-950 text-white font-bold text-xs cursor-pointer">+</button>
              <span data-sub-idx="${idx}" class="font-mono-ve text-xs font-extrabold w-20 text-right text-slate-950">${fmtP(sub)}</span>
            </div>
          </div>
        </div>
      `;
    }).join("");

    actualizarTotales();
  }

  function calcularTotalesActuales() {
    const tasas = getTasas(state);
    const subtotalProdCanal = redondear2(
      carrito.reduce((acc, it) => acc + precioEfectivoItem(it) * it.cantidad, 0)
    );
    const montoEnvioCanal = obtenerMontoEnvioEnMonedaCanal();
    const totalCanal = redondear2(subtotalProdCanal + montoEnvioCanal);

    const subtotalProdUsd = redondear2(
      carrito.reduce((acc, it) => acc + precioEfectivoEnUsdBase(it, tasas) * it.cantidad, 0)
    );
    const montoEnvioUsd = obtenerMontoEnvioEnUsdBase(tasas);
    const totalUsd = redondear2(subtotalProdUsd + montoEnvioUsd);
    const totalBsEquiv = convertirCanalABs(totalCanal, tasas);

    const cli = buscarClientePorDocONombre();
    const saldoFavorDisp = leerSaldoFavorCliente(cli);
    const descFavor = (cli && saldoFavorDisp > 0.01 && chkSaldoFavorEl.checked)
      ? Math.min(totalCanal, saldoFavorDisp)
      : 0;
    const totalNetoCobrarCanal = Math.max(0, redondear2(totalCanal - descFavor));

    const esAbono = esModoCalzado && modoVenta === "abono";
    const esCredito = modoVenta === "credito";

    const pagadoCanal = redondear2(
      pagos.reduce((acc, p) => acc + parsearNumeroConComa(p.monto), 0)
    );

    const vueltoCanal = (!esCredito && !esAbono && totalNetoCobrarCanal > 0)
      ? Math.max(0, redondear2(pagadoCanal - totalNetoCobrarCanal))
      : 0;

    const saldoPendienteCanal = (esCredito || esAbono)
      ? Math.max(0, redondear2(totalNetoCobrarCanal - pagadoCanal))
      : 0;

    const sobrepagoCanal = (esCredito || esAbono)
      ? Math.max(0, redondear2(pagadoCanal - totalNetoCobrarCanal))
      : 0;

    return {
      tasas,
      subtotalProdCanal,
      montoEnvioCanal,
      totalCanal,
      subtotalProdUsd,
      montoEnvioUsd,
      totalUsd,
      totalBsEquiv,
      descFavor,
      totalNetoCobrarCanal,
      pagadoCanal,
      vueltoCanal,
      saldoPendienteCanal,
      sobrepagoCanal
    };
  }

  function actualizarAvisoPinPos(t) {
    const avisoBox = root.querySelector("#avisoPinVentaPos");
    const avisoTxt = root.querySelector("#txtAvisoPinVentaPos");
    if (!avisoBox || !avisoTxt) return;

    if (!estaPinActivo(state) || !carrito.length) {
      avisoBox.classList.add("hidden");
      return;
    }

    const mods = carrito.filter((it) => esPrecioModificadoItem(it));
    const esCredito = modoVenta === "credito";
    const esAbonoPend = esModoCalzado && modoVenta === "abono" && t.saldoPendienteCanal > 0.01;
    const motivos = [];
    if (mods.length > 0) motivos.push(`precio modificado en ${mods.length} ítem(s)`);
    if (esCredito || esAbonoPend) motivos.push("venta a crédito / saldo pendiente");

    if (motivos.length) {
      avisoTxt.textContent = `Al emitir pedirá PIN de dueño (${motivos.join(" y ")}).`;
      avisoBox.classList.remove("hidden");
    } else {
      avisoBox.classList.add("hidden");
    }
  }

  function actualizarTotales() {
    const t = calcularTotalesActuales();
    const { tasas } = t;
    const sim = simCanalActual();
    const esBs = esCanalEnBs();
    const fmtC = (val) => (esBs ? fmtBs(val) : `${sim}${formatearMilesComa(val)}`);

    const esCredito = modoVenta === "credito";
    const esAbono = esModoCalzado && modoVenta === "abono";
    root.querySelector("#bloqueCreditoPos").classList.toggle("hidden", !esCredito);
    root.querySelector("#bloqueVueltoPos").classList.toggle("hidden", esCredito || esAbono || t.vueltoCanal <= 0.01);

    const hayEnvio = envioActivo && modalidadEnvio === "prepagado" && t.montoEnvioCanal > 0;
    root.querySelector("#filaSubProdPos").classList.toggle("hidden", !hayEnvio);
    root.querySelector("#filaEnvioTotPos").classList.toggle("hidden", !hayEnvio);
    if (hayEnvio) {
      const envioObj = construirObjetoEnvio(tasas);
      root.querySelector("#posSubProd").textContent = fmtC(t.subtotalProdCanal);
      root.querySelector("#posLblEnvioTot").textContent = envioObj?.tipo === "nacional"
        ? `Flete ${envioObj.agencia} (Prepagado)`
        : "Delivery (Prepagado)";
      root.querySelector("#posValEnvioTot").textContent = `+${fmtC(t.montoEnvioCanal)}`;
    }

    const lblTot = root.querySelector("#posLblTotalPrincipal");
    if (esModoCalzado) {
      lblTot.textContent = tarifaVentaModo === "BCV"
        ? "TOTAL A PAGAR (BCV +10)"
        : (tarifaVentaModo === "EUR" ? "TOTAL A PAGAR (EUR +5)" : "TOTAL A PAGAR (USDT)");
    } else {
      lblTot.textContent = `TOTAL A PAGAR (${tarifaVentaModo})`;
    }
    root.querySelector("#posTotalPrincipal").textContent = fmtC(t.totalCanal);

    const tasaRefBsActiva = tarifaVentaModo === "BCV"
      ? tasas.bcvActiva
      : (tarifaVentaModo === "EUR" ? tasas.eurActiva : tasas.usdtActiva);

    const lineasEq = [];
    if (!esBs && monedasVisibles.includes("BS")) {
      lineasEq.push(`Total en Bs.: ${tasaRefBsActiva > 0 ? fmtBs(t.totalBsEquiv) : "Sin tasa"}`);
    }
    if (!esModoCalzado) {
      if (monedasVisibles.includes("EUR") && tasas.eurActiva > 0) {
        const eurVal = tarifaVentaModo === "EUR" ? t.totalCanal : (t.totalBsEquiv / tasas.eurActiva);
        lineasEq.push(`Ref. EUR: € ${formatearMilesComa(eurVal)}`);
      }
      if (monedasVisibles.includes("USDT") && tasas.usdtActiva > 0) {
        const usdtVal = tarifaVentaModo === "USDT" ? t.totalCanal : (t.totalBsEquiv / tasas.usdtActiva);
        lineasEq.push(`Ref. USDT: ${formatearMilesComa(usdtVal)} USDT`);
      }
    } else {
      if (tarifaVentaModo === "USDT" && tasas.usdtActiva > 0) {
        lineasEq.push(`Tasa USDT: ${tasas.usdtActiva.toFixed(2)} Bs`);
      } else if (tarifaVentaModo === "BCV" && tasas.usdtActiva > 0) {
        lineasEq.push(`Ref. USDT (${tasas.usdtActiva.toFixed(2)}): ${formatearMilesComa(t.totalBsEquiv / tasas.usdtActiva)} USDT`);
      } else if (tarifaVentaModo === "EUR" && tasas.eurActiva > 0) {
        lineasEq.push(`Tasa EUR: ${tasas.eurActiva.toFixed(2)} Bs`);
      }
    }
    root.querySelector("#posEquivalentes").innerHTML = lineasEq.map((x) => `<div>${x}</div>`).join("");

    if (envioActivo && modalidadEnvio === "prepagado" && t.montoEnvioCanal > 0) {
      const envBs = !esBs && t.totalCanal > 0 ? (t.montoEnvioCanal * (t.totalBsEquiv / t.totalCanal)) : t.montoEnvioCanal;
      root.querySelector("#txtEquivEnvioBs").textContent = esBs
        ? (tasas.usdtActiva > 0 ? `≈ ${formatearMilesComa(t.montoEnvioCanal / tasas.usdtActiva)} USDT` : "")
        : (envBs > 0 ? `≈ ${fmtBs(envBs)}` : "");
    } else {
      root.querySelector("#txtEquivEnvioBs").textContent = "";
    }

    const descEl = root.querySelector("#posDescuentoFavor");
    if (t.descFavor > 0.01) {
      descEl.classList.remove("hidden");
      descEl.textContent = `Saldo a favor aplicado: -${fmtC(t.descFavor)} (A cobrar: ${fmtC(t.totalNetoCobrarCanal)})`;
    } else {
      descEl.classList.add("hidden");
    }

    const restEl = root.querySelector("#posSaldoRestante");
    const vueltoEl = root.querySelector("#posVueltoInfo");

    if (esCredito) {
      const saldoEnMonCred = convertirSaldoAUsdt(t.saldoPendienteCanal, monedaCredito, tasas);
      const etqMon = monedaCredito === "EUR_BCV" ? "EUR BCV" : (monedaCredito === "USD_BCV" ? "USD BCV" : "USDT");
      restEl.textContent = `Saldo pendiente a crédito (${diasCredito}d): ${formatearMilesComa(saldoEnMonCred)} ${etqMon}`;
      root.querySelector("#txtResumenCreditoPos").textContent =
        `Abono inicial: ${fmtC(t.pagadoCanal)} • Pendiente: ${formatearMilesComa(saldoEnMonCred)} ${etqMon}`;
      vueltoEl.classList.add("hidden");
    } else if (esAbono) {
      restEl.textContent = t.saldoPendienteCanal > 0.01
        ? `Saldo pendiente por abonar: ${fmtC(t.saldoPendienteCanal)}`
        : "Nota cubierta al 100%";
      vueltoEl.classList.add("hidden");
    } else {
      const faltante = Math.max(0, redondear2(t.totalNetoCobrarCanal - t.pagadoCanal));
      restEl.textContent = faltante > 0.01 ? `Faltante por cobrar: ${fmtC(faltante)}` : "Cubierto al 100%";
      if (t.vueltoCanal > 0.01) {
        vueltoEl.classList.remove("hidden");
        const esSaldoFavExc = accionExcedente === "Saldo a favor";
        const vueltoBsPreview = esMetodoBs(metodoVuelto) ? convertirCanalABs(t.vueltoCanal, tasas) : 0;
        const detVuelto = esMetodoBs(metodoVuelto) && vueltoBsPreview > 0
          ? `${metodoVuelto} • ${fmtBs(vueltoBsPreview)}`
          : metodoVuelto;
        vueltoEl.textContent = esSaldoFavExc
          ? `Excedente a Saldo a Favor: +${fmtC(t.vueltoCanal)}`
          : `Vuelto a entregar: ${fmtC(t.vueltoCanal)} (${detVuelto})`;
        root.querySelector("#valExcedentePos").textContent = fmtC(t.vueltoCanal);
        root.querySelector("#wrapMetodoEntregaVuelto").classList.toggle("hidden", esSaldoFavExc);
      } else {
        vueltoEl.classList.add("hidden");
      }
    }

    actualizarAvisoPinPos(t);
  }

  function renderSelectorMetodos() {
    const conteo = new Map();
    for (const p of pagos) {
      conteo.set(p.metodo, (conteo.get(p.metodo) || 0) + 1);
    }

    selectorMetodosEl.innerHTML = METODOS_POS.map((m) => {
      const cant = conteo.get(m.id) || 0;
      const activo = cant > 0;
      return `
        <button type="button" data-met="${m.id}" class="btn-toggle-met px-2.5 py-2 rounded-xl border text-left text-[11px] font-extrabold flex items-center justify-between gap-1 cursor-pointer transition ${
          activo
            ? "bg-slate-950 text-white border-slate-950 shadow-xs"
            : "bg-white text-slate-700 border-slate-200 hover:border-slate-400"
        }">
          <span class="flex items-center gap-1.5 min-w-0">
            <span class="shrink-0">${m.icono}</span>
            <span class="truncate">${escaparHtml(m.label)}</span>
          </span>
          ${cant > 1 ? `<span class="text-[9px] font-mono-ve px-1.5 py-0.5 rounded-full bg-emerald-500 text-white shrink-0">×${cant}</span>` : ""}
        </button>
      `;
    }).join("");
  }

  selectorMetodosEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-toggle-met");
    if (!btn) return;
    const metId = btn.dataset.met;
    const yaExiste = pagos.some((p) => p.metodo === metId);

    if (yaExiste) {
      const restantes = pagos.filter((p) => p.metodo !== metId);
      if (restantes.length === 0) return;
      pagos = restantes;
    } else {
      const t = calcularTotalesActuales();
      const faltante = Math.max(0, redondear2(t.totalNetoCobrarCanal - t.pagadoCanal));
      pagos.push({
        metodo: metId,
        monto: faltante,
        referencia: "",
        captureObj: null
      });
    }
    renderPagos();
  });

  function renderPagos() {
    renderSelectorMetodos();

    const t = calcularTotalesActuales();
    const { tasas } = t;
    const sim = simCanalActual();
    const esBs = esCanalEnBs();
    const unitLbl = esBs ? "Bs." : sim;

    const tasaRefBs = tarifaVentaModo === "BCV"
      ? tasas.bcvActiva
      : (tarifaVentaModo === "EUR" ? tasas.eurActiva : tasas.usdtActiva);

    const totalPorMetodo = new Map();
    for (const p of pagos) {
      totalPorMetodo.set(p.metodo, (totalPorMetodo.get(p.metodo) || 0) + 1);
    }
    const vistoPorMetodo = new Map();

    pagosEl.innerHTML = pagos.map((p, idx) => {
      const meta = obtenerMetaMetodo(p.metodo);
      const tieneCap = Boolean(p.captureObj?.dataUrl);
      const montoFmt = p.monto > 0 ? formatearMilesComa(p.monto) : "";
      const montoNum = parsearNumeroConComa(p.monto);

      const nRep = (vistoPorMetodo.get(p.metodo) || 0) + 1;
      vistoPorMetodo.set(p.metodo, nRep);
      const sufijoRep = (totalPorMetodo.get(p.metodo) || 0) > 1 ? ` #${nRep}` : "";

      let detalleMetodoHtml = "";
      if (meta.requiereBs) {
        const bsCalc = esBs ? montoNum : (tasaRefBs > 0 ? montoNum * tasaRefBs : 0);
        const usdtEquiv = tasas.usdtActiva > 0 && bsCalc > 0 ? (bsCalc / tasas.usdtActiva) : 0;
        detalleMetodoHtml = `
          <div data-det-idx="${idx}" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-ve">
            <div>
              <span class="text-slate-500">Monto en Bs.:</span>
              <strong class="det-bs-val text-slate-950 text-xs font-extrabold ml-1">${(esBs || tasaRefBs > 0) ? fmtBs(bsCalc) : "Sin tasa"}</strong>
            </div>
            <span class="det-usdt-val text-emerald-800 font-bold">${usdtEquiv > 0 ? `≈ ${formatearMilesComa(usdtEquiv)} USDT` : ""}</span>
          </div>
        `;
      } else if (esMetodoDirectoUsdt(p.metodo)) {
        const bsEquiv = tasas.usdtActiva > 0 ? montoNum * tasas.usdtActiva : 0;
        detalleMetodoHtml = `
          <div data-det-idx="${idx}" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-ve">
            <div>
              <span class="text-slate-500">Tasa USDT:</span>
              <strong class="text-slate-950 font-extrabold ml-1">${tasas.usdtActiva > 0 ? `${tasas.usdtActiva.toFixed(2)} Bs` : "Sin tasa"}</strong>
            </div>
            <span class="det-bs-val text-slate-700 font-bold">${tasas.usdtActiva > 0 ? `Equiv.: ${fmtBs(bsEquiv)}` : ""}</span>
          </div>
        `;
      } else if (esMetodoEur(p.metodo)) {
        const bsEquiv = tasas.eurActiva > 0 ? montoNum * tasas.eurActiva : 0;
        detalleMetodoHtml = `
          <div data-det-idx="${idx}" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-ve">
            <div>
              <span class="text-slate-500">Tasa EUR:</span>
              <strong class="text-slate-950 font-extrabold ml-1">${tasas.eurActiva > 0 ? `${tasas.eurActiva.toFixed(2)} Bs` : "Sin tasa"}</strong>
            </div>
            <span class="det-bs-val text-slate-700 font-bold">${tasas.eurActiva > 0 ? `Equiv.: ${fmtBs(bsEquiv)}` : ""}</span>
          </div>
        `;
      }

      const camposPrincipalesHtml = meta.requiereRef
        ? `
          <div class="grid grid-cols-12 gap-2">
            <div class="col-span-6">
              <label class="text-[10px] font-extrabold uppercase text-slate-400 block mb-1">Monto (${unitLbl})</label>
              <div class="relative">
                <span class="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs font-mono-ve font-extrabold text-slate-400">${unitLbl}</span>
                <input type="text" inputmode="decimal" data-idx="${idx}" value="${escaparHtml(montoFmt)}" placeholder="0,00" class="inp-pago-monto w-full h-9 bg-white border border-slate-300 focus:border-slate-950 rounded-xl pl-8 pr-2.5 text-sm font-mono-ve font-extrabold text-right text-slate-950 outline-none" />
              </div>
            </div>
            <div class="col-span-6">
              <label class="text-[10px] font-extrabold uppercase text-slate-400 block mb-1">Referencia</label>
              <input type="text" data-idx="${idx}" value="${escaparHtml(p.referencia || "")}" placeholder="N° ref." class="inp-pago-ref w-full h-9 bg-white border border-slate-300 focus:border-slate-950 rounded-xl px-2.5 text-xs font-mono-ve font-bold outline-none" />
            </div>
          </div>
        `
        : `
          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-400 block mb-1">Monto (${unitLbl})</label>
            <div class="relative">
              <span class="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-mono-ve font-extrabold text-slate-400">${unitLbl}</span>
              <input type="text" inputmode="decimal" data-idx="${idx}" value="${escaparHtml(montoFmt)}" placeholder="0,00" class="inp-pago-monto w-full h-9 bg-white border border-slate-300 focus:border-slate-950 rounded-xl pl-9 pr-3 text-sm font-mono-ve font-extrabold text-right text-slate-950 outline-none" />
            </div>
          </div>
        `;

      const captureHtml = esCapturesActivos && meta.permiteCapture
        ? `
          <div class="flex items-center justify-between gap-2">
            <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" data-idx="${idx}" class="inp-file-capture hidden" />
            <button type="button" data-idx="${idx}" class="btn-subir-capture px-3 py-1 rounded-xl text-[11px] font-extrabold cursor-pointer ${
              tieneCap
                ? "bg-emerald-100 text-emerald-900 border border-emerald-300"
                : "bg-white text-slate-800 border border-slate-300 hover:bg-slate-100"
            }">
              ${tieneCap ? `✓ Capture: ${escaparHtml((p.captureObj.nombreArchivo || "soporte").slice(0, 22))}` : "📎 Adjuntar capture"}
            </button>
            ${tieneCap ? `<button type="button" data-idx="${idx}" class="btn-quitar-capture text-[10px] font-bold text-rose-600 hover:underline cursor-pointer">Quitar</button>` : ""}
          </div>
        `
        : "";

      return `
        <div class="p-3 rounded-2xl bg-slate-50 border border-slate-200 space-y-2">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-extrabold text-slate-900 flex items-center gap-1.5 min-w-0">
              <span class="shrink-0">${meta.icono}</span>
              <span class="truncate">${escaparHtml(meta.label)}${sufijoRep}</span>
            </span>
            <div class="flex items-center gap-2.5 shrink-0">
              <button type="button" data-idx="${idx}" class="btn-dup-pago text-[11px] font-extrabold text-sky-700 hover:underline cursor-pointer">+ Otro igual</button>
              ${pagos.length > 1 ? `<button type="button" data-idx="${idx}" class="btn-rm-pago text-xs font-extrabold text-rose-600 hover:underline cursor-pointer">✕</button>` : ""}
            </div>
          </div>

          ${camposPrincipalesHtml}
          ${detalleMetodoHtml}
          ${captureHtml}
        </div>
      `;
    }).join("");

    pagosEl.querySelectorAll(".btn-dup-pago").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.idx);
        const orig = pagos[idx];
        if (!orig) return;
        const totAct = calcularTotalesActuales();
        const faltante = Math.max(0, redondear2(totAct.totalNetoCobrarCanal - totAct.pagadoCanal));
        pagos.splice(idx + 1, 0, {
          metodo: orig.metodo,
          monto: faltante,
          referencia: "",
          captureObj: null
        });
        renderPagos();
      });
    });

    pagosEl.querySelectorAll(".inp-pago-monto").forEach((inp) => {
      inp.addEventListener("focus", () => fijarCursorAlFinal(inp));
      inp.addEventListener("click", () => fijarCursorAlFinal(inp));
      inp.addEventListener("input", () => {
        const idx = Number(inp.dataset.idx);
        const valNum = formatearTextoEnInputConComa(inp);
        pagos[idx].monto = valNum;

        const detBox = pagosEl.querySelector(`[data-det-idx="${idx}"]`);
        if (detBox) {
          const tasasLive = getTasas(state);
          const metaP = obtenerMetaMetodo(pagos[idx].metodo);
          const tRef = tarifaVentaModo === "BCV"
            ? tasasLive.bcvActiva
            : (tarifaVentaModo === "EUR" ? tasasLive.eurActiva : tasasLive.usdtActiva);
          if (metaP.requiereBs) {
            const bsCalc = esCanalEnBs() ? valNum : (tRef > 0 ? valNum * tRef : 0);
            const uEq = tasasLive.usdtActiva > 0 && bsCalc > 0 ? (bsCalc / tasasLive.usdtActiva) : 0;
            const elBs = detBox.querySelector(".det-bs-val");
            const elU = detBox.querySelector(".det-usdt-val");
            if (elBs) elBs.textContent = (esCanalEnBs() || tRef > 0) ? fmtBs(bsCalc) : "Sin tasa";
            if (elU) elU.textContent = uEq > 0 ? `≈ ${formatearMilesComa(uEq)} USDT` : "";
          } else if (esMetodoDirectoUsdt(pagos[idx].metodo)) {
            const bsEq = tasasLive.usdtActiva > 0 ? valNum * tasasLive.usdtActiva : 0;
            const elBs = detBox.querySelector(".det-bs-val");
            if (elBs) elBs.textContent = tasasLive.usdtActiva > 0 ? `Equiv.: ${fmtBs(bsEq)}` : "";
          } else if (esMetodoEur(pagos[idx].metodo)) {
            const bsEq = tasasLive.eurActiva > 0 ? valNum * tasasLive.eurActiva : 0;
            const elBs = detBox.querySelector(".det-bs-val");
            if (elBs) elBs.textContent = tasasLive.eurActiva > 0 ? `Equiv.: ${fmtBs(bsEq)}` : "";
          }
        }

        actualizarTotales();
      });
    });

    pagosEl.querySelectorAll(".inp-pago-ref").forEach((inp) => {
      inp.addEventListener("input", () => {
        pagos[Number(inp.dataset.idx)].referencia = inp.value;
      });
    });

    pagosEl.querySelectorAll(".btn-rm-pago").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (pagos.length <= 1) return;
        pagos.splice(Number(btn.dataset.idx), 1);
        renderPagos();
      });
    });

    pagosEl.querySelectorAll(".btn-subir-capture").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.idx);
        const fileInp = pagosEl.querySelector(`.inp-file-capture[data-idx="${idx}"]`);
        fileInp?.click();
      });
    });

    pagosEl.querySelectorAll(".inp-file-capture").forEach((fileInp) => {
      fileInp.addEventListener("change", async (e) => {
        const file = e.target.files?.[0];
        fileInp.value = "";
        if (!file) return;
        const idx = Number(fileInp.dataset.idx);
        try {
          const procesado = await procesarArchivoComprobante(file);
          pagos[idx].captureObj = procesado;
          renderPagos();
        } catch (err) {
          alert(err.message);
        }
      });
    });

    pagosEl.querySelectorAll(".btn-quitar-capture").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.idx);
        pagos[idx].captureObj = null;
        renderPagos();
      });
    });

    actualizarTotales();
  }

  function agregarProductoAlCarrito(prodId) {
    const prod = catalogo.find((p) => p.id === prodId);
    if (!prod) return;
    const disp = stockDisponibleItem(prod);
    if (disp <= 0) return alert("Sin stock disponible.");

    const existente = carrito.find((c) => c.prod.id === prodId);
    if (existente) {
      if (existente.cantidad + 1 > disp) return alert(`Stock máximo disponible: ${disp}.`);
      existente.cantidad += 1;
    } else {
      carrito.push({ prod, cantidad: 1, precioManual: null });
    }
    renderCarrito();
  }

  root.querySelectorAll(".btn-tarifa").forEach((btn) => {
    btn.addEventListener("click", () => {
      tarifaVentaModo = btn.dataset.tarifa;
      for (const item of carrito) item.precioManual = null;
      actualizarBotonesTarifa();
      actualizarEtiquetasCanalEnvio();
      renderResultados();
      renderCarrito();
      renderPagos();
      actualizarBannerSaldoFavor();
    });
  });

  busqEl.addEventListener("input", renderResultados);
  root.querySelector("#btnLimpiarBusqPos")?.addEventListener("click", () => {
    busqEl.value = "";
    renderResultados();
  });

  resEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-add-prod");
    if (btn) agregarProductoAlCarrito(decodeURIComponent(btn.dataset.id || ""));
  });

  cartEl.addEventListener("focusin", (e) => {
    if (e.target.classList.contains("inp-cart-precio")) {
      fijarCursorAlFinal(e.target);
    }
  });

  cartEl.addEventListener("input", (e) => {
    if (!e.target.classList.contains("inp-cart-precio")) return;
    const idx = Number(e.target.dataset.idx);
    const item = carrito[idx];
    if (!item) return;

    const valNum = formatearTextoEnInputConComa(e.target);
    const pLista = precioListaProducto(item.prod);
    item.precioManual = Math.abs(valNum - pLista) <= 0.005 ? null : valNum;

    const mod = esPrecioModificadoItem(item);
    const sim = simCanalActual();
    const esBs = esCanalEnBs();
    e.target.className = `inp-cart-precio w-24 rounded-lg pl-6 pr-1.5 py-1 text-xs font-mono-ve font-extrabold text-right border outline-none ${
      mod ? "bg-amber-50 border-amber-400 text-amber-950" : "bg-white border-slate-300 text-slate-900 focus:border-slate-950"
    }`;

    const sub = redondear2(precioEfectivoItem(item) * item.cantidad);
    const subEl = cartEl.querySelector(`[data-sub-idx="${idx}"]`);
    if (subEl) subEl.textContent = esBs ? fmtBs(sub) : `${sim}${formatearMilesComa(sub)}`;

    const modEl = cartEl.querySelector(`[data-mod-idx="${idx}"]`);
    if (modEl) modEl.innerHTML = construirHtmlBadgePrecioMod(item);

    const resetBtn = cartEl.querySelector(`[data-reset-idx="${idx}"]`);
    if (resetBtn) resetBtn.classList.toggle("hidden", !mod);

    actualizarTotales();
  });

  cartEl.addEventListener("click", (e) => {
    if (e.target.classList.contains("inp-cart-precio")) {
      fijarCursorAlFinal(e.target);
      return;
    }
    const btn = e.target.closest("button[data-idx]");
    if (!btn) return;
    const idx = Number(btn.dataset.idx);
    const item = carrito[idx];
    if (!item) return;

    if (btn.classList.contains("btn-reset-precio")) {
      item.precioManual = null;
    } else if (btn.classList.contains("btn-inc")) {
      const disp = stockDisponibleItem(item.prod);
      if (item.cantidad + 1 > disp) return alert(`Stock máximo disponible: ${disp}.`);
      item.cantidad += 1;
    } else if (btn.classList.contains("btn-dec")) {
      item.cantidad -= 1;
      if (item.cantidad <= 0) carrito.splice(idx, 1);
    } else if (btn.classList.contains("btn-del")) {
      carrito.splice(idx, 1);
    }
    renderCarrito();
  });

  root.querySelector("#btnVaciarCarrito").addEventListener("click", () => {
    carrito = [];
    renderCarrito();
  });

  cliNomEl.addEventListener("input", () => {
    const nomVal = cliNomEl.value.trim().toLowerCase();
    const found = clientes.find((c) => String(c.nombre || "").trim().toLowerCase() === nomVal);
    if (found && (!cliDocEl.value.trim() || normalizarDocumentoCliente(cliDocEl.value) === "V-00000000")) {
      cliDocEl.value = found.documento || found.id || "";
    }
    actualizarBannerSaldoFavor();
    actualizarTotales();
  });

  cliDocEl.addEventListener("input", () => {
    const docVal = normalizarDocumentoCliente(cliDocEl.value);
    const found = clientes.find((c) => normalizarDocumentoCliente(c.documento || c.id) === docVal);
    if (found && !cliNomEl.value.trim()) cliNomEl.value = found.nombre || "";
    actualizarBannerSaldoFavor();
    actualizarTotales();
  });

  chkSaldoFavorEl.addEventListener("change", actualizarTotales);

  root.querySelector("#segModoVenta").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-mv");
    if (!btn) return;
    modoVenta = btn.dataset.mv || "contado";
    sincronizarBotonesModoYVuelto();
    actualizarTotales();
  });

  root.querySelector("#bloqueCreditoPos").addEventListener("click", (e) => {
    const btnD = e.target.closest(".btn-dias-cre");
    if (btnD) {
      diasCredito = Number(btnD.dataset.dias) || 15;
      root.querySelectorAll(".btn-dias-cre").forEach((b) => {
        const act = Number(b.dataset.dias) === diasCredito;
        b.className = act
          ? "btn-dias-cre px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-amber-700 text-white cursor-pointer"
          : "btn-dias-cre px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-white border border-amber-300 text-amber-950 cursor-pointer";
      });
      actualizarTotales();
      return;
    }

    const btnM = e.target.closest(".btn-mon-cre");
    if (btnM) {
      monedaCredito = btnM.dataset.moncre || "USDT";
      root.querySelectorAll(".btn-mon-cre").forEach((b) => {
        const act = b.dataset.moncre === monedaCredito;
        b.className = act
          ? "btn-mon-cre px-2 py-1 rounded-lg text-[10px] font-extrabold bg-amber-700 text-white cursor-pointer"
          : "btn-mon-cre px-2 py-1 rounded-lg text-[10px] font-extrabold bg-white border border-amber-300 text-amber-950 cursor-pointer";
      });
      actualizarTotales();
    }
  });

  root.querySelector("#bloqueVueltoPos").addEventListener("click", (e) => {
    const btnT = e.target.closest(".btn-vtipo");
    if (btnT) {
      accionExcedente = btnT.dataset.vtipo || "vuelto";
      sincronizarBotonesModoYVuelto();
      actualizarTotales();
      return;
    }

    const btnMv = e.target.closest(".btn-mvuelto");
    if (btnMv) {
      metodoVuelto = btnMv.dataset.mvuelto || "Efectivo USD";
      sincronizarBotonesModoYVuelto();
      actualizarTotales();
    }
  });

  root.querySelector("#btnIgualarTotalPos").addEventListener("click", () => {
    const t = calcularTotalesActuales();
    if (!pagos.length) {
      pagos = [{ metodo: "Pago Móvil Bs.", monto: t.totalNetoCobrarCanal, referencia: "", captureObj: null }];
    } else if (pagos.length === 1) {
      pagos[0].monto = t.totalNetoCobrarCanal;
    } else {
      const sumaPrevios = redondear2(
        pagos.slice(0, -1).reduce((acc, p) => acc + parsearNumeroConComa(p.monto), 0)
      );
      pagos[pagos.length - 1].monto = Math.max(0, redondear2(t.totalNetoCobrarCanal - sumaPrevios));
    }
    renderPagos();
  });

  async function sincronizarCorrelativo() {
    try {
      const snap = await getDoc(refs.empresaRef);
      const data = snap.exists() ? snap.data() : (state.empresa || {});
      correlativoActual = Math.max(1, Number(data?.correlativos?.notaEntrega || 1));
    } catch {
      correlativoActual = Math.max(1, Number(state.empresa?.correlativos?.notaEntrega || 1));
    }
    root.querySelector("#correlativoPreview").textContent = `Nota #${formatearCorrelativo(correlativoActual)}`;
  }

  function validarTasasDisponiblesParaOperacion(tasas, pagosConstruidos = [], envioObj = null, vueltoBsRequerido = false) {
    const requiereBs =
      vueltoBsRequerido ||
      (!esModoCalzado && tarifaVentaModo === "BS") ||
      pagosConstruidos.some((p) => esMetodoBs(p.metodo) && (Number(p.montoBs || 0) > 0 || Number(p.montoCanal || 0) > 0)) ||
      (esModoCalzado && envioObj && envioObj.modalidadPagoEnvio === "prepagado" && Number(envioObj.montoEnvioCanal || 0) > 0 && tarifaVentaModo === "BCV");

    const requiereEur =
      (!esModoCalzado && tarifaVentaModo === "EUR") ||
      (esModoCalzado && tarifaVentaModo === "EUR") ||
      pagosConstruidos.some((p) => esMetodoEur(p.metodo) && (Number(p.montoEur || 0) > 0 || Number(p.montoCanal || 0) > 0));

    const requiereUsdt =
      vueltoBsRequerido ||
      (!esModoCalzado && tarifaVentaModo === "USDT") ||
      pagosConstruidos.some((p) => (esMetodoBs(p.metodo) || esMetodoEur(p.metodo)) && (Number(p.montoBs || 0) > 0 || Number(p.montoCanal || 0) > 0));

    const tasaBsReferencia = tarifaVentaModo === "EUR"
      ? Number(tasas.eurActiva || 0)
      : (tarifaVentaModo === "USDT" ? Number(tasas.usdtActiva || 0) : Number(tasas.bcvActiva || 0));

    if (requiereBs && tasaBsReferencia <= 0) {
      return "La tasa en bolívares no está disponible (en 0). Pulsa ↻ Tasas antes de cobrar o dar vuelto en Bs.";
    }
    if (requiereEur && Number(tasas.eurActiva || 0) <= 0) {
      return "La tasa EUR no está disponible (en 0). Pulsa ↻ Tasas antes de operar en EUR.";
    }
    if (requiereUsdt && Number(tasas.usdtActiva || 0) <= 0) {
      return "La tasa USDT no está disponible (en 0). Pulsa ↻ Tasas para valorar los cobros en USDT.";
    }
    return "";
  }

  function abrirPdfDocumento(tipoDoc, payloadDoc, payloadFallback) {
    if (typeof pdfMod.abrirDocumentoPDF === "function") {
      pdfMod.abrirDocumentoPDF(tipoDoc, payloadDoc, state);
      return;
    }
    const esTicket = state.empresa?.impresion?.formato === "80mm";
    const fn = esTicket ? pdfMod.imprimirTicket80mm : pdfMod.imprimirDocumentoCarta;
    if (typeof fn === "function") {
      fn(payloadFallback);
    }
  }

  function formatearFechaVE(fechaInput = "", fallbackTs = 0) {
    const raw = String(fechaInput || "").trim();
    let fechaStr = raw;
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      const [y, m, d] = raw.split("-");
      fechaStr = `${d}/${m}/${y}`;
    } else if (!raw) {
      const iso = obtenerFechaLocalIso(fallbackTs || Date.now());
      const [y, m, d] = iso.split("-");
      fechaStr = `${d}/${m}/${y}`;
    }
    if (fallbackTs) {
      try {
        const hora = new Intl.DateTimeFormat("es-VE", {
          timeZone: "America/Caracas",
          hour: "2-digit",
          minute: "2-digit",
          hour12: true
        }).format(new Date(Number(fallbackTs)));
        return `${fechaStr} • ${hora}`;
      } catch {}
    }
    return fechaStr;
  }

  async function emitirNota() {
    if (!carrito.length) return alert("Agrega al menos un producto al carrito.");

    const btnEmitir = root.querySelector("#btnEmitirNota");
    if (btnEmitir.disabled) return;

    const t = calcularTotalesActuales();
    const { tasas } = t;
    const esBs = esCanalEnBs();
    const sim = simCanalActual();
    const fmtC = (val) => (esBs ? fmtBs(val) : `${sim}${formatearMilesComa(val)}`);

    const esCredito = modoVenta === "credito";
    const esAbono = esModoCalzado && modoVenta === "abono";
    const envioObj = construirObjetoEnvio(tasas);
    const ahoraTs = Date.now();

    const pagosConstruidos = [];
    const capturesParaGuardar = [];

    if (t.descFavor > 0.01) {
      const descFavorUsd = convertirCanalAUsdBase(t.descFavor, tasas);
      pagosConstruidos.push({
        metodo: "Saldo a Favor",
        montoCanal: redondear2(t.descFavor),
        montoUsd: descFavorUsd,
        montoBs: 0,
        montoEur: 0,
        usdtAlCobro: descFavorUsd,
        tasaUsdtAlCobro: Number(tasas.usdtActiva || 0),
        tsCobro: ahoraTs,
        referencia: "SALDO-FAVOR",
        usandoSaldoFavor: true
      });
    }

    for (let i = 0; i < pagos.length; i++) {
      const p = pagos[i];
      const mCanal = parsearNumeroConComa(p.monto);
      if (mCanal <= 0) continue;

      let mUsd = 0;
      let mBs = 0;
      let mEur = 0;
      let tasaBsModo = "";

      if (esModoCalzado) {
        mUsd = redondear2(mCanal);
        if (esMetodoBs(p.metodo)) {
          if (tarifaVentaModo === "BCV") {
            mBs = tasas.bcvActiva > 0 ? redondear2(mCanal * tasas.bcvActiva) : 0;
            tasaBsModo = resolverEtiquetaBcvActual(state);
          } else if (tarifaVentaModo === "EUR") {
            mBs = tasas.eurActiva > 0 ? redondear2(mCanal * tasas.eurActiva) : 0;
            tasaBsModo = "EUR";
          } else {
            mBs = tasas.usdtActiva > 0 ? redondear2(mCanal * tasas.usdtActiva) : 0;
            tasaBsModo = "USDT";
          }
        } else if (esMetodoEur(p.metodo)) {
          mEur = redondear2(mCanal);
          mBs = tasas.eurActiva > 0 ? redondear2(mEur * tasas.eurActiva) : 0;
        }
      } else {
        if (tarifaVentaModo === "BS") {
          mBs = redondear2(mCanal);
          mUsd = tasas.bcvActiva > 0 ? redondear2(mCanal / tasas.bcvActiva) : 0;
          tasaBsModo = resolverEtiquetaBcvActual(state);
        } else if (tarifaVentaModo === "EUR") {
          mEur = redondear2(mCanal);
          const bsEquiv = tasas.eurActiva > 0 ? mCanal * tasas.eurActiva : 0;
          mUsd = tasas.bcvActiva > 0 && bsEquiv > 0 ? redondear2(bsEquiv / tasas.bcvActiva) : redondear2(mCanal);
          if (esMetodoBs(p.metodo) || esMetodoEur(p.metodo)) {
            mBs = redondear2(bsEquiv);
            if (esMetodoBs(p.metodo)) tasaBsModo = "EUR";
          }
        } else if (tarifaVentaModo === "USDT") {
          const bsEquiv = tasas.usdtActiva > 0 ? mCanal * tasas.usdtActiva : 0;
          mUsd = tasas.bcvActiva > 0 && bsEquiv > 0 ? redondear2(bsEquiv / tasas.bcvActiva) : redondear2(mCanal);
          if (esMetodoBs(p.metodo)) {
            mBs = redondear2(bsEquiv);
            tasaBsModo = "USDT";
          } else if (esMetodoEur(p.metodo)) {
            mEur = tasas.eurActiva > 0 && bsEquiv > 0 ? redondear2(bsEquiv / tasas.eurActiva) : 0;
            mBs = redondear2(bsEquiv);
          }
        } else {
          mUsd = redondear2(mCanal);
          if (esMetodoBs(p.metodo)) {
            mBs = tasas.bcvActiva > 0 ? redondear2(mCanal * tasas.bcvActiva) : 0;
            tasaBsModo = resolverEtiquetaBcvActual(state);
          } else if (esMetodoEur(p.metodo)) {
            mEur = tasas.bcvActiva > 0 && tasas.eurActiva > 0
              ? redondear2((mCanal * tasas.bcvActiva) / tasas.eurActiva)
              : 0;
            mBs = tasas.eurActiva > 0 ? redondear2(mEur * tasas.eurActiva) : 0;
          }
        }
      }

      const usdtAlCobro = calcularUsdtAlCobro({
        montoCanal: mCanal,
        montoBs: mBs,
        metodo: p.metodo,
        tasas
      });

      const pagoIdx = pagosConstruidos.length;
      const tieneCap = Boolean(p.captureObj?.dataUrl);
      const compId = tieneCap ? `COMP-POS-P${pagoIdx + 1}-${ahoraTs}` : "";
      if (tieneCap) {
        capturesParaGuardar.push({
          compId,
          pagoIdx,
          metodo: p.metodo,
          montoUsd: mUsd,
          referencia: String(p.referencia || "").trim(),
          captureObj: p.captureObj
        });
      }

      pagosConstruidos.push({
        metodo: p.metodo,
        montoCanal: redondear2(mCanal),
        montoUsd: mUsd,
        montoBs: mBs,
        montoEur: mEur,
        usdtAlCobro,
        tasaUsdtAlCobro: Number(tasas.usdtActiva || 0),
        tsCobro: ahoraTs,
        ...(tasaBsModo ? { tasaBsModo } : {}),
        referencia: String(p.referencia || "").trim(),
        tieneCapture: tieneCap,
        comprobanteId: compId,
        captureTipo: tieneCap ? (p.captureObj.tipo || "imagen") : "",
        captureNombre: tieneCap ? (p.captureObj.nombreArchivo || "capture.jpg") : ""
      });
    }

    const hayVueltoEnBs = !esCredito && !esAbono && t.vueltoCanal > 0.01 && accionExcedente !== "Saldo a favor" && esMetodoBs(metodoVuelto);
    const errTasa = validarTasasDisponiblesParaOperacion(tasas, pagosConstruidos, envioObj, hayVueltoEnBs);
    if (errTasa) {
      return alert(errTasa);
    }

    if (!esCredito && !esAbono) {
      if (t.pagadoCanal + 0.009 < t.totalNetoCobrarCanal) {
        return alert(`El monto pagado (${fmtC(t.pagadoCanal)}) es menor al total a cobrar (${fmtC(t.totalNetoCobrarCanal)}).`);
      }
    } else if (esAbono && t.pagadoCanal <= 0.009) {
      return alert("Ingresa el monto del abono inicial.");
    }

    const cliDoc = normalizarDocumentoCliente(cliDocEl.value);
    const cliNombre = cliNomEl.value.trim() || "Consumidor Final";
    const esCliReal = Boolean(cliDoc && cliDoc !== "V-00000000");

    if ((esCredito || esAbono) && t.saldoPendienteCanal > 0.01 && !esCliReal) {
      return alert("Para emitir una venta a Crédito o con saldo pendiente debes ingresar la Cédula o RIF del cliente.");
    }

    if (!esCredito && !esAbono && t.vueltoCanal > 0.01 && accionExcedente === "Saldo a favor" && !esCliReal) {
      return alert("Para dejar el excedente como Saldo a Favor debes ingresar la Cédula o RIF del cliente.");
    }

    const itemsPrecioMod = carrito.filter((it) => esPrecioModificadoItem(it));
    const requierePinPrecio = itemsPrecioMod.length > 0;
    const requierePinCredito = Boolean(esCredito || (esAbono && t.saldoPendienteCanal > 0.01));
    let firmanteAuth = null;

    if (requierePinPrecio || requierePinCredito) {
      const motivosPin = [];
      if (requierePinPrecio) {
        const ej = itemsPrecioMod.slice(0, 2).map((it) => {
          const pL = precioListaProducto(it.prod);
          const pE = precioEfectivoItem(it);
          return `${it.prod.codigo || it.prod.descripcion}: ${fmtC(pL)} → ${fmtC(pE)}`;
        }).join(" | ");
        motivosPin.push(`Precio modificado (${ej}${itemsPrecioMod.length > 2 ? ` +${itemsPrecioMod.length - 2}` : ""})`);
      }
      if (requierePinCredito) {
        motivosPin.push(`Crédito (${diasCredito}d • pendiente ${fmtC(t.saldoPendienteCanal)})`);
      }

      const auth = await solicitarAutorizacionPin(state, {
        modulo: "caja-pos",
        accion: requierePinPrecio && requierePinCredito
          ? "Autorizar Cambio de Precio y Crédito"
          : (requierePinPrecio ? "Autorizar Modificación de Precio" : "Autorizar Venta a Crédito"),
        detalle: motivosPin.join(" • "),
        permitirLote: false
      });
      if (!auth.autorizado) return;
      firmanteAuth = auth.firmante;
    }

    const cliExistente = buscarClientePorDocONombre();
    const clienteId = cliExistente?.id || (esCliReal ? cliDoc : `CLI-${Date.now()}`);

    btnEmitir.disabled = true;
    btnEmitir.textContent = "Emitiendo...";

    try {
      const fechaIso = obtenerFechaLocalIso(ahoraTs);
      const jornadaActivaId = state.empresa?.jornadaActivaId || fechaIso;

      const resultado = await runTransaction(db, async (tx) => {
        const empSnap = await tx.get(refs.empresaRef);
        const empData = empSnap.exists() ? empSnap.data() : (state.empresa || {});
        const seqNum = Math.max(1, Number(empData?.correlativos?.notaEntrega || correlativoActual || 1));
        const folioStr = formatearCorrelativo(seqNum);

        const lecturas = [];
        for (const item of carrito) {
          const pRef = doc(refs.catalogo(), item.prod.id);
          const pSnap = await tx.get(pRef);
          if (!pSnap.exists()) throw new Error(`Producto no encontrado: ${item.prod.codigo || item.prod.id}`);
          const pData = pSnap.data();
          const stAlm = Math.max(0, Number(pData.stockAlmacen || 0));
          const stPla = Math.max(0, Number(pData.stockPlanta || 0));
          const sinStockPlanta = Boolean(pData.plantaSinStock);

          let nuevoAlm = stAlm;
          let nuevoPla = stPla;
          let origenUsado = "almacen";

          if (!usaDobleInventario) {
            if (stAlm < item.cantidad) {
              throw new Error(`Stock insuficiente para ${pData.codigo || item.prod.id} (disp: ${stAlm}).`);
            }
            nuevoAlm = stAlm - item.cantidad;
          } else if (stAlm >= item.cantidad) {
            nuevoAlm = stAlm - item.cantidad;
            origenUsado = "almacen";
          } else if (sinStockPlanta) {
            origenUsado = "planta";
          } else if (stPla >= item.cantidad) {
            nuevoPla = stPla - item.cantidad;
            origenUsado = "planta";
          } else {
            throw new Error(`Stock insuficiente para ${pData.codigo || item.prod.id} (Almacén: ${stAlm}, Planta: ${stPla}).`);
          }

          lecturas.push({ pRef, pData, item, nuevoAlm, nuevoPla, origenUsado });
        }

        const cliRef = doc(refs.clientes(), clienteId);
        const cliSnap = await tx.get(cliRef);
        const cliDataPrev = cliSnap.exists() ? (cliSnap.data() || {}) : {};
        const saldoFavorPrev = leerSaldoFavorCliente(cliDataPrev);

        const descFavorUsd = convertirCanalAUsdBase(t.descFavor, tasas);
        let saldoFavorFinal = saldoFavorPrev;
        if (descFavorUsd > 0.01) {
          saldoFavorFinal = Math.max(0, redondear2(saldoFavorFinal - descFavorUsd));
        }

        let vueltoEntregadoCanal = 0;
        let vueltoEntregadoUsd = 0;
        let vueltoEntregadoBs = 0;
        let sobrepagoCanal = 0;
        let sobrepagoUsd = 0;

        if (!esCredito && !esAbono && t.vueltoCanal > 0.01) {
          if (accionExcedente === "Saldo a favor" && esCliReal) {
            sobrepagoCanal = t.vueltoCanal;
            sobrepagoUsd = convertirCanalAUsdBase(t.vueltoCanal, tasas);
            saldoFavorFinal = redondear2(saldoFavorFinal + sobrepagoUsd);
          } else {
            vueltoEntregadoCanal = t.vueltoCanal;
            vueltoEntregadoUsd = convertirCanalAUsdBase(t.vueltoCanal, tasas);
            vueltoEntregadoBs = esMetodoBs(metodoVuelto) ? convertirCanalABs(t.vueltoCanal, tasas) : 0;
          }
        }

        if ((esCredito || esAbono) && t.sobrepagoCanal > 0.01) {
          sobrepagoCanal = t.sobrepagoCanal;
          sobrepagoUsd = convertirCanalAUsdBase(t.sobrepagoCanal, tasas);
          if (esCliReal) saldoFavorFinal = redondear2(saldoFavorFinal + sobrepagoUsd);
        }

        for (const l of lecturas) {
          tx.set(l.pRef, {
            stockAlmacen: l.nuevoAlm,
            stockPlanta: l.nuevoPla,
            actualizadoEn: serverTimestamp()
          }, { merge: true });
        }

        const diasCred = esCredito ? diasCredito : 0;
        const monCred = esCredito ? monedaCredito : "USDT";
        const saldoPendCanal = (esCredito || esAbono) ? t.saldoPendienteCanal : 0;
        const saldoPendEnMonCred = saldoPendCanal > 0.01
          ? convertirSaldoAUsdt(saldoPendCanal, monCred, tasas)
          : 0;

        const notaId = `NE-${folioStr}`;
        const notaRef = doc(refs.notasEntrega(), notaId);

        const itemsGuardados = lecturas.map((l) => {
          const pLista = precioListaProducto(l.item.prod);
          const pEfec = precioEfectivoItem(l.item);
          const mod = esPrecioModificadoItem(l.item);
          return {
            prodId: l.item.prod.id,
            codigo: l.pData.codigo || l.item.prod.id,
            descripcion: l.pData.descripcion || "",
            talla: l.pData.talla || "",
            colorProducto: l.pData.colorProducto || "",
            cantidad: l.item.cantidad,
            precioListaCanal: pLista,
            precioCanal: pEfec,
            precioUsd: precioEfectivoEnUsdBase(l.item, tasas),
            precioModificado: mod,
            costoUsd: costoUnitarioEnUsdBase(l.item.prod),
            origen: l.origenUsado
          };
        });

        const costoTotalUsd = redondear2(
          itemsGuardados.reduce((acc, it) => acc + Number(it.cantidad || 0) * Number(it.costoUsd || 0), 0)
        );
        const utilidadUsd = redondear2(t.subtotalProdUsd - costoTotalUsd);
        const capCount = pagosConstruidos.filter((p) => Boolean(p.comprobanteId)).length;

        for (const cap of capturesParaGuardar) {
          tx.set(doc(refs.comprobantes(), cap.compId), {
            id: cap.compId,
            origenTipo: "nota_entrega",
            notaId,
            folio: folioStr,
            pagoIndex: cap.pagoIdx,
            metodo: cap.metodo,
            montoUsd: cap.montoUsd,
            referencia: cap.referencia,
            tipoArchivo: cap.captureObj.tipo,
            nombreArchivo: cap.captureObj.nombreArchivo,
            kb: cap.captureObj.kb,
            dataUrl: cap.captureObj.dataUrl,
            clienteNombre: cliNombre,
            clienteDoc: cliDoc,
            creadoTs: ahoraTs,
            fechaIso,
            usuario: firmanteAuth?.nombre || state.sesion?.usuario || "Administrador",
            creadoEn: serverTimestamp()
          });
        }

        const notaDoc = {
          id: notaId,
          folio: folioStr,
          fechaIso,
          jornadaId: empData?.jornadaActivaId || jornadaActivaId,
          creadoTs: ahoraTs,
          cierreId: null,
          tieneAbonosSinCerrar: false,
          tarifaVentaModo,
          monedaCanal: esBs ? "BS" : (tarifaVentaModo === "EUR" ? "EUR" : "USD"),
          monedas: monedasVisibles,
          cliente: {
            id: clienteId,
            documento: cliDoc,
            nombre: cliNombre
          },
          items: itemsGuardados,
          subtotalProductosCanal: t.subtotalProdCanal,
          montoEnvioCanal: t.montoEnvioCanal,
          totalCanal: t.totalCanal,
          subtotalProductosUsd: t.subtotalProdUsd,
          montoEnvioUsd: t.montoEnvioUsd,
          totalUsd: t.totalUsd,
          costoTotalUsd,
          utilidadUsd,
          totalBsEquiv: t.totalBsEquiv,
          tasaBcvUsada: Number(tasas.bcvActiva || 0),
          tasaUsdtUsada: Number(tasas.usdtActiva || 0),
          tasaEurUsada: Number(tasas.eurActiva || 0),
          modoTasaBCV: state.modoTasaBCV || "hoy",
          etiquetaTasaBcv: resolverEtiquetaBcvActual(state),
          pagos: pagosConstruidos,
          tieneCapturePago: capCount > 0,
          pagosConCaptureCount: capCount,
          saldoFavorAplicadoCanal: redondear2(t.descFavor),
          saldoFavorAplicadoUsd: redondear2(descFavorUsd),
          vueltoEntregadoCanal: redondear2(vueltoEntregadoCanal),
          vueltoEntregadoUsd: redondear2(vueltoEntregadoUsd),
          vueltoEntregadoBs: redondear2(vueltoEntregadoBs),
          metodoVuelto: vueltoEntregadoCanal > 0.01 ? metodoVuelto : "",
          sobrepagoCanal: redondear2(sobrepagoCanal),
          sobrepagoUsd: redondear2(sobrepagoUsd),
          esCredito: Boolean(esCredito || (esAbono && saldoPendCanal > 0.01)),
          diasCredito: diasCred,
          monedaCredito: monCred,
          saldoPendienteCanal: redondear2(saldoPendCanal),
          saldoPendienteUsd: redondear2(saldoPendEnMonCred),
          venceTs: (esCredito || esAbono) && saldoPendCanal > 0.01
            ? ahoraTs + Math.max(1, diasCred || 15) * 86400000
            : null,
          abonos: [],
          envio: envioObj,
          anulada: false,
          tuvoPrecioModificado: requierePinPrecio,
          autorizadoPorPin: Boolean(firmanteAuth && !firmanteAuth.sinPinConfigurado),
          firmanteId: firmanteAuth?.id || "",
          firmanteNombre: firmanteAuth?.nombre || "",
          firmanteRol: firmanteAuth?.rol || "",
          firmanteColor: firmanteAuth?.color || "",
          creadoPor: firmanteAuth?.nombre || state.sesion?.usuario || "Administrador",
          creadoEn: serverTimestamp()
        };

        tx.set(notaRef, notaDoc);

        if (esCliReal || cliNombre !== "Consumidor Final" || saldoFavorFinal > 0.01 || cliSnap.exists()) {
          const preciosCli = (cliDataPrev.preciosPorVariante && typeof cliDataPrev.preciosPorVariante === "object")
            ? { ...cliDataPrev.preciosPorVariante }
            : {};
          if (esModoCalzado && esCliReal) {
            for (const it of itemsGuardados) {
              const claveVar = construirClaveVariantePrecio(it);
              if (!claveVar) continue;
              const baseUsdt = extraerBaseUsdtDesdePrecioYCanal(it.precioCanal, tarifaVentaModo);
              if (baseUsdt > 0) {
                preciosCli[claveVar] = {
                  codigo: it.codigo || "",
                  talla: it.talla || "",
                  colorProducto: it.colorProducto || "",
                  precioUsdt: baseUsdt,
                  precioUsd: baseUsdt,
                  folio: folioStr,
                  actualizadoTs: ahoraTs
                };
              }
            }
          }

          tx.set(cliRef, {
            id: clienteId,
            documento: cliDoc,
            nombre: cliNombre,
            saldoAFavorUsd: saldoFavorFinal,
            saldoFavorUsd: saldoFavorFinal,
            ...(esModoCalzado && esCliReal && Object.keys(preciosCli).length ? { preciosPorVariante: preciosCli } : {}),
            ultimaCompraTs: ahoraTs,
            actualizadoEn: serverTimestamp()
          }, { merge: true });
        }

        tx.set(refs.empresaRef, {
          correlativos: {
            ...(empData?.correlativos || {}),
            notaEntrega: seqNum + 1
          }
        }, { merge: true });

        return { folioStr, notaDoc, seqNum, lecturas };
      });

      if (requierePinPrecio || requierePinCredito) {
        const cambiosAud = [];
        for (const it of resultado.notaDoc.items) {
          if (it.precioModificado) {
            const varLbl = [it.talla || "", it.colorProducto || ""].filter(Boolean).join(" • ");
            cambiosAud.push({
              campo: `${it.codigo || it.descripcion}${varLbl ? ` (${varLbl})` : ""}`,
              antes: `${fmtC(it.precioListaCanal)} (lista)`,
              despues: `${fmtC(it.precioCanal)} × ${it.cantidad}`
            });
          }
        }
        if (requierePinCredito) {
          cambiosAud.push({
            campo: `Crédito (${resultado.notaDoc.diasCredito || 15}d)`,
            antes: "Contado",
            despues: `Pendiente ${formatearMilesComa(resultado.notaDoc.saldoPendienteUsd)} ${resultado.notaDoc.monedaCredito}`
          });
        }

        await registrarEventoAuditoria(state, {
          modulo: "caja-pos",
          categoria: requierePinPrecio ? "precios" : "ventas",
          accion: requierePinPrecio && requierePinCredito
            ? `Venta #${resultado.folioStr} con precio ajustado y crédito`
            : (requierePinPrecio
                ? `Precio modificado en Venta #${resultado.folioStr}`
                : `Venta a Crédito #${resultado.folioStr}`),
          resumen: `Cliente: ${cliNombre} (${cliDoc}) • Total nota: ${fmtC(resultado.notaDoc.totalCanal)} (${tarifaVentaModo}).`,
          entidadId: resultado.notaDoc.id,
          entidadCodigo: `#${resultado.folioStr}`,
          entidadNombre: cliNombre,
          cambios: cambiosAud,
          firmante: firmanteAuth
        });
      }

      correlativoActual = resultado.seqNum + 1;
      root.querySelector("#correlativoPreview").textContent = `Nota #${formatearCorrelativo(correlativoActual)}`;
      if (state.empresa) {
        state.empresa.correlativos = { ...(state.empresa.correlativos || {}), notaEntrega: correlativoActual };
      }

      state.parchearStockCatalogo?.(
        resultado.lecturas.map((l) => ({ id: l.item.prod.id, stockAlmacen: l.nuevoAlm, stockPlanta: l.nuevoPla }))
      );

      // Limpieza total para la siguiente venta (evita heredar cliente, crédito o vuelto previo)
      carrito = [];
      pagos = [{ metodo: "Pago Móvil Bs.", monto: 0, referencia: "", captureObj: null }];
      modoVenta = "contado";
      accionExcedente = "vuelto";
      metodoVuelto = "Efectivo USD";
      cliNomEl.value = "";
      cliDocEl.value = "";
      envioActivo = false;
      chkEnvioEl.checked = false;
      inpGuiaEl.value = "";
      inpDestinoEl.value = "";
      inpMontoEnvioEl.value = "0";
      inpDestEnvioEl.value = "";
      inpCedEnvioEl.value = "";
      inpTelEnvioEl.value = "";
      sincronizarBotonesModoYVuelto();
      sincronizarUIEnvio();
      renderCarrito();
      renderPagos();
      actualizarBannerSaldoFavor();

      const fechaFmt = formatearFechaVE(resultado.notaDoc.fechaIso, resultado.notaDoc.creadoTs);
      const obsPartes = [];
      if (resultado.notaDoc.saldoFavorAplicadoCanal > 0.01) obsPartes.push(`Saldo a favor descontado: -${fmtC(resultado.notaDoc.saldoFavorAplicadoCanal)}.`);
      if (resultado.notaDoc.vueltoEntregadoCanal > 0.01) {
        const extraBs = resultado.notaDoc.vueltoEntregadoBs > 0.01 ? ` (${fmtBs(resultado.notaDoc.vueltoEntregadoBs)})` : "";
        obsPartes.push(`Vuelto entregado: ${fmtC(resultado.notaDoc.vueltoEntregadoCanal)} en ${resultado.notaDoc.metodoVuelto}${extraBs}.`);
      }
      if (resultado.notaDoc.sobrepagoCanal > 0.01) obsPartes.push(`Acreditado a saldo a favor: +${fmtC(resultado.notaDoc.sobrepagoCanal)}.`);
      if (resultado.notaDoc.saldoPendienteUsd > 0.01) {
        obsPartes.push(`Pendiente por cobrar: ${formatearMilesComa(resultado.notaDoc.saldoPendienteUsd)} ${resultado.notaDoc.monedaCredito}.`);
      }

      abrirPdfDocumento("nota", resultado.notaDoc, {
        tipo: "NOTA DE ENTREGA",
        folio: resultado.folioStr,
        empresa: state.empresa || {},
        cliente: resultado.notaDoc.cliente,
        items: resultado.notaDoc.items,
        subtotalProductosUsd: esModoCalzado ? resultado.notaDoc.subtotalProductosCanal : resultado.notaDoc.subtotalProductosUsd,
        montoEnvioUsd: esModoCalzado ? resultado.notaDoc.montoEnvioCanal : resultado.notaDoc.montoEnvioUsd,
        totalUsd: esModoCalzado ? resultado.notaDoc.totalCanal : resultado.notaDoc.totalUsd,
        tarifaVentaModo,
        monedas: monedasVisibles,
        tasas: {
          ...tasas,
          etiquetaBcv: resolverEtiquetaBcvActual(state)
        },
        pagos: resultado.notaDoc.pagos,
        envio: resultado.notaDoc.envio,
        fecha: fechaFmt,
        observaciones: obsPartes.join(" ")
      });
    } catch (err) {
      alert("Error al emitir nota: " + err.message);
    } finally {
      btnEmitir.disabled = false;
      btnEmitir.textContent = "✓ Facturar / Emitir Nota";
    }
  }

  root.querySelector("#btnEmitirNota").addEventListener("click", emitirNota);

  function sincronizarCarritoConCatalogo(nuevoCatalogo = []) {
    const mapa = new Map(nuevoCatalogo.map((p) => [p.id, p]));
    const siguiente = [];
    for (const item of carrito) {
      const fresco = mapa.get(item.prod.id);
      if (!fresco) continue;
      const disp = stockDisponibleItem(fresco);
      if (disp <= 0) continue;
      siguiente.push({
        prod: fresco,
        cantidad: Math.min(item.cantidad, disp),
        precioManual: item.precioManual ?? null
      });
    }
    carrito = siguiente;
  }

  function cargarCotizacionPendienteSiExiste() {
    const cot = state.cotizacionPendiente;
    if (!cot || !Array.isArray(cot.items) || !cot.items.length) return;
    state.cotizacionPendiente = null;

    if (cot.tarifaVentaModo) {
      const btnTar = root.querySelector(`.btn-tarifa[data-tarifa="${cot.tarifaVentaModo}"]`);
      if (btnTar) {
        tarifaVentaModo = cot.tarifaVentaModo;
        actualizarBotonesTarifa();
        actualizarEtiquetasCanalEnvio();
      }
    }

    if (cot.cliente?.nombre && cot.cliente.nombre !== "Consumidor Final") {
      cliNomEl.value = cot.cliente.nombre;
    }
    if (cot.cliente?.documento && cot.cliente.documento !== "V-00000000") {
      cliDocEl.value = cot.cliente.documento;
    }

    const cargados = [];
    for (const it of cot.items) {
      const prod = catalogo.find(
        (p) => p.id === (it.prodId || it.id) || (it.codigo && String(p.codigo || "").toUpperCase() === String(it.codigo).toUpperCase())
      );
      if (!prod) continue;
      const disp = stockDisponibleItem(prod);
      if (disp <= 0) continue;
      const pLista = precioListaProducto(prod);
      const pCot = Number(it.precioCanal ?? it.precioUsd ?? pLista);
      cargados.push({
        prod,
        cantidad: Math.min(Math.max(1, Number(it.cantidad || 1)), disp),
        precioManual: Math.abs(pCot - pLista) > 0.005 ? redondear2(pCot) : null
      });
    }

    if (cargados.length) {
      carrito = cargados;
      renderCarrito();
      actualizarBannerSaldoFavor();
    }
  }

  async function cargarDatosPos(forzar = false) {
    const btnRef = root.querySelector("#btnRecargarPos");
    if (btnRef) btnRef.disabled = true;
    try {
      const [listaCat, listaCli] = await Promise.all([
        typeof state.obtenerCatalogo === "function"
          ? state.obtenerCatalogo({ forzar })
          : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerClientes === "function"
          ? state.obtenerClientes({ forzar })
          : getDocs(refs.clientes()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
      ]);
      if (!root.isConnected) return;
      catalogo = listaCat;
      clientes = listaCli;
      sincronizarCarritoConCatalogo(catalogo);
      cargarCotizacionPendienteSiExiste();
      root.querySelector("#estadoCatalogoPos").textContent = `${catalogo.length} ítems en vivo`;
      poblarDatalistsClientes();
      renderResultados();
      renderCarrito();
      actualizarBannerSaldoFavor();
    } catch {
      if (!root.isConnected) return;
      root.querySelector("#estadoCatalogoPos").textContent = "Sin conexión";
    } finally {
      if (btnRef && root.isConnected) btnRef.disabled = false;
    }
  }

  root.querySelector("#btnRecargarPos")?.addEventListener("click", () => cargarDatosPos(true));

  const onTasaChanged = () => {
    if (!root.isConnected) return;
    actualizarEtiquetasCanalEnvio();
    renderResultados();
    renderCarrito();
    renderPagos();
    actualizarBannerSaldoFavor();
  };
  window.addEventListener("ve-tasa-changed", onTasaChanged);

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["catalogo", "clientes", "empresa"], () => {
        if (!root.isConnected) return;
        catalogo = state.live?.catalogo || catalogo;
        clientes = state.live?.clientes || clientes;
        sincronizarCarritoConCatalogo(catalogo);
        root.querySelector("#estadoCatalogoPos").textContent = `${catalogo.length} ítems en vivo`;
        poblarDatalistsClientes();
        renderResultados();
        renderCarrito();
        actualizarBannerSaldoFavor();
      })
    : null;

  sincronizarBotonesModoYVuelto();
  sincronizarUIEnvio();
  actualizarBotonesTarifa();
  actualizarEtiquetasCanalEnvio();
  renderPagos();
  await sincronizarCorrelativo();
  await cargarDatosPos(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
  };
}
