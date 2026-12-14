// venezuela/modules/cierre-caja.js
import {
  db,
  getTenantRefs,
  doc,
  getDoc,
  getDocs,
  setDoc,
  query,
  where,
  writeBatch,
  serverTimestamp,
  obtenerFechaLocalIso,
  procesarArchivoComprobante
} from "../core/db.js";

const DIAS_90_MS = 90 * 24 * 60 * 60 * 1000;
const LOTE_BATCH_MAX = 400;

const METODOS_PAGO = [
  "Efectivo USD",
  "Pago Móvil Bs.",
  "Transferencia Bs.",
  "Zelle",
  "Binance USDT",
  "Punto de Venta Bs.",
  "Efectivo Bs."
];

const CATEGORIAS_GASTO = [
  { id: "gasolina_delivery", label: "⛽ Gasolina / Delivery" },
  { id: "publicidad", label: "📣 Publicidad / Ads" },
  { id: "empaque", label: "📦 Bolsas / Cajas / Empaque" },
  { id: "personal", label: "👤 Comisiones / Personal" },
  { id: "alquiler_servicios", label: "🏪 Alquiler / Servicios" },
  { id: "otros", label: "🔧 Otros Gastos" }
];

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
  return { ...t, bcvActiva: Number(bcv || 0) };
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

function inicioRangoTs(filtro, ahora = Date.now()) {
  const hoyIso = obtenerFechaLocalIso(ahora); // YYYY-MM-DD en America/Caracas
  const [y, m, d] = hoyIso.split("-").map(Number);

  if (filtro === "semana") {
    const dtMediodia = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    const diaSem = dtMediodia.getUTCDay(); // 0=Dom, 1=Lun...
    const diffLunes = diaSem === 0 ? -6 : 1 - diaSem;
    const lunesDate = new Date(dtMediodia.getTime() + diffLunes * 86400000);
    const lunesIso = lunesDate.toISOString().slice(0, 10);
    return new Date(`${lunesIso}T00:00:00-04:00`).getTime();
  }
  if (filtro === "mes") {
    const mesIso = `${y}-${String(m).padStart(2, "0")}-01`;
    return new Date(`${mesIso}T00:00:00-04:00`).getTime();
  }
  if (filtro === "3meses") {
    return ahora - DIAS_90_MS;
  }
  return 0;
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
          <h1 class="text-lg font-extrabold text-slate-900">Arqueo y Cierre</h1>
          <p class="text-xs text-slate-500">
            Arqueo diario en vivo de gavetas y cuentas (Ventas + Abonos − Salidas) con archivo de cierres anteriores.
          </p>
        </div>
        <div class="flex flex-wrap gap-2">
          <button id="btnToggleGasto" type="button" class="px-3.5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold cursor-pointer">
            − Salida / Gasto de Caja
          </button>
          <button id="btnCerrarCaja" type="button" class="px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold cursor-pointer">
            🔒 Cerrar Caja (<span id="cntNotasAbiertas">0</span>)
          </button>
        </div>
      </div>

      <!-- Formulario rápido de Salida / Gasto de Caja por Categoría -->
      <div id="panelNuevoGasto" class="hidden ve-card border-amber-300 bg-amber-50/70 p-3.5 space-y-2.5">
        <div class="flex items-center justify-between">
          <div class="text-xs font-extrabold text-amber-950">Registrar Salida / Gasto Operativo</div>
          <button type="button" id="btnCerrarPanelGasto" class="text-xs font-bold text-amber-900 cursor-pointer">✕</button>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-12 gap-2">
          <select id="gastoCategoria" class="sm:col-span-3 bg-white border border-amber-300 rounded-xl px-2.5 py-2 text-xs font-extrabold text-slate-900">
            ${CATEGORIAS_GASTO.map((c) => `<option value="${c.id}">${c.label}</option>`).join("")}
          </select>
          <select id="gastoMetodo" class="sm:col-span-3 bg-white border border-amber-300 rounded-xl px-2.5 py-2 text-xs font-bold">
            ${METODOS_PAGO.map((m) => `<option value="${m}">${m}</option>`).join("")}
          </select>
          <input id="gastoMonto" type="text" inputmode="numeric" value="0.00" class="sm:col-span-2 bg-white border border-amber-300 rounded-xl px-2.5 py-2 text-xs font-mono-ve font-extrabold text-right" />
          <input id="gastoMotivo" type="text" placeholder="Concepto (ej. Gasolina delivery, publicidad...)" class="sm:col-span-4 bg-white border border-amber-300 rounded-xl px-3 py-2 text-xs font-bold" />
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div class="flex items-center gap-2 flex-wrap">
            ${esCapturesActivos ? `
              <input id="gastoFileCap" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" class="hidden" />
              <button type="button" id="btnAdjuntarCapGasto" class="px-3 py-1.5 rounded-xl bg-white hover:bg-amber-100 border border-amber-300 text-amber-950 text-[11px] font-extrabold cursor-pointer">
                📎 Adjuntar comprobante (JPG/PNG/PDF)
              </button>
              <span id="lblCapGastoInfo" class="text-[11px] font-bold text-emerald-800"></span>
            ` : ""}
          </div>
          <button id="btnGuardarGasto" type="button" class="px-4 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
            ✓ Guardar Salida
          </button>
        </div>
      </div>

      <!-- Filtros de período de caja -->
      <div class="ve-card p-3 flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap gap-1.5" id="filtroRangoBtns">
          <button type="button" data-rango="jornada" class="btn-rango px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer">Jornada Actual</button>
          <button type="button" data-rango="semana" class="btn-rango px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Esta Semana</button>
          <button type="button" data-rango="mes" class="btn-rango px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Este Mes</button>
          <button type="button" data-rango="3meses" class="btn-rango px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Últimos 3 Meses</button>
          <button type="button" data-rango="todo" class="btn-rango px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer">Todo</button>
        </div>
        <div id="infoCierreReciente" class="text-[11px] font-bold text-slate-500"></div>
      </div>

      <!-- KPIs operativos de Caja -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Ventas del Período</div>
          <div id="kpiVentasUsd" class="font-mono-ve text-lg font-extrabold text-slate-900 mt-1">$0.00</div>
          <div id="kpiVentasBs" class="font-mono-ve text-[11px] font-bold text-slate-500 mt-0.5">Bs. 0.00</div>
        </div>

        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Abonos Cobrados</div>
          <div id="kpiAbonosUsd" class="font-mono-ve text-lg font-extrabold text-sky-700 mt-1">$0.00</div>
          <div id="kpiAbonosCount" class="text-[11px] font-bold text-slate-500 mt-0.5">0 abonos</div>
        </div>

        <div class="ve-card p-3.5">
          <div class="text-[10px] font-extrabold uppercase text-slate-400">Salidas / Gastos</div>
          <div id="kpiGastosUsd" class="font-mono-ve text-lg font-extrabold text-amber-700 mt-1">-$0.00</div>
          <div id="kpiGastosCount" class="text-[11px] font-bold text-slate-500 mt-0.5">0 salidas</div>
        </div>

        <div class="ve-card p-3.5 border-emerald-200 bg-emerald-50/40">
          <div class="text-[10px] font-extrabold uppercase text-emerald-800">Neto Real en Caja</div>
          <div id="kpiCajaTotalUsd" class="font-mono-ve text-lg font-extrabold text-emerald-700 mt-1">$0.00</div>
          <div id="kpiNotasSub" class="text-[11px] font-bold text-slate-500 mt-0.5">0 notas emitidas</div>
        </div>
      </div>

      <!-- Cuadre por Método de Pago -->
      <div class="ve-card p-4 space-y-2.5 border-emerald-200">
        <div>
          <h2 class="text-xs font-extrabold uppercase tracking-wider text-emerald-900">
            Cuadre Real por Método de Pago (Ventas + Abonos − Salidas)
          </h2>
          <p class="text-[11px] text-slate-500">
            Monto exacto que debe haber en cada gaveta física o cuenta bancaria al cerrar.
          </p>
        </div>
        <div id="gridMetodosCaja" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          <div class="text-xs text-slate-400 py-3">Sin movimientos registrados en este período.</div>
        </div>
      </div>

      <!-- Detalle desplegable de Abonos y Salidas de Caja -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <details class="ve-card p-4 border-sky-200" open>
          <summary class="cursor-pointer flex items-center justify-between gap-2">
            <div>
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-sky-900">Abonos Cobrados en Caja</h2>
              <p class="text-[11px] text-slate-500">Cliente, nota pendiente, método, referencia y hora.</p>
            </div>
            <span id="badgeAbonosCaja" class="px-2.5 py-0.5 rounded-full bg-sky-100 text-sky-900 text-[11px] font-extrabold">0</span>
          </summary>
          <div id="listaAbonosCaja" class="mt-3 space-y-1.5 max-h-72 overflow-y-auto">
            <div class="text-xs text-slate-400 py-4 text-center">Sin abonos cobrados en este período.</div>
          </div>
        </details>

        <details class="ve-card p-4 border-amber-200" open>
          <summary class="cursor-pointer flex items-center justify-between gap-2">
            <div>
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-amber-900">Salidas / Gastos de Caja</h2>
              <p class="text-[11px] text-slate-500">Egresos categorizados descontados del cuadre.</p>
            </div>
            <span id="badgeGastosCaja" class="px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[11px] font-extrabold">0</span>
          </summary>
          <div id="listaGastosCaja" class="mt-3 space-y-1.5 max-h-72 overflow-y-auto">
            <div class="text-xs text-slate-400 py-4 text-center">Sin salidas registradas en este período.</div>
          </div>
        </details>
      </div>

      <!-- Cierres Archivados -->
      <div class="ve-card p-4 space-y-2.5">
        <div class="flex items-center justify-between">
          <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-600">Cierres de Caja Archivados</h2>
          <span class="text-[10px] font-bold text-slate-400">Toca un cierre para ver su desglose por método</span>
        </div>
        <div id="listaCierres" class="space-y-2">
          <div class="text-xs text-slate-400 py-4 text-center">Sin cierres registrados aún.</div>
        </div>
      </div>
    </div>

    <!-- Modal Visor de Comprobante de Gasto -->
    <div id="modalVisorCapGasto" class="hidden fixed inset-0 z-[80] bg-slate-950/65 backdrop-blur-[1px] flex items-center justify-center p-3">
      <div class="bg-white w-full max-w-lg max-h-[90vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-3.5 border-b border-slate-200 flex items-center justify-between gap-2">
          <div id="titVisorCapGasto" class="text-xs font-extrabold text-slate-900 truncate">Comprobante de Gasto</div>
          <div class="flex items-center gap-2 shrink-0">
            <a id="btnDescargarCapGasto" href="#" download="comprobante_gasto" class="px-2.5 py-1 rounded-lg bg-slate-950 text-white text-[10px] font-extrabold">⬇ Descargar</a>
            <button type="button" id="btnCerrarVisorCapGasto" class="text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer">✕</button>
          </div>
        </div>
        <div id="bodyVisorCapGasto" class="p-3 overflow-y-auto flex-1 flex items-center justify-center bg-slate-100"></div>
      </div>
    </div>
  `;

  const wrapEl = root.querySelector("#cierreCajaWrap");
  let rangoActual = "jornada";
  let archivoCompletoCargado = false;
  let todasNotas = [];
  let todosGastos = [];
  let cierres = [];
  let captureGastoDraft = null;
  const cacheComprobantesGasto = new Map();

  const gastoCatEl = root.querySelector("#gastoCategoria");
  const gastoMontoEl = root.querySelector("#gastoMonto");
  const gastoMotivoEl = root.querySelector("#gastoMotivo");
  const gastoMetodoEl = root.querySelector("#gastoMetodo");
  const btnGuardarGasto = root.querySelector("#btnGuardarGasto");
  const modalVisorCap = root.querySelector("#modalVisorCapGasto");

  root.querySelector("#btnCerrarVisorCapGasto").addEventListener("click", () => {
    modalVisorCap.classList.add("hidden");
  });
  modalVisorCap.addEventListener("click", (e) => {
    if (e.target === modalVisorCap) modalVisorCap.classList.add("hidden");
  });

  async function abrirVisorComprobanteGasto(compId, titulo = "Comprobante de Gasto") {
    const body = root.querySelector("#bodyVisorCapGasto");
    const btnDesc = root.querySelector("#btnDescargarCapGasto");
    root.querySelector("#titVisorCapGasto").textContent = titulo;
    body.innerHTML = `<div class="py-8 text-xs font-bold text-slate-500">Cargando comprobante...</div>`;
    modalVisorCap.classList.remove("hidden");

    try {
      let data = cacheComprobantesGasto.get(compId);
      if (!data) {
        const snap = await getDoc(doc(refs.comprobantes(), compId));
        if (!snap.exists()) {
          body.innerHTML = `<div class="py-6 text-xs font-bold text-rose-700">Comprobante no encontrado.</div>`;
          return;
        }
        data = snap.data();
        cacheComprobantesGasto.set(compId, data);
      }
      btnDesc.href = data.dataUrl;
      btnDesc.download = data.nombreArchivo || `${compId}.jpg`;
      if (data.tipoArchivo === "pdf") {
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
  gastoMontoEl.addEventListener("input", () => formatearEntradaMoneda(gastoMontoEl));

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
      gastoMontoEl.focus();
      fijarCursorAlFinal(gastoMontoEl);
    }
  });

  root.querySelector("#btnCerrarPanelGasto").addEventListener("click", () => {
    root.querySelector("#panelNuevoGasto").classList.add("hidden");
  });

  btnGuardarGasto.addEventListener("click", async () => {
    const monto = parseFloat(gastoMontoEl.value || "0");
    const motivo = gastoMotivoEl.value.trim();
    const metodo = gastoMetodoEl.value;
    const categoriaId = gastoCatEl.value;
    const catObj = CATEGORIAS_GASTO.find((c) => c.id === categoriaId) || CATEGORIAS_GASTO[5];

    if (monto <= 0) return alert("Ingresa un monto mayor a $0.00.");
    if (!motivo) return alert("Escribe el motivo o concepto de la salida.");

    btnGuardarGasto.disabled = true;
    btnGuardarGasto.textContent = "Guardando...";

    try {
      const now = Date.now();
      const gastoId = `GAS-${now}`;
      const fechaIso = obtenerFechaLocalIso(now);
      const fechaHoraTxt = formatearFechaHora(now);

      let comprobanteId = "";
      if (captureGastoDraft?.dataUrl) {
        comprobanteId = `COMP-GAS-${now}`;
        await setDoc(doc(refs.comprobantes(), comprobanteId), {
          id: comprobanteId,
          origenTipo: "gasto",
          gastoId,
          metodo,
          montoUsd: Number(monto.toFixed(2)),
          tipoArchivo: captureGastoDraft.tipo,
          nombreArchivo: captureGastoDraft.nombreArchivo,
          kb: captureGastoDraft.kb,
          dataUrl: captureGastoDraft.dataUrl,
          creadoTs: now,
          fechaIso,
          usuario: state.sesion?.usuario || "Administrador",
          creadoEn: serverTimestamp()
        });
      }

      await setDoc(doc(refs.gastosCaja(), gastoId), {
        id: gastoId,
        categoriaId: catObj.id,
        categoriaNombre: catObj.label,
        montoUsd: Number(monto.toFixed(2)),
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

      root.querySelector("#panelNuevoGasto").classList.add("hidden");
    } catch (err) {
      alert("Error al guardar la salida: " + err.message);
    } finally {
      if (root.isConnected) {
        btnGuardarGasto.disabled = false;
        btnGuardarGasto.textContent = "✓ Guardar Salida";
      }
    }
  });

  function filtrarNotasPorRango(notasRaw) {
    const validas = notasRaw.filter((n) => !n.anulada);
    if (rangoActual === "jornada") return validas.filter((n) => !n.cierreId);
    const desdeTs = inicioRangoTs(rangoActual);
    if (!desdeTs) return validas;
    return validas.filter((n) => Number(n.creadoTs || 0) >= desdeTs);
  }

  function filtrarGastosPorRango(gastosRaw) {
    if (rangoActual === "jornada") return gastosRaw.filter((g) => !g.cierreId);
    const desdeTs = inicioRangoTs(rangoActual);
    if (!desdeTs) return gastosRaw;
    return gastosRaw.filter((g) => Number(g.creadoTs || 0) >= desdeTs);
  }

  function obtenerAbonosEnRango(notasRaw) {
    const ultimoCierreTs = cierres[0]?.cerradoTs || 0;
    const desdeTs = inicioRangoTs(rangoActual);

    const lista = [];
    for (const n of notasRaw) {
      if (n.anulada || !Array.isArray(n.abonos)) continue;
      for (const ab of n.abonos) {
        const ts = Number(ab.ts || 0);
        let incluir = false;
        if (rangoActual === "jornada") {
          incluir = ab.cierreId === null || (ab.cierreId === undefined && (!ultimoCierreTs || ts > ultimoCierreTs));
        } else {
          incluir = !desdeTs || ts >= desdeTs;
        }
        if (incluir) {
          const monto = Number(ab.montoUsd || 0);
          const sobre = Number(ab.sobrepagoUsd || 0);
          lista.push({
            notaId: n.id,
            folio: n.folio || n.id,
            clienteNombre: n.cliente?.nombre || "Consumidor Final",
            montoUsd: monto,
            sobrepagoUsd: sobre,
            totalFisicoUsd: Number((monto + sobre).toFixed(2)),
            metodo: ab.metodo || "Efectivo USD",
            referencia: ab.referencia || "",
            usandoSaldoFavor: Boolean(ab.usandoSaldoFavor),
            fechaHoraTxt: ab.fechaHoraTxt || formatearFechaHora(ts, ab.fechaIso),
            usuario: ab.usuario || "Admin",
            ts
          });
        }
      }
    }
    return lista.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  }

  function calcularDesgloseMetodos(notasRango, abonosRango, gastosRango) {
    const mapa = new Map();
    const sumar = (metodo, delta) => {
      const m = metodo || "Efectivo USD";
      const val = Number(delta || 0);
      if (Math.abs(val) < 0.005) return;
      mapa.set(m, Number(((mapa.get(m) || 0) + val).toFixed(2)));
    };

    for (const n of notasRango) {
      if (Array.isArray(n.pagos)) {
        for (const p of n.pagos) {
          if (p.usandoSaldoFavor || p.metodo === "Saldo a Favor") continue;
          sumar(p.metodo, p.montoUsd);
        }
      }
    }
    for (const a of abonosRango) {
      if (!a.usandoSaldoFavor) sumar(a.metodo, a.totalFisicoUsd);
    }
    for (const g of gastosRango) {
      sumar(g.metodo, -Number(g.montoUsd || 0));
    }
    return Array.from(mapa.entries()).sort((a, b) => b[1] - a[1]);
  }

  function pintarCierre() {
    if (!wrapEl.isConnected) return;
    const tasas = getTasaActiva(state);
    const notasAbiertas = todasNotas.filter((n) => !n.anulada && !n.cierreId);
    root.querySelector("#cntNotasAbiertas").textContent = String(notasAbiertas.length);

    const ultimoCierre = cierres[0];
    root.querySelector("#infoCierreReciente").textContent = ultimoCierre
      ? `Último cierre: ${ultimoCierre.fechaHoraTxt || ultimoCierre.fechaIso || ""} (Neto: $${Number(ultimoCierre.netoCajaUsd ?? ultimoCierre.totalVentasUsd ?? 0).toFixed(2)})`
      : "Aún no se ha realizado ningún cierre de caja.";

    const notasRango = filtrarNotasPorRango(todasNotas);
    const abonosRango = obtenerAbonosEnRango(todasNotas);
    const gastosRango = filtrarGastosPorRango(todosGastos);
    const desgloseMetodos = calcularDesgloseMetodos(notasRango, abonosRango, gastosRango);

    const ventasUsd = notasRango.reduce((acc, n) => acc + Number(n.totalUsd || 0), 0);
    const pagosNotasRangoUsd = notasRango.reduce(
      (acc, n) => acc + (
        Array.isArray(n.pagos)
          ? n.pagos.reduce((s, p) => (p.usandoSaldoFavor || p.metodo === "Saldo a Favor" ? s : s + Number(p.montoUsd || 0)), 0)
          : 0
      ),
      0
    );
    const abonosEfectivoCajaUsd = abonosRango
      .filter((a) => !a.usandoSaldoFavor)
      .reduce((acc, a) => acc + a.totalFisicoUsd, 0);
    const gastosUsd = gastosRango.reduce((acc, g) => acc + Number(g.montoUsd || 0), 0);
    const totalCajaRealUsd = Number((pagosNotasRangoUsd + abonosEfectivoCajaUsd - gastosUsd).toFixed(2));

    root.querySelector("#kpiVentasUsd").textContent = `$${ventasUsd.toFixed(2)}`;
    root.querySelector("#kpiVentasBs").textContent = tasas.bcvActiva ? `Bs. ${(ventasUsd * tasas.bcvActiva).toFixed(2)}` : "Bs. --";
    root.querySelector("#kpiAbonosUsd").textContent = `$${abonosEfectivoCajaUsd.toFixed(2)}`;
    root.querySelector("#kpiAbonosCount").textContent = `${abonosRango.length} abono(s)`;
    root.querySelector("#kpiGastosUsd").textContent = `-$${gastosUsd.toFixed(2)}`;
    root.querySelector("#kpiGastosCount").textContent = `${gastosRango.length} salida(s)`;
    root.querySelector("#kpiCajaTotalUsd").textContent = `$${totalCajaRealUsd.toFixed(2)}`;
    root.querySelector("#kpiNotasSub").textContent = `${notasRango.length} nota(s) emitida(s)`;

    root.querySelector("#gridMetodosCaja").innerHTML = desgloseMetodos.length
      ? desgloseMetodos.map(([met, val]) => `
        <div class="p-3 rounded-xl ${val >= 0 ? "bg-emerald-50/60 border-emerald-200" : "bg-rose-50/60 border-rose-200"} border flex items-center justify-between gap-2">
          <span class="text-xs font-extrabold text-slate-800 truncate">${escaparHtml(met)}</span>
          <span class="font-mono-ve text-sm font-extrabold ${val >= 0 ? "text-emerald-800" : "text-rose-700"}">${val < 0 ? "-" : ""}$${Math.abs(val).toFixed(2)}</span>
        </div>
      `).join("")
      : `<div class="text-xs text-slate-400 py-3 col-span-full text-center">Sin movimientos registrados en este período.</div>`;

    root.querySelector("#badgeAbonosCaja").textContent = String(abonosRango.length);
    root.querySelector("#listaAbonosCaja").innerHTML = abonosRango.length
      ? abonosRango.map((a) => `
        <div class="p-2.5 rounded-xl bg-sky-50/70 border border-sky-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="min-w-0 flex-1">
            <div class="font-extrabold text-slate-900">
              ${escaparHtml(a.clienteNombre)} • <span class="font-mono-ve text-sky-900">Nota #${escaparHtml(a.folio)}</span>
              ${a.sobrepagoUsd > 0.01 ? `<span class="text-[10px] font-bold text-emerald-700 ml-1">(+$${a.sobrepagoUsd.toFixed(2)} a favor)</span>` : ""}
            </div>
            <div class="text-[11px] text-slate-600 font-mono-ve">
              ${escaparHtml(a.fechaHoraTxt)} • <strong>${escaparHtml(a.metodo)}</strong>${a.referencia ? ` (Ref: ${escaparHtml(a.referencia)})` : ""}
            </div>
          </div>
          <div class="font-mono-ve text-sm font-extrabold text-emerald-700 shrink-0">+$${a.totalFisicoUsd.toFixed(2)}</div>
        </div>
      `).join("")
      : `<div class="text-xs text-slate-400 py-4 text-center">Sin abonos cobrados en este período.</div>`;

    root.querySelector("#badgeGastosCaja").textContent = String(gastosRango.length);
    root.querySelector("#listaGastosCaja").innerHTML = gastosRango.length
      ? gastosRango.map((g) => {
        const catBadge = g.categoriaNombre
          ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-950">${escaparHtml(g.categoriaNombre)}</span>`
          : "";
        const btnCap = g.tieneCapture && g.comprobanteId
          ? `<button type="button" data-compid="${encodeURIComponent(g.comprobanteId)}" data-title="${encodeURIComponent(g.motivo || "Gasto")}" class="btn-ver-cap-gasto px-2 py-0.5 rounded-lg bg-white border border-amber-300 text-amber-950 text-[10px] font-extrabold cursor-pointer">👁 Comprobante</button>`
          : "";
        return `
          <div class="p-2.5 rounded-xl bg-amber-50/70 border border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex items-center gap-1.5 flex-wrap">
                ${catBadge}
                <span class="font-extrabold text-slate-900">${escaparHtml(g.motivo || "Salida de caja")}</span>
                ${btnCap}
              </div>
              <div class="text-[11px] text-slate-600 font-mono-ve">
                ${escaparHtml(g.fechaHoraTxt || g.fechaIso || "")} • <strong>${escaparHtml(g.metodo)}</strong> • por ${escaparHtml(g.usuario || "Admin")}
              </div>
            </div>
            <div class="font-mono-ve text-sm font-extrabold text-rose-700 shrink-0">-$${Number(g.montoUsd || 0).toFixed(2)}</div>
          </div>
        `;
      }).join("")
      : `<div class="text-xs text-slate-400 py-4 text-center">Sin salidas registradas en este período.</div>`;

    root.querySelector("#listaCierres").innerHTML = cierres.length
      ? cierres.slice(0, 20).map((ci) => {
          const metodosCierre = ci.desgloseMetodos && typeof ci.desgloseMetodos === "object"
            ? Object.entries(ci.desgloseMetodos)
            : [];
          const netoCi = Number(ci.netoCajaUsd ?? ci.totalVentasUsd ?? 0);
          return `
            <details class="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs">
              <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span class="font-mono-ve font-extrabold text-slate-900">${escaparHtml(ci.id)}</span>
                  <span class="text-slate-500 ml-2">${escaparHtml(ci.fechaHoraTxt || ci.fechaIso || "")} • ${ci.cantidadNotas || 0} notas • ${ci.cantidadAbonos || 0} abonos • ${ci.cantidadGastos || 0} salidas</span>
                </div>
                <div class="font-mono-ve font-extrabold text-emerald-800">
                  Neto: $${netoCi.toFixed(2)}
                </div>
              </summary>
              <div class="mt-2.5 pt-2.5 border-t border-slate-200 space-y-2">
                <div class="flex flex-wrap gap-3 text-[11px] font-mono-ve font-bold text-slate-700">
                  <span>Ventas: $${Number(ci.totalVentasUsd || 0).toFixed(2)}</span>
                  <span class="text-sky-700">Abonos: +$${Number(ci.totalAbonosUsd || 0).toFixed(2)}</span>
                  <span class="text-rose-700">Salidas: -$${Number(ci.totalGastosUsd || 0).toFixed(2)}</span>
                  <span class="text-slate-500">Cerró: ${escaparHtml(ci.usuario || "Admin")}</span>
                </div>
                ${metodosCierre.length ? `
                  <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                    ${metodosCierre.map(([m, v]) => `
                      <div class="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 flex items-center justify-between gap-1 text-[11px]">
                        <span class="font-bold text-slate-700 truncate">${escaparHtml(m)}</span>
                        <span class="font-mono-ve font-extrabold text-slate-900">$${Number(v || 0).toFixed(2)}</span>
                      </div>
                    `).join("")}
                  </div>
                ` : ""}
              </div>
            </details>
          `;
        }).join("")
      : `<div class="text-xs text-slate-400 py-4 text-center">Sin cierres registrados aún.</div>`;
  }

  root.querySelector("#listaGastosCaja").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-ver-cap-gasto");
    if (!btn) return;
    abrirVisorComprobanteGasto(
      decodeURIComponent(btn.dataset.compid || ""),
      decodeURIComponent(btn.dataset.title || "Comprobante de Gasto")
    );
  });

  root.querySelector("#filtroRangoBtns").addEventListener("click", async (e) => {
    const btn = e.target.closest(".btn-rango");
    if (!btn) return;
    rangoActual = btn.dataset.rango;
    root.querySelectorAll(".btn-rango").forEach((b) => {
      const act = b.dataset.rango === rangoActual;
      b.className = act
        ? "btn-rango px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-rango px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-700 cursor-pointer";
    });
    if (rangoActual === "todo" && !archivoCompletoCargado) {
      await cargarDatos(true);
    } else {
      pintarCierre();
    }
  });

  root.querySelector("#btnCerrarCaja").addEventListener("click", async () => {
    const rangoPrevio = rangoActual;
    rangoActual = "jornada";
    const abiertas = todasNotas.filter((n) => !n.anulada && !n.cierreId);
    const abonosAbiertos = obtenerAbonosEnRango(todasNotas);
    const gastosAbiertos = todosGastos.filter((g) => !g.cierreId);
    rangoActual = rangoPrevio;

    if (!abiertas.length && !abonosAbiertos.length && !gastosAbiertos.length) {
      return alert("No hay notas, abonos ni salidas abiertas en la jornada actual para cerrar.");
    }

    const totalVentas = abiertas.reduce((acc, n) => acc + Number(n.totalUsd || 0), 0);
    const totalUtilidad = abiertas.reduce((acc, n) => acc + Number(n.utilidadUsd || 0), 0);
    const pagosVentas = abiertas.reduce(
      (acc, n) => acc + (
        Array.isArray(n.pagos)
          ? n.pagos.reduce((s, p) => (p.usandoSaldoFavor || p.metodo === "Saldo a Favor" ? s : s + Number(p.montoUsd || 0)), 0)
          : 0
      ),
      0
    );
    const totalAbonos = abonosAbiertos
      .filter((a) => !a.usandoSaldoFavor)
      .reduce((acc, a) => acc + a.totalFisicoUsd, 0);
    const totalGastos = gastosAbiertos.reduce((acc, g) => acc + Number(g.montoUsd || 0), 0);
    const netoCaja = Number((pagosVentas + totalAbonos - totalGastos).toFixed(2));
    const desglose = Object.fromEntries(calcularDesgloseMetodos(abiertas, abonosAbiertos, gastosAbiertos));

    if (!confirm(`¿Cerrar caja?\n• Notas: ${abiertas.length} ($${totalVentas.toFixed(2)})\n• Abonos: ${abonosAbiertos.length} ($${totalAbonos.toFixed(2)})\n• Salidas: ${gastosAbiertos.length} (-$${totalGastos.toFixed(2)})\n• Neto en caja: $${netoCaja.toFixed(2)}`)) {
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
      const idsNotasAActualizar = new Set([
        ...abiertas.map((n) => n.id),
        ...notasConAbonosAbiertos
      ]);

      for (const notaId of idsNotasAActualizar) {
        const nota = todasNotas.find((x) => x.id === notaId);
        if (!nota) continue;
        const patch = {};

        if (!nota.cierreId && !nota.anulada) {
          patch.cierreId = cierreId;
          patch.cerradoEnTs = now;
        }
        if (notasConAbonosAbiertos.has(notaId) && Array.isArray(nota.abonos)) {
          patch.abonos = nota.abonos.map((ab) => (
            ab.cierreId === null || ab.cierreId === undefined ? { ...ab, cierreId } : ab
          ));
          patch.tieneAbonosSinCerrar = false;
        }

        if (Object.keys(patch).length) {
          operaciones.push({
            ref: doc(refs.notasEntrega(), notaId),
            data: patch,
            merge: true
          });
        }
      }

      for (const g of gastosAbiertos) {
        operaciones.push({
          ref: doc(refs.gastosCaja(), g.id),
          data: { cierreId, cerradoEnTs: now },
          merge: true
        });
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

      operaciones.push({
        ref: refs.empresaRef,
        data: { jornadaActivaId: nuevaJornadaId },
        merge: true
      });

      await commitOperacionesEnLotes(operaciones);
      if (state.empresa) state.empresa.jornadaActivaId = nuevaJornadaId;

      alert(`Caja cerrada (${cierreId}). Ventas, abonos y salidas quedaron archivados.`);
    } catch (err) {
      alert("Error al cerrar caja: " + err.message);
    } finally {
      if (root.isConnected) btn.disabled = false;
    }
  });

  const onTasaChanged = () => {
    if (!wrapEl.isConnected) return;
    pintarCierre();
  };
  window.addEventListener("ve-tasa-changed", onTasaChanged);

  function sincronizarDesdeLive() {
    if (!wrapEl.isConnected) return;
    const liveNotas = state.live?.notasEntrega || [];
    const liveGastos = state.live?.gastosCaja || [];
    const liveCierres = state.live?.cierresCaja || [];

    if (archivoCompletoCargado) {
      todasNotas = liveNotas;
      todosGastos = liveGastos;
    } else {
      const mapaN = new Map(todasNotas.map((n) => [n.id, n]));
      for (const n of liveNotas) mapaN.set(n.id, n);
      todasNotas = Array.from(mapaN.values());

      const mapaG = new Map(todosGastos.map((g) => [g.id, g]));
      for (const g of liveGastos) mapaG.set(g.id, g);
      todosGastos = Array.from(mapaG.values()).sort((a, b) => (b.creadoTs || 0) - (a.creadoTs || 0));
    }

    if (liveCierres.length) {
      cierres = [...liveCierres].sort((a, b) => (b.cerradoTs || 0) - (a.cerradoTs || 0));
    }

    pintarCierre();
  }

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["notasEntrega", "gastosCaja", "cierresCaja"], sincronizarDesdeLive)
    : null;

  async function cargarDatos(cargarTodo = false) {
    const hace90Dias = Date.now() - DIAS_90_MS;
    const snapCierres = await getDocs(refs.cierresCaja());
    cierres = snapCierres.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.cerradoTs || 0) - (a.cerradoTs || 0));

    if (cargarTodo) {
      const [snapNotas, snapGastos] = await Promise.all([
        getDocs(refs.notasEntrega()),
        getDocs(refs.gastosCaja())
      ]);
      todasNotas = snapNotas.docs.map((d) => ({ id: d.id, ...d.data() }));
      todosGastos = snapGastos.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (b.creadoTs || 0) - (a.creadoTs || 0));
      archivoCompletoCargado = true;
    } else {
      const [snapRecientes, snapAbiertas, snapAbonosPend, snapGastosRec, snapGastosAbiertos] = await Promise.all([
        getDocs(query(refs.notasEntrega(), where("creadoTs", ">=", hace90Dias))),
        getDocs(query(refs.notasEntrega(), where("cierreId", "==", null))),
        getDocs(query(refs.notasEntrega(), where("tieneAbonosSinCerrar", "==", true))),
        getDocs(query(refs.gastosCaja(), where("creadoTs", ">=", hace90Dias))),
        getDocs(query(refs.gastosCaja(), where("cierreId", "==", null)))
      ]);

      const mapaNotas = new Map();
      for (const s of [snapRecientes, snapAbiertas, snapAbonosPend]) {
        s.forEach((d) => mapaNotas.set(d.id, { id: d.id, ...d.data() }));
      }
      todasNotas = Array.from(mapaNotas.values());

      const mapaGastos = new Map();
      for (const s of [snapGastosRec, snapGastosAbiertos]) {
        s.forEach((d) => mapaGastos.set(d.id, { id: d.id, ...d.data() }));
      }
      todosGastos = Array.from(mapaGastos.values())
        .sort((a, b) => (b.creadoTs || 0) - (a.creadoTs || 0));
    }

    pintarCierre();
  }

  await cargarDatos(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
    window.removeEventListener("ve-tasa-changed", onTasaChanged);
  };
}
