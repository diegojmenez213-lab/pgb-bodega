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

const EXPIRACION_COT_MS = 3 * 24 * 60 * 60 * 1000;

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

function sumarDiasIsoLocal(dias = 3, baseTs = Date.now()) {
  const baseIso = obtenerFechaLocalIso(baseTs);
  const dt = new Date(`${baseIso}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + Number(dias || 0));
  return dt.toISOString().slice(0, 10);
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

function normalizarNombreColor(raw = "") {
  const up = String(raw || "").trim().toUpperCase();
  if (!up) return "";
  if (up === "BLANCOS" || up === "BLANCA") return "BLANCO";
  if (up === "NEGROS" || up === "NEGRA" || up === "NEGROS COMPLETOS" || up === "NEGRO COMPLETO") return "NEGRO";
  if (up === "NEGROS CON BLANCO") return "NEGRO CON BLANCO";
  if (up === "ROJOS" || up === "ROJA") return "ROJO";
  if (up === "ROSADO" || up === "ROSADA") return "ROSA";
  if (up === "NARANJAS") return "NARANJA";
  if (up === "GRISES") return "GRIS";
  if (up === "AZULES") return "AZUL";
  if (up === "VERDES") return "VERDE";
  return up;
}

function ordenarNatural(a, b) {
  return String(a || "").localeCompare(String(b || ""), "es", {
    numeric: true,
    sensitivity: "base"
  });
}

function construirTextoVarianteItem(it = {}) {
  const partes = [];
  if (it.talla) partes.push(`Talla: ${it.talla}`);
  if (it.colorProducto) partes.push(it.colorProducto);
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

  if (esMetodoDirectoUsdt(metodo)) {
    return redondear2(mCanal);
  }

  if ((esMetodoBs(metodo) || esMetodoEur(metodo)) && mBs > 0 && tUsdt > 0) {
    return redondear2(mBs / tUsdt);
  }

  return redondear2(mCanal);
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
    ? (esModoCalzado ? "Tienda / Vitrina" : "Almacén")
    : "Stock";
  const lblPla = usaDobleInventario
    ? (esModoCalzado ? "Depósito / Suplidor" : "Planta")
    : "Catálogo";
  const lblSubEnvio = esModoCalzado ? "Envío / Motorizado" : "Delivery / Nacional";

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

  const modoPagoHtml = esModoCalzado
    ? `
      <option value="contado">Contado</option>
      <option value="abono">Abono</option>
      <option value="credito">Crédito</option>
    `
    : `
      <option value="contado">Contado</option>
      <option value="credito">Crédito</option>
    `;

  const filaTipoPagoHtml = esModoCalzado
    ? `
      <select class="sel-tipo-pago bg-slate-50 border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-bold w-full">
        <option value="Pago Móvil Bs.">Pago Móvil Bs.</option>
        <option value="Transferencia Bs.">Transferencia Bs.</option>
        <option value="Efectivo USD">Efectivo USD</option>
        <option value="Efectivo EUR">Efectivo EUR</option>
        <option value="Zelle">Zelle</option>
        <option value="Binance USDT">Binance USDT</option>
        <option value="Efectivo Bs.">Efectivo Bs.</option>
        <option value="Punto de Venta Bs.">Punto de Venta Bs.</option>
      </select>
    `
    : `
      <select class="sel-tipo-pago bg-slate-50 border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-bold w-full">
        <option value="Efectivo USD">Efectivo USD</option>
        <option value="Efectivo EUR">Efectivo EUR</option>
        <option value="Pago Móvil Bs.">Pago Móvil Bs.</option>
        <option value="Transferencia Bs.">Transferencia Bs.</option>
        <option value="Efectivo Bs.">Efectivo Bs.</option>
        <option value="Punto de Venta Bs.">Punto de Venta Bs.</option>
        <option value="Zelle">Zelle</option>
        <option value="Binance USDT">Binance USDT</option>
      </select>
    `;

  root.innerHTML = `
    <div id="cajaPosRoot" class="space-y-4 max-w-6xl mx-auto pb-8">
      <div class="ve-card p-3 flex flex-wrap items-center justify-between gap-2">
        ${tarifasSelectorHtml}
        <div class="flex items-center gap-2">
          <span id="correlativoPreview" class="font-mono-ve text-xs font-extrabold px-3 py-1 rounded-full bg-slate-100 text-slate-800">
            Nota #-----
          </span>
          <button type="button" id="btnRecargarPos" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-xs font-bold cursor-pointer" title="Sincronizar con servidor">
            ↻
          </button>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div class="lg:col-span-7 space-y-4">
          <div class="ve-card space-y-3">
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
              placeholder="${esModoCalzado ? "Escribe modelo, talla, color o marca (ej: Air Force 38, Adidas, Negro)..." : "Escribe código, medida o nombre del producto..."}"
              class="w-full bg-slate-50 border border-slate-300 focus:border-slate-950 focus:bg-white rounded-xl px-3.5 py-2.5 text-sm font-semibold outline-none"
            />

            ${esModoCalzado ? `
              <div class="space-y-2 pt-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-[10px] font-extrabold uppercase text-slate-400 mr-0.5">Talla:</span>
                  <div id="chipsTallasPos" class="flex flex-wrap gap-1"></div>
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-[10px] font-extrabold uppercase text-slate-400 mr-0.5">Color:</span>
                  <div id="chipsColoresPos" class="flex flex-wrap gap-1"></div>
                </div>
              </div>
            ` : ""}

            <div id="resultadosBusqueda" class="space-y-1.5 max-h-72 overflow-y-auto"></div>
          </div>

          <div class="ve-card space-y-3">
            <div class="flex items-center justify-between">
              <div>
                <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-500">2. Carrito de Venta</h2>
                <p class="text-[10px] text-slate-400 font-semibold">Puedes modificar el precio de un ítem si un dueño lo autoriza con PIN.</p>
              </div>
              <button type="button" id="btnVaciarCarrito" class="text-xs font-bold text-rose-600 hover:underline cursor-pointer">
                Vaciar
              </button>
            </div>
            <div id="listaCarrito" class="space-y-2">
              <div class="text-xs text-slate-400 text-center py-6">Agrega productos desde el buscador.</div>
            </div>

            <div id="bloqueEnvioPos" class="pt-3 border-t border-slate-200 space-y-2.5">
              <div class="flex items-center justify-between gap-2">
                <label class="flex items-center gap-2 text-xs font-extrabold text-slate-800 cursor-pointer">
                  <input id="chkActivarEnvio" type="checkbox" class="w-4 h-4 cursor-pointer" />
                  <span>${lblSubEnvio}</span>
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
                    <select id="selAgenciaEnvio" class="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-bold">
                      <option value="MRW">MRW</option>
                      <option value="Zoom">Zoom</option>
                      <option value="Tealca">Tealca</option>
                      <option value="Domesa">Domesa</option>
                      <option value="Liberty Express">Liberty Express</option>
                      <option value="Otra">Otra agencia</option>
                    </select>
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
                    <select id="selModalidadEnvio" class="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-bold">
                      <option value="cod">Cobro a Destino (COD)</option>
                      <option value="prepagado">Prepagado (sumar al total)</option>
                      <option value="cortesia">Incluido / Cortesía ($0)</option>
                    </select>
                  </div>
                </div>

                <div id="wrapMontoEnvio" class="hidden grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label id="lblMontoEnvioInput" class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Monto del Flete ($)</label>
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
          <div class="ve-card space-y-3">
            <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-500">3. Cliente</h2>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label class="text-[10px] font-extrabold uppercase text-slate-500">Cédula o RIF</label>
                <input id="cliDoc" list="dlClientesDoc" type="text" placeholder="V-12345678" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-mono-ve font-bold uppercase" />
                <datalist id="dlClientesDoc"></datalist>
              </div>
              <div>
                <label class="text-[10px] font-extrabold uppercase text-slate-500">Nombre o Razón Social</label>
                <input id="cliNombre" list="dlClientesNombre" type="text" placeholder="Consumidor Final" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold" />
                <datalist id="dlClientesNombre"></datalist>
              </div>
            </div>
            <div id="bannerSaldoFavorCli" class="hidden p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 flex items-center justify-between gap-2 text-xs">
              <div>
                <div class="font-extrabold text-emerald-900">Saldo a favor disponible</div>
                <div id="txtSaldoFavorCli" class="font-mono-ve text-[11px] text-emerald-800"></div>
              </div>
              <label class="flex items-center gap-1.5 font-extrabold text-emerald-950 cursor-pointer shrink-0">
                <input id="chkUsarSaldoFavor" type="checkbox" checked />
                <span>Aplicar</span>
              </label>
            </div>
          </div>

          <div class="ve-card space-y-3">
            <div class="flex items-center justify-between">
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-500">4. Totales y Cobro</h2>
              <select id="selModoPago" class="bg-slate-100 border border-slate-300 rounded-lg px-2.5 py-1 text-xs font-extrabold">
                ${modoPagoHtml}
              </select>
            </div>

            <div id="bloqueCreditoPos" class="hidden p-2.5 rounded-xl bg-amber-50 border border-amber-300 space-y-2 text-xs">
              <div class="flex items-center justify-between gap-2">
                <span class="font-extrabold text-amber-950">Plazo de crédito (días):</span>
                <select id="selDiasCredito" class="bg-white border border-amber-300 rounded-lg px-2 py-1 text-xs font-extrabold">
                  <option value="7">7 días</option>
                  <option value="15" selected>15 días</option>
                  <option value="30">30 días</option>
                </select>
              </div>
              <div class="flex items-center justify-between gap-2">
                <span class="font-extrabold text-amber-950">Moneda de deuda:</span>
                <select id="selMonedaCredito" class="bg-white border border-amber-300 rounded-lg px-2 py-1 text-xs font-extrabold">
                  <option value="USDT" selected>USDT (Fijo en USDT)</option>
                  <option value="USD_BCV">USD BCV (Tasa BCV)</option>
                  <option value="EUR_BCV">EUR BCV (Tasa EUR)</option>
                </select>
              </div>
              <div id="txtResumenCreditoPos" class="text-[11px] font-mono-ve font-bold text-amber-900"></div>
            </div>

            <div class="p-3 rounded-xl bg-slate-950 text-white space-y-1.5">
              <div id="filaSubProdPos" class="hidden flex justify-between items-center text-xs text-slate-300">
                <span>Productos</span>
                <span id="posSubProd" class="font-mono-ve font-bold">0,00</span>
              </div>
              <div id="filaEnvioTotPos" class="hidden flex justify-between items-center text-xs text-amber-300">
                <span id="posLblEnvioTot">Flete</span>
                <span id="posValEnvioTot" class="font-mono-ve font-bold">0,00</span>
              </div>
              <div class="flex justify-between items-baseline">
                <span id="posLblTotalPrincipal" class="text-xs font-bold text-slate-300">TOTAL A PAGAR (USDT)</span>
                <span id="posTotalPrincipal" class="font-mono-ve text-xl font-extrabold text-emerald-400">0,00</span>
              </div>
              <div id="posEquivalentes" class="text-xs font-mono-ve text-slate-300 space-y-0.5 pt-1 border-t border-white/10"></div>
              <div id="posDescuentoFavor" class="hidden text-xs font-mono-ve text-emerald-300"></div>
              <div id="posSaldoRestante" class="text-xs font-mono-ve font-bold text-amber-300 pt-1"></div>
              <div id="posVueltoInfo" class="hidden text-xs font-mono-ve font-bold text-sky-300"></div>
            </div>

            <div class="space-y-2" id="listaPagos"></div>

            <div class="flex items-center gap-2">
              <button type="button" id="btnAgregarPago" class="flex-1 py-2 rounded-xl border border-dashed border-slate-300 text-xs font-extrabold text-slate-700 hover:bg-slate-50 cursor-pointer">
                + Otra forma de pago
              </button>
              <button type="button" id="btnIgualarTotalPos" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-extrabold text-slate-800 cursor-pointer shrink-0">
                Igualar total
              </button>
            </div>

            <div id="bloqueVueltoPos" class="hidden p-2.5 rounded-xl bg-sky-50 border border-sky-200 space-y-2 text-xs">
              <div class="flex items-center justify-between gap-2">
                <span class="font-extrabold text-sky-950">Si hay vuelto, ¿cómo lo entregas?</span>
                <select id="selMetodoVuelto" class="bg-white border border-sky-300 rounded-lg px-2 py-1 text-xs font-bold">
                  <option value="Efectivo USD">Efectivo USD</option>
                  <option value="Pago Móvil Bs.">Pago Móvil Bs.</option>
                  <option value="Efectivo Bs.">Efectivo Bs.</option>
                  <option value="Binance USDT">Binance USDT</option>
                  <option value="Saldo a favor">Dejar como saldo a favor del cliente</option>
                </select>
              </div>
            </div>

            <div id="avisoPinVentaPos" class="hidden p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-[11px] font-extrabold text-amber-950 flex items-center gap-2">
              <span>🔐</span>
              <span id="txtAvisoPinVentaPos">Esta venta requerirá PIN de dueño al emitir.</span>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
              <button type="button" id="btnEmitirNota" class="py-3 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs cursor-pointer">
                ✓ Emitir Nota
              </button>
              <button type="button" id="btnGuardarCotizacion" class="py-3 px-3 rounded-xl bg-slate-950 hover:bg-slate-800 text-white font-extrabold text-xs cursor-pointer">
                📄 Cotización (3d)
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  let catalogo = [];
  let clientes = [];
  let carrito = [];
  let pagos = [{ metodo: esModoCalzado ? "Pago Móvil Bs." : "Efectivo USD", monto: 0, referencia: "", captureObj: null }];
  let correlativoActual = 1;
  let filtroTallaPos = "";
  let filtroColorPos = "";
  let envioActivo = false;
  let tipoEnvio = "delivery";

  const busqEl = root.querySelector("#busqProducto");
  const resEl = root.querySelector("#resultadosBusqueda");
  const cartEl = root.querySelector("#listaCarrito");
  const pagosEl = root.querySelector("#listaPagos");
  const cliDocEl = root.querySelector("#cliDoc");
  const cliNomEl = root.querySelector("#cliNombre");
  const modoPagoEl = root.querySelector("#selModoPago");
  const diasCreditoEl = root.querySelector("#selDiasCredito");
  const monedaCreditoEl = root.querySelector("#selMonedaCredito");
  const chkSaldoFavorEl = root.querySelector("#chkUsarSaldoFavor");
  const metodoVueltoEl = root.querySelector("#selMetodoVuelto");

  const chkEnvioEl = root.querySelector("#chkActivarEnvio");
  const panelEnvioEl = root.querySelector("#panelCamposEnvio");
  const btnEnvDelEl = root.querySelector("#btnEnvioDelivery");
  const btnEnvNacEl = root.querySelector("#btnEnvioNacional");
  const camposEnvNacEl = root.querySelector("#camposEnvioNacional");
  const selAgenciaEl = root.querySelector("#selAgenciaEnvio");
  const inpGuiaEl = root.querySelector("#inpGuiaEnvio");
  const inpDestinoEl = root.querySelector("#inpDestinoEnvio");
  const selModEnvioEl = root.querySelector("#selModalidadEnvio");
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

  function actualizarEtiquetasCanalEnvio() {
    const sim = simCanalActual();
    const esBs = esCanalEnBs();
    root.querySelector("#lblMontoEnvioInput").textContent = esBs
      ? "Monto del Flete (Bs.)"
      : `Monto del Flete (${sim})`;
    actualizarTotales();
  }

  function obtenerMontoEnvioEnMonedaCanal() {
    if (!envioActivo) return 0;
    if (selModEnvioEl.value !== "prepagado") return 0;
    return Math.max(0, parsearNumeroConComa(inpMontoEnvioEl.value));
  }

  function obtenerMontoEnvioEnUsdBase(tasas) {
    const valCanal = obtenerMontoEnvioEnMonedaCanal();
    if (valCanal <= 0) return 0;
    if (esModoCalzado) return redondear2(valCanal);
    if (tarifaVentaModo === "BS") {
      return tasas.bcvActiva > 0 ? redondear2(valCanal / tasas.bcvActiva) : 0;
    }
    if (tarifaVentaModo === "EUR") {
      return tasas.bcvActiva > 0 && tasas.eurActiva > 0
        ? redondear2((valCanal * tasas.eurActiva) / tasas.bcvActiva)
        : redondear2(valCanal);
    }
    if (tarifaVentaModo === "USDT") {
      return tasas.bcvActiva > 0 && tasas.usdtActiva > 0
        ? redondear2((valCanal * tasas.usdtActiva) / tasas.bcvActiva)
        : redondear2(valCanal);
    }
    return redondear2(valCanal);
  }

  function construirObjetoEnvio(tasas) {
    if (!envioActivo) return null;
    const mod = selModEnvioEl.value || "cod";
    const montoCanal = mod === "prepagado" ? obtenerMontoEnvioEnMonedaCanal() : 0;
    const montoUsd = mod === "prepagado" ? obtenerMontoEnvioEnUsdBase(tasas) : 0;
    return {
      tipo: tipoEnvio,
      agencia: tipoEnvio === "nacional" ? (selAgenciaEl.value || "MRW") : "Delivery Local",
      guia: tipoEnvio === "nacional" ? inpGuiaEl.value.trim().toUpperCase() : "",
      destino: inpDestinoEl.value.trim(),
      modalidadPagoEnvio: mod,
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
      ? "Ej: Valencia - Av. Bolívar, oficina Zoom..."
      : "Urbanización, calle, edificio...";

    const esPrep = selModEnvioEl.value === "prepagado";
    wrapMontoEnvioEl.classList.toggle("hidden", !esPrep);

    const mod = selModEnvioEl.value;
    const monto = obtenerMontoEnvioEnMonedaCanal();
    const sim = simCanalActual();
    const esBs = esCanalEnBs();
    if (mod === "cod") {
      root.querySelector("#lblEnvioResumen").textContent = "Cobro a destino";
    } else if (mod === "cortesia") {
      root.querySelector("#lblEnvioResumen").textContent = "Cortesía";
    } else {
      root.querySelector("#lblEnvioResumen").textContent = monto > 0
        ? (esBs ? fmtBs(monto) : `${sim}${formatearMilesComa(monto)}`)
        : "Prepagado";
    }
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

  selModEnvioEl.addEventListener("change", () => {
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
    const pCanal = precioEfectivoItem(item);
    if (esModoCalzado) return redondear2(pCanal);
    if (tarifaVentaModo === "BS") {
      return tasas.bcvActiva > 0 ? redondear2(pCanal / tasas.bcvActiva) : 0;
    }
    if (tarifaVentaModo === "EUR") {
      return tasas.bcvActiva > 0 && tasas.eurActiva > 0
        ? redondear2((pCanal * tasas.eurActiva) / tasas.bcvActiva)
        : redondear2(pCanal);
    }
    if (tarifaVentaModo === "USDT") {
      return tasas.bcvActiva > 0 && tasas.usdtActiva > 0
        ? redondear2((pCanal * tasas.usdtActiva) / tasas.bcvActiva)
        : redondear2(pCanal);
    }
    return redondear2(pCanal);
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

  function origenItemVenta(p) {
    if (!usaDobleInventario) return "almacen";
    const stAlm = Math.max(0, Number(p.stockAlmacen || 0));
    if (stAlm > 0) return "almacen";
    return "planta";
  }

  function etiquetaStockItem(p) {
    if (!usaDobleInventario) {
      const st = Math.max(0, Number(p.stockAlmacen || 0));
      return `${lblAlm}: ${st}`;
    }
    const stAlm = Math.max(0, Number(p.stockAlmacen || 0));
    const stPla = Math.max(0, Number(p.stockPlanta || 0));
    if (stAlm > 0) return `${lblAlm}: ${stAlm}`;
    if (p.plantaSinStock) return `${lblPla}: Sin stock (disp.)`;
    if (stPla > 0) return `${lblPla}: ${stPla}`;
    return "Agotado";
  }

  function buscarClientePorDocONombre() {
    const docVal = normalizarDocumentoCliente(cliDocEl.value);
    const nomVal = cliNomEl.value.trim().toLowerCase();
    if (docVal && docVal !== "V-00000000") {
      const porDoc = clientes.find((c) => normalizarDocumentoCliente(c.documento || c.id) === docVal);
      if (porDoc) return porDoc;
    }
    if (nomVal) {
      return clientes.find((c) => String(c.nombre || "").trim().toLowerCase() === nomVal) || null;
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
    root.querySelector("#dlClientesDoc").innerHTML = clientes
      .map((c) => `<option value="${escaparHtml(c.documento || c.id)}">${escaparHtml(c.nombre || "")}</option>`)
      .join("");
    root.querySelector("#dlClientesNombre").innerHTML = clientes
      .map((c) => `<option value="${escaparHtml(c.nombre || "")}">${escaparHtml(c.documento || c.id)}</option>`)
      .join("");
  }

  function renderChipsFiltrosRapidos() {
    if (!esModoCalzado) return;
    const tallasEl = root.querySelector("#chipsTallasPos");
    const coloresEl = root.querySelector("#chipsColoresPos");
    if (!tallasEl || !coloresEl) return;

    const tallasSet = new Set();
    const coloresSet = new Set();
    for (const p of catalogo) {
      if (stockDisponibleItem(p) <= 0) continue;
      const t = String(p.talla || "").trim().toUpperCase();
      const c = normalizarNombreColor(p.colorProducto);
      if (t) tallasSet.add(t);
      if (c) coloresSet.add(c);
    }

    const tallasOrd = Array.from(tallasSet).sort(ordenarNatural);
    const coloresOrd = Array.from(coloresSet).sort(ordenarNatural);

    const chipCls = (act) => act
      ? "px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer bg-slate-950 text-white"
      : "px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer bg-slate-100 text-slate-700 hover:bg-slate-200";

    tallasEl.innerHTML =
      `<button type="button" data-ftalla="" class="${chipCls(filtroTallaPos === "")}">Todas</button>` +
      tallasOrd.map((t) => `<button type="button" data-ftalla="${encodeURIComponent(t)}" class="${chipCls(filtroTallaPos === t)}">${escaparHtml(t)}</button>`).join("");

    coloresEl.innerHTML =
      `<button type="button" data-fcolor="" class="${chipCls(filtroColorPos === "")}">Todos</button>` +
      coloresOrd.map((c) => `<button type="button" data-fcolor="${encodeURIComponent(c)}" class="${chipCls(filtroColorPos === c)}">${escaparHtml(c)}</button>`).join("");
  }

  function renderResultados() {
    const q = busqEl.value.trim().toLowerCase();
    const btnLimpiar = root.querySelector("#btnLimpiarBusqPos");
    const hayFiltro = Boolean(q || filtroTallaPos || filtroColorPos);
    btnLimpiar?.classList.toggle("hidden", !hayFiltro);

    if (!hayFiltro) {
      resEl.innerHTML = "";
      return;
    }

    const matches = catalogo.filter((p) => {
      if (stockDisponibleItem(p) <= 0) return false;
      if (esModoCalzado && filtroTallaPos && String(p.talla || "").trim().toUpperCase() !== filtroTallaPos) return false;
      if (esModoCalzado && filtroColorPos && normalizarNombreColor(p.colorProducto) !== filtroColorPos) return false;
      if (q) {
        const txt = `${p.codigo || ""} ${p.descripcion || ""} ${p.marca || ""} ${p.categoria || ""} ${p.talla || ""} ${p.colorProducto || ""} ${p.proveedor || ""} ${p.ubicacion || ""}`.toLowerCase();
        if (!txt.includes(q)) return false;
      }
      return true;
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
        <button type="button" data-id="${encodeURIComponent(p.id)}" class="btn-add-prod w-full text-left p-2.5 rounded-xl bg-slate-50 hover:bg-slate-100 border border-slate-200 flex items-center justify-between gap-2 cursor-pointer">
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
      cartEl.innerHTML = `<div class="text-xs text-slate-400 text-center py-6">Agrega productos desde el buscador.</div>`;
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
        <div class="p-2.5 rounded-xl border space-y-2 ${mod ? "bg-amber-50/50 border-amber-300" : "bg-slate-50 border-slate-200"}" data-cidx="${idx}">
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

    let totalBsEquiv = 0;
    if (esModoCalzado) {
      if (tarifaVentaModo === "BCV") {
        totalBsEquiv = tasas.bcvActiva > 0 ? redondear2(totalCanal * tasas.bcvActiva) : 0;
      } else if (tarifaVentaModo === "EUR") {
        totalBsEquiv = tasas.eurActiva > 0 ? redondear2(totalCanal * tasas.eurActiva) : 0;
      } else {
        totalBsEquiv = tasas.usdtActiva > 0 ? redondear2(totalCanal * tasas.usdtActiva) : 0;
      }
    } else {
      if (tarifaVentaModo === "BS") {
        totalBsEquiv = redondear2(totalCanal);
      } else if (tarifaVentaModo === "EUR") {
        totalBsEquiv = tasas.eurActiva > 0 ? redondear2(totalCanal * tasas.eurActiva) : 0;
      } else if (tarifaVentaModo === "USDT") {
        totalBsEquiv = tasas.usdtActiva > 0 ? redondear2(totalCanal * tasas.usdtActiva) : 0;
      } else {
        totalBsEquiv = tasas.bcvActiva > 0 ? redondear2(totalCanal * tasas.bcvActiva) : 0;
      }
    }

    const cli = buscarClientePorDocONombre();
    const saldoFavorDisp = leerSaldoFavorCliente(cli);
    const descFavor = (cli && saldoFavorDisp > 0.01 && chkSaldoFavorEl.checked)
      ? Math.min(totalCanal, saldoFavorDisp)
      : 0;
    const totalNetoCobrarCanal = Math.max(0, redondear2(totalCanal - descFavor));

    const esAbono = esModoCalzado && modoPagoEl.value === "abono";
    const esCredito = modoPagoEl.value === "credito";
    const esSaldoFavor = (m) => m === "Saldo a Favor";

    const pagadoCanal = redondear2(
      pagos
        .filter((p) => !esSaldoFavor(p.metodo))
        .reduce((acc, p) => acc + parsearNumeroConComa(p.monto), 0)
    );

    const vueltoCanal = (!esCredito && !esAbono)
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
    const esCredito = modoPagoEl.value === "credito";
    const esAbonoPend = esModoCalzado && modoPagoEl.value === "abono" && t.saldoPendienteCanal > 0.01;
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

    const esCredito = modoPagoEl.value === "credito";
    const esAbono = esModoCalzado && modoPagoEl.value === "abono";
    root.querySelector("#bloqueCreditoPos").classList.toggle("hidden", !esCredito);
    root.querySelector("#bloqueVueltoPos").classList.toggle("hidden", esCredito || esAbono);

    const hayEnvio = envioActivo && selModEnvioEl.value === "prepagado" && t.montoEnvioCanal > 0;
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

    const lineasEq = [];
    if (!esBs && monedasVisibles.includes("BS")) {
      lineasEq.push(`Equiv. Bs.: ${t.totalBsEquiv > 0 ? fmtBs(t.totalBsEquiv) : "Sin tasa"}`);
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
      if (tarifaVentaModo === "USDT" && tasas.bcvActiva > 0) {
        lineasEq.push(`Ref. BCV (${tasas.bcvActiva.toFixed(2)}): ${fmtBs(t.totalCanal * tasas.bcvActiva)}`);
      } else if (tarifaVentaModo === "BCV" && tasas.usdtActiva > 0) {
        lineasEq.push(`Ref. USDT (${tasas.usdtActiva.toFixed(2)}): ${formatearMilesComa(t.totalBsEquiv / tasas.usdtActiva)} USDT`);
      }
    }
    root.querySelector("#posEquivalentes").innerHTML = lineasEq.map((x) => `<div>${x}</div>`).join("");

    if (envioActivo && selModEnvioEl.value === "prepagado" && t.montoEnvioCanal > 0) {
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
      const monCred = monedaCreditoEl.value || "USDT";
      const saldoEnMonCred = convertirSaldoAUsdt(t.saldoPendienteCanal, monCred, tasas);
      const etqMon = monCred === "EUR_BCV" ? "EUR BCV" : (monCred === "USD_BCV" ? "USD BCV" : "USDT");
      restEl.textContent = `Saldo pendiente a crédito (${diasCreditoEl.value}d): ${formatearMilesComa(saldoEnMonCred)} ${etqMon}`;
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
        vueltoEl.textContent = `Vuelto a entregar: ${fmtC(t.vueltoCanal)} (${metodoVueltoEl.value})`;
      } else {
        vueltoEl.classList.add("hidden");
      }
    }

    actualizarAvisoPinPos(t);
  }

  function renderPagos() {
    const sim = simCanalActual();
    const esBs = esCanalEnBs();
    const unitLbl = esBs ? "Bs." : sim;

    pagosEl.innerHTML = pagos.map((p, idx) => {
      const esDig = esPagoDigital(p.metodo);
      const tieneCap = Boolean(p.captureObj?.dataUrl);
      const montoFmt = p.monto > 0 ? formatearMilesComa(p.monto) : "";

      return `
        <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
          <div class="grid grid-cols-12 gap-1.5 items-center">
            <div class="col-span-5">${filaTipoPagoHtml}</div>
            <div class="col-span-4 relative">
              <span class="absolute left-2 top-1/2 -translate-y-1/2 text-[10px] font-mono-ve font-bold text-slate-400">${unitLbl}</span>
              <input type="text" inputmode="decimal" data-idx="${idx}" value="${escaparHtml(montoFmt)}" placeholder="0,00" class="inp-pago-monto w-full bg-white border border-slate-300 rounded-lg pl-6 pr-1.5 py-1.5 text-xs font-mono-ve font-extrabold text-right" />
            </div>
            <div class="col-span-3 flex items-center gap-1">
              <input type="text" data-idx="${idx}" value="${escaparHtml(p.referencia || "")}" placeholder="Ref." class="inp-pago-ref w-full bg-white border border-slate-300 rounded-lg px-1.5 py-1.5 text-xs font-mono-ve" />
              ${pagos.length > 1 ? `<button type="button" data-idx="${idx}" class="btn-rm-pago text-rose-600 font-bold text-xs px-1 cursor-pointer">✕</button>` : ""}
            </div>
          </div>

          ${esCapturesActivos && esDig ? `
            <div class="flex items-center justify-between gap-2 pt-1 border-t border-slate-200/80">
              <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" data-idx="${idx}" class="inp-file-capture hidden" />
              <button type="button" data-idx="${idx}" class="btn-subir-capture px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer ${
                tieneCap
                  ? "bg-emerald-100 text-emerald-900 border border-emerald-300"
                  : "bg-amber-50 text-amber-900 border border-amber-300 hover:bg-amber-100"
              }">
                ${tieneCap ? `✓ Comprobante (${escaparHtml((p.captureObj.nombreArchivo || "archivo").slice(0, 22))})` : "📎 Adjuntar capture de pago"}
              </button>
              ${tieneCap ? `<button type="button" data-idx="${idx}" class="btn-quitar-capture text-[10px] font-bold text-rose-600 hover:underline cursor-pointer">Quitar</button>` : ""}
            </div>
          ` : ""}
        </div>
      `;
    }).join("");

    pagosEl.querySelectorAll(".sel-tipo-pago").forEach((sel, idx) => {
      sel.value = pagos[idx].metodo;
      sel.addEventListener("change", () => {
        pagos[idx].metodo = sel.value;
        if (!esPagoDigital(sel.value)) {
          pagos[idx].captureObj = null;
        }
        renderPagos();
        actualizarTotales();
      });
    });

    pagosEl.querySelectorAll(".inp-pago-monto").forEach((inp) => {
      inp.addEventListener("focus", () => fijarCursorAlFinal(inp));
      inp.addEventListener("click", () => fijarCursorAlFinal(inp));
      inp.addEventListener("input", () => {
        const idx = Number(inp.dataset.idx);
        const parsed = formatearTextoEnInputConComa(inp);
        pagos[idx].monto = parsed.valor;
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
        pagos.splice(Number(btn.dataset.idx), 1);
        renderPagos();
        actualizarTotales();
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
      // Al cambiar la tarifa global, limpiamos precios manuales para recalcular sobre la nueva lista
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
    filtroTallaPos = "";
    filtroColorPos = "";
    renderChipsFiltrosRapidos();
    renderResultados();
  });

  root.querySelector("#chipsTallasPos")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-ftalla]");
    if (!btn) return;
    filtroTallaPos = decodeURIComponent(btn.dataset.ftalla || "");
    renderChipsFiltrosRapidos();
    renderResultados();
  });

  root.querySelector("#chipsColoresPos")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-fcolor]");
    if (!btn) return;
    filtroColorPos = decodeURIComponent(btn.dataset.fcolor || "");
    renderChipsFiltrosRapidos();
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

    const parsed = formatearTextoEnInputConComa(e.target);
    const pLista = precioListaProducto(item.prod);
    item.precioManual = Math.abs(parsed.valor - pLista) <= 0.005 ? null : parsed.valor;

    const mod = esPrecioModificadoItem(item);
    e.target.className = `inp-cart-precio w-24 rounded-lg pl-6 pr-1.5 py-1 text-xs font-mono-ve font-extrabold text-right border outline-none ${
      mod ? "bg-amber-50 border-amber-400 text-amber-950" : "bg-white border-slate-300 text-slate-900 focus:border-slate-950"
    }`;

    const sim = simCanalActual();
    const esBs = esCanalEnBs();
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

  cliDocEl.addEventListener("input", () => {
    const docVal = normalizarDocumentoCliente(cliDocEl.value);
    const found = clientes.find((c) => normalizarDocumentoCliente(c.documento || c.id) === docVal);
    if (found && !cliNomEl.value.trim()) cliNomEl.value = found.nombre || "";
    actualizarBannerSaldoFavor();
    actualizarTotales();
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

  chkSaldoFavorEl.addEventListener("change", actualizarTotales);
  modoPagoEl.addEventListener("change", actualizarTotales);
  diasCreditoEl.addEventListener("change", actualizarTotales);
  monedaCreditoEl.addEventListener("change", actualizarTotales);
  metodoVueltoEl.addEventListener("change", actualizarTotales);

  root.querySelector("#btnAgregarPago").addEventListener("click", () => {
    const t = calcularTotalesActuales();
    const faltante = Math.max(0, redondear2(t.totalNetoCobrarCanal - t.pagadoCanal));
    pagos.push({
      metodo: esModoCalzado ? "Pago Móvil Bs." : "Efectivo USD",
      monto: faltante,
      referencia: "",
      captureObj: null
    });
    renderPagos();
  });

  root.querySelector("#btnIgualarTotalPos").addEventListener("click", () => {
    const t = calcularTotalesActuales();
    if (!pagos.length) {
      pagos = [{ metodo: esModoCalzado ? "Pago Móvil Bs." : "Efectivo USD", monto: t.totalNetoCobrarCanal, referencia: "", captureObj: null }];
    } else {
      pagos = [{ ...pagos[0], monto: t.totalNetoCobrarCanal }];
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

  function validarTasasDisponiblesParaOperacion(tasas, pagosConstruidos = [], envioObj = null) {
    const requiereBs =
      (!esModoCalzado && tarifaVentaModo === "BS") ||
      pagosConstruidos.some((p) => esMetodoBs(p.metodo) && (Number(p.montoBs || 0) > 0 || Number(p.montoCanal || 0) > 0)) ||
      (esModoCalzado && envioObj && envioObj.modalidadPagoEnvio === "prepagado" && Number(envioObj.montoEnvioCanal || 0) > 0 && tarifaVentaModo === "BCV");

    const requiereEur =
      (!esModoCalzado && tarifaVentaModo === "EUR") ||
      (esModoCalzado && tarifaVentaModo === "EUR") ||
      pagosConstruidos.some((p) => esMetodoEur(p.metodo) && (Number(p.montoEur || 0) > 0 || Number(p.montoCanal || 0) > 0));

    const requiereUsdt =
      (!esModoCalzado && tarifaVentaModo === "USDT") ||
      pagosConstruidos.some((p) => (esMetodoBs(p.metodo) || esMetodoEur(p.metodo)) && (Number(p.montoBs || 0) > 0 || Number(p.montoCanal || 0) > 0));

    const tasaBsReferencia = tarifaVentaModo === "EUR"
      ? Number(tasas.eurActiva || 0)
      : (tarifaVentaModo === "USDT" ? Number(tasas.usdtActiva || 0) : Number(tasas.bcvActiva || 0));

    if (requiereBs && tasaBsReferencia <= 0) {
      return "La tasa en bolívares no está disponible (en 0). Pulsa ↻ Tasas o verifica la conexión antes de cobrar en Bs.";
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

    const esCredito = modoPagoEl.value === "credito";
    const esAbono = esModoCalzado && modoPagoEl.value === "abono";
    const envioObj = construirObjetoEnvio(tasas);
    const ahoraTs = Date.now();

    const pagosConstruidos = [];
    const capturesParaGuardar = [];

    if (t.descFavor > 0.01) {
      pagosConstruidos.push({
        metodo: "Saldo a Favor",
        montoCanal: redondear2(t.descFavor),
        montoUsd: redondear2(t.descFavor),
        montoBs: 0,
        montoEur: 0,
        usdtAlCobro: redondear2(t.descFavor),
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

    const errTasa = validarTasasDisponiblesParaOperacion(tasas, pagosConstruidos, envioObj);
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
      return alert("Para emitir una venta a Crédito o con saldo pendiente debes ingresar una Cédula o RIF real del cliente.");
    }

    // ===== VERIFICACIÓN DE PIN (SOLO SI HUBO PRECIO MODIFICADO O ES CRÉDITO) =====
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
        motivosPin.push(`Crédito (${diasCreditoEl.value}d • pendiente ${fmtC(t.saldoPendienteCanal)})`);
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

        let saldoFavorFinal = saldoFavorPrev;
        if (t.descFavor > 0.01) {
          saldoFavorFinal = Math.max(0, redondear2(saldoFavorFinal - t.descFavor));
        }

        let vueltoEntregadoCanal = 0;
        let sobrepagoCanal = 0;

        if (!esCredito && !esAbono && t.vueltoCanal > 0.01) {
          if (metodoVueltoEl.value === "Saldo a favor" && esCliReal) {
            saldoFavorFinal = redondear2(saldoFavorFinal + t.vueltoCanal);
          } else {
            vueltoEntregadoCanal = t.vueltoCanal;
          }
        }

        if ((esCredito || esAbono) && t.sobrepagoCanal > 0.01) {
          sobrepagoCanal = t.sobrepagoCanal;
          if (esCliReal) saldoFavorFinal = redondear2(saldoFavorFinal + sobrepagoCanal);
        }

        for (const l of lecturas) {
          tx.set(l.pRef, {
            stockAlmacen: l.nuevoAlm,
            stockPlanta: l.nuevoPla,
            actualizadoEn: serverTimestamp()
          }, { merge: true });
        }

        const diasCred = esCredito ? (parseInt(diasCreditoEl.value, 10) || 15) : 0;
        const monCred = esCredito ? (monedaCreditoEl.value || "USDT") : "USDT";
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

        // Guardar captures en colección comprobantes dentro de la misma transacción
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
          saldoFavorAplicadoUsd: redondear2(t.descFavor),
          vueltoEntregadoCanal: redondear2(vueltoEntregadoCanal),
          vueltoEntregadoUsd: redondear2(vueltoEntregadoCanal),
          metodoVuelto: vueltoEntregadoCanal > 0.01 ? metodoVueltoEl.value : "",
          sobrepagoCanal: redondear2(sobrepagoCanal),
          sobrepagoUsd: redondear2(sobrepagoCanal),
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

        return { folioStr, notaDoc, seqNum, lecturas, saldoFavorFinal };
      });

      // Registrar en Bitácora si hubo modificación de precio o venta a crédito
      if (requierePinPrecio || requierePinCredito) {
        const cambiosAud = [];
        for (const it of resultado.notaDoc.items) {
          if (it.precioModificado) {
            const varLbl = [it.talla ? `T${it.talla}` : "", it.colorProducto || ""].filter(Boolean).join(" ");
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

      carrito = [];
      pagos = [{ metodo: esModoCalzado ? "Pago Móvil Bs." : "Efectivo USD", monto: 0, referencia: "", captureObj: null }];
      envioActivo = false;
      chkEnvioEl.checked = false;
      inpGuiaEl.value = "";
      inpDestinoEl.value = "";
      inpMontoEnvioEl.value = "0";
      inpDestEnvioEl.value = "";
      inpCedEnvioEl.value = "";
      inpTelEnvioEl.value = "";
      sincronizarUIEnvio();
      renderCarrito();
      renderPagos();
      actualizarBannerSaldoFavor();

      const fechaFmt = formatearFechaVE(resultado.notaDoc.fechaIso, resultado.notaDoc.creadoTs);
      const obsPartes = [];
      if (resultado.notaDoc.saldoFavorAplicadoUsd > 0.01) obsPartes.push(`Saldo a favor descontado: -${fmtC(resultado.notaDoc.saldoFavorAplicadoUsd)}.`);
      if (resultado.notaDoc.vueltoEntregadoUsd > 0.01) obsPartes.push(`Vuelto entregado: ${fmtC(resultado.notaDoc.vueltoEntregadoUsd)}.`);
      if (resultado.notaDoc.sobrepagoUsd > 0.01) obsPartes.push(`Acreditado a saldo a favor: +${fmtC(resultado.notaDoc.sobrepagoUsd)}.`);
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
      btnEmitir.textContent = "✓ Emitir Nota";
    }
  }

  async function guardarCotizacion() {
    if (!carrito.length) return alert("Agrega al menos un producto para generar la cotización.");

    const btnCot = root.querySelector("#btnGuardarCotizacion");
    if (btnCot.disabled) return;
    btnCot.disabled = true;
    btnCot.textContent = "Guardando...";

    try {
      const t = calcularTotalesActuales();
      const { tasas } = t;
      const esBs = esCanalEnBs();
      const cliDoc = normalizarDocumentoCliente(cliDocEl.value);
      const cliNombre = cliNomEl.value.trim() || "Consumidor Final";
      const cliExistente = buscarClientePorDocONombre();
      const clienteId = cliExistente?.id || (cliDoc !== "V-00000000" ? cliDoc : `CLI-${Date.now()}`);

      const ahoraTs = Date.now();
      const fechaIso = obtenerFechaLocalIso(ahoraTs);
      const validezDias = 3;
      const venceIso = sumarDiasIsoLocal(validezDias, ahoraTs);
      const expiraTs = ahoraTs + EXPIRACION_COT_MS;

      const itemsCot = carrito.map((item) => ({
        prodId: item.prod.id,
        codigo: item.prod.codigo || item.prod.id,
        descripcion: item.prod.descripcion || "",
        talla: item.prod.talla || "",
        colorProducto: item.prod.colorProducto || "",
        cantidad: item.cantidad,
        precioListaCanal: precioListaProducto(item.prod),
        precioCanal: precioEfectivoItem(item),
        precioUsd: precioEfectivoEnUsdBase(item, tasas),
        costoUsd: costoUnitarioEnUsdBase(item.prod),
        origen: origenItemVenta(item.prod)
      }));

      const resultado = await runTransaction(db, async (tx) => {
        const empSnap = await tx.get(refs.empresaRef);
        const empData = empSnap.exists() ? empSnap.data() : (state.empresa || {});
        const seqNum = Math.max(1, Number(empData?.correlativos?.cotizacion || 1));
        const folioStr = formatearCorrelativo(seqNum);
        const cotId = `COT-${folioStr}`;

        const cotDoc = {
          id: cotId,
          folio: folioStr,
          fechaIso,
          creadoTs: ahoraTs,
          validezDias,
          venceIso,
          expiraTs,
          tarifaVentaModo,
          monedaCanal: esBs ? "BS" : (tarifaVentaModo === "EUR" ? "EUR" : "USD"),
          monedas: monedasVisibles,
          cliente: {
            id: clienteId,
            documento: cliDoc,
            nombre: cliNombre
          },
          items: itemsCot,
          subtotalProductosCanal: t.subtotalProdCanal,
          montoEnvioCanal: t.montoEnvioCanal,
          totalCanal: t.totalCanal,
          subtotalProductosUsd: t.subtotalProdUsd,
          montoEnvioUsd: t.montoEnvioUsd,
          totalUsd: t.totalUsd,
          totalBsEquiv: t.totalBsEquiv,
          tasaBcvUsada: Number(tasas.bcvActiva || 0),
          tasaUsdtUsada: Number(tasas.usdtActiva || 0),
          tasaEurUsada: Number(tasas.eurActiva || 0),
          modoTasaBCV: state.modoTasaBCV || "hoy",
          etiquetaTasaBcv: resolverEtiquetaBcvActual(state),
          creadoPor: state.sesion?.usuario || "Administrador",
          creadoEn: serverTimestamp()
        };

        tx.set(doc(refs.cotizaciones(), cotId), cotDoc);
        tx.set(refs.empresaRef, {
          correlativos: {
            ...(empData?.correlativos || {}),
            cotizacion: seqNum + 1
          }
        }, { merge: true });

        return { folioStr, cotDoc };
      });

      const fechaFmt = formatearFechaVE(resultado.cotDoc.fechaIso, resultado.cotDoc.creadoTs);
      const venceFmt = formatearFechaVE(venceIso);

      abrirPdfDocumento("cotizacion", resultado.cotDoc, {
        tipo: "COTIZACIÓN",
        esCotizacion: true,
        validezDias,
        venceFechaTxt: venceFmt,
        folio: resultado.folioStr,
        empresa: state.empresa || {},
        cliente: resultado.cotDoc.cliente,
        items: resultado.cotDoc.items,
        subtotalProductosUsd: esModoCalzado ? resultado.cotDoc.subtotalProductosCanal : resultado.cotDoc.subtotalProductosUsd,
        montoEnvioUsd: esModoCalzado ? resultado.cotDoc.montoEnvioCanal : resultado.cotDoc.montoEnvioUsd,
        totalUsd: esModoCalzado ? resultado.cotDoc.totalCanal : resultado.cotDoc.totalUsd,
        tarifaVentaModo,
        monedas: monedasVisibles,
        tasas: {
          ...tasas,
          etiquetaBcv: resolverEtiquetaBcvActual(state)
        },
        pagos: [],
        envio: null,
        fecha: fechaFmt,
        observaciones: `Cotización válida por ${validezDias} días (hasta ${venceFmt}). Sujeta a disponibilidad de inventario y tasas vigentes al momento del pago.`
      });
    } catch (err) {
      alert("Error guardando cotización: " + err.message);
    } finally {
      btnCot.disabled = false;
      btnCot.textContent = "📄 Cotización (3d)";
    }
  }

  root.querySelector("#btnEmitirNota").addEventListener("click", emitirNota);
  root.querySelector("#btnGuardarCotizacion").addEventListener("click", guardarCotizacion);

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

    if (cot.cliente?.documento && cot.cliente.documento !== "V-00000000") {
      cliDocEl.value = cot.cliente.documento;
    }
    if (cot.cliente?.nombre && cot.cliente.nombre !== "Consumidor Final") {
      cliNomEl.value = cot.cliente.nombre;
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
      renderChipsFiltrosRapidos();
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
        renderChipsFiltrosRapidos();
        renderResultados();
        renderCarrito();
        actualizarBannerSaldoFavor();
      })
    : null;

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
