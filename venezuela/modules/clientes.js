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

const LOTE_BATCH_MAX = 400;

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

function obtenerEtiquetaSaldoFavor(c) {
  const monto = Number(c?.saldoAFavorUsd || 0);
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

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const fMayor = Number(state.empresa?.precios?.factorMayor) || 2.0;
  const fDetal = Number(state.empresa?.precios?.factorDetal) || 2.5;
  const esModoCalzado = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );

  root.innerHTML = `
    <div id="clientesWrap" class="space-y-4 max-w-5xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Catálogo de Clientes</h1>
          <p class="text-xs text-slate-500">Gestiona clientes, topes de crédito y control de borrado con respaldo en Cuentas por Cobrar.</p>
        </div>
        <button id="btnNuevoCliente" type="button" class="px-3.5 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
          + Nuevo Cliente
        </button>
      </div>

      <form id="formCliente" class="ve-card p-4 space-y-3 hidden">
        <div class="flex items-center justify-between border-b border-slate-100 pb-2">
          <div id="tituloFormCli" class="text-xs font-extrabold uppercase tracking-wider text-slate-700">Nuevo Cliente</div>
          <button type="button" id="btnCancelarCli" class="w-7 h-7 rounded-full bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-600 flex items-center justify-center cursor-pointer">✕</button>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Cédula o RIF *</label>
            <input id="cliDoc" type="text" placeholder="Ej: V-20504570 o J-50343856-8" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold uppercase outline-none focus:border-slate-950" required />
          </div>
          <div>
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Nombre / Razón Social *</label>
            <input id="cliNombre" type="text" placeholder="Nombre del cliente o tienda" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" required />
          </div>
          <div>
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Teléfono / WhatsApp</label>
            <input id="cliTel" type="text" placeholder="0414-0000000" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-semibold outline-none focus:border-slate-950" />
          </div>
          <div>
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Dirección / Ciudad</label>
            <input id="cliDir" type="text" placeholder="Ciudad / Zona / Agencia" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-semibold outline-none focus:border-slate-950" />
          </div>

          <div>
            <label class="text-[11px] font-bold text-slate-600 block mb-1">Límite de Crédito USD (0 = Sin tope)</label>
            <input id="cliLimiteCred" type="text" inputmode="decimal" value="0" class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-mono-ve font-extrabold text-right outline-none focus:border-slate-950" />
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
          <button type="submit" id="btnGuardarCli" class="px-4 py-2.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
            ✓ Guardar Cliente
          </button>
        </div>
      </form>

      <div class="ve-card p-3">
        <input id="busqCli" type="text" placeholder="Buscar cliente por Cédula/RIF, nombre, dirección o teléfono..." class="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-900" />
      </div>

      <div id="listaClientes" class="space-y-2">
        <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">Cargando clientes...</div>
      </div>
    </div>
  `;

  const wrapEl = root.querySelector("#clientesWrap");
  let clientes = [];
  let notasCache = [];
  let editId = null;
  let clienteEnEdicionObj = null;
  let tarifaSeleccionada = "detal";

  const form = root.querySelector("#formCliente");
  const wrapEsp = root.querySelector("#wrapFactorEsp");
  const listaEl = root.querySelector("#listaClientes");
  const busqEl = root.querySelector("#busqCli");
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

  function obtenerDeudaCliente(docId) {
    const porMoneda = { USDT: 0, USD_BCV: 0, EUR_BCV: 0 };
    let total = 0;
    let cantidadNotas = 0;
    for (const n of notasCache) {
      if (n.anulada) continue;
      const cliDoc = normalizarIdVE(n.cliente?.documento || "");
      if (cliDoc !== docId) continue;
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
    root.querySelector("#tituloFormCli").textContent = cli ? `Editar Cliente (${cli.id})` : "Nuevo Cliente";
    root.querySelector("#cliDoc").value = cli ? cli.id : "";
    root.querySelector("#cliDoc").disabled = !!cli;
    root.querySelector("#cliNombre").value = cli?.nombre || "";
    root.querySelector("#cliTel").value = cli?.telefono || "";
    root.querySelector("#cliDir").value = cli?.direccion || "";
    limCredEl.value = formatearMilesComa(Number(cli?.limiteCreditoUsd || 0));
    tarifaSeleccionada = cli?.tarifa || "detal";
    root.querySelector("#cliFactor").value = cli?.factorPersonalizado || cli?.ultimoMultiplicador || fMayor;
    actualizarBotonesTarifaCliUI();
    form.classList.remove("hidden");
    form.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  root.querySelector("#btnNuevoCliente").addEventListener("click", () => abrirForm(null));
  root.querySelector("#btnCancelarCli").addEventListener("click", () => {
    editId = null;
    clienteEnEdicionObj = null;
    form.classList.add("hidden");
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const docId = editId || normalizarIdVE(root.querySelector("#cliDoc").value);
    const nombre = root.querySelector("#cliNombre").value.trim();
    if (!docId || !nombre) return alert("Completa Cédula/RIF y Nombre.");

    if (!editId) {
      const yaExiste = clientes.find((c) => normalizarIdVE(c.id || c.documento) === docId);
      if (yaExiste) {
        return alert(
          `Ya existe un cliente registrado con esa cédula/RIF:\n\n` +
          `• Cédula / RIF: ${yaExiste.id}\n` +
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
    const cliExistente = clienteEnEdicionObj || clientes.find((c) => normalizarIdVE(c.id || c.documento) === docId) || null;

    const payloadCli = {
      documento: docId,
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
      if (cliExistente.saldoAFavorUsd !== undefined) {
        payloadCli.saldoAFavorUsd = Number(cliExistente.saldoAFavorUsd || 0);
      }
      if (cliExistente.saldoFavorMetodo) {
        payloadCli.saldoFavorMetodo = cliExistente.saldoFavorMetodo;
      }
      if (cliExistente.saldoFavorTasaModo) {
        payloadCli.saldoFavorTasaModo = cliExistente.saldoFavorTasaModo;
      }
    }

    const btn = root.querySelector("#btnGuardarCli");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      await setDoc(doc(refs.clientes(), docId), payloadCli, { merge: true });

      const notasDeudor = notasCache.filter(
        (n) =>
          !n.anulada &&
          normalizarIdVE(n.cliente?.documento || "") === docId &&
          Number(n.saldoPendienteUsd ?? (n.esCredito ? n.totalUsd : 0) ?? 0) > 0.01
      );
      if (notasDeudor.length) {
        for (let i = 0; i < notasDeudor.length; i += LOTE_BATCH_MAX) {
          const slice = notasDeudor.slice(i, i + LOTE_BATCH_MAX);
          const batch = writeBatch(db);
          for (const n of slice) {
            batch.set(
              doc(refs.notasEntrega(), n.id),
              { cliente: { ...(n.cliente || {}), documento: docId, nombre } },
              { merge: true }
            );
          }
          await batch.commit();
        }
      }

      editId = null;
      clienteEnEdicionObj = null;
      form.classList.add("hidden");
    } catch (err) {
      alert("Error guardando cliente: " + err.message);
    } finally {
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "✓ Guardar Cliente";
      }
    }
  });

  function render() {
    if (!wrapEl.isConnected) return;
    const q = busqEl.value.trim().toLowerCase();
    const filtrados = clientes.filter((c) => {
      if (!q) return true;
      return `${c.id} ${c.nombre || ""} ${c.telefono || ""} ${c.direccion || ""}`.toLowerCase().includes(q);
    });

    if (!filtrados.length) {
      listaEl.innerHTML = `<div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No hay clientes registrados.</div>`;
      return;
    }

    listaEl.innerHTML = filtrados.map((c) => {
      const deuda = obtenerDeudaCliente(c.id);
      const etiquetaFavor = obtenerEtiquetaSaldoFavor(c);
      const limiteCred = Number(c.limiteCreditoUsd || 0);
      const multActual = Number(c.ultimoMultiplicador || c.factorPersonalizado || 0);

      const badgeTarifa = !esModoCalzado
        ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full ${
            c.tarifa === "especial" ? "bg-amber-100 text-amber-800" : c.tarifa === "mayor" ? "bg-sky-100 text-sky-800" : "bg-slate-100 text-slate-600"
          }">
            ${c.tarifa === "especial" ? `Especial (×${multActual || fMayor})` : c.tarifa === "mayor" ? "Mayor" : "Detal"}
          </span>`
        : "";

      return `
        <div class="ve-card p-3.5 flex flex-wrap items-center justify-between gap-2" data-id="${encodeURIComponent(c.id)}">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(c.id)}</span>
              <span class="text-xs font-extrabold text-slate-800">${escaparHtml(c.nombre || "")}</span>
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
            <div class="text-[11px] text-slate-500 mt-0.5">
              ${escaparHtml(c.telefono || "Sin teléfono")}${c.direccion ? ` • ${escaparHtml(c.direccion)}` : ""}
            </div>
          </div>
          <div class="flex items-center gap-1.5">
            <button type="button" class="btn-edit px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold cursor-pointer">Editar</button>
            <button type="button" class="btn-del px-3 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-bold cursor-pointer">Borrar</button>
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

    if (e.target.closest(".btn-edit") && cli) {
      abrirForm(cli);
    } else if (e.target.closest(".btn-del")) {
      const deuda = obtenerDeudaCliente(id);
      const etiquetaFavor = obtenerEtiquetaSaldoFavor(cli);
      const alertas = [];

      if (deuda.total > 0.01) {
        alertas.push(`• Tiene una deuda activa de ${deuda.resumenTexto} (${deuda.cantidadNotas} nota(s)). Su deuda seguirá en Cuentas por Cobrar.`);
      }
      if (etiquetaFavor) {
        alertas.push(`• Tiene un SALDO A FAVOR de ${etiquetaFavor}. Si borras este cliente, perderás ese saldo a favor permanentemente.`);
      }

      const aviso = alertas.length
        ? `¡Atención! ${cli?.nombre || id} (${id}):\n\n${alertas.join("\n")}\n\n¿Seguro que deseas borrarlo del catálogo de clientes?`
        : `¿Borrar a ${cli?.nombre || id} (${id}) del catálogo de clientes?`;
      if (!confirm(aviso)) return;
      await deleteDoc(doc(refs.clientes(), id));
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

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["clientes", "notasEntrega"], () => {
        aplicarListasLive(state.live?.clientes || [], state.live?.notasEntrega || []);
      })
    : null;

  const [cliInit, notasInit] = await Promise.all([
    typeof state.obtenerClientes === "function"
      ? state.obtenerClientes()
      : getDocs(refs.clientes()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
    typeof state.obtenerNotas === "function"
      ? state.obtenerNotas()
      : getDocs(refs.notasEntrega()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })))
  ]);

  if (!wrapEl.isConnected) {
    if (typeof unsubLive === "function") unsubLive();
    return;
  }

  busqEl.addEventListener("input", render);
  aplicarListasLive(cliInit, notasInit);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
  };
}
