// venezuela/modules/documentos-pdf.js
import { obtenerFechaLocalIso, sumarDiasLocalIso } from "../core/db.js";

function redondear2(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString("es-VE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function escaparHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatearSoloFechaVE(fechaInput = "", fallbackTs = 0) {
  const raw = String(fechaInput || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split("-");
    return `${d}/${m}/${y}`;
  }
  if (raw) return raw;
  const iso = obtenerFechaLocalIso(fallbackTs || Date.now());
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

function formatearFechaVE(fechaInput = "", fallbackTs = 0) {
  const fechaStr = formatearSoloFechaVE(fechaInput, fallbackTs);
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

function resolverEtiquetaBcvDocumento(registro = {}, state = {}) {
  const guardada = String(registro.etiquetaTasaBcv || "").trim();
  if (guardada) return guardada;

  const modo = registro.modoTasaBCV || state?.modoTasaBCV || "hoy";
  if (modo !== "manana") return "BCV";

  const hoyVE = obtenerIsoCaracasHoy();
  const fechaIso = String(registro.fechaIso || "").trim();

  if ((!fechaIso || fechaIso === hoyVE) && state?.tasas?.etiquetaProxima) {
    return state.tasas.etiquetaProxima;
  }

  const refIso = /^\d{4}-\d{2}-\d{2}$/.test(fechaIso)
    ? fechaIso
    : (registro.creadoTs ? obtenerFechaLocalIso(registro.creadoTs) : hoyVE);

  const diaSem = new Date(`${refIso}T12:00:00Z`).getUTCDay();
  if (diaSem === 5 || diaSem === 6) return "BCV Lunes";
  return "BCV Mañana";
}

function obtenerLogoDocumento(empresa = {}) {
  return (
    empresa.logoDocumentoBase64 ||
    empresa.logoPdfBase64 ||
    empresa.logoBase64 ||
    empresa.logoPlataformaBase64 ||
    empresa.logoUrl ||
    ""
  );
}

function obtenerMonedaBaseTabla(monedas = ["USD", "BS"], tarifaVentaModo = "USDT") {
  if (tarifaVentaModo === "EUR") return "EUR";
  if (tarifaVentaModo === "USDT") return "USDT";
  const lista = Array.isArray(monedas) && monedas.length ? monedas : ["USD", "BS"];
  if (lista.includes("USD")) return "USD";
  return lista[0] || "USD";
}

function etiquetaColumnaMoneda(moneda) {
  if (moneda === "BS") return "Bs.";
  if (moneda === "USDT") return "USDT";
  if (moneda === "EUR") return "€";
  return "$";
}

function simboloPorTarifa(tarifaVentaModo = "USDT") {
  return tarifaVentaModo === "EUR" ? "€" : "$";
}

function formatearSaldoCreditoObs(saldo, monedaCredito = "USDT") {
  const val = fmtNum(saldo);
  if (monedaCredito === "EUR_BCV") return `€ ${val} (EUR BCV)`;
  if (monedaCredito === "USD_BCV") return `$${val} (USD BCV)`;
  return `${val} USDT`;
}

function formatearMontoEnMoneda(montoBase, moneda, tasas = {}, tarifaVentaModo = "USDT") {
  const val = Number(montoBase || 0);
  const bcv = Number(tasas.bcvActiva || tasas.bcvHoy || 0);
  const eur = Number(tasas.eur || 0);
  const usdt = Number(tasas.usdt || 0);

  if (tarifaVentaModo === "USDT") {
    if (moneda === "USDT" || moneda === "USD") return `$${fmtNum(val)}`;
    if (moneda === "BS") {
      const tBs = usdt > 0 ? usdt : bcv;
      return tBs > 0 ? `Bs. ${fmtNum(val * tBs)}` : "Bs. --";
    }
    if (moneda === "EUR") {
      const bsRef = usdt > 0 ? val * usdt : (bcv > 0 ? val * bcv : 0);
      return eur > 0 && bsRef > 0 ? `€ ${fmtNum(bsRef / eur)}` : "€ --";
    }
    return `$${fmtNum(val)}`;
  }

  if (tarifaVentaModo === "EUR") {
    if (moneda === "EUR") return `€ ${fmtNum(val)}`;
    if (moneda === "BS") return eur > 0 ? `Bs. ${fmtNum(val * eur)}` : "Bs. --";
    if (moneda === "USD") return bcv > 0 && eur > 0 ? `$${fmtNum((val * eur) / bcv)}` : `$${fmtNum(val)}`;
    if (moneda === "USDT") return usdt > 0 && eur > 0 ? `${fmtNum((val * eur) / usdt)} USDT` : `$${fmtNum(val)}`;
    return `€ ${fmtNum(val)}`;
  }

  if (moneda === "BS") {
    return bcv > 0 ? `Bs. ${fmtNum(val * bcv)}` : "Bs. --";
  }
  if (moneda === "USDT") {
    const conv = bcv > 0 && usdt > 0 ? (val * bcv) / usdt : val;
    return `$${fmtNum(conv)}`;
  }
  if (moneda === "EUR") {
    return bcv > 0 && eur > 0 ? `€ ${fmtNum((val * bcv) / eur)}` : "€ --";
  }
  return `$${fmtNum(val)}`;
}

function construirFilasTotales(
  totalUsd,
  monedas = ["USD", "BS"],
  tasas = {},
  { subtotalProductosUsd = 0, montoEnvioUsd = 0, envio = null, tarifaVentaModo = "USDT" } = {}
) {
  const base = redondear2(totalUsd);
  const envioVal = Math.max(0, redondear2(montoEnvioUsd || envio?.montoEnvioUsd || 0));
  const subProd = Number(subtotalProductosUsd || 0) > 0
    ? redondear2(subtotalProductosUsd)
    : Math.max(0, redondear2(base - envioVal));
  const bcv = Number(tasas.bcvActiva || tasas.bcvHoy || 0);
  const eur = Number(tasas.eur || 0);
  const usdt = Number(tasas.usdt || 0);
  const etiquetaBcv = escaparHtml(
    tasas.etiquetaBcv ||
    (tasas.modoTasaBCV === "manana" ? (tasas.etiquetaProxima || "BCV Mañana") : "BCV")
  );
  const listaMonedas = Array.isArray(monedas) && monedas.length ? monedas : ["USD", "BS"];
  const filas = [];

  if (tarifaVentaModo === "EUR") {
    filas.push(`
      <tr class="tot-sub">
        <td>Subtotal</td>
        <td class="num">€ ${fmtNum(subProd)}</td>
      </tr>
    `);
    if (envioVal > 0.005) {
      const lblEnvio = envio?.tipo === "delivery"
        ? "Método de entrega: Delivery"
        : `Flete ${escaparHtml(envio?.agencia || "Envío")}`;
      filas.push(`
        <tr class="tot-sub">
          <td>${lblEnvio}</td>
          <td class="num">+€ ${fmtNum(envioVal)}</td>
        </tr>
      `);
    }
    filas.push(`
      <tr class="tot-row tot-main">
        <td>TOTAL EUR ${eur > 0 ? `(BCV ${eur.toFixed(2)} Bs)` : ""}</td>
        <td class="num">€ ${fmtNum(base)}</td>
      </tr>
    `);
    if (listaMonedas.includes("BS")) {
      filas.push(`
        <tr class="tot-row">
          <td>TOTAL Bs. ${eur > 0 ? `(EUR ${eur.toFixed(2)})` : ""}</td>
          <td class="num">${eur > 0 ? `Bs. ${fmtNum(base * eur)}` : "Bs. --"}</td>
        </tr>
      `);
    }
    if (listaMonedas.includes("USDT") && eur > 0 && usdt > 0) {
      filas.push(`
        <tr class="tot-row">
          <td>REF. USDT (${usdt.toFixed(2)} Bs)</td>
          <td class="num">${fmtNum((base * eur) / usdt)} USDT</td>
        </tr>
      `);
    }
    return filas.join("");
  }

  if (tarifaVentaModo === "USDT") {
    filas.push(`
      <tr class="tot-sub">
        <td>Subtotal</td>
        <td class="num">$${fmtNum(subProd)}</td>
      </tr>
    `);
    if (envioVal > 0.005) {
      const lblEnvio = envio?.tipo === "delivery"
        ? "Método de entrega: Delivery"
        : `Flete ${escaparHtml(envio?.agencia || "Envío")}`;
      filas.push(`
        <tr class="tot-sub">
          <td>${lblEnvio}</td>
          <td class="num">+$${fmtNum(envioVal)}</td>
        </tr>
      `);
    }
    filas.push(`
      <tr class="tot-row tot-main">
        <td>TOTAL USD (USDT)</td>
        <td class="num">$${fmtNum(base)}</td>
      </tr>
    `);
    if (listaMonedas.includes("BS")) {
      const tBs = usdt > 0 ? usdt : bcv;
      filas.push(`
        <tr class="tot-row">
          <td>TOTAL Bs. ${tBs > 0 ? `(USDT ${tBs.toFixed(2)})` : ""}</td>
          <td class="num">${tBs > 0 ? `Bs. ${fmtNum(base * tBs)}` : "Bs. --"}</td>
        </tr>
      `);
    }
    if (listaMonedas.includes("EUR") && eur > 0) {
      const bsRef = usdt > 0 ? base * usdt : (bcv > 0 ? base * bcv : 0);
      filas.push(`
        <tr class="tot-row">
          <td>REF. EUR (BCV ${eur.toFixed(2)})</td>
          <td class="num">${bsRef > 0 ? `€ ${fmtNum(bsRef / eur)}` : "€ --"}</td>
        </tr>
      `);
    }
    return filas.join("");
  }

  filas.push(`
    <tr class="tot-sub">
      <td>Subtotal</td>
      <td class="num">$${fmtNum(subProd)}</td>
    </tr>
  `);
  if (envioVal > 0.005) {
    const lblEnvio = envio?.tipo === "delivery"
      ? "Método de entrega: Delivery"
      : `Flete ${escaparHtml(envio?.agencia || "Envío")}`;
    filas.push(`
      <tr class="tot-sub">
        <td>${lblEnvio}</td>
        <td class="num">+$${fmtNum(envioVal)}</td>
      </tr>
    `);
  }

  let primeraPrincipal = true;
  listaMonedas.forEach((mon) => {
    const clase = primeraPrincipal ? "tot-row tot-main" : "tot-row";

    if (mon === "USD") {
      primeraPrincipal = false;
      const tituloUsd = tarifaVentaModo === "BCV" ? `TOTAL USD (${etiquetaBcv})` : "TOTAL USD";
      filas.push(`
        <tr class="${clase}">
          <td>${tituloUsd}</td>
          <td class="num">$${fmtNum(base)}</td>
        </tr>
      `);
    } else if (mon === "BS") {
      primeraPrincipal = false;
      filas.push(`
        <tr class="${clase}">
          <td>TOTAL Bs. (${bcv > 0 ? `${etiquetaBcv} ${bcv.toFixed(2)}` : etiquetaBcv})</td>
          <td class="num">${bcv > 0 ? `Bs. ${fmtNum(base * bcv)}` : "Bs. --"}</td>
        </tr>
      `);
    } else if (mon === "USDT") {
      primeraPrincipal = false;
      const valUsdt = bcv > 0 && usdt > 0 ? (base * bcv) / usdt : base;
      filas.push(`
        <tr class="${clase}">
          <td>REF. USDT ${usdt > 0 ? `(${usdt.toFixed(2)} Bs)` : ""}</td>
          <td class="num">${fmtNum(valUsdt)} USDT</td>
        </tr>
      `);
    } else if (mon === "EUR") {
      primeraPrincipal = false;
      filas.push(`
        <tr class="${clase}">
          <td>TOTAL EUR ${eur > 0 ? `(BCV ${eur.toFixed(2)} Bs)` : ""}</td>
          <td class="num">${bcv > 0 && eur > 0 ? `€ ${fmtNum((base * bcv) / eur)}` : "€ --"}</td>
        </tr>
      `);
    }
  });

  return filas.join("");
}

function construirTextoVarianteItem(it = {}) {
  const partes = [];
  if (it.talla) partes.push(`Talla: ${it.talla}`);
  if (it.colorProducto) partes.push(it.colorProducto);
  return partes.join(" • ");
}

function etiquetaModalidadFlete(envio = {}, tarifaVentaModo = "USDT") {
  const mod = envio.modalidadPagoEnvio || "cod";
  if (mod === "cod") return "Cobro a Destino (COD)";
  if (mod === "prepagado") {
    const m = Number(envio.montoEnvioUsd || 0);
    const sim = simboloPorTarifa(tarifaVentaModo);
    return m > 0 ? `Flete Prepagado (${sim}${fmtNum(m)})` : "Flete Prepagado";
  }
  return "Incluido / Cortesía";
}

function etiquetaEstadoEnvio(envio = {}) {
  if (envio.estadoEnvio === "entregado") return "Entregado";
  if (envio.estadoEnvio === "enviado" || envio.guia) return "Enviado";
  return "Por despachar";
}

function construirFichaDerechaEjecutiva({
  esCotizacion = false,
  validezDias = 3,
  venceFechaTxt = "",
  envio = null,
  tarifaVentaModo = "USDT"
} = {}) {
  if (esCotizacion) {
    const dias = Math.max(1, Number(validezDias || 3));
    return `
      <div class="ficha-box ficha-cotizacion-validez">
        <div class="ficha-top-row">
          <span class="ficha-label">Validez de la Cotización</span>
          <span class="ficha-badge-amber">${dias} ${dias === 1 ? "día" : "días"}</span>
        </div>
        <div class="ficha-valor">Válida hasta: <span class="mono-ref">${escaparHtml(venceFechaTxt || "---")}</span></div>
        <div class="ficha-sub">Presupuesto referencial sujeto a disponibilidad de inventario y tasas vigentes al confirmar.</div>
      </div>
    `;
  }

  if (!envio) {
    return `
      <div class="ficha-box">
        <div class="ficha-label">Método de Entrega</div>
        <div class="ficha-valor">Retiro en tienda</div>
        <div class="ficha-sub">Entrega directa en punto de venta</div>
      </div>
    `;
  }

  const esNac = envio.tipo === "nacional";
  const metodoTxt = esNac
    ? `Envío Nacional (${envio.agencia || "Agencia"})`
    : "Delivery";
  const direccionTxt = envio.destino || (esNac ? "Por confirmar oficina / destino" : "Dirección por confirmar");
  const recibe = [
    envio.destinatario || "",
    envio.cedulaDestinatario ? `(${envio.cedulaDestinatario})` : ""
  ].filter(Boolean).join(" ");

  return `
    <div class="ficha-box ficha-entrega-destacada">
      <div class="ficha-top-row">
        <span class="ficha-label">Método de Entrega: <strong>${escaparHtml(metodoTxt)}</strong></span>
        <span class="ficha-badge">${escaparHtml(etiquetaEstadoEnvio(envio))}</span>
      </div>
      <div class="ficha-dir-principal">
        <span class="ficha-dir-lbl">Dirección / Destino de Entrega:</span>
        <span>${escaparHtml(direccionTxt)}</span>
      </div>
      ${recibe || envio.telefono ? `
        <div class="ficha-sub">
          ${recibe ? `<strong>Recibe:</strong> ${escaparHtml(recibe)}` : ""}
          ${envio.telefono ? `${recibe ? " • " : ""}<strong>Telf:</strong> ${escaparHtml(envio.telefono)}` : ""}
        </div>
      ` : ""}
      <div class="ficha-sub">
        <strong>Flete:</strong> ${escaparHtml(etiquetaModalidadFlete(envio, tarifaVentaModo))}
        ${esNac ? ` • <strong>N° Guía:</strong> <span class="mono-ref">${envio.guia ? escaparHtml(envio.guia) : "Pendiente"}</span>` : ""}
      </div>
    </div>
  `;
}

function abrirVentanaImpresion(html, titulo) {
  const win = window.open("", "_blank", "width=960,height=800");
  if (!win) {
    alert("Permite las ventanas emergentes (pop-ups) para generar el PDF.");
    return;
  }
  win.document.open();
  win.document.write(html);
  win.document.close();
  win.document.title = titulo;

  let impreso = false;
  const lanzarPrint = () => {
    if (impreso) return;
    impreso = true;
    setTimeout(() => {
      try {
        win.focus();
        win.print();
      } catch {}
    }, 220);
  };

  const imgs = Array.from(win.document.images || []);
  if (!imgs.length) {
    lanzarPrint();
  } else {
    let cargadas = 0;
    const check = () => {
      cargadas++;
      if (cargadas >= imgs.length) lanzarPrint();
    };
    imgs.forEach((img) => {
      if (img.complete) check();
      else {
        img.onload = check;
        img.onerror = check;
      }
    });
    // Respaldo de seguridad si una imagen externa demora
    setTimeout(lanzarPrint, 1500);
  }
}

export function imprimirDocumentoCarta({
  tipo = "NOTA DE ENTREGA",
  esCotizacion = false,
  validezDias = 3,
  venceFechaTxt = "",
  folio = "00001",
  empresa = {},
  cliente = {},
  items = [],
  subtotalProductosUsd = 0,
  montoEnvioUsd = 0,
  totalUsd = 0,
  tarifaVentaModo = "USDT",
  monedas = ["USD", "BS"],
  tasas = {},
  pagos = [],
  envio = null,
  fecha = "",
  observaciones = "",
  anulada = false
} = {}) {
  const esCot = Boolean(esCotizacion || String(tipo || "").toUpperCase().includes("COTIZAC"));
  const logo = obtenerLogoDocumento(empresa);
  const fechaTxt = formatearFechaVE(fecha);
  const usaDobleInventario = empresa?.modulos?.dobleInventario !== false;
  const nombreEmp = escaparHtml(empresa.nombre || "MI EMPRESA");
  const rifEmp = escaparHtml(empresa.rif || "");
  const dirEmp = escaparHtml(empresa.direccion || "");
  const telEmp = escaparHtml(empresa.telefonos || empresa.telefono || "");
  const emailEmp = escaparHtml(empresa.correo || empresa.email || "");

  const nomCli = escaparHtml(cliente.nombre || "Consumidor Final");
  const docCli = escaparHtml(cliente.documento || "V-00000000");

  const monedaBase = obtenerMonedaBaseTabla(monedas, tarifaVentaModo);
  const simboloCol = etiquetaColumnaMoneda(monedaBase);
  const simCanal = simboloPorTarifa(tarifaVentaModo);

  const filasItems = (items || []).map((it, idx) => {
    const cant = Number(it.cantidad || 1);
    const pUnit = Number(it.precioUsd || 0);
    const sub = cant * pUnit;
    const origenTag = usaDobleInventario && it.origen === "planta"
      ? ` <span class="tag-origen">(Planta)</span>`
      : "";
    const varianteTxt = construirTextoVarianteItem(it);
    const varianteHtml = varianteTxt
      ? `<div class="item-var">${escaparHtml(varianteTxt)}</div>`
      : "";

    return `
      <tr>
        <td class="col-num-item">${idx + 1}</td>
        <td class="col-cod">${escaparHtml(it.codigo || "")}</td>
        <td class="col-desc">${escaparHtml(it.descripcion || "")}${origenTag}${varianteHtml}</td>
        <td class="num col-cant">${cant}</td>
        <td class="num col-punit">${formatearMontoEnMoneda(pUnit, monedaBase, tasas, tarifaVentaModo)}</td>
        <td class="num col-tot">${formatearMontoEnMoneda(sub, monedaBase, tasas, tarifaVentaModo)}</td>
      </tr>
    `;
  }).join("");

  const fichaDerechaHtml = construirFichaDerechaEjecutiva({
    esCotizacion: esCot,
    validezDias,
    venceFechaTxt,
    envio,
    tarifaVentaModo
  });

  const pagosHtml = !esCot && Array.isArray(pagos) && pagos.length
    ? `
      <div class="pagos-box">
        <div class="pagos-title">Formas de Pago Registradas</div>
        ${pagos.map((p) => {
          const metLow = String(p.metodo || "").toLowerCase();
          const esBs = metLow.includes("bs");
          const esEur = metLow.includes("eur");
          const bsTxt = esBs && Number(p.montoBs || 0) > 0 ? ` • Bs. ${fmtNum(p.montoBs)}` : "";
          const tasaBsTag = esBs && p.tasaBsModo ? ` [${escaparHtml(p.tasaBsModo)}]` : "";
          const montoLinea = esEur && Number(p.montoEur || 0) > 0
            ? `€ ${fmtNum(p.montoEur)}`
            : `${simCanal}${fmtNum(p.montoUsd)}`;
          return `
            <div class="pago-line">
              <span>${escaparHtml(p.metodo || "Efectivo USD")}${tasaBsTag}${p.referencia ? ` (Ref: ${escaparHtml(p.referencia)})` : ""}${bsTxt}</span>
              <strong>${montoLinea}</strong>
            </div>
          `;
        }).join("")}
      </div>
    `
    : "";

  const html = `
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8" />
      <title>${escaparHtml(tipo)} #${escaparHtml(folio)}</title>
      <style>
        @page {
          size: letter portrait;
          margin: 12mm 13mm;
        }
        * { box-sizing: border-box; }
        body {
          font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
          color: #0f172a;
          margin: 0;
          padding: 0;
          font-size: 12px;
          line-height: 1.45;
          background: #ffffff;
        }
        .sheet {
          width: 100%;
          max-width: 100%;
          min-height: 245mm;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
        }
        .header {
          display: flex;
          justify-content: space-between;
          align-items: stretch;
          gap: 20px;
          padding-bottom: 16px;
          border-bottom: 2.5px solid #0f172a;
        }
        .brand-col {
          flex: 1.25;
          min-width: 0;
          display: flex;
          gap: 14px;
          align-items: flex-start;
        }
        .logo-slot {
          width: 96px;
          height: 76px;
          border: 1px solid #cbd5e1;
          border-radius: 10px;
          background: #f8fafc;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          overflow: hidden;
          padding: 6px;
        }
        .logo-img {
          max-width: 100%;
          max-height: 100%;
          width: auto;
          height: auto;
          object-fit: contain;
        }
        .logo-placeholder {
          font-size: 9px;
          font-weight: 800;
          text-transform: uppercase;
          letter-spacing: 0.6px;
          color: #64748b;
          text-align: center;
          line-height: 1.25;
        }
        .emp-info {
          min-width: 0;
          flex: 1;
        }
        .emp-name {
          font-size: 18px;
          font-weight: 800;
          letter-spacing: -0.2px;
          margin: 0 0 3px 0;
          color: #0f172a;
        }
        .emp-meta {
          font-size: 11px;
          color: #334155;
          margin: 1px 0;
        }
        .doc-col {
          width: 245px;
          flex-shrink: 0;
          background: #f8fafc;
          border: 1.5px solid #0f172a;
          border-radius: 10px;
          padding: 12px 14px;
          text-align: right;
        }
        .doc-type {
          font-size: 13px;
          font-weight: 800;
          letter-spacing: 0.8px;
          color: #0f172a;
          text-transform: uppercase;
        }
        .doc-folio {
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-size: 18px;
          font-weight: 800;
          color: #0f172a;
          margin-top: 3px;
        }
        .doc-fecha {
          font-size: 11px;
          color: #475569;
          margin-top: 5px;
          font-weight: 600;
        }
        .badge-anulada {
          display: inline-block;
          margin-top: 7px;
          padding: 2px 8px;
          border-radius: 4px;
          background: #fee2e2;
          color: #b91c1c;
          border: 1px solid #fca5a5;
          font-size: 10.5px;
          font-weight: 800;
          letter-spacing: 0.5px;
        }
        .meta-grid {
          display: grid;
          grid-template-columns: 1fr 1.15fr;
          gap: 12px;
          margin-top: 14px;
        }
        .ficha-box {
          padding: 11px 14px;
          background: #f8fafc;
          border: 1px solid #cbd5e1;
          border-radius: 10px;
        }
        .ficha-entrega-destacada {
          background: #eff6ff;
          border-color: #93c5fd;
        }
        .ficha-cotizacion-validez {
          background: #fffbeb;
          border-color: #fcd34d;
        }
        .ficha-top-row {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 8px;
          margin-bottom: 4px;
        }
        .ficha-label {
          font-size: 10.5px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.4px;
          color: #475569;
        }
        .ficha-badge {
          font-size: 10px;
          font-weight: 800;
          text-transform: uppercase;
          padding: 2px 7px;
          border-radius: 999px;
          background: #dbeafe;
          color: #1e40af;
        }
        .ficha-badge-amber {
          font-size: 10px;
          font-weight: 800;
          text-transform: uppercase;
          padding: 2px 7px;
          border-radius: 999px;
          background: #fef3c7;
          color: #92400e;
        }
        .ficha-valor {
          font-size: 13px;
          font-weight: 800;
          color: #0f172a;
          margin-top: 2px;
        }
        .ficha-dir-principal {
          font-size: 12px;
          font-weight: 700;
          color: #0f172a;
          margin-top: 3px;
        }
        .ficha-dir-lbl {
          color: #1e3a8a;
          font-weight: 800;
        }
        .ficha-sub {
          font-size: 11px;
          color: #334155;
          margin-top: 3px;
        }
        .mono-ref {
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-weight: 800;
          color: #0f172a;
        }
        .items-section {
          flex: 1;
          margin-top: 16px;
        }
        table.items {
          width: 100%;
          border-collapse: collapse;
        }
        table.items th {
          background: #0f172a;
          color: #ffffff;
          font-size: 10.5px;
          text-transform: uppercase;
          letter-spacing: 0.5px;
          padding: 9px 10px;
          text-align: left;
        }
        table.items th.num, table.items td.num {
          text-align: right;
          white-space: nowrap;
        }
        table.items td {
          padding: 10px 10px;
          border-bottom: 1px solid #e2e8f0;
          vertical-align: top;
          font-size: 12px;
        }
        table.items tbody tr:nth-child(even) td {
          background: #fcfcfd;
        }
        .col-num-item {
          width: 34px;
          color: #64748b;
          font-weight: 700;
          font-size: 11px;
        }
        .col-cod {
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-weight: 800;
          white-space: nowrap;
          width: 1%;
          padding-right: 14px !important;
        }
        .col-desc {
          word-break: break-word;
        }
        .item-var {
          font-size: 10.5px;
          font-weight: 700;
          color: #475569;
          margin-top: 2px;
        }
        .col-cant { width: 62px; }
        .col-punit { width: 115px; }
        .col-tot { width: 120px; font-weight: 800; }
        .tag-origen {
          font-size: 10px;
          color: #475569;
          font-weight: 600;
        }
        .footer-grid {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 20px;
          margin-top: 22px;
          padding-top: 14px;
          border-top: 1.5px solid #cbd5e1;
        }
        .obs-col {
          flex: 1;
          min-width: 0;
          font-size: 11px;
          color: #334155;
        }
        .obs-box {
          padding: 9px 12px;
          border-radius: 8px;
          background: #f8fafc;
          border: 1px solid #e2e8f0;
          margin-bottom: 10px;
        }
        .pagos-box {
          padding: 10px 12px;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          background: #f8fafc;
        }
        .pagos-title {
          font-size: 10px;
          font-weight: 800;
          text-transform: uppercase;
          letter-spacing: 0.4px;
          color: #334155;
          margin-bottom: 5px;
        }
        .pago-line {
          display: flex;
          justify-content: space-between;
          gap: 10px;
          font-size: 11.5px;
          padding: 2px 0;
        }
        .totales-col {
          width: 320px;
          flex-shrink: 0;
        }
        table.totales {
          width: 100%;
          border-collapse: collapse;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          overflow: hidden;
        }
        table.totales td {
          padding: 7px 10px;
          border-bottom: 1px solid #e2e8f0;
          font-size: 12px;
          font-weight: 700;
        }
        table.totales tr.tot-sub td {
          font-size: 11.5px;
          font-weight: 600;
          color: #334155;
          background: #f8fafc;
          padding: 6px 10px;
        }
        table.totales td.num {
          text-align: right;
          white-space: nowrap;
        }
        table.totales tr.tot-main td {
          background: #0f172a;
          color: #ffffff;
          font-size: 13px;
          font-weight: 800;
          border-bottom: none;
          padding: 9px 10px;
        }
        .doc-footer-note {
          margin-top: 18px;
          padding-top: 8px;
          border-top: 1px solid #e2e8f0;
          display: flex;
          justify-content: space-between;
          font-size: 10px;
          color: #64748b;
        }
        @media print {
          body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        }
      </style>
    </head>
    <body>
      <div class="sheet">
        <div>
          <div class="header">
            <div class="brand-col">
              <div class="logo-slot">
                ${logo
                  ? `<img src="${logo}" alt="Logo" class="logo-img" />`
                  : `<span class="logo-placeholder">LOGO<br/>EMPRESA</span>`}
              </div>
              <div class="emp-info">
                <h1 class="emp-name">${nombreEmp}</h1>
                ${rifEmp ? `<p class="emp-meta"><strong>RIF:</strong> ${rifEmp}</p>` : ""}
                ${dirEmp ? `<p class="emp-meta">${dirEmp}</p>` : ""}
                ${(telEmp || emailEmp) ? `<p class="emp-meta">${telEmp ? `Telf: ${telEmp}` : ""} ${emailEmp ? `• ${emailEmp}` : ""}</p>` : ""}
              </div>
            </div>
            <div class="doc-col">
              <div class="doc-type">${escaparHtml(tipo)}</div>
              <div class="doc-folio">N° ${escaparHtml(folio)}</div>
              <div class="doc-fecha">Fecha: ${escaparHtml(fechaTxt)}</div>
              ${anulada ? `<div class="badge-anulada">ANULADA</div>` : ""}
            </div>
          </div>

          <div class="meta-grid">
            <div class="ficha-box">
              <div class="ficha-label">Datos del Cliente</div>
              <div class="ficha-valor">${nomCli}</div>
              <div class="ficha-sub"><strong>Cédula / RIF:</strong> <span class="mono-ref">${docCli}</span></div>
            </div>
            ${fichaDerechaHtml}
          </div>

          <div class="items-section">
            <table class="items">
              <thead>
                <tr>
                  <th class="col-num-item">#</th>
                  <th>Código</th>
                  <th>Descripción</th>
                  <th class="num">Cant.</th>
                  <th class="num">P. Unit (${simboloCol})</th>
                  <th class="num">Subtotal (${simboloCol})</th>
                </tr>
              </thead>
              <tbody>
                ${filasItems}
              </tbody>
            </table>
          </div>
        </div>

        <div>
          <div class="footer-grid">
            <div class="obs-col">
              ${observaciones ? `<div class="obs-box"><strong>Observaciones:</strong> ${escaparHtml(observaciones)}</div>` : ""}
              ${pagosHtml}
            </div>
            <div class="totales-col">
              <table class="totales">
                ${construirFilasTotales(totalUsd, monedas, tasas, { subtotalProductosUsd, montoEnvioUsd, envio, tarifaVentaModo })}
              </table>
            </div>
          </div>

          <div class="doc-footer-note">
            <span>${nombreEmp}${rifEmp ? ` • RIF: ${rifEmp}` : ""}</span>
            <span>Documento no fiscal • ${escaparHtml(tipo)} #${escaparHtml(folio)}</span>
          </div>
        </div>
      </div>
    </body>
    </html>
  `;

  abrirVentanaImpresion(html, `${tipo} #${folio}`);
}

export function imprimirTicket80mm({
  tipo = "NOTA DE ENTREGA",
  esCotizacion = false,
  validezDias = 3,
  venceFechaTxt = "",
  folio = "00001",
  empresa = {},
  cliente = {},
  items = [],
  subtotalProductosUsd = 0,
  montoEnvioUsd = 0,
  totalUsd = 0,
  tarifaVentaModo = "USDT",
  monedas = ["USD", "BS"],
  tasas = {},
  pagos = [],
  envio = null,
  fecha = "",
  observaciones = "",
  anulada = false
} = {}) {
  const esCot = Boolean(esCotizacion || String(tipo || "").toUpperCase().includes("COTIZAC"));
  const logo = obtenerLogoDocumento(empresa);
  const fechaTxt = formatearFechaVE(fecha);
  const monedaBase = obtenerMonedaBaseTabla(monedas, tarifaVentaModo);
  const simCanal = simboloPorTarifa(tarifaVentaModo);
  const telEmp = empresa.telefonos || empresa.telefono || "";

  const extraTicketHtml = esCot
    ? `
      <hr />
      <div class="bold">VALIDEZ: ${Math.max(1, Number(validezDias || 3))} DÍAS</div>
      ${venceFechaTxt ? `<div>Válida hasta: ${escaparHtml(venceFechaTxt)}</div>` : ""}
    `
    : (envio
      ? `
        <hr />
        <div class="bold">${envio.tipo === "nacional" ? `ENVÍO NACIONAL (${escaparHtml(envio.agencia || "Agencia")})` : "DELIVERY"}</div>
        ${envio.destino ? `<div>Dirección / Destino: ${escaparHtml(envio.destino)}</div>` : ""}
        ${envio.destinatario ? `<div>Recibe: ${escaparHtml(envio.destinatario)}${envio.telefono ? ` (${escaparHtml(envio.telefono)})` : ""}</div>` : ""}
        <div>Flete: ${escaparHtml(etiquetaModalidadFlete(envio, tarifaVentaModo))}</div>
        ${envio.guia ? `<div class="bold">Guía: ${escaparHtml(envio.guia)}</div>` : ""}
      `
      : "");

  const html = `
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8" />
      <title>Ticket ${escaparHtml(folio)}</title>
      <style>
        @page { size: 80mm auto; margin: 3mm; }
        body {
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-size: 11px;
          color: #000;
          width: 74mm;
          margin: 0 auto;
        }
        .center { text-align: center; }
        .logo-tkt {
          display: block;
          margin: 0 auto 6px auto;
          max-width: 58mm;
          max-height: 24mm;
          width: auto;
          height: auto;
          object-fit: contain;
        }
        hr { border: none; border-top: 1px dashed #000; margin: 6px 0; }
        .row { display: flex; justify-content: space-between; gap: 6px; }
        .bold { font-weight: 700; }
        .item { margin-bottom: 5px; }
        .var-tkt { font-size: 10px; }
        td.num { text-align: right; white-space: nowrap; }
        tr.tot-main td { font-weight: 700; }
      </style>
    </head>
    <body>
      <div class="center">
        ${logo ? `<img src="${logo}" alt="Logo" class="logo-tkt" />` : ""}
        <div class="bold">${escaparHtml(empresa.nombre || "MI EMPRESA")}</div>
        ${empresa.rif ? `<div>RIF: ${escaparHtml(empresa.rif)}</div>` : ""}
        ${telEmp ? `<div>Telf: ${escaparHtml(telEmp)}</div>` : ""}
      </div>
      <hr />
      <div class="row"><span class="bold">${escaparHtml(tipo)}</span><span class="bold">#${escaparHtml(folio)}</span></div>
      ${anulada ? `<div class="center bold">*** DOCUMENTO ANULADO ***</div>` : ""}
      <div>Fecha: ${escaparHtml(fechaTxt)}</div>
      <div>Cliente: ${escaparHtml(cliente.nombre || "Consumidor Final")}</div>
      <div>Doc: ${escaparHtml(cliente.documento || "V-00000000")}</div>
      <hr />
      ${(items || []).map((it) => {
        const varTxt = construirTextoVarianteItem(it);
        return `
          <div class="item">
            <div class="bold">${escaparHtml(it.codigo || "")} - ${escaparHtml(it.descripcion || "")}</div>
            ${varTxt ? `<div class="var-tkt">${escaparHtml(varTxt)}</div>` : ""}
            <div class="row">
              <span>${it.cantidad} × ${formatearMontoEnMoneda(it.precioUsd, monedaBase, tasas, tarifaVentaModo)}</span>
              <span class="bold">${formatearMontoEnMoneda(Number(it.cantidad || 1) * Number(it.precioUsd || 0), monedaBase, tasas, tarifaVentaModo)}</span>
            </div>
          </div>
        `;
      }).join("")}
      <hr />
      <table style="width:100%; border-collapse:collapse;">
        ${construirFilasTotales(totalUsd, monedas, tasas, { subtotalProductosUsd, montoEnvioUsd, envio, tarifaVentaModo })}
      </table>
      ${extraTicketHtml}
      ${!esCot && Array.isArray(pagos) && pagos.length ? `
        <hr />
        <div class="bold">PAGOS:</div>
        ${pagos.map((p) => {
          const esEur = String(p.metodo || "").toLowerCase().includes("eur");
          const mTxt = esEur && Number(p.montoEur || 0) > 0 ? `€ ${fmtNum(p.montoEur)}` : `${simCanal}${fmtNum(p.montoUsd)}`;
          return `<div class="row"><span>${escaparHtml(p.metodo)}${p.referencia ? ` (${escaparHtml(p.referencia)})` : ""}</span><span>${mTxt}</span></div>`;
        }).join("")}
      ` : ""}
      ${observaciones ? `<hr /><div>${escaparHtml(observaciones)}</div>` : ""}
      <hr />
      <div class="center">${esCot ? "¡Esperamos su confirmación!" : "¡Gracias por su compra!"}</div>
    </body>
    </html>
  `;

  abrirVentanaImpresion(html, `Ticket #${folio}`);
}

export function abrirDocumentoPDF(tipoDoc, registro = {}, state = {}) {
  const esCotizacion = String(tipoDoc || "").toLowerCase() === "cotizacion";
  const tasasBase = state?.tasas || {};
  const bcvActual =
    state?.modoTasaBCV === "manana" && Number(tasasBase.bcvManana || 0) > 0
      ? Number(tasasBase.bcvManana)
      : Number(tasasBase.bcvHoy || 0);
  const bcvDoc = Number(registro.tasaBcvUsada || 0) > 0 ? Number(registro.tasaBcvUsada) : bcvActual;
  const usdtDoc = Number(registro.tasaUsdtUsada || 0) > 0 ? Number(registro.tasaUsdtUsada) : Number(tasasBase.usdt || 0);
  const eurDoc = Number(registro.tasaEurUsada || 0) > 0 ? Number(registro.tasaEurUsada) : Number(tasasBase.eur || 0);
  const etiquetaBcvDoc = resolverEtiquetaBcvDocumento(registro, state);
  const tarifaVentaModo = registro.tarifaVentaModo || "USDT";
  const simCanal = simboloPorTarifa(tarifaVentaModo);

  const tasasDoc = {
    ...tasasBase,
    bcvActiva: bcvDoc,
    bcvHoy: bcvDoc,
    usdt: usdtDoc,
    eur: eurDoc,
    modoTasaBCV: registro.modoTasaBCV || state?.modoTasaBCV || "hoy",
    etiquetaBcv: etiquetaBcvDoc
  };

  const monedasDoc = Array.isArray(registro.monedas) && registro.monedas.length
    ? registro.monedas
    : ["USD", "BS"];

  const fechaDoc = formatearFechaVE(registro.fechaIso || "", registro.creadoTs || 0);
  const validezDias = Math.max(1, Number(registro.validezDias || 3));
  let venceIso = String(registro.venceIso || "").trim();
  if (!venceIso && esCotizacion) {
    if (registro.expiraTs) {
      venceIso = obtenerFechaLocalIso(Number(registro.expiraTs));
    } else {
      venceIso = sumarDiasLocalIso(validezDias, Number(registro.creadoTs || Date.now()));
    }
  }
  const venceFechaTxt = esCotizacion ? formatearSoloFechaVE(venceIso) : "";

  const obsPartes = [];

  if (registro.anulada) {
    obsPartes.push("DOCUMENTO ANULADO.");
  }

  if (esCotizacion) {
    const soloUsd = monedasDoc.length === 1 && monedasDoc[0] === "USD";
    obsPartes.push(
      soloUsd
        ? `Cotización válida por ${validezDias} días (hasta ${venceFechaTxt}), sujeta a disponibilidad de inventario.`
        : `Cotización válida por ${validezDias} días (hasta ${venceFechaTxt}), sujeta a disponibilidad de inventario y tasas vigentes al momento del pago.`
    );
  } else {
    const descFavor = Number(registro.saldoFavorAplicadoUsd || 0);
    const vuelto = Number(registro.vueltoEntregadoUsd || 0);
    const sobrepago = Number(registro.sobrepagoUsd || 0);
    const saldoPend = Number(registro.saldoPendienteUsd || 0);

    if (descFavor > 0.01) obsPartes.push(`Saldo a favor descontado: -${simCanal}${fmtNum(descFavor)}.`);
    if (vuelto > 0.01) obsPartes.push(`Vuelto entregado: ${simCanal}${fmtNum(vuelto)}.`);
    if (sobrepago > 0.01) obsPartes.push(`Acreditado a saldo a favor: +${simCanal}${fmtNum(sobrepago)}.`);

    if (!registro.anulada && (registro.esCredito || saldoPend > 0.01)) {
      const plazo = Number(registro.diasCredito || 15);
      obsPartes.push(`Crédito (${plazo} días) • Saldo pendiente: ${formatearSaldoCreditoObs(saldoPend, registro.monedaCredito || "USDT")}.`);
    } else if (!registro.anulada && Array.isArray(registro.abonos) && registro.abonos.length) {
      obsPartes.push("Nota saldada.");
    }
  }

  imprimirDocumentoCarta({
    tipo: esCotizacion ? "COTIZACIÓN" : "NOTA DE ENTREGA",
    esCotizacion,
    validezDias,
    venceFechaTxt,
    folio: registro.folio || registro.id || "00001",
    empresa: state?.empresa || {},
    cliente: registro.cliente || { documento: "V-00000000", nombre: "Consumidor Final" },
    items: registro.items || [],
    subtotalProductosUsd: Number(registro.subtotalProductosUsd || 0),
    montoEnvioUsd: Number(registro.montoEnvioUsd || registro.envio?.montoEnvioUsd || 0),
    totalUsd: Number(registro.totalUsd || 0),
    tarifaVentaModo,
    monedas: monedasDoc,
    tasas: tasasDoc,
    pagos: esCotizacion ? [] : (registro.pagos || []),
    envio: esCotizacion ? null : (registro.envio || null),
    fecha: fechaDoc,
    observaciones: obsPartes.join(" "),
    anulada: Boolean(registro.anulada)
  });
}
