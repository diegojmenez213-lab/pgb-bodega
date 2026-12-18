// venezuela/modules/clientes.js
import {
  db,
  getTenantRefs,
  doc,
  getDocs,
  setDoc,
  deleteDoc,
  writeBatch,
  normalizarIdVE,
  serverTimestamp
} from "../core/db.js";
import {
  solicitarAutorizacionPin,
  registrarEventoAuditoria
} from "../core/pin-audit.js";

const LOTE_BATCH_MAX = 400;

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

function obtenerDocVisible(c) {
  const docReal = normalizarDocSeguro(c?.documento || "");
  if (esDocumentoReal(docReal)) return docReal;
  const idReal = normalizarDocSeguro(c?.id || "");
  if (esDocumentoReal(idReal)) return idReal;
  return "Sin Cédula/RIF";
}

function leerSaldoFavorCliente(c) {
  if (!c) return 0;
  return Math.max(0, Number(c.saldoAFavorUsd ?? c.saldoFavorUsd ?? 0));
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
    return parsearNumeroConComa(texto);
  }

  const enteraNum = parseInt(raw || "0", 10) || 0;
  inputEl.value = raw ? String(enteraNum).replace(/\B(?=(\d{3})+(?!\d))/g, ".") : "";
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

function obtenerEtiquetaSaldoFavor(c) {
  const monto = leerSaldoFavorCliente(c);
  if (monto <= 0.01) return "";
  const modo = String(c?.saldoFavorTasaModo || "").toUpperCase();
  const met = String(c?.saldoFavorMetodo || "").trim();
  const esUsdt = modo === "USDT" || met.toLowerCase().includes("usdt");
  const esEur = modo === "EUR" || met.toLowerCase().includes("eur");
  const baseTxt = esUsdt
    ? `${formatearMilesComa(monto)} USDT`
    : (esEur ? `€${formatearMilesComa(monto)}` : `$${formatearMilesComa(monto)}`);
  return met ? `${baseTxt} (${met})` : baseTxt;
}

function construirUrlWhatsapp(tel = "") {
  let dig = String(tel || "").replace(/\D/g, "");
  if (!dig || dig.length < 7) return "";
  if (dig.startsWith("0") && dig.length === 11) {
    dig = `58${dig.slice(1)}`;
  } else if (dig.length === 10 && dig.startsWith("4")) {
    dig = `58${dig}`;
  }
  return `https://wa.me/${dig}`;
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const fMayor = Number(state.empresa?.precios?.factorMayor) || 2.0;
  const fDetal = Number(state.empresa?.precios?.factorDetal) || 2.5;
  const esModoCalzado = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );

  root.innerHTML = `
    <div id="clientesWrap" class="space-y-4 max-w-5xl mx-auto pb-8">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Catálogo de Clientes</h1>
          <p class="text-xs text-slate-500">Gestiona clientes, topes de crédito, saldos a favor y control de borrado con PIN.</p>
        </div>
        <div class="flex items-center gap-2">
          <button id="btnRecargarCli" type="button" class="px-2.5 py-2 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-xs font-bold cursor-pointer" title="Sincronizar con servidor">
            ↻
          </button>
          <button id="btnNuevoCliente" type="button" class="px-3.5 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
            + Nuevo Cliente
          </button>
        </div>
      </div>

      <form id="formCliente" class="ve-card p-4 bg-white space-y-3 hidden">
        <div class="flex items-center justify-between border-b border-slate-100 pb-2">
          <div id="tituloFormCli" class="text-xs font-extrabold uppercase tracking-wider text-slate-700">Nuevo Cliente</div>
          <button type="button" id="btnCancelarCli" class="w-7 h-7 rounded-full bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-600 flex items-center justify-center cursor-pointer">✕</button>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Nombre / Razón Social *</label>
            <input id="cliNombre" type="text" placeholder="Nombre del cliente o tienda" class="w-full bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" required />
          </div>
          <div>
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Cédula o RIF *</label>
            <input id="cliDoc" type="text" placeholder="Ej: V-20504570 o J-50343856-8" class="w-full bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 text-xs font-mono-ve font-bold uppercase outline-none focus:border-slate-950" required />
          </div>
          <div>
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Teléfono / WhatsApp</label>
            <input id="cliTel" type="text" placeholder="0414-0000000" class="w-full bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 text-xs font-semibold outline-none focus:border-slate-950" />
          </div>
          <div>
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Dirección / Ciudad</label>
            <input id="cliDir" type="text" placeholder="Ciudad / Zona / Agencia" class="w-full bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 text-xs font-semibold outline-none focus:border-slate-950" />
          </div>

          <div>
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Límite de Crédito USD (0 = Sin tope)</label>
            <input id="cliLimiteCred" type="text" inputmode="decimal" placeholder="0" class="w-full bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 text-xs font-mono-ve font-extrabold text-right outline-none focus:border-slate-950" />
          </div>

          <div class="${esModoCalzado ? "hidden" : ""}">
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Tarifa Asignada</label>
            <div id="gridTarifaCli" class="grid grid-cols-3 gap-1 bg-slate-100 p-1 rounded-xl">
              <button type="button" data-tar="detal" class="btn-tar-cli py-1.5 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer">Detal (×${fDetal})</button>
              <button type="button" data-tar="mayor" class="btn-tar-cli py-1.5 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer">Mayor (×${fMayor})</button>
              <button type="button" data-tar="especial" class="btn-tar-cli py-1.5 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer">Especial</button>
            </div>
          </div>

          <div id="wrapFactorEsp" class="hidden sm:col-span-2">
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Factor Discreto (× sobre costo)</label>
            <input id="cliFactor" type="number" step="0.05" min="1" value="${fMayor}" class="w-full sm:w-44 bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-mono-ve font-bold" />
          </div>
        </div>

        <div class="flex justify-end gap-2 pt-2 border-t border-slate-100">
          <button type="submit" id="btnGuardarCli" class="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">
            ✓ Guardar Cliente
          </button>
        </div>
      </form>

      <div class="ve-card p-3 bg-white space-y-2.5">
        <div class="flex items-center gap-2">
          <input id="busqCli" type="text" autocomplete="off" placeholder="Buscar cliente por nombre, cédula/RIF, dirección o teléfono..." class="flex-1 bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />
          <button type="button" id="btnLimpiarBusqCli" class="hidden px-2.5 py-2 rounded-xl text-[11px] font-extrabold text-rose-600 hover:bg-rose-50 cursor-pointer shrink-0">Limpiar</button>
        </div>
        <div id="filtrosCli" class="flex flex-wrap gap-1.5"></div>
      </div>

      <div id="listaClientes" class="space-y-2">
        <div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">Cargando clientes...</div>
      </div>
    </div>
  `;

  const wrapEl = root.querySelector("#clientesWrap");
  let clientes = [];
  let notasCache = [];
  let editId = null;
  let clienteEnEdicionObj = null;
  let tarifaSeleccionada = "detal";
  let filtroRapido = "todos"; // "todos" | "deuda" | "favor" | "tope"
  let guardando = false;
  let cargando = false;
  const eliminandoIds = new Set();

  const form = root.querySelector("#formCliente");
  const wrapEsp = root.querySelector("#wrapFactorEsp");
  const listaEl = root.querySelector("#listaClientes");
  const filtrosEl = root.querySelector("#filtrosCli");
  const busqEl = root.querySelector("#busqCli");
  const btnLimpiarBusqEl = root.querySelector("#btnLimpiarBusqCli");
  const limCredEl = root.querySelector("#cliLimiteCred");

  limCredEl.addEventListener("focus", () => fijarCursorAlFinal(limCredEl));
  limCredEl.addEventListener("click", () => fijarCursorAlFinal(limCredEl));
  limCredEl.addEventListener("input", () => formatearTextoEnInputConComa(limCredEl));

  function actualizarBotonesTarifaCliUI() {
    if (esModoCalzado) return;
    root.querySelectorAll(".btn-tar-cli").forEach((b) => {
      const act = b.dataset.tar === tarifaSeleccionada;
      b.className = act
        ? "btn-tar-cli py-1.5 rounded-lg text-[11px] font-extrabold bg-slate-950 text-white cursor-pointer"
        : "btn-tar-cli py-1.5 rounded-lg text-[11px] font-extrabold text-slate-700 cursor-pointer";
    });
    wrapEsp.classList.toggle("hidden", tarifaSeleccionada !== "especial");
  }

  root.querySelector("#gridTarifaCli")?.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-tar-cli");
    if (!btn) return;
    tarifaSeleccionada = btn.dataset.tar || "detal";
    actualizarBotonesTarifaCliUI();
  });

  function notaPerteneceACliente(n, cli) {
    if (!n || !cli) return false;
    const cliDocReal = esDocumentoReal(cli.documento || cli.id)
      ? normalizarDocSeguro(cli.documento || cli.id)
      : "";
    const notaDocReal = esDocumentoReal(n.cliente?.documento || "")
      ? normalizarDocSeguro(n.cliente?.documento || "")
      : "";
    if (cliDocReal && notaDocReal && cliDocReal === notaDocReal) return true;
    return Boolean(n.cliente?.id && cli.id && n.cliente.id === cli.id);
  }

  function obtenerDeudaCliente(cli) {
    const porMoneda = { USDT: 0, USD_BCV: 0, EUR_BCV: 0 };
    let total = 0;
    let cantidadNotas = 0;

    for (const n of notasCache) {
      if (n.anulada) continue;
      if (!notaPerteneceACliente(n, cli)) continue;
      const saldo = Number(n.saldoPendienteUsd ?? (n.esCredito ? n.totalUsd : 0) ?? 0);
      if (saldo > 0.01) {
        const mon = n.monedaCredito || "USDT";
        porMoneda[mon] = Number(((porMoneda[mon] || 0) + saldo).toFixed(2));
        total += saldo;
        cantidadNotas++;
      }
    }

    const partes = [];
    if (porMoneda.USDT > 0.01) partes.push(`${formatearMilesComa(porMoneda.USDT)} USDT`);
    if (porMoneda.USD_BCV > 0.01) partes.push(`$${formatearMilesComa(porMoneda.USD_BCV)} BCV`);
    if (porMoneda.EUR_BCV > 0.01) partes.push(`€${formatearMilesComa(porMoneda.EUR_BCV)}`);

    const resumenTexto = partes.length
      ? partes.join(" + ")
      : `${formatearMilesComa(total)} USDT`;

    return {
      total: Number(total.toFixed(2)),
      cantidadNotas,
      resumenTexto
    };
  }

  function abrirForm(cli = null) {
    editId = cli ? cli.id : null;
    clienteEnEdicionObj = cli ? { ...cli } : null;
    const docVis = cli ? obtenerDocVisible(cli) : "";
    const docEditable = !cli || !esDocumentoReal(cli.documento || cli.id);

    root.querySelector("#tituloFormCli").textContent = cli
      ? `Editar Cliente (${docVis})`
      : "Nuevo Cliente";

    const docInp = root.querySelector("#cliDoc");
    docInp.value = cli ? (esDocumentoReal(cli.documento || cli.id) ? normalizarDocSeguro(cli.documento || cli.id) : "") : "";
    docInp.disabled = !docEditable;
    docInp.classList.toggle("opacity-60", !docEditable);

    root.querySelector("#cliNombre").value = cli?.nombre || "";
    root.querySelector("#cliTel").value = cli?.telefono || "";
    root.querySelector("#cliDir").value = cli?.direccion || "";
    const limVal = Number(cli?.limiteCreditoUsd || 0);
    limCredEl.value = limVal > 0 ? formatearMilesComa(limVal) : "";
    tarifaSeleccionada = cli?.tarifa || "detal";
    root.querySelector("#cliFactor").value = cli?.factorPersonalizado || cli?.ultimoMultiplicador || fMayor;
    actualizarBotonesTarifaCliUI();
    form.classList.remove("hidden");
    form.scrollIntoView({ behavior: "smooth", block: "nearest" });
    root.querySelector("#cliNombre").focus();
  }

  root.querySelector("#btnNuevoCliente").addEventListener("click", () => abrirForm(null));
  root.querySelector("#btnCancelarCli").addEventListener("click", () => {
    editId = null;
    clienteEnEdicionObj = null;
    form.classList.add("hidden");
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (guardando) return;

    const docRaw = root.querySelector("#cliDoc").value;
    const docNormalizado = normalizarDocSeguro(docRaw);
    const nombre = root.querySelector("#cliNombre").value.trim();

    if (!nombre) return alert("Ingresa el Nombre o Razón Social del cliente.");
    if (!esDocumentoReal(docNormalizado)) {
      return alert("Ingresa una Cédula o RIF válido (ej: V-20504570 o J-50343856-8).");
    }

    const docIdDestino = editId || docNormalizado;

    if (!editId) {
      const yaExiste = clientes.find(
        (c) => normalizarDocSeguro(c.documento || c.id) === docNormalizado || normalizarDocSeguro(c.id) === docNormalizado
      );
      if (yaExiste) {
        return alert(
          `Ya existe un cliente registrado con esa cédula/RIF:\n\n` +
          `• Cédula / RIF: ${obtenerDocVisible(yaExiste)}\n` +
          `• Nombre: ${yaExiste.nombre || "---"}\n\n` +
          `Si deseas modificar sus datos, usa el botón "Editar" en su tarjeta.`
        );
      }
    }

    const limiteCreditoUsd = Math.max(0, parsearNumeroConComa(limCredEl.value));
    const tarifa = esModoCalzado ? "detal" : tarifaSeleccionada;
    const factorBase = esModoCalzado
      ? 1
      : (tarifa === "especial"
          ? Math.max(1, Number(root.querySelector("#cliFactor").value) || fMayor)
          : (tarifa === "mayor" ? fMayor : fDetal));
    const factorRedondeado = Number(factorBase.toFixed(2));
    const cliExistente = clienteEnEdicionObj || clientes.find((c) => c.id === docIdDestino) || null;

    const limiteAnterior = Number(cliExistente?.limiteCreditoUsd || 0);
    const cambioLimite = Boolean(cliExistente && Math.abs(limiteCreditoUsd - limiteAnterior) > 0.009);
    let firmanteAuth = null;

    if (cambioLimite) {
      const auth = await solicitarAutorizacionPin(state, {
        modulo: "clientes",
        accion: `Cambiar límite de crédito: ${nombre}`,
        detalle: `Tope $${formatearMilesComa(limiteAnterior)} → $${formatearMilesComa(limiteCreditoUsd)}`,
        permitirLote: true
      });
      if (!auth.autorizado) return;
      firmanteAuth = auth.firmante;
    }

    const saldoFavorExistente = leerSaldoFavorCliente(cliExistente);
    const payloadCli = {
      id: docIdDestino,
      documento: docNormalizado,
      nombre,
      telefono: root.querySelector("#cliTel").value.trim(),
      direccion: root.querySelector("#cliDir").value.trim(),
      limiteCreditoUsd,
      tarifa,
      factorPersonalizado: factorRedondeado,
      ultimoMultiplicador: factorRedondeado,
      actualizadoEn: serverTimestamp()
    };

    if (cliExistente) {
      if (cliExistente.preciosPorVariante && typeof cliExistente.preciosPorVariante === "object") {
        payloadCli.preciosPorVariante = cliExistente.preciosPorVariante;
      }
      if (saldoFavorExistente > 0 || cliExistente.saldoAFavorUsd !== undefined || cliExistente.saldoFavorUsd !== undefined) {
        payloadCli.saldoAFavorUsd = saldoFavorExistente;
        payloadCli.saldoFavorUsd = saldoFavorExistente;
      }
      if (cliExistente.saldoFavorMetodo) {
        payloadCli.saldoFavorMetodo = cliExistente.saldoFavorMetodo;
      }
      if (cliExistente.saldoFavorTasaModo) {
        payloadCli.saldoFavorTasaModo = cliExistente.saldoFavorTasaModo;
      }
    }

    guardando = true;
    const btn = root.querySelector("#btnGuardarCli");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      await setDoc(doc(refs.clientes(), docIdDestino), payloadCli, { merge: true });

      const notasDeudor = notasCache.filter(
        (n) =>
          !n.anulada &&
          notaPerteneceACliente(n, { id: docIdDestino, documento: docNormalizado }) &&
          Number(n.saldoPendienteUsd ?? (n.esCredito ? n.totalUsd : 0) ?? 0) > 0.01
      );
      if (notasDeudor.length) {
        for (let i = 0; i < notasDeudor.length; i += LOTE_BATCH_MAX) {
          const slice = notasDeudor.slice(i, i + LOTE_BATCH_MAX);
          const batch = writeBatch(db);
          for (const n of slice) {
            batch.set(
              doc(refs.notasEntrega(), n.id),
              { cliente: { ...(n.cliente || {}), id: docIdDestino, documento: docNormalizado, nombre } },
              { merge: true }
            );
          }
          await batch.commit();
        }
      }

      if (cambioLimite) {
        await registrarEventoAuditoria(state, {
          modulo: "clientes",
          categoria: "clientes",
          accion: `Límite de crédito actualizado (${nombre})`,
          resumen: `Cliente ${nombre} (${docNormalizado}).`,
          entidadId: docIdDestino,
          entidadCodigo: docNormalizado,
          entidadNombre: nombre,
          cambios: [
            {
              campo: "Límite de crédito",
              antes: limiteAnterior > 0 ? `$${formatearMilesComa(limiteAnterior)}` : "Sin tope",
              despues: limiteCreditoUsd > 0 ? `$${formatearMilesComa(limiteCreditoUsd)}` : "Sin tope"
            }
          ],
          firmante: firmanteAuth
        });
      }

      editId = null;
      clienteEnEdicionObj = null;
      form.classList.add("hidden");
    } catch (err) {
      alert("Error guardando cliente: " + err.message);
    } finally {
      guardando = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "✓ Guardar Cliente";
      }
    }
  });

  function renderFiltrosRapidos(resumen) {
    const opciones = [
      { id: "todos", label: `Todos (${resumen.total})` },
      { id: "deuda", label: `Con Deuda (${resumen.conDeuda})` },
      { id: "favor", label: `Saldo a Favor (${resumen.conFavor})` },
      { id: "tope", label: `Con Tope (${resumen.conTope})` }
    ];

    filtrosEl.innerHTML = opciones.map((op) => {
      const act = filtroRapido === op.id;
      return `
        <button type="button" data-fcli="${op.id}" class="btn-filtro-cli px-3 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${
          act
            ? "bg-slate-950 text-white"
            : "bg-slate-100 text-slate-700 hover:bg-slate-200"
        }">
          ${op.label}
        </button>
      `;
    }).join("");
  }

  filtrosEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-filtro-cli");
    if (!btn) return;
    filtroRapido = btn.dataset.fcli || "todos";
    render();
  });

  function render() {
    if (!wrapEl.isConnected) return;
    const q = normalizarBusqueda(busqEl.value);
    btnLimpiarBusqEl.classList.toggle("hidden", !q);

    const terminos = q ? q.split(/\s+/).filter(Boolean) : [];

    const enriquecidos = clientes.map((c) => {
      const deuda = obtenerDeudaCliente(c);
      const etiquetaFavor = obtenerEtiquetaSaldoFavor(c);
      const limiteCred = Number(c.limiteCreditoUsd || 0);
      return { c, deuda, etiquetaFavor, limiteCred };
    });

    const resumen = {
      total: enriquecidos.length,
      conDeuda: enriquecidos.filter((x) => x.deuda.total > 0.01).length,
      conFavor: enriquecidos.filter((x) => Boolean(x.etiquetaFavor)).length,
      conTope: enriquecidos.filter((x) => x.limiteCred > 0).length
    };
    renderFiltrosRapidos(resumen);

    const filtrados = enriquecidos.filter(({ c, deuda, etiquetaFavor, limiteCred }) => {
      if (filtroRapido === "deuda" && deuda.total <= 0.01) return false;
      if (filtroRapido === "favor" && !etiquetaFavor) return false;
      if (filtroRapido === "tope" && limiteCred <= 0) return false;

      if (terminos.length) {
        const txt = normalizarBusqueda(
          `${c.id || ""} ${c.documento || ""} ${c.nombre || ""} ${c.telefono || ""} ${c.direccion || ""}`
        );
        if (!terminos.every((t) => txt.includes(t))) return false;
      }
      return true;
    });

    if (!filtrados.length) {
      listaEl.innerHTML = `
        <div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">
          ${clientes.length ? "No hay clientes que coincidan con este filtro." : "No hay clientes registrados."}
        </div>
      `;
      return;
    }

    listaEl.innerHTML = filtrados.map(({ c, deuda, etiquetaFavor, limiteCred }) => {
      const docVis = obtenerDocVisible(c);
      const multActual = Number(c.ultimoMultiplicador || c.factorPersonalizado || 0);
      const waUrl = construirUrlWhatsapp(c.telefono || "");

      const badgeTarifa = !esModoCalzado
        ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full ${
            c.tarifa === "especial" ? "bg-amber-100 text-amber-800" : c.tarifa === "mayor" ? "bg-sky-100 text-sky-800" : "bg-slate-100 text-slate-600"
          }">
            ${c.tarifa === "especial" ? `Especial (×${multActual || fMayor})` : c.tarifa === "mayor" ? "Mayor" : "Detal"}
          </span>`
        : "";

      return `
        <div class="ve-card p-3.5 bg-white flex flex-col sm:flex-row sm:items-center justify-between gap-2.5" data-id="${encodeURIComponent(c.id)}">
          <div class="min-w-0 flex-1 space-y-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-xs font-extrabold text-slate-950">${escaparHtml(c.nombre || "Sin nombre")}</span>
              <span class="font-mono-ve text-[11px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">${escaparHtml(docVis)}</span>
              ${badgeTarifa}
              ${deuda.total > 0.01 ? `
                <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">
                  Debe ${escaparHtml(deuda.resumenTexto)} (${deuda.cantidadNotas} ${deuda.cantidadNotas === 1 ? "nota" : "notas"})
                </span>
              ` : ""}
              ${etiquetaFavor ? `
                <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
                  A favor ${escaparHtml(etiquetaFavor)}
                </span>
              ` : ""}
              ${limiteCred > 0 ? `
                <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-900">
                  Tope $${formatearMilesComa(limiteCred)}
                </span>
              ` : ""}
            </div>
            <div class="text-[11px] text-slate-500 flex items-center gap-2 flex-wrap">
              ${waUrl
                ? `<a href="${waUrl}" target="_blank" rel="noopener noreferrer" class="font-mono-ve font-bold text-emerald-700 hover:underline">📱 ${escaparHtml(c.telefono)}</a>`
                : `<span>Sin teléfono</span>`}
              ${c.direccion ? `<span>• ${escaparHtml(c.direccion)}</span>` : ""}
            </div>
          </div>

          <div class="flex items-center justify-end gap-1.5 shrink-0">
            <button type="button" class="btn-edit px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer">Editar</button>
            <button type="button" class="btn-del px-3 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-extrabold cursor-pointer">Borrar</button>
          </div>
        </div>
      `;
    }).join("");
  }

  listaEl.addEventListener("click", async (e) => {
    const card = e.target.closest("[data-id]");
    if (!card) return;
    const id = decodeURIComponent(card.dataset.id || "");
    const cli = clientes.find((c) => c.id === id);
    if (!cli) return;

    if (e.target.closest(".btn-edit")) {
      abrirForm(cli);
      return;
    }

    const btnDel = e.target.closest(".btn-del");
    if (!btnDel || eliminandoIds.has(id)) return;

    const docVis = obtenerDocVisible(cli);
    const deuda = obtenerDeudaCliente(cli);
    const etiquetaFavor = obtenerEtiquetaSaldoFavor(cli);
    const alertas = [];

    if (deuda.total > 0.01) {
      alertas.push(`• Tiene una deuda activa de ${deuda.resumenTexto} (${deuda.cantidadNotas} nota(s)). Su deuda seguirá en Cuentas por Cobrar.`);
    }
    if (etiquetaFavor) {
      alertas.push(`• Tiene un SALDO A FAVOR de ${etiquetaFavor}. Si borras este cliente, perderás ese saldo a favor permanentemente.`);
    }

    const aviso = alertas.length
      ? `¡Atención! ${cli.nombre || docVis} (${docVis}):\n\n${alertas.join("\n")}\n\n¿Seguro que deseas borrarlo del catálogo de clientes?`
      : `¿Borrar a ${cli.nombre || docVis} (${docVis}) del catálogo de clientes?`;
    if (!confirm(aviso)) return;

    const auth = await solicitarAutorizacionPin(state, {
      modulo: "clientes",
      accion: `Borrar cliente: ${cli.nombre || docVis}`,
      detalle: `${docVis}${deuda.total > 0.01 ? ` • Debe ${deuda.resumenTexto}` : ""}${etiquetaFavor ? ` • Saldo a favor ${etiquetaFavor}` : ""}`,
      permitirLote: true
    });
    if (!auth.autorizado) return;

    eliminandoIds.add(id);
    btnDel.disabled = true;
    btnDel.textContent = "...";

    try {
      await deleteDoc(doc(refs.clientes(), id));
      await registrarEventoAuditoria(state, {
        modulo: "clientes",
        categoria: "clientes",
        accion: `Cliente eliminado (${cli.nombre || docVis})`,
        resumen: `Se eliminó del catálogo a ${cli.nombre || docVis} (${docVis}).${etiquetaFavor ? ` Tenía saldo a favor: ${etiquetaFavor}.` : ""}`,
        entidadId: id,
        entidadCodigo: docVis,
        entidadNombre: cli.nombre || docVis,
        cambios: [
          {
            campo: "Catálogo de clientes",
            antes: `${cli.nombre || docVis} (${docVis})`,
            despues: "Eliminado"
          }
        ],
        firmante: auth.firmante
      });
    } catch (err) {
      alert("No se pudo borrar el cliente: " + err.message);
      if (root.isConnected) {
        btnDel.disabled = false;
        btnDel.textContent = "Borrar";
      }
    } finally {
      eliminandoIds.delete(id);
    }
  });

  function aplicarListasLive(listaCli = [], listaNotas = []) {
    if (!wrapEl.isConnected) return;
    clientes = [...listaCli].sort((a, b) => (a.nombre || "").localeCompare(b.nombre || "", "es"));
    notasCache = listaNotas;
    if (editId) {
      const fresca = clientes.find((c) => c.id === editId);
      if (fresca) clienteEnEdicionObj = { ...fresca };
    }
    render();
  }

  async function cargarClientes(forzar = false) {
    if (cargando) return;
    cargando = true;
    const btnRec = root.querySelector("#btnRecargarCli");
    if (btnRec) {
      btnRec.disabled = true;
      btnRec.textContent = "...";
    }
    try {
      const [cliInit, notasInit] = await Promise.all([
        typeof state.obtenerClientes === "function"
          ? state.obtenerClientes({ forzar })
          : getDocs(refs.clientes()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        typeof state.obtenerNotas === "function"
          ? state.obtenerNotas({ forzar })
          : getDocs(refs.notasEntrega()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
      ]);
      if (!wrapEl.isConnected) return;
      aplicarListasLive(cliInit, notasInit);
    } catch (err) {
      if (wrapEl.isConnected) {
        alert("No se pudo sincronizar Clientes: " + (err?.message || err));
      }
    } finally {
      cargando = false;
      if (btnRec && root.isConnected) {
        btnRec.disabled = false;
        btnRec.textContent = "↻";
      }
    }
  }

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["clientes", "notasEntrega"], () => {
        aplicarListasLive(state.live?.clientes || [], state.live?.notasEntrega || []);
      })
    : null;

  busqEl.addEventListener("input", render);
  btnLimpiarBusqEl.addEventListener("click", () => {
    busqEl.value = "";
    render();
  });
  root.querySelector("#btnRecargarCli").addEventListener("click", () => cargarClientes(true));

  await cargarClientes(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
  };
}
