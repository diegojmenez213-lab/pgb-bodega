// venezuela/modules/documentos-pdf.js
import { obtenerFechaLocalIso } from "../core/db.js";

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

function formatearMontoEnMoneda(montoBase, moneda, tasas = {}, tarifaVentaModo = "USDT") {
  const val = Number(montoBase || 0);
  const bcv = Number(tasas.bcvActiva || tasas.bcvHoy || 0);
  const eur = Number(tasas.eur || 0);
  const usdt = Number(tasas.usdt || 0);

  if (tarifaVentaModo === "EUR") {
    if (moneda === "EUR") return `€ ${fmtNum(val)}`;
    if (moneda === "BS") return eur > 0 ? `Bs. ${fmtNum(val * eur)}` : "Bs. --";
    if (moneda === "USD") return bcv > 0 && eur > 0 ? `$${fmtNum((val * eur) / bcv)}` : `$${fmtNum(val)}`;
    if (moneda === "USDT") return usdt > 0 && eur > 0 ? `${fmtNum((val * eur) / usdt)} USDT` : `${fmtNum(val)} USDT`;
    return `€ ${fmtNum(val)}`;
  }

  if (moneda === "BS") {
    return bcv > 0 ? `Bs. ${fmtNum(val * bcv)}` : "Bs. --";
  }
  if (moneda === "USDT") {
    const conv = bcv > 0 && usdt > 0 ? (val * bcv) / usdt : val;
    return `${fmtNum(conv)} USDT`;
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
  const base = Number(totalUsd || 0);
  const envioVal = Math.max(0, Number(montoEnvioUsd || envio?.montoEnvioUsd || 0));
  const subProd = Number(subtotalProductosUsd || 0) > 0
    ? Number(subtotalProductosUsd)
    : Math.max(0, Number((base - envioVal).toFixed(2)));
  const bcv = Number(tasas.bcvActiva || tasas.bcvHoy || 0);
  const eur = Number(tasas.eur || 0);
  const usdt = Number(tasas.usdt || 0);
  const etiquetaBcv = escaparHtml(
    tasas.etiquetaBcv ||
    (tasas.modoTasaBCV === "manana" ? (tasas.etiquetaProxima || "BCV Mañana") : "BCV")
  );
  const listaMonedas = Array.isArray(monedas) && monedas.length ? monedas : ["USD", "BS"];
  const monedaBase = obtenerMonedaBaseTabla(listaMonedas, tarifaVentaModo);
  const filas = [];

  if (envioVal > 0.005) {
    const lblEnvio = envio?.tipo === "delivery"
      ? "Delivery Local"
      : `Flete ${escaparHtml(envio?.agencia || "Envío")}`;
    filas.push(`
      <tr class="tot-sub">
        <td>Subtotal Productos</td>
        <td class="num">${formatearMontoEnMoneda(subProd, monedaBase, tasas, tarifaVentaModo)}</td>
      </tr>
      <tr class="tot-sub">
        <td>${lblEnvio}</td>
        <td class="num">+${formatearMontoEnMoneda(envioVal, monedaBase, tasas, tarifaVentaModo)}</td>
      </tr>
    `);
  }

  let primeraPrincipal = true;

  if (tarifaVentaModo === "EUR") {
    filas.push(`
      <tr class="tot-row tot-main">
        <td>TOTAL EUR ${eur > 0 ? `(BCV ${eur.toFixed(2)} Bs)` : ""}</td>
        <td class="num">€ ${fmtNum(base)}</td>
      </tr>
    `);
    primeraPrincipal = false;
    if (listaMonedas.includes("BS")) {
      filas.push(`
        <tr class="tot-row">
          <td>TOTAL Bs. ${eur > 0 ? `(EUR ${eur.toFixed(2)})` : ""}</td>
          <td class="num">${eur > 0 ? `Bs. ${fmtNum(base * eur)}` : "Bs. --"}</td>
        </tr>
      `);
    }
    return filas.join("");
  }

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
      const valUsdt = tarifaVentaModo === "USDT"
        ? base
        : (bcv > 0 && usdt > 0 ? (base * bcv) / usdt : base);
      filas.push(`
        <tr class="${clase}">
          <td>TOTAL USDT ${usdt > 0 ? `(Ref. ${usdt.toFixed(2)} Bs)` : ""}</td>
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

function etiquetaModalidadFlete(envio = {}) {
  const mod = envio.modalidadPagoEnvio || "cod";
  if (mod === "cod") return "Cobro a Destino (COD)";
  if (mod === "prepagado") {
    const m = Number(envio.montoEnvioUsd || 0);
    return m > 0 ? `Flete Prepagado ($${fmtNum(m)})` : "Flete Prepagado";
  }
  return "Incluido / Cortesía";
}

function etiquetaEstadoEnvio(envio = {}) {
  if (envio.estadoEnvio === "entregado") return "Entregado";
  if (envio.estadoEnvio === "enviado" || envio.guia) return "Enviado";
  return "Por despachar";
}

function construirBloqueEnvioCarta(envio) {
  if (!envio) return "";
  const esNac = envio.tipo === "nacional";
  const titulo = esNac
    ? `Envío Nacional • ${escaparHtml(envio.agencia || "Agencia")}`
    : "Delivery Local";
  const recibe = [
    envio.destinatario || "",
    envio.cedulaDestinatario ? `(${envio.cedulaDestinatario})` : ""
  ].filter(Boolean).join(" ");

  return `
    <div class="envio-box">
      <div class="envio-header">
        <span>${titulo}</span>
        <span class="envio-estado">${escaparHtml(etiquetaEstadoEnvio(envio))}</span>
      </div>
      ${envio.destino ? `<div class="envio-line"><strong>Destino:</strong> ${escaparHtml(envio.destino)}</div>` : ""}
      ${recibe ? `<div class="envio-line"><strong>Recibe:</strong> ${escaparHtml(recibe)}${envio.telefono ? ` • <strong>Telf:</strong> ${escaparHtml(envio.telefono)}` : ""}</div>` : ""}
      <div class="envio-line">
        <strong>Flete:</strong> ${escaparHtml(etiquetaModalidadFlete(envio))}
        ${esNac ? ` • <strong>N° Guía:</strong> <span class="envio-guia">${envio.guia ? escaparHtml(envio.guia) : "Pendiente por asignar"}</span>` : ""}
      </div>
    </div>
  `;
}

function abrirVentanaImpresion(html, titulo) {
  const win = window.open("", "_blank", "width=900,height=750");
  if (!win) {
    alert("Permite las ventanas emergentes (pop-ups) para generar el PDF.");
    return;
  }
  win.document.open();
  win.document.write(html);
  win.document.close();
  win.document.title = titulo;

  const lanzarPrint = () => {
    setTimeout(() => {
      win.focus();
      win.print();
    }, 250);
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
  }
}

export function imprimirDocumentoCarta({
  tipo = "NOTA DE ENTREGA",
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

  const filasItems = (items || []).map((it) => {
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
        <td class="col-cod">${escaparHtml(it.codigo || "")}</td>
        <td class="col-desc">${escaparHtml(it.descripcion || "")}${origenTag}${varianteHtml}</td>
        <td class="num col-cant">${cant}</td>
        <td class="num col-punit">${formatearMontoEnMoneda(pUnit, monedaBase, tasas, tarifaVentaModo)}</td>
        <td class="num col-tot">${formatearMontoEnMoneda(sub, monedaBase, tasas, tarifaVentaModo)}</td>
      </tr>
    `;
  }).join("");

  const envioHtml = construirBloqueEnvioCarta(envio);

  const pagosHtml = Array.isArray(pagos) && pagos.length
    ? `
      <div class="pagos-box">
        <div class="pagos-title">Formas de Pago Registradas</div>
        ${pagos.map((p) => {
          const esBs = String(p.metodo || "").toLowerCase().includes("bs");
          const bsTxt = esBs && Number(p.montoBs || 0) > 0 ? ` • Bs. ${fmtNum(p.montoBs)}` : "";
          const tasaBsTag = esBs && p.tasaBsModo ? ` [${escaparHtml(p.tasaBsModo)}]` : "";
          return `
            <div class="pago-line">
              <span>${escaparHtml(p.metodo || "Efectivo USD")}${tasaBsTag}${p.referencia ? ` (Ref: ${escaparHtml(p.referencia)})` : ""}${bsTxt}</span>
              <strong>$${fmtNum(p.montoUsd)}</strong>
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
          margin: 12mm 14mm;
        }
        * { box-sizing: border-box; }
        body {
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
          color: #0f172a;
          margin: 0;
          padding: 0;
          font-size: 12px;
          line-height: 1.4;
          background: #ffffff;
        }
        .sheet {
          width: 100%;
          max-width: 780px;
          margin: 0 auto;
        }
        .header {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 18px;
          padding-bottom: 14px;
          border-bottom: 2px solid #0f172a;
        }
        .brand-col {
          flex: 1;
          min-width: 0;
        }
        .logo-wrap {
          margin-bottom: 8px;
        }
        .logo-img {
          display: block;
          max-width: 240px;
          max-height: 100px;
          width: auto;
          height: auto;
          object-fit: contain;
        }
        .emp-name {
          font-size: 16px;
          font-weight: 800;
          margin: 0 0 2px 0;
          color: #0f172a;
        }
        .emp-meta {
          font-size: 11px;
          color: #334155;
          margin: 0;
        }
        .doc-col {
          text-align: right;
          flex-shrink: 0;
          min-width: 185px;
        }
        .doc-type {
          font-size: 15px;
          font-weight: 800;
          letter-spacing: 0.4px;
          color: #0f172a;
          text-transform: uppercase;
        }
        .doc-folio {
          font-size: 14px;
          font-weight: 800;
          color: #0f172a;
          margin-top: 3px;
        }
        .doc-fecha {
          font-size: 11px;
          color: #475569;
          margin-top: 4px;
        }
        .badge-anulada {
          display: inline-block;
          margin-top: 6px;
          padding: 2px 8px;
          border-radius: 4px;
          background: #fee2e2;
          color: #b91c1c;
          border: 1px solid #fca5a5;
          font-size: 11px;
          font-weight: 800;
          letter-spacing: 0.5px;
        }
        .cliente-box {
          margin-top: 12px;
          padding: 9px 12px;
          background: #f8fafc;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          display: flex;
          justify-content: space-between;
          gap: 12px;
          flex-wrap: wrap;
        }
        .cliente-box div {
          font-size: 12px;
        }
        table.items {
          width: 100%;
          border-collapse: collapse;
          margin-top: 14px;
        }
        table.items th {
          background: #0f172a;
          color: #ffffff;
          font-size: 10.5px;
          text-transform: uppercase;
          letter-spacing: 0.4px;
          padding: 8px 8px;
          text-align: left;
        }
        table.items th.num, table.items td.num {
          text-align: right;
          white-space: nowrap;
        }
        table.items td {
          padding: 8px 8px;
          border-bottom: 1px solid #e2e8f0;
          vertical-align: top;
          font-size: 11.5px;
        }
        .col-cod {
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-weight: 700;
          white-space: nowrap;
          width: 1%;
          padding-right: 12px !important;
        }
        .col-desc {
          word-break: break-word;
        }
        .item-var {
          font-size: 10px;
          font-weight: 700;
          color: #475569;
          margin-top: 2px;
        }
        .col-cant { width: 55px; }
        .col-punit { width: 110px; }
        .col-tot { width: 115px; font-weight: 700; }
        .tag-origen {
          font-size: 10px;
          color: #475569;
          font-weight: 600;
        }
        .footer-grid {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 18px;
          margin-top: 16px;
        }
        .obs-col {
          flex: 1;
          font-size: 11px;
          color: #334155;
        }
        .envio-box {
          margin-top: 8px;
          padding: 9px 11px;
          border: 1px solid #c7d2fe;
          border-radius: 7px;
          background: #eef2ff;
        }
        .envio-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 8px;
          font-size: 10.5px;
          font-weight: 800;
          text-transform: uppercase;
          color: #312e81;
          margin-bottom: 4px;
        }
        .envio-estado {
          background: #ffffff;
          border: 1px solid #c7d2fe;
          border-radius: 4px;
          padding: 1px 6px;
          font-size: 9.5px;
          font-weight: 800;
          color: #3730a3;
        }
        .envio-line {
          font-size: 11px;
          color: #1e293b;
          padding: 1px 0;
        }
        .envio-guia {
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-weight: 800;
          color: #0f172a;
        }
        .pagos-box {
          margin-top: 8px;
          padding: 8px 10px;
          border: 1px solid #e2e8f0;
          border-radius: 6px;
          background: #f8fafc;
        }
        .pagos-title {
          font-size: 10px;
          font-weight: 800;
          text-transform: uppercase;
          color: #475569;
          margin-bottom: 4px;
        }
        .pago-line {
          display: flex;
          justify-content: space-between;
          font-size: 11px;
          padding: 1px 0;
        }
        .totales-col {
          width: 300px;
          flex-shrink: 0;
        }
        table.totales {
          width: 100%;
          border-collapse: collapse;
        }
        table.totales td {
          padding: 6px 8px;
          border-bottom: 1px solid #e2e8f0;
          font-size: 11.5px;
          font-weight: 700;
        }
        table.totales tr.tot-sub td {
          font-size: 11px;
          font-weight: 600;
          color: #475569;
          padding: 4px 8px;
        }
        table.totales td.num {
          text-align: right;
          white-space: nowrap;
        }
        table.totales tr.tot-main td {
          background: #0f172a;
          color: #ffffff;
          font-size: 12.5px;
          font-weight: 800;
          border-bottom: none;
        }
        @media print {
          body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        }
      </style>
    </head>
    <body>
      <div class="sheet">
        <div class="header">
          <div class="brand-col">
            ${logo ? `<div class="logo-wrap"><img src="${logo}" alt="Logo" class="logo-img" /></div>` : ""}
            <h1 class="emp-name">${nombreEmp}</h1>
            ${rifEmp ? `<p class="emp-meta"><strong>RIF:</strong> ${rifEmp}</p>` : ""}
            ${dirEmp ? `<p class="emp-meta">${dirEmp}</p>` : ""}
            ${(telEmp || emailEmp) ? `<p class="emp-meta">${telEmp ? `Telf: ${telEmp}` : ""} ${emailEmp ? `• ${emailEmp}` : ""}</p>` : ""}
          </div>
          <div class="doc-col">
            <div class="doc-type">${escaparHtml(tipo)}</div>
            <div class="doc-folio">N° ${escaparHtml(folio)}</div>
            <div class="doc-fecha">Fecha: ${escaparHtml(fechaTxt)}</div>
            ${anulada ? `<div class="badge-anulada">ANULADA</div>` : ""}
          </div>
        </div>

        <div class="cliente-box">
          <div><strong>Cliente:</strong> ${nomCli}</div>
          <div><strong>Cédula / RIF:</strong> ${docCli}</div>
        </div>

        <table class="items">
          <thead>
            <tr>
              <th>Código</th>
              <th>Descripción</th>
              <th class="num">Cant.</th>
              <th class="num">P. Unit (${simboloCol})</th>
              <th class="num">Total (${simboloCol})</th>
            </tr>
          </thead>
          <tbody>
            ${filasItems}
          </tbody>
        </table>

        <div class="footer-grid">
          <div class="obs-col">
            ${observaciones ? `<div><strong>Observaciones:</strong> ${escaparHtml(observaciones)}</div>` : ""}
            ${envioHtml}
            ${pagosHtml}
          </div>
          <div class="totales-col">
            <table class="totales">
              ${construirFilasTotales(totalUsd, monedas, tasas, { subtotalProductosUsd, montoEnvioUsd, envio, tarifaVentaModo })}
            </table>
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
  const logo = obtenerLogoDocumento(empresa);
  const fechaTxt = formatearFechaVE(fecha);
  const monedaBase = obtenerMonedaBaseTabla(monedas, tarifaVentaModo);
  const telEmp = empresa.telefonos || empresa.telefono || "";

  const envioTicketHtml = envio
    ? `
      <hr />
      <div class="bold">${envio.tipo === "nacional" ? `ENVÍO: ${escaparHtml(envio.agencia || "Nacional")}` : "DELIVERY LOCAL"}</div>
      ${envio.destino ? `<div>Dest: ${escaparHtml(envio.destino)}</div>` : ""}
      ${envio.destinatario ? `<div>Recibe: ${escaparHtml(envio.destinatario)}${envio.telefono ? ` (${escaparHtml(envio.telefono)})` : ""}</div>` : ""}
      <div>Flete: ${escaparHtml(etiquetaModalidadFlete(envio))}</div>
      ${envio.guia ? `<div class="bold">Guía: ${escaparHtml(envio.guia)}</div>` : ""}
    `
    : "";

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
      ${envioTicketHtml}
      ${Array.isArray(pagos) && pagos.length ? `
        <hr />
        <div class="bold">PAGOS:</div>
        ${pagos.map((p) => `<div class="row"><span>${escaparHtml(p.metodo)}${p.referencia ? ` (${escaparHtml(p.referencia)})` : ""}</span><span>$${fmtNum(p.montoUsd)}</span></div>`).join("")}
      ` : ""}
      ${observaciones ? `<hr /><div>${escaparHtml(observaciones)}</div>` : ""}
      <hr />
      <div class="center">¡Gracias por su compra!</div>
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
  const obsPartes = [];

  if (registro.anulada) {
    obsPartes.push("DOCUMENTO ANULADO.");
  }

  if (esCotizacion) {
    const soloUsd = monedasDoc.length === 1 && monedasDoc[0] === "USD";
    obsPartes.push(
      soloUsd
        ? "Presupuesto referencial sujeto a disponibilidad de inventario."
        : "Presupuesto referencial sujeto a disponibilidad de inventario y tasas vigentes al momento del pago."
    );
  } else {
    const descFavor = Number(registro.saldoFavorAplicadoUsd || 0);
    const vuelto = Number(registro.vueltoEntregadoUsd || 0);
    const sobrepago = Number(registro.sobrepagoUsd || 0);
    const saldoPend = Number(registro.saldoPendienteUsd || 0);

    if (descFavor > 0.01) obsPartes.push(`Saldo a favor descontado: -$${descFavor.toFixed(2)}.`);
    if (vuelto > 0.01) obsPartes.push(`Vuelto entregado: $${vuelto.toFixed(2)}.`);
    if (sobrepago > 0.01) obsPartes.push(`Acreditado a saldo a favor: +$${sobrepago.toFixed(2)}.`);

    if (!registro.anulada && (registro.esCredito || saldoPend > 0.01)) {
      const plazo = Number(registro.diasCredito || 15);
      obsPartes.push(`Crédito (${plazo} días) • Saldo pendiente: $${saldoPend.toFixed(2)}.`);
    } else if (!registro.anulada && Array.isArray(registro.abonos) && registro.abonos.length) {
      obsPartes.push("Nota saldada.");
    }
  }

  imprimirDocumentoCarta({
    tipo: esCotizacion ? "COTIZACIÓN" : "NOTA DE ENTREGA",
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
