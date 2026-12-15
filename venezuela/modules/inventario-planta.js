// venezuela/modules/inventario-planta.js
import {
  db,
  getTenantRefs,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  runTransaction,
  normalizarIdVE,
  serverTimestamp,
  obtenerFechaLocalIso,
  procesarArchivoComprobante
} from "../core/db.js";
import { abrirDocumentoPDF } from "./documentos-pdf.js";

const METODOS_PAGO = [
  "Efectivo USD",
  "Pago Móvil Bs.",
  "Transferencia Bs.",
  "Zelle",
  "Binance USDT",
  "Punto de Venta Bs.",
  "Efectivo Bs."
];

const AGENCIAS_ENVIO = [
  "MRW",
  "Zoom",
  "Tealca",
  "Delivery Local"
];

function escaparHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

function tieneAbonosRegistrados(n) {
  return (Array.isArray(n?.abonos) && n.abonos.length > 0) || Number(n?.totalAbonadoUsd || 0) > 0.01;
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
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

  const lblAlm = usaDobleInventario ? (esModoCalzado ? "Tienda" : "Almacén") : "Inventario";
  const lblPla = esModoCalzado ? "Depósito" : "Planta";

  root.innerHTML = `
    <div class="space-y-4 max-w-6xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Ventas Realizadas / Notas de Entrega</h1>
          <p class="text-xs text-slate-500">Consulta notas emitidas en vivo, revisa comprobantes de pago, genera PDF o gestiona guías de envío.</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <input id="busqNotas" type="text" placeholder="Buscar folio, cliente, RIF, ref. o guía..." class="bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold" />
          <button id="btnRecargarNotas" type="button" class="px-3 py-2 rounded-xl bg-slate-950 text-white text-xs font-extrabold cursor-pointer">
            ↻ Sincronizar
          </button>
        </div>
      </div>

      <div id="barraFiltrosRapidos" class="${(esEnviosActivos || esCapturesActivos) ? "" : "hidden "}flex flex-wrap items-center gap-1.5">
        <button type="button" data-frapido="todas" class="btn-filtro-rapido px-3 py-1.5 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer">
          Todas las notas
        </button>
        ${esCapturesActivos ? `
          <button type="button" data-frapido="sin_capture" class="btn-filtro-rapido px-3 py-1.5 rounded-full text-[11px] font-extrabold bg-white border border-amber-300 text-amber-900 cursor-pointer">
            🟡 Pagadas sin comprobante
          </button>
          <button type="button" data-frapido="con_capture" class="btn-filtro-rapido px-3 py-1.5 rounded-full text-[11px] font-extrabold bg-white border border-emerald-300 text-emerald-900 cursor-pointer">
            🟢 Con comprobante
          </button>
        ` : ""}
        ${esEnviosActivos ? `
          <button type="button" data-frapido="con_envio" class="btn-filtro-rapido px-3 py-1.5 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer">
            🚚 Con Delivery / Envío
          </button>
          <button type="button" data-frapido="sin_guia" class="btn-filtro-rapido px-3 py-1.5 rounded-full text-[11px] font-extrabold bg-white border border-indigo-300 text-indigo-900 cursor-pointer">
            ⏳ Pendientes de Guía
          </button>
        ` : ""}
      </div>

      <div id="panelEditarNota" class="hidden ve-card border-2 border-sky-400 bg-sky-50/40 p-4 space-y-3">
        <div class="flex items-center justify-between gap-2 border-b border-sky-200 pb-2">
          <div>
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-sky-900">Edición en Jornada Activa</div>
            <h2 id="titEditarNota" class="text-sm font-extrabold text-slate-950">Editando Nota #---</h2>
          </div>
          <button id="btnCerrarEditarNota" type="button" class="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-xs font-extrabold cursor-pointer">
            ✕ Cancelar
          </button>
        </div>

        <div id="listaItemsEditar" class="space-y-2 max-h-72 overflow-y-auto"></div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-sky-200">
          <div>
            <label class="text-[10px] font-extrabold text-slate-600 block">Condición</label>
            <select id="editCondicion" class="w-full bg-white border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-bold">
              <option value="contado">Contado</option>
              <option value="credito">Crédito</option>
            </select>
          </div>
          <div>
            <label class="text-[10px] font-extrabold text-slate-600 block">Días Crédito</label>
            <input id="editDiasCredito" type="number" min="1" max="365" value="15" class="w-full bg-white border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-mono-ve font-bold" />
          </div>
          <div class="text-right">
            <div class="text-[10px] font-extrabold text-slate-500">NUEVO TOTAL USD</div>
            <div id="editTotalUsd" class="text-base font-mono-ve font-extrabold text-slate-950">$0.00</div>
            <div id="editNetoMeta" class="text-[10px] font-mono-ve font-bold text-slate-600"></div>
          </div>
        </div>

        <div class="space-y-1.5 pt-2 border-t border-sky-200">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-[11px] font-extrabold text-slate-700">Pagos / Abonos</span>
            <div class="flex items-center gap-2">
              <button id="btnIgualarPagoEdit" type="button" class="px-2 py-1 rounded-lg bg-white border border-sky-300 text-[10px] font-extrabold text-sky-900 cursor-pointer">
                Igualar pago al total
              </button>
              <button id="btnAddPagoEdit" type="button" class="text-[11px] font-extrabold text-sky-900 hover:underline cursor-pointer">+ Agregar pago</button>
            </div>
          </div>
          <div id="editPagosLista" class="space-y-1.5"></div>
          <div id="editEstadoPagos" class="flex justify-between text-[11px] font-bold pt-1">
            <span id="editLblRestante" class="text-slate-600">Restante por cubrir:</span>
            <span id="editValRestante" class="font-mono-ve text-emerald-700">$0.00</span>
          </div>

          <div id="editPanelExcedente" class="hidden p-2.5 rounded-xl bg-amber-50 border border-amber-300 space-y-2">
            <div class="flex items-center justify-between text-[11px]">
              <span class="font-extrabold text-amber-950">Excedente en pagos:</span>
              <span id="editExcedenteUsd" class="font-mono-ve font-extrabold text-amber-900">$0.00</span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              <button type="button" id="btnEditExcVuelto" class="py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-sky-700 text-white cursor-pointer">
                💵 Devolver vuelto (ajustar pago)
              </button>
              <button type="button" id="btnEditExcFavor" class="py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer">
                💾 Dejar Saldo a Favor
              </button>
            </div>
          </div>
        </div>

        <div class="flex justify-end gap-2 pt-2">
          <button id="btnGuardarEdicionNota" type="button" class="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">
            ✓ Guardar Cambios en la Nota
          </button>
        </div>
      </div>

      <div id="listaNotas" class="space-y-2.5">
        <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">Cargando notas...</div>
      </div>
    </div>

    <div id="modalGestionEnvio" class="hidden fixed inset-0 z-[75] bg-slate-950/55 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-2 sm:p-4">
      <div class="bg-white w-full max-w-lg max-h-[90vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-center justify-between gap-2">
          <div>
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-indigo-700">Logística y Tracking</div>
            <h3 id="titModalEnvio" class="text-sm font-extrabold text-slate-950">Envío Nota #---</h3>
          </div>
          <button type="button" id="btnCerrarModalEnvio" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer">✕</button>
        </div>

        <form id="formGestionEnvio" class="p-4 space-y-3 overflow-y-auto flex-1 text-xs">
          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Tipo de Entrega</label>
              <select id="envTipo" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 font-bold">
                <option value="nacional">🚚 Envío Nacional</option>
                <option value="delivery">🛵 Delivery Local</option>
              </select>
            </div>
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Agencia / Courier</label>
              <select id="envAgencia" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 font-extrabold">
                ${AGENCIAS_ENVIO.map((ag) => `<option value="${ag}">${ag}</option>`).join("")}
              </select>
            </div>
          </div>

          <div>
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Estado / Ciudad / Oficina o Zona *</label>
            <input id="envDestino" type="text" required placeholder="Ej: Valencia, Carabobo - Oficina MRW El Viñedo" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 font-bold" />
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Quien Recibe *</label>
              <input id="envDestinatario" type="text" required placeholder="Nombre completo" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 font-bold" />
            </div>
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Cédula / RIF</label>
              <input id="envCedula" type="text" placeholder="V-12345678" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 font-bold uppercase" />
            </div>
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Teléfono</label>
              <input id="envTelefono" type="text" placeholder="0414-0000000" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 font-bold" />
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Modalidad Flete</label>
              <select id="envModalidad" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 font-bold">
                <option value="cod">Cobro a Destino (COD)</option>
                <option value="prepagado">Flete Prepagado</option>
                <option value="incluido">Incluido / Cortesía</option>
              </select>
            </div>
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Estado del Despacho</label>
              <select id="envEstado" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 font-extrabold">
                <option value="por_despachar">⏳ Por despachar</option>
                <option value="enviado">🚚 Enviado / En tránsito</option>
                <option value="entregado">✅ Entregado al cliente</option>
              </select>
            </div>
          </div>

          <div class="p-3 rounded-xl bg-indigo-50/70 border border-indigo-200 space-y-1.5">
            <label class="text-[10px] font-extrabold uppercase text-indigo-950 block">N° de Guía / Tracking</label>
            <input id="envGuia" type="text" placeholder="Ej: 080012345678" class="w-full bg-white border border-indigo-300 rounded-xl px-3 py-2 font-mono-ve text-sm font-extrabold uppercase tracking-wider" />
            <p class="text-[10px] text-indigo-800 font-semibold">Al guardar un número de guía, el estado pasa automáticamente a "Enviado" si estaba pendiente.</p>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200">
            <button type="button" id="btnCopiarDatosEnvio" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-extrabold cursor-pointer">
              📋 Copiar para WhatsApp
            </button>
            <div class="flex items-center gap-2">
              <button type="button" id="btnCancelarModalEnvio" class="px-3 py-2 rounded-xl bg-white border border-slate-300 text-slate-700 font-bold cursor-pointer">
                Cerrar
              </button>
              <button id="btnGuardarEnvio" type="submit" class="px-4 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white font-extrabold cursor-pointer">
                ✓ Guardar Envío
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>

    <div id="modalCapturesNota" class="hidden fixed inset-0 z-[80] bg-slate-950/65 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-2 sm:p-4">
      <div class="bg-white w-full max-w-2xl max-h-[92vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700">Comprobantes de Pago</div>
            <h3 id="titModalCaptures" class="text-sm font-extrabold text-slate-950 truncate">Nota #---</h3>
          </div>
          <button type="button" id="btnCerrarModalCaptures" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>

        <div class="p-4 space-y-3 overflow-y-auto flex-1 text-xs">
          <div id="listaPagosCaptures" class="space-y-2"></div>

          <div id="visorArchivoCapture" class="hidden p-3 rounded-2xl bg-slate-100 border border-slate-300 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <span id="lblVisorCaptureNombre" class="text-[11px] font-extrabold text-slate-800 truncate">Comprobante</span>
              <a id="btnDescargarCapture" href="#" download="comprobante" class="px-2.5 py-1 rounded-lg bg-slate-950 text-white text-[10px] font-extrabold">
                ⬇ Descargar
              </a>
            </div>
            <div id="contVisorCaptureMedia" class="flex items-center justify-center"></div>
          </div>
        </div>
      </div>
    </div>
  `;

  let notas = [];
  let catalogo = [];
  let filtroRapido = "todas";
  let notaEnEdicion = null;
  let itemsEdicion = [];
  let pagosEdicion = [];
  let modoExcedenteEdit = "vuelto";
  let guardandoEdicion = false;
  let notaEnvioActivo = null;
  let notaCapturesActiva = null;
  const cacheComprobantes = new Map();

  const modalEnvio = root.querySelector("#modalGestionEnvio");
  const modalCaptures = root.querySelector("#modalCapturesNota");

  function esEditableHoy(n) {
    if (!n || n.anulada || n.cierreId || tieneAbonosRegistrados(n)) return false;
    const hoyLocal = obtenerFechaLocalIso();
    const jornadaActiva = state.empresa?.jornadaActivaId || hoyLocal;
    if (n.jornadaId && jornadaActiva) {
      return n.jornadaId === jornadaActiva;
    }
    return (n.fechaIso || "") === hoyLocal;
  }

  function clasificarEstadoCaptureNota(n) {
    const pagos = Array.isArray(n?.pagos) ? n.pagos : [];
    const totalPagado = pagos.reduce((acc, p) => acc + Number(p.montoUsd || 0), 0);
    const saldoPend = Number(n?.saldoPendienteUsd || 0);
    const conCap = pagos.filter((p) => Boolean(p.comprobanteId || p.tieneCapture)).length;

    if (conCap > 0) {
      return {
        estado: "con_capture",
        conCap,
        totalPagos: pagos.length,
        badgeHtml: `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900">🟢 Con comprobante (${conCap})</span>`
      };
    }

    if (totalPagado > 0.01 || saldoPend <= 0.01) {
      return {
        estado: "sin_capture",
        conCap: 0,
        totalPagos: pagos.length,
        badgeHtml: `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">🟡 Sin comprobante</span>`
      };
    }

    return {
      estado: "sin_pago",
      conCap: 0,
      totalPagos: pagos.length,
      badgeHtml: `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">🔴 Sin pago adjunto</span>`
    };
  }

  function calcularResumenEdicion() {
    const subtotalProdUsd = Number(
      itemsEdicion.reduce((acc, it) => acc + Number(it.cantidad || 0) * Number(it.precioUsd || 0), 0).toFixed(2)
    );
    const cargoEnvioFijo = Number(notaEnEdicion?.montoEnvioUsd || 0);
    const totalUsd = Number((subtotalProdUsd + cargoEnvioFijo).toFixed(2));
    const docCli = normalizarIdVE(notaEnEdicion?.cliente?.documento || "");
    const esClienteReal = Boolean(docCli && docCli !== "V-00000000");
    const descFavorPrevio = Number(notaEnEdicion?.saldoFavorAplicadoUsd || 0);
    const descFavorNuevo = esClienteReal ? Math.min(descFavorPrevio, totalUsd) : 0;
    const objetivoHoy = Math.max(0, Number((totalUsd - descFavorNuevo).toFixed(2)));
    const pagadoHoy = Number(pagosEdicion.reduce((acc, p) => acc + Number(p.montoUsd || 0), 0).toFixed(2));
    const restante = Math.max(0, Number((objetivoHoy - pagadoHoy).toFixed(2)));
    const excedente = Math.max(0, Number((pagadoHoy - objetivoHoy).toFixed(2)));
    const esCre = root.querySelector("#editCondicion").value === "credito";

    root.querySelector("#editTotalUsd").textContent = `$${totalUsd.toFixed(2)}`;
    const partesMeta = [];
    if (cargoEnvioFijo > 0.005) partesMeta.push(`Incluye envío: $${cargoEnvioFijo.toFixed(2)}`);
    if (descFavorNuevo > 0.01) partesMeta.push(`Saldo a favor: -$${descFavorNuevo.toFixed(2)} • Neto: $${objetivoHoy.toFixed(2)}`);
    root.querySelector("#editNetoMeta").textContent = partesMeta.join(" • ");

    root.querySelector("#editLblRestante").textContent = esCre ? "Quedará a crédito:" : "Restante por cubrir:";
    const valRestEl = root.querySelector("#editValRestante");
    valRestEl.textContent = `$${restante.toFixed(2)}`;
    valRestEl.className = esCre
      ? "font-mono-ve text-amber-800"
      : (restante <= 0.01 ? "font-mono-ve text-emerald-700" : "font-mono-ve text-rose-600");

    const panelExc = root.querySelector("#editPanelExcedente");
    const btnExcVuelto = root.querySelector("#btnEditExcVuelto");
    const btnExcFavor = root.querySelector("#btnEditExcFavor");

    if (excedente > 0.01) {
      if (!esClienteReal) modoExcedenteEdit = "vuelto";
      root.querySelector("#editExcedenteUsd").textContent = `$${excedente.toFixed(2)}`;
      btnExcFavor.classList.toggle("hidden", !esClienteReal);
      if (modoExcedenteEdit === "vuelto") {
        btnExcVuelto.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-sky-700 text-white cursor-pointer";
        btnExcFavor.className = `${esClienteReal ? "" : "hidden "}py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer`;
      } else {
        btnExcFavor.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-emerald-700 text-white cursor-pointer";
        btnExcVuelto.className = "py-1.5 px-2 rounded-lg text-[11px] font-extrabold bg-white border border-sky-300 text-sky-900 cursor-pointer";
      }
      panelExc.classList.remove("hidden");
    } else {
      panelExc.classList.add("hidden");
    }

    return {
      subtotalProdUsd,
      cargoEnvioFijo,
      totalUsd,
      docCli,
      esClienteReal,
      descFavorPrevio,
      descFavorNuevo,
      objetivoHoy,
      pagadoHoy,
      restante,
      excedente,
      esCre
    };
  }

  root.querySelector("#btnEditExcVuelto").addEventListener("click", () => {
    modoExcedenteEdit = "vuelto";
    calcularResumenEdicion();
  });

  root.querySelector("#btnEditExcFavor").addEventListener("click", () => {
    modoExcedenteEdit = "favor";
    calcularResumenEdicion();
  });

  root.querySelector("#btnIgualarPagoEdit").addEventListener("click", () => {
    const res = calcularResumenEdicion();
    if (!pagosEdicion.length) {
      pagosEdicion = [{ metodo: "Efectivo USD", montoUsd: res.objetivoHoy, referencia: "" }];
    } else {
      pagosEdicion = [{ ...pagosEdicion[0], montoUsd: res.objetivoHoy }];
    }
    renderPagosEdicion();
  });

  function renderItemsEdicion() {
    const cont = root.querySelector("#listaItemsEditar");
    if (!itemsEdicion.length) {
      cont.innerHTML = `<div class="text-xs text-rose-700 font-bold py-3 text-center">La nota debe tener al menos 1 ítem.</div>`;
      calcularResumenEdicion();
      return;
    }

    cont.innerHTML = itemsEdicion.map((it, idx) => `
      <div class="p-2.5 rounded-xl bg-white border border-slate-200 flex flex-wrap items-center justify-between gap-2" data-eidx="${idx}">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5 flex-wrap">
            <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(it.codigo || it.id)}</span>
            ${it.talla ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-900">Talla: ${escaparHtml(it.talla)}</span>` : ""}
            ${it.colorProducto ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-100 text-pink-900">${escaparHtml(it.colorProducto)}</span>` : ""}
            ${usaDobleInventario ? `
              <span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full ${
                it.origen === "planta" ? "bg-sky-100 text-sky-900" : "bg-emerald-100 text-emerald-800"
              }">${(it.origen === "planta" ? lblPla : lblAlm).toUpperCase()}</span>
            ` : ""}
          </div>
          <div class="text-[11px] font-semibold text-slate-600 truncate">${escaparHtml(it.descripcion || "")}</div>
        </div>
        <div class="flex items-center gap-1.5">
          <label class="text-[10px] font-bold text-slate-500">Cant:</label>
          <input type="number" min="1" value="${it.cantidad}" class="inp-ecant w-16 bg-slate-50 border border-slate-300 rounded-lg px-1.5 py-1 text-xs font-mono-ve font-extrabold text-center" />
          <label class="text-[10px] font-bold text-slate-500">$/u:</label>
          <input type="text" inputmode="numeric" value="${Number(it.precioUsd || 0).toFixed(2)}" class="inp-eprec w-20 bg-slate-50 border border-slate-300 rounded-lg px-1.5 py-1 text-xs font-mono-ve font-bold text-right" />
          <button type="button" class="btn-erm-item text-xs font-bold text-rose-600 px-1.5 cursor-pointer">✕</button>
        </div>
      </div>
    `).join("");
    calcularResumenEdicion();
  }

  function renderPagosEdicion() {
    const cont = root.querySelector("#editPagosLista");
    cont.innerHTML = pagosEdicion.map((p, idx) => `
      <div class="flex items-center gap-1.5" data-epidx="${idx}">
        <select class="sel-emet flex-1 min-w-0 bg-white border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-bold">
          ${METODOS_PAGO.map((m) => `<option value="${m}" ${p.metodo === m ? "selected" : ""}>${m}</option>`).join("")}
        </select>
        <input type="text" value="${escaparHtml(p.referencia || "")}" placeholder="Ref." class="inp-epref w-16 bg-white border border-slate-300 rounded-lg px-1.5 py-1.5 text-[11px] font-mono-ve font-bold" />
        <input type="text" inputmode="numeric" value="${Number(p.montoUsd || 0).toFixed(2)}" class="inp-epmonto w-24 bg-white border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-mono-ve font-bold text-right" />
        ${pagosEdicion.length > 1 ? `<button type="button" class="btn-erm-pago text-xs font-bold text-rose-600 px-1 cursor-pointer">✕</button>` : ""}
      </div>
    `).join("");
    calcularResumenEdicion();
  }

  function abrirEdicionNota(n) {
    if (!esEditableHoy(n)) {
      return alert("Solo se pueden editar notas de la jornada activa sin cerrar, sin anular y sin abonos registrados.");
    }
    notaEnEdicion = n;
    itemsEdicion = (n.items || []).map((it) => {
      const pid = it.prodId || it.id;
      const prodCat = catalogo.find((c) => c.id === pid);
      const costoRef = Number(it.costoUsd || 0) > 0 ? Number(it.costoUsd) : Number(prodCat?.costoUsd || 0);
      return { ...it, costoUsd: costoRef };
    });
    pagosEdicion = (n.pagos && n.pagos.length)
      ? n.pagos.map((p) => ({ ...p }))
      : [{ metodo: "Efectivo USD", montoUsd: 0, referencia: "" }];
    modoExcedenteEdit = Number(n.sobrepagoUsd || 0) > 0.01 ? "favor" : "vuelto";

    root.querySelector("#titEditarNota").textContent = `Editando Nota #${n.folio || n.id} (${n.cliente?.nombre || "Consumidor Final"})`;
    root.querySelector("#editCondicion").value = n.esCredito ? "credito" : "contado";
    root.querySelector("#editDiasCredito").value = Number(n.diasCredito || 15);
    root.querySelector("#panelEditarNota").classList.remove("hidden");
    renderItemsEdicion();
    renderPagosEdicion();
    root.querySelector("#panelEditarNota").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function cerrarEdicionNota() {
    notaEnEdicion = null;
    itemsEdicion = [];
    pagosEdicion = [];
    modoExcedenteEdit = "vuelto";
    root.querySelector("#panelEditarNota").classList.add("hidden");
  }

  root.querySelector("#btnCerrarEditarNota").addEventListener("click", cerrarEdicionNota);
  root.querySelector("#editCondicion").addEventListener("change", calcularResumenEdicion);

  root.querySelector("#listaItemsEditar").addEventListener("focusin", (e) => {
    if (e.target.classList.contains("inp-eprec")) fijarCursorAlFinal(e.target);
  });

  root.querySelector("#listaItemsEditar").addEventListener("input", (e) => {
    const row = e.target.closest("[data-eidx]");
    if (!row) return;
    const idx = Number(row.dataset.eidx);
    if (e.target.classList.contains("inp-ecant")) {
      itemsEdicion[idx].cantidad = Math.max(1, parseInt(e.target.value, 10) || 1);
    } else if (e.target.classList.contains("inp-eprec")) {
      itemsEdicion[idx].precioUsd = formatearEntradaMoneda(e.target);
    }
    calcularResumenEdicion();
  });

  root.querySelector("#listaItemsEditar").addEventListener("click", (e) => {
    if (e.target.classList.contains("inp-eprec")) {
      fijarCursorAlFinal(e.target);
      return;
    }
    if (!e.target.closest(".btn-erm-item")) return;
    const row = e.target.closest("[data-eidx]");
    if (!row) return;
    itemsEdicion.splice(Number(row.dataset.eidx), 1);
    renderItemsEdicion();
  });

  root.querySelector("#editPagosLista").addEventListener("focusin", (e) => {
    if (e.target.classList.contains("inp-epmonto")) fijarCursorAlFinal(e.target);
  });

  root.querySelector("#editPagosLista").addEventListener("change", (e) => {
    const row = e.target.closest("[data-epidx]");
    if (!row) return;
    const idx = Number(row.dataset.epidx);
    if (e.target.classList.contains("sel-emet")) pagosEdicion[idx].metodo = e.target.value;
  });

  root.querySelector("#editPagosLista").addEventListener("input", (e) => {
    const row = e.target.closest("[data-epidx]");
    if (!row) return;
    const idx = Number(row.dataset.epidx);
    if (e.target.classList.contains("inp-epmonto")) {
      pagosEdicion[idx].montoUsd = formatearEntradaMoneda(e.target);
      calcularResumenEdicion();
    } else if (e.target.classList.contains("inp-epref")) {
      pagosEdicion[idx].referencia = e.target.value.trim();
    }
  });

  root.querySelector("#editPagosLista").addEventListener("click", (e) => {
    if (e.target.classList.contains("inp-epmonto")) {
      fijarCursorAlFinal(e.target);
      return;
    }
    if (!e.target.closest(".btn-erm-pago")) return;
    const row = e.target.closest("[data-epidx]");
    if (!row) return;
    pagosEdicion.splice(Number(row.dataset.epidx), 1);
    renderPagosEdicion();
  });

  root.querySelector("#btnAddPagoEdit").addEventListener("click", () => {
    if (pagosEdicion.length >= 4) return alert("Máximo 4 formas de pago.");
    const res = calcularResumenEdicion();
    pagosEdicion.push({ metodo: "Pago Móvil Bs.", montoUsd: res.restante, referencia: "" });
    renderPagosEdicion();
  });

  function construirItemsEdicionClasificados() {
    const oldAlmPorProd = new Map();
    for (const oldIt of notaEnEdicion?.items || []) {
      const pid = oldIt.prodId || oldIt.id;
      if (!pid) continue;
      if (usaDobleInventario && oldIt.origen !== "almacen") continue;
      oldAlmPorProd.set(pid, (oldAlmPorProd.get(pid) || 0) + Number(oldIt.cantidad || 0));
    }

    const dispAlmRestantePorProd = new Map();
    for (const p of catalogo) {
      dispAlmRestantePorProd.set(p.id, Math.max(0, Number(p.stockAlmacen || 0)) + (oldAlmPorProd.get(p.id) || 0));
    }

    const itemsFinales = [];
    const avisosDivision = [];

    for (const it of itemsEdicion) {
      const pid = it.prodId || it.id;
      const cant = Math.max(1, Number(it.cantidad || 1));
      const prodCat = catalogo.find((c) => c.id === pid);
      const costoSeguro = Number(it.costoUsd || 0) > 0 ? Number(it.costoUsd) : Number(prodCat?.costoUsd || 0);

      if (!usaDobleInventario) {
        const disp = pid && dispAlmRestantePorProd.has(pid) ? dispAlmRestantePorProd.get(pid) : null;
        if (disp !== null && cant > disp) {
          avisosDivision.push(`${it.codigo || pid}: editando a ${cant} und (máximo disponible: ${disp} und)`);
        }
        if (disp !== null) dispAlmRestantePorProd.set(pid, Math.max(0, disp - cant));
        itemsFinales.push({ ...it, costoUsd: costoSeguro, cantidad: cant, origen: "almacen" });
        continue;
      }

      if (it.origen === "almacen" && pid && dispAlmRestantePorProd.has(pid)) {
        const disp = dispAlmRestantePorProd.get(pid);
        if (cant > disp) {
          if (disp > 0) {
            const cantPlanta = cant - disp;
            itemsFinales.push({ ...it, costoUsd: costoSeguro, cantidad: disp, origen: "almacen" });
            itemsFinales.push({ ...it, costoUsd: costoSeguro, cantidad: cantPlanta, origen: "planta" });
            dispAlmRestantePorProd.set(pid, 0);
            avisosDivision.push(`${it.codigo || pid}: ${disp} und ${lblAlm} + ${cantPlanta} und ${lblPla}`);
          } else {
            itemsFinales.push({ ...it, costoUsd: costoSeguro, cantidad: cant, origen: "planta" });
            avisosDivision.push(`${it.codigo || pid}: ${cant} und ${lblPla} (sin stock extra en ${lblAlm})`);
          }
        } else {
          itemsFinales.push({ ...it, costoUsd: costoSeguro, cantidad: cant, origen: "almacen" });
          dispAlmRestantePorProd.set(pid, disp - cant);
        }
      } else {
        itemsFinales.push({ ...it, costoUsd: costoSeguro, cantidad: cant, origen: it.origen || "almacen" });
      }
    }

    return { itemsFinales, avisosDivision };
  }

  root.querySelector("#btnGuardarEdicionNota").addEventListener("click", async () => {
    if (guardandoEdicion || !notaEnEdicion) return;
    if (!itemsEdicion.length) return alert("Agrega al menos un producto a la nota.");
    if (!esEditableHoy(notaEnEdicion)) {
      return alert("Esta nota ya no pertenece a la jornada activa, está cerrada o ya tiene abonos.");
    }

    const { itemsFinales, avisosDivision } = construirItemsEdicionClasificados();
    if (avisosDivision.length) {
      const msgDiv = usaDobleInventario
        ? `Al aumentar cantidades se supera el stock físico de ${lblAlm}:\n\n• ${avisosDivision.join("\n• ")}\n\n¿Guardar dividiendo el excedente hacia ${lblPla}?`
        : `⚠️ Stock registrado insuficiente:\n\n• ${avisosDivision.join("\n• ")}\n\nEl stock quedará en 0. ¿Guardar cambios de todas formas?`;
      if (!confirm(msgDiv)) return;
    }

    const res = calcularResumenEdicion();
    const { subtotalProdUsd, totalUsd, docCli, esClienteReal, descFavorNuevo, restante, excedente, esCre } = res;
    const diasCre = Math.max(1, parseInt(root.querySelector("#editDiasCredito").value, 10) || 15);
    const tasa = Number(notaEnEdicion.tasaBcvUsada || state.tasas?.bcvHoy || 0);

    if (!esCre && restante > 0.01) {
      return alert(`Faltan $${restante.toFixed(2)} por cubrir o cambia la condición a Crédito.`);
    }
    if (esCre && restante > 0.01 && !esClienteReal) {
      return alert("Para dejar saldo a Crédito la nota debe tener una Cédula o RIF real.");
    }

    let pagosLimpios = pagosEdicion
      .filter((p) => Number(p.montoUsd) > 0 || Boolean(p.comprobanteId))
      .map((p) => ({
        metodo: p.metodo,
        montoUsd: Number(Number(p.montoUsd || 0).toFixed(2)),
        montoBs: tasa ? Number((Number(p.montoUsd || 0) * tasa).toFixed(2)) : 0,
        referencia: String(p.referencia || "").trim(),
        tieneCapture: Boolean(p.tieneCapture || p.comprobanteId),
        comprobanteId: p.comprobanteId || "",
        captureTipo: p.captureTipo || "",
        captureNombre: p.captureNombre || ""
      }));

    const vueltoEntregadoUsd = excedente > 0.01 && modoExcedenteEdit === "vuelto" ? excedente : 0;
    const sobrepagoNuevo = excedente > 0.01 && modoExcedenteEdit === "favor" && esClienteReal ? excedente : 0;

    if (vueltoEntregadoUsd > 0.01 && pagosLimpios.length) {
      let porRestar = vueltoEntregadoUsd;
      const ordenIndices = pagosLimpios
        .map((p, idx) => ({ idx, esEfectivo: p.metodo.toLowerCase().includes("efectivo") }))
        .sort((a, b) => Number(b.esEfectivo) - Number(a.esEfectivo))
        .map((x) => x.idx);

      for (const i of ordenIndices) {
        if (porRestar <= 0.005) break;
        const desc = Math.min(pagosLimpios[i].montoUsd, porRestar);
        pagosLimpios[i].recibidoUsd = pagosLimpios[i].montoUsd;
        pagosLimpios[i].montoUsd = Number((pagosLimpios[i].montoUsd - desc).toFixed(2));
        pagosLimpios[i].montoBs = tasa ? Number((pagosLimpios[i].montoUsd * tasa).toFixed(2)) : 0;
        porRestar = Number((porRestar - desc).toFixed(2));
      }
      pagosLimpios = pagosLimpios.filter((p) => p.montoUsd > 0.005 || Boolean(p.comprobanteId));
    }

    guardandoEdicion = true;
    const btn = root.querySelector("#btnGuardarEdicionNota");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      const notaRef = doc(refs.notasEntrega(), notaEnEdicion.id);

      await runTransaction(db, async (tx) => {
        const snap = await tx.get(notaRef);
        if (!snap.exists()) throw new Error("La nota no existe.");
        const actualData = snap.data();
        if (actualData.anulada || actualData.cierreId) {
          throw new Error("La nota ya fue anulada o cerrada.");
        }
        if (tieneAbonosRegistrados(actualData)) {
          throw new Error("La nota ya tiene abonos registrados en Cuentas por Cobrar y no puede editarse.");
        }

        const anteriores = actualData.items || [];
        const resumenProd = new Map();
        const acumular = (lista, campo) => {
          for (const it of lista) {
            const pid = it.prodId || it.id;
            const cant = Number(it.cantidad || 0);
            if (!pid || cant <= 0) continue;
            const rec = resumenProd.get(pid) || { oldAlm: 0, newAlm: 0, oldPla: 0, newPla: 0 };
            if (!usaDobleInventario || it.origen === "almacen") rec[`${campo}Alm`] += cant;
            else rec[`${campo}Pla`] += cant;
            resumenProd.set(pid, rec);
          }
        };
        acumular(anteriores, "old");
        acumular(itemsFinales, "new");

        const prodSnaps = new Map();
        for (const pid of resumenProd.keys()) {
          prodSnaps.set(pid, await tx.get(doc(refs.catalogo(), pid)));
        }

        let cliRef = null;
        let favorActualCli = 0;
        if (esClienteReal) {
          cliRef = doc(refs.clientes(), docCli);
          const cliSnap = await tx.get(cliRef);
          favorActualCli = Number(cliSnap.data()?.saldoAFavorUsd || 0);
        }

        const updatesProd = [];
        for (const [pid, r] of resumenProd.entries()) {
          const pData = prodSnaps.get(pid)?.data() || {};
          const curAlm = Number(pData.stockAlmacen || 0);
          const curPla = Number(pData.stockPlanta || 0);
          const curPed = Number(pData.pedidosPlantaCount || 0);

          const calcAlm = curAlm + r.oldAlm - r.newAlm;
          if (usaDobleInventario && calcAlm < 0) {
            throw new Error(
              `Stock insuficiente en ${lblAlm} para ${pData.codigo || pid} (disponible para esta nota: ${curAlm + r.oldAlm} und).`
            );
          }
          const nuevoAlm = Math.max(0, calcAlm);

          const payloadProd = {};
          if (r.oldAlm !== r.newAlm) payloadProd.stockAlmacen = nuevoAlm;
          if (usaDobleInventario && r.oldPla !== r.newPla) {
            const deltaPla = r.oldPla - r.newPla;
            payloadProd.stockPlanta = Math.max(0, curPla + deltaPla);
            payloadProd.pedidosPlantaCount = Math.max(0, curPed - deltaPla);
          }
          if (Object.keys(payloadProd).length) {
            updatesProd.push({ pid, payloadProd });
          }
        }

        for (const { pid, payloadProd } of updatesProd) {
          tx.set(doc(refs.catalogo(), pid), payloadProd, { merge: true });
        }

        if (cliRef) {
          const descFavorRealPrevio = Number(actualData.saldoFavorAplicadoUsd || 0);
          const sobrepagoRealPrevio = Number(actualData.sobrepagoUsd || 0);
          const deltaFavor = descFavorRealPrevio - sobrepagoRealPrevio - descFavorNuevo + sobrepagoNuevo;
          const favorFinalCli = Math.max(0, Number((favorActualCli + deltaFavor).toFixed(2)));
          tx.set(cliRef, {
            documento: docCli,
            nombre: actualData.cliente?.nombre || docCli,
            saldoAFavorUsd: favorFinalCli,
            actualizadoEn: serverTimestamp()
          }, { merge: true });
        }

        const itemsEnriquecidos = itemsFinales.map((it) => {
          const pid = it.prodId || it.id;
          const pData = prodSnaps.get(pid)?.data() || {};
          const costoDef = Number(it.costoUsd || 0) > 0 ? Number(it.costoUsd) : Number(pData.costoUsd || 0);
          return { ...it, costoUsd: costoDef };
        });

        const costoTotalUsd = Number(
          itemsEnriquecidos.reduce((acc, it) => acc + Number(it.cantidad || 0) * Number(it.costoUsd || 0), 0).toFixed(2)
        );
        const utilidadUsd = Number((subtotalProdUsd - costoTotalUsd).toFixed(2));
        const saldoPendienteUsd = esCre ? restante : 0;
        const esCreditoFinal = esCre && saldoPendienteUsd > 0.01;
        const baseTs = Number(actualData.creadoTs || Date.now());
        const venceTs = esCreditoFinal ? baseTs + diasCre * 86400000 : baseTs;
        const capCount = pagosLimpios.filter((p) => Boolean(p.comprobanteId)).length;

        const monedas = ["USD", "BS"];
        if (pagosLimpios.some((p) => p.metodo.toLowerCase().includes("usdt"))) {
          monedas.push("USDT");
        }

        tx.update(notaRef, {
          items: itemsEnriquecidos,
          pagos: pagosLimpios,
          tieneCapturePago: capCount > 0,
          pagosConCaptureCount: capCount,
          vueltoEntregadoUsd,
          subtotalProductosUsd: subtotalProdUsd,
          totalUsd,
          costoTotalUsd,
          utilidadUsd,
          saldoFavorAplicadoUsd: descFavorNuevo,
          sobrepagoUsd: sobrepagoNuevo,
          esCredito: esCreditoFinal,
          diasCredito: esCreditoFinal ? diasCre : 0,
          venceTs,
          saldoPendienteUsd,
          monedas,
          editadaEn: serverTimestamp(),
          editadaPor: state.sesion.usuario || "Administrador"
        });
      });

      cerrarEdicionNota();
      if (typeof window.NEXUS_VE_REFRESH_ALERTAS === "function") {
        window.NEXUS_VE_REFRESH_ALERTAS();
      }
      alert("✓ Nota actualizada correctamente.");
    } catch (err) {
      alert("No se pudo editar la nota: " + err.message);
    } finally {
      guardandoEdicion = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "✓ Guardar Cambios en la Nota";
      }
    }
  });

  async function mostrarArchivoEnVisor(compId, titulo = "Comprobante") {
    const visorBox = root.querySelector("#visorArchivoCapture");
    const contMedia = root.querySelector("#contVisorCaptureMedia");
    const btnDesc = root.querySelector("#btnDescargarCapture");
    root.querySelector("#lblVisorCaptureNombre").textContent = titulo;
    visorBox.classList.remove("hidden");
    contMedia.innerHTML = `<div class="py-8 text-xs font-bold text-slate-500">Cargando comprobante...</div>`;

    try {
      let data = cacheComprobantes.get(compId);
      if (!data) {
        const snap = await getDoc(doc(refs.comprobantes(), compId));
        if (!snap.exists()) {
          contMedia.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">No se encontró el archivo adjunto.</div>`;
          return;
        }
        data = snap.data();
        cacheComprobantes.set(compId, data);
      }

      btnDesc.href = data.dataUrl;
      btnDesc.download = data.nombreArchivo || `${compId}.${data.tipoArchivo === "pdf" ? "pdf" : "jpg"}`;

      if (data.tipoArchivo === "pdf" || data.tipo === "pdf") {
        contMedia.innerHTML = `<iframe src="${data.dataUrl}" class="w-full h-[55vh] rounded-xl border border-slate-300 bg-white"></iframe>`;
      } else {
        contMedia.innerHTML = `<img src="${data.dataUrl}" alt="Comprobante" class="max-h-[58vh] w-auto object-contain rounded-xl shadow" />`;
      }
    } catch (err) {
      contMedia.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">Error cargando comprobante: ${escaparHtml(err.message)}</div>`;
    }
  }

  function renderModalCapturesNota() {
    if (!notaCapturesActiva || !root.isConnected) return;
    const n = notaCapturesActiva;
    const pagos = Array.isArray(n.pagos) ? n.pagos : [];
    const cont = root.querySelector("#listaPagosCaptures");

    if (!pagos.length) {
      cont.innerHTML = `
        <div class="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950 font-semibold">
          Esta nota aún no tiene pagos registrados (fue emitida a crédito sin abono inicial). Cuando el cliente abone, registra el pago en el módulo <strong>Cuentas por Cobrar</strong>.
        </div>
      `;
      return;
    }

    cont.innerHTML = pagos.map((p, idx) => {
      const tieneCap = Boolean(p.comprobanteId);
      return `
        <div class="p-3 rounded-xl border ${tieneCap ? "bg-emerald-50/70 border-emerald-300" : "bg-amber-50/70 border-amber-300"} flex flex-wrap items-center justify-between gap-2" data-cap-pidx="${idx}">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-extrabold text-slate-900">${escaparHtml(p.metodo || "Pago")}</span>
              <span class="font-mono-ve font-extrabold text-emerald-800">$${Number(p.montoUsd || 0).toFixed(2)}</span>
              ${p.referencia ? `<span class="font-mono-ve text-[10px] font-bold px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700">Ref: ${escaparHtml(p.referencia)}</span>` : ""}
            </div>
            <div class="text-[11px] font-bold mt-0.5 ${tieneCap ? "text-emerald-800" : "text-amber-900"}">
              ${tieneCap ? `✓ Comprobante adjunto: ${escaparHtml(p.captureNombre || "Soporte")}` : "⚠️ Sin comprobante adjunto todavía"}
            </div>
          </div>

          <div class="flex items-center gap-1.5 shrink-0">
            <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" class="inp-dif-cap hidden" />
            ${tieneCap ? `
              <button type="button" class="btn-ver-cap-modal px-3 py-1.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-extrabold cursor-pointer">
                👁 Ver
              </button>
              <button type="button" class="btn-subir-cap-modal px-2.5 py-1.5 rounded-xl bg-white border border-slate-300 text-slate-700 text-[11px] font-bold cursor-pointer">
                ↻ Cambiar
              </button>
            ` : `
              <button type="button" class="btn-subir-cap-modal px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-extrabold cursor-pointer">
                📎 Adjuntar comprobante
              </button>
            `}
          </div>
        </div>
      `;
    }).join("");
  }

  function abrirModalCaptures(n) {
    notaCapturesActiva = n;
    root.querySelector("#titModalCaptures").textContent = `Nota #${n.folio || n.id} • ${n.cliente?.nombre || "Cliente"}`;
    root.querySelector("#visorArchivoCapture").classList.add("hidden");
    renderModalCapturesNota();
    modalCaptures.classList.remove("hidden");

    const primerCap = (n.pagos || []).find((p) => Boolean(p.comprobanteId));
    if (primerCap?.comprobanteId) {
      mostrarArchivoEnVisor(primerCap.comprobanteId, `${primerCap.metodo} ($${Number(primerCap.montoUsd || 0).toFixed(2)})`);
    }
  }

  root.querySelector("#btnCerrarModalCaptures").addEventListener("click", () => {
    notaCapturesActiva = null;
    modalCaptures.classList.add("hidden");
  });
  modalCaptures.addEventListener("click", (e) => {
    if (e.target === modalCaptures) {
      notaCapturesActiva = null;
      modalCaptures.classList.add("hidden");
    }
  });

  root.querySelector("#listaPagosCaptures").addEventListener("click", (e) => {
    const row = e.target.closest("[data-cap-pidx]");
    if (!row || !notaCapturesActiva) return;
    const idx = Number(row.dataset.capPidx);
    const pago = notaCapturesActiva.pagos?.[idx];
    if (!pago) return;

    if (e.target.closest(".btn-ver-cap-modal") && pago.comprobanteId) {
      mostrarArchivoEnVisor(pago.comprobanteId, `${pago.metodo} ($${Number(pago.montoUsd || 0).toFixed(2)})`);
    } else if (e.target.closest(".btn-subir-cap-modal")) {
      row.querySelector(".inp-dif-cap")?.click();
    }
  });

  root.querySelector("#listaPagosCaptures").addEventListener("change", async (e) => {
    if (!e.target.classList.contains("inp-dif-cap") || !notaCapturesActiva) return;
    const file = e.target.files?.[0];
    if (!file) return;
    const row = e.target.closest("[data-cap-pidx]");
    const idx = Number(row.dataset.capPidx);
    const n = notaCapturesActiva;
    const pago = n.pagos?.[idx];
    if (!pago) return;

    try {
      const res = await procesarArchivoComprobante(file);
      const now = Date.now();
      const compId = `COMP-${n.folio || n.id}-P${idx + 1}-${now}`;

      await setDoc(doc(refs.comprobantes(), compId), {
        id: compId,
        origenTipo: "nota_entrega",
        notaId: n.id,
        folio: n.folio || n.id,
        pagoIndex: idx,
        metodo: pago.metodo || "Pago",
        montoUsd: Number(pago.montoUsd || 0),
        referencia: pago.referencia || "",
        tipoArchivo: res.tipo,
        nombreArchivo: res.nombreArchivo,
        kb: res.kb,
        dataUrl: res.dataUrl,
        clienteNombre: n.cliente?.nombre || "Cliente",
        clienteDoc: n.cliente?.documento || "",
        creadoTs: now,
        fechaIso: obtenerFechaLocalIso(now),
        usuario: state.sesion?.usuario || "Administrador",
        creadoEn: serverTimestamp()
      });

      const nuevosPagos = n.pagos.map((p, i) => (
        i === idx
          ? {
              ...p,
              tieneCapture: true,
              comprobanteId: compId,
              captureTipo: res.tipo,
              captureNombre: res.nombreArchivo
            }
          : p
      ));
      const capCount = nuevosPagos.filter((p) => Boolean(p.comprobanteId)).length;

      await updateDoc(doc(refs.notasEntrega(), n.id), {
        pagos: nuevosPagos,
        tieneCapturePago: capCount > 0,
        pagosConCaptureCount: capCount
      });

      n.pagos = nuevosPagos;
      n.tieneCapturePago = capCount > 0;
      n.pagosConCaptureCount = capCount;
      cacheComprobantes.set(compId, {
        tipoArchivo: res.tipo,
        nombreArchivo: res.nombreArchivo,
        dataUrl: res.dataUrl
      });

      renderModalCapturesNota();
      renderLista();
      await mostrarArchivoEnVisor(compId, `${pago.metodo} ($${Number(pago.montoUsd || 0).toFixed(2)})`);
    } catch (err) {
      e.target.value = "";
      alert(err.message);
    }
  });

  function abrirModalEnvio(n) {
    notaEnvioActivo = n;
    const env = n.envio || {};
    root.querySelector("#titModalEnvio").textContent = `Envío Nota #${n.folio || n.id} • ${n.cliente?.nombre || "Cliente"}`;
    root.querySelector("#envTipo").value = env.tipo === "delivery" ? "delivery" : "nacional";
    const agenciaVal = env.agencia && AGENCIAS_ENVIO.includes(env.agencia)
      ? env.agencia
      : (env.tipo === "delivery" ? "Delivery Local" : "MRW");
    root.querySelector("#envAgencia").value = agenciaVal;
    root.querySelector("#envDestino").value = env.destino || "";
    root.querySelector("#envDestinatario").value = env.destinatario || n.cliente?.nombre || "";
    root.querySelector("#envCedula").value = env.cedulaDestinatario || (n.cliente?.documento !== "V-00000000" ? n.cliente?.documento || "" : "");
    root.querySelector("#envTelefono").value = env.telefono || "";
    root.querySelector("#envModalidad").value = env.modalidadPagoEnvio || "cod";
    root.querySelector("#envEstado").value = env.estadoEnvio || (env.guia ? "enviado" : "por_despachar");
    root.querySelector("#envGuia").value = env.guia || "";
    modalEnvio.classList.remove("hidden");
  }

  function cerrarModalEnvio() {
    notaEnvioActivo = null;
    modalEnvio.classList.add("hidden");
  }

  root.querySelector("#btnCerrarModalEnvio").addEventListener("click", cerrarModalEnvio);
  root.querySelector("#btnCancelarModalEnvio").addEventListener("click", cerrarModalEnvio);
  modalEnvio.addEventListener("click", (e) => {
    if (e.target === modalEnvio) cerrarModalEnvio();
  });

  root.querySelector("#envTipo").addEventListener("change", (e) => {
    if (e.target.value === "delivery") {
      root.querySelector("#envAgencia").value = "Delivery Local";
    } else if (root.querySelector("#envAgencia").value === "Delivery Local") {
      root.querySelector("#envAgencia").value = "MRW";
    }
  });

  root.querySelector("#btnCopiarDatosEnvio").addEventListener("click", async () => {
    if (!notaEnvioActivo) return;
    const agencia = root.querySelector("#envAgencia").value;
    const destino = root.querySelector("#envDestino").value.trim();
    const dest = root.querySelector("#envDestinatario").value.trim();
    const ced = root.querySelector("#envCedula").value.trim();
    const tel = root.querySelector("#envTelefono").value.trim();
    const guia = root.querySelector("#envGuia").value.trim().toUpperCase();
    const mod = root.querySelector("#envModalidad").value;
    const modTxt = mod === "cod" ? "Cobro a Destino (COD)" : (mod === "prepagado" ? "Flete Prepagado" : "Incluido");

    const texto = [
      `*Datos de Envío • Nota #${notaEnvioActivo.folio || notaEnvioActivo.id}*`,
      `• Agencia: ${agencia}`,
      `• Destino: ${destino || "---"}`,
      `• Recibe: ${dest || "---"}${ced ? ` (${ced})` : ""}`,
      tel ? `• Teléfono: ${tel}` : "",
      `• Modalidad: ${modTxt}`,
      guia ? `• *N° de Guía:* ${guia}` : "• *N° de Guía:* Pendiente por asignar"
    ].filter(Boolean).join("\n");

    try {
      await navigator.clipboard.writeText(texto);
      alert("✓ Datos de envío copiados al portapapeles.");
    } catch {
      prompt("Copia los datos del envío:", texto);
    }
  });

  root.querySelector("#formGestionEnvio").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!notaEnvioActivo) return;
    const btn = root.querySelector("#btnGuardarEnvio");
    const tipo = root.querySelector("#envTipo").value;
    const agencia = root.querySelector("#envAgencia").value;
    const destino = root.querySelector("#envDestino").value.trim();
    const destinatario = root.querySelector("#envDestinatario").value.trim();
    const cedulaDestinatario = root.querySelector("#envCedula").value.trim().toUpperCase();
    const telefono = root.querySelector("#envTelefono").value.trim();
    const modalidadPagoEnvio = root.querySelector("#envModalidad").value;
    const guia = root.querySelector("#envGuia").value.trim().toUpperCase();
    let estadoEnvio = root.querySelector("#envEstado").value;

    if (guia && estadoEnvio === "por_despachar") {
      estadoEnvio = "enviado";
    }

    const nuevoEnvio = {
      tipo,
      agencia,
      destino,
      destinatario,
      cedulaDestinatario,
      telefono,
      modalidadPagoEnvio,
      montoEnvioUsd: Number(notaEnvioActivo.envio?.montoEnvioUsd ?? notaEnvioActivo.montoEnvioUsd ?? 0),
      guia,
      estadoEnvio,
      actualizadoTs: Date.now()
    };

    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      await updateDoc(doc(refs.notasEntrega(), notaEnvioActivo.id), {
        envio: nuevoEnvio,
        envioActualizadoEn: serverTimestamp()
      });

      const idx = notas.findIndex((x) => x.id === notaEnvioActivo.id);
      if (idx >= 0) notas[idx].envio = nuevoEnvio;

      cerrarModalEnvio();
      renderLista();
    } catch (err) {
      alert("Error guardando datos de envío: " + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "✓ Guardar Envío";
    }
  });

  root.querySelector("#barraFiltrosRapidos").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-filtro-rapido");
    if (!btn) return;
    filtroRapido = btn.dataset.frapido || "todas";
    root.querySelectorAll(".btn-filtro-rapido").forEach((b) => {
      const act = b.dataset.frapido === filtroRapido;
      b.className = act
        ? "btn-filtro-rapido px-3 py-1.5 rounded-full text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-filtro-rapido px-3 py-1.5 rounded-full text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 cursor-pointer";
    });
    renderLista();
  });

  function renderLista() {
    if (!root.isConnected) return;
    const q = root.querySelector("#busqNotas").value.trim().toLowerCase();
    const cont = root.querySelector("#listaNotas");
    const hayAlgunaConEnvio = notas.some((n) => Boolean(n.envio));
    root.querySelector("#barraFiltrosRapidos").classList.toggle(
      "hidden",
      !esEnviosActivos && !esCapturesActivos && !hayAlgunaConEnvio
    );

    const filtradas = notas.filter((n) => {
      if (filtroRapido === "sin_capture") {
        if (n.anulada) return false;
        const est = clasificarEstadoCaptureNota(n);
        if (est.estado !== "sin_capture") return false;
      } else if (filtroRapido === "con_capture") {
        if (n.anulada) return false;
        const est = clasificarEstadoCaptureNota(n);
        if (est.estado !== "con_capture") return false;
      } else if (filtroRapido === "con_envio") {
        if (!n.envio) return false;
      } else if (filtroRapido === "sin_guia") {
        if (!n.envio || n.anulada) return false;
        if (n.envio.guia || n.envio.estadoEnvio === "entregado") return false;
      }

      if (!q) return true;
      const refsPagos = (n.pagos || []).map((p) => `${p.metodo || ""} ${p.referencia || ""}`).join(" ");
      const txt = `${n.folio || ""} ${n.cliente?.nombre || ""} ${n.cliente?.documento || ""} ${refsPagos} ${n.envio?.agencia || ""} ${n.envio?.destino || ""} ${n.envio?.guia || ""}`.toLowerCase();
      return txt.includes(q);
    });

    if (!filtradas.length) {
      cont.innerHTML = `<div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No hay notas de entrega con este filtro.</div>`;
      return;
    }

    cont.innerHTML = filtradas.map((n) => {
      const editable = esEditableHoy(n);
      const conAbonos = tieneAbonosRegistrados(n);
      const fechaTxt = n.fechaIso || (n.creadoTs ? obtenerFechaLocalIso(n.creadoTs) : "---");
      const env = n.envio || null;
      const capInfo = !n.anulada ? clasificarEstadoCaptureNota(n) : null;
      const mostrarSemaforoCap = !n.anulada && (esCapturesActivos || capInfo?.estado === "con_capture");

      let bloqueEnvioHtml = "";
      if (env) {
        const esNac = env.tipo === "nacional";
        const badgeEstado = env.estadoEnvio === "entregado"
          ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900">✓ Entregado</span>`
          : (env.guia || env.estadoEnvio === "enviado"
              ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-900">🚚 Enviado</span>`
              : `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">⏳ Por despachar</span>`);

        const badgeGuia = env.guia
          ? `<span class="font-mono-ve text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">Guía: ${escaparHtml(env.guia)}</span>`
          : `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-50 border border-rose-200 text-rose-700">Sin guía</span>`;

        const modTxt = env.modalidadPagoEnvio === "cod"
          ? "COD"
          : (env.modalidadPagoEnvio === "prepagado" ? `Prepagado $${Number(env.montoEnvioUsd || 0).toFixed(2)}` : "Incluido");

        bloqueEnvioHtml = `
          <div class="p-2.5 rounded-xl bg-indigo-50/60 border border-indigo-200 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="font-extrabold text-indigo-950">${esNac ? "🚚" : "🛵"} ${escaparHtml(env.agencia || "Envío")}</span>
                <span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-white border border-indigo-200 text-indigo-900">${modTxt}</span>
                ${badgeEstado}
                ${badgeGuia}
              </div>
              <div class="text-slate-700 font-semibold truncate">
                Destino: <strong>${escaparHtml(env.destino || "---")}</strong> • Recibe: ${escaparHtml(env.destinatario || "---")}${env.telefono ? ` (${escaparHtml(env.telefono)})` : ""}
              </div>
            </div>
          </div>
        `;
      }

      const mostrarBtnEnvio = !n.anulada && (esEnviosActivos || Boolean(env));

      return `
        <div class="ve-card p-3.5 space-y-2.5 ${n.anulada ? "opacity-60" : ""}" data-nid="${n.id}">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div class="flex items-center gap-2 flex-wrap">
                <span class="font-mono-ve text-xs font-extrabold text-slate-950">#${n.folio || n.id}</span>
                <span class="text-[10px] font-bold text-slate-500">${fechaTxt}</span>
                ${n.anulada ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">ANULADA</span>` : ""}
                ${mostrarSemaforoCap ? capInfo.badgeHtml : ""}
                ${n.cierreId ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">CERRADA</span>` : ""}
                ${conAbonos && !n.anulada ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-100 text-sky-900">CON ABONOS</span>` : ""}
                ${n.esCredito && Number(n.saldoPendienteUsd || 0) > 0.01
                  ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">Pendiente: $${Number(n.saldoPendienteUsd).toFixed(2)}</span>`
                  : ""}
              </div>
              <div class="text-xs font-extrabold text-slate-800 mt-0.5">${escaparHtml(n.cliente?.nombre || "Consumidor Final")} (${escaparHtml(n.cliente?.documento || "---")})</div>
            </div>

            <div class="flex flex-wrap items-center gap-1.5">
              <div class="text-right mr-1">
                <div class="font-mono-ve text-sm font-extrabold text-slate-950">$${Number(n.totalUsd || 0).toFixed(2)}</div>
                <div class="font-mono-ve text-[10px] text-slate-500">${(n.items || []).length} ítem(s)</div>
              </div>
              ${mostrarSemaforoCap ? `
                <button type="button" class="btn-captures-nota px-3 py-1.5 rounded-xl ${
                  capInfo.estado === "con_capture"
                    ? "bg-emerald-700 hover:bg-emerald-800 text-white"
                    : "bg-amber-600 hover:bg-amber-700 text-white"
                } text-xs font-extrabold cursor-pointer">
                  ${capInfo.estado === "con_capture" ? "📎 Ver comprobante" : "+ Comprobante"}
                </button>
              ` : ""}
              ${mostrarBtnEnvio ? `
                <button type="button" class="btn-envio-nota px-3 py-1.5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-extrabold cursor-pointer">
                  📦 ${env?.guia ? "Guía" : "Envío"}
                </button>
              ` : ""}
              ${editable ? `
                <button type="button" class="btn-editar-nota px-3 py-1.5 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-xs font-extrabold cursor-pointer">
                  ✎ Editar
                </button>
              ` : ""}
              <button type="button" class="btn-pdf-nota px-3 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
                PDF
              </button>
              ${!n.anulada && !n.cierreId && !conAbonos ? `
                <button type="button" class="btn-anular-nota px-2.5 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold cursor-pointer">
                  Anular
                </button>
              ` : ""}
            </div>
          </div>
          ${bloqueEnvioHtml}
        </div>
      `;
    }).join("");
  }

  root.querySelector("#listaNotas").addEventListener("click", async (e) => {
    const card = e.target.closest("[data-nid]");
    if (!card) return;
    const nota = notas.find((x) => x.id === card.dataset.nid);
    if (!nota) return;

    if (e.target.closest(".btn-captures-nota")) {
      abrirModalCaptures(nota);
    } else if (e.target.closest(".btn-envio-nota")) {
      abrirModalEnvio(nota);
    } else if (e.target.closest(".btn-editar-nota")) {
      abrirEdicionNota(nota);
    } else if (e.target.closest(".btn-pdf-nota")) {
      abrirDocumentoPDF("nota", nota, state);
    } else if (e.target.closest(".btn-anular-nota")) {
      if (tieneAbonosRegistrados(nota)) {
        return alert("No se puede anular una nota que ya tiene abonos registrados.");
      }
      const msgAnular = usaDobleInventario
        ? `¿Anular la Nota #${nota.folio || nota.id}? Se revertirá el stock de ${lblAlm}/${lblPla} y los saldos a favor aplicados.`
        : `¿Anular la Nota #${nota.folio || nota.id}? Se revertirá el stock al inventario y los saldos a favor aplicados.`;
      if (!confirm(msgAnular)) return;

      try {
        await runTransaction(db, async (tx) => {
          const nRef = doc(refs.notasEntrega(), nota.id);
          const snap = await tx.get(nRef);
          if (!snap.exists()) return;
          const nData = snap.data();
          if (nData.anulada || nData.cierreId) return;
          if (tieneAbonosRegistrados(nData)) {
            throw new Error("La nota ya tiene abonos registrados y no puede anularse.");
          }

          const revertPorProd = new Map();
          for (const it of nData.items || []) {
            const pid = it.prodId || it.id;
            const cant = Number(it.cantidad || 0);
            if (!pid || cant <= 0) continue;
            const rec = revertPorProd.get(pid) || { alm: 0, pla: 0 };
            if (!usaDobleInventario || it.origen === "almacen") rec.alm += cant;
            else rec.pla += cant;
            revertPorProd.set(pid, rec);
          }

          const prodSnaps = new Map();
          for (const pid of revertPorProd.keys()) {
            prodSnaps.set(pid, await tx.get(doc(refs.catalogo(), pid)));
          }

          const docCli = normalizarIdVE(nData.cliente?.documento || "");
          const esClienteReal = Boolean(docCli && docCli !== "V-00000000");
          const descFavor = Number(nData.saldoFavorAplicadoUsd || 0);
          const sobrepago = Number(nData.sobrepagoUsd || 0);
          let cliRef = null;
          let cliFavorActual = 0;

          if (esClienteReal && (descFavor > 0.01 || sobrepago > 0.01)) {
            cliRef = doc(refs.clientes(), docCli);
            const cliSnap = await tx.get(cliRef);
            cliFavorActual = Number(cliSnap.data()?.saldoAFavorUsd || 0);
          }

          for (const [pid, rec] of revertPorProd.entries()) {
            const pData = prodSnaps.get(pid)?.data() || {};
            const upd = {};
            if (rec.alm > 0) {
              upd.stockAlmacen = Number(pData.stockAlmacen || 0) + rec.alm;
            }
            if (usaDobleInventario && rec.pla > 0) {
              upd.stockPlanta = Number(pData.stockPlanta || 0) + rec.pla;
              upd.pedidosPlantaCount = Math.max(0, Number(pData.pedidosPlantaCount || 0) - rec.pla);
            }
            if (Object.keys(upd).length) {
              tx.set(doc(refs.catalogo(), pid), upd, { merge: true });
            }
          }

          if (cliRef) {
            const favorFinal = Math.max(0, Number((cliFavorActual + descFavor - sobrepago).toFixed(2)));
            tx.set(cliRef, {
              saldoAFavorUsd: favorFinal,
              actualizadoEn: serverTimestamp()
            }, { merge: true });
          }

          tx.update(nRef, {
            anulada: true,
            saldoPendienteUsd: 0,
            anuladaEn: serverTimestamp(),
            anuladaPor: state.sesion.usuario || "Administrador"
          });
        });

        if (notaEnEdicion?.id === nota.id) cerrarEdicionNota();
        if (typeof window.NEXUS_VE_REFRESH_ALERTAS === "function") {
          window.NEXUS_VE_REFRESH_ALERTAS();
        }
      } catch (err) {
        alert("No se pudo anular la nota: " + err.message);
      }
    }
  });

  async function cargarDatos(forzar = false) {
    const [listaNotas, listaCat] = await Promise.all([
      typeof state.obtenerNotas === "function"
        ? state.obtenerNotas({ forzar })
        : getDocs(refs.notasEntrega()).then((s) =>
            s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => Number(b.creadoTs || 0) - Number(a.creadoTs || 0))
          ),
      typeof state.obtenerCatalogo === "function"
        ? state.obtenerCatalogo({ forzar })
        : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
    ]);
    if (!root.isConnected) return;
    notas = listaNotas;
    catalogo = listaCat;
    if (notaCapturesActiva) {
      const fresca = notas.find((x) => x.id === notaCapturesActiva.id);
      if (fresca) {
        notaCapturesActiva = fresca;
        renderModalCapturesNota();
      }
    }
    renderLista();
  }

  root.querySelector("#busqNotas").addEventListener("input", renderLista);
  root.querySelector("#btnRecargarNotas").addEventListener("click", () => cargarDatos(true));

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["notasEntrega", "catalogo", "empresa"], () => {
        if (!root.isConnected) return;
        notas = state.live?.notasEntrega || notas;
        catalogo = state.live?.catalogo || catalogo;
        if (notaCapturesActiva) {
          const fresca = notas.find((x) => x.id === notaCapturesActiva.id);
          if (fresca) {
            notaCapturesActiva = fresca;
            renderModalCapturesNota();
          }
        }
        renderLista();
      })
    : null;

  await cargarDatos(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
  };
}
