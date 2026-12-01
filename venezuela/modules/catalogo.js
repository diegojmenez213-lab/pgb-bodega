// venezuela/modules/catalogo.js
import {
  db,
  getTenantRefs,
  doc,
  getDoc,
  getDocs,
  setDoc,
  writeBatch,
  serverTimestamp,
  obtenerFechaLocalIso
} from "../core/db.js";

async function cargarSheetJS() {
  if (window.XLSX) return window.XLSX;
  await new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.sheetjs.com/xlsx-0.20.2/package/dist/xlsx.full.min.js";
    s.onload = resolve;
    s.onerror = () => reject(new Error("No se pudo cargar SheetJS."));
    document.head.appendChild(s);
  });
  return window.XLSX;
}

function escaparHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizarTexto(txt) {
  return String(txt || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizarUbicacion(raw) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .slice(0, 60);
}

function ordenarNatural(a, b) {
  return String(a || "").localeCompare(String(b || ""), "es", {
    numeric: true,
    sensitivity: "base"
  });
}

function normalizarCodigoClave(cod) {
  return String(cod || "")
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z0-9]/g, "");
}

function normalizarIdProveedor(nombre) {
  return String(nombre || "")
    .trim()
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

function limpiarDocId(codigo) {
  return String(codigo || "")
    .trim()
    .toUpperCase()
    .replace(/[\/\\#?\[\]]/g, "_")
    .slice(0, 120);
}

function parseNumero(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const limpia = String(val || "")
    .replace(/[^0-9.,-]/g, "")
    .trim();
  if (!limpia) return 0;

  if (limpia.includes(",") && limpia.includes(".")) {
    const ultComa = limpia.lastIndexOf(",");
    const ultPunto = limpia.lastIndexOf(".");
    if (ultComa > ultPunto) {
      const n = parseFloat(limpia.replace(/\./g, "").replace(",", "."));
      return Number.isFinite(n) ? n : 0;
    } else {
      const n = parseFloat(limpia.replace(/,/g, ""));
      return Number.isFinite(n) ? n : 0;
    }
  }
  const n = parseFloat(limpia.replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}

function resumenItemsAlerta(lista = [], max = 5) {
  if (!lista.length) return "";
  const lineas = lista.slice(0, max).map((x) => {
    const desc = String(x.descripcion || "").slice(0, 42);
    const costo = x.costoUsd !== undefined ? ` ($${Number(x.costoUsd || 0).toFixed(2)})` : "";
    return `   - ${x.codigo}: ${desc}${costo}`;
  });
  if (lista.length > max) {
    lineas.push(`   ... y ${lista.length - max} más (ver panel de Novedades).`);
  }
  return "\n" + lineas.join("\n");
}

/* ===== Lector de colores de celdas Excel y leyenda predeterminada Global ===== */
const LEYENDA_DEFAULT_COLORES = {
  AMARILLO: { etiqueta: "Mercancía Disponible", disponible: true },
  VERDE: { etiqueta: "Productos Nuevos", disponible: true },
  AZUL: { etiqueta: "Promo", disponible: true },
  SIN_COLOR: { etiqueta: "Agotado", disponible: false },
  ROJO: { etiqueta: "Agotado", disponible: false },
  NARANJA: { etiqueta: "Especial", disponible: true },
  MORADO: { etiqueta: "Especial", disponible: true },
  GRIS: { etiqueta: "Sin definir", disponible: false },
  OSCURO: { etiqueta: "Sin definir", disponible: false }
};

const OFFICE_THEME_FALLBACK = [
  "000000", "FFFFFF", "0E2841", "E8E8E8",
  "156082", "E97132", "196B24", "0F9ED5",
  "A02B93", "4EA72E", "467886", "96607D"
];

const EXCEL_INDEXED_COLORS = {
  0: "000000", 1: "FFFFFF", 2: "FF0000", 3: "00FF00", 4: "0000FF", 5: "FFFF00", 6: "FF00FF", 7: "00FFFF",
  8: "000000", 9: "FFFFFF", 10: "FF0000", 11: "00FF00", 12: "0000FF", 13: "FFFF00", 14: "FF00FF", 15: "00FFFF",
  16: "800000", 17: "008000", 18: "000080", 19: "808000", 20: "800080", 21: "008080", 22: "C0C0C0", 23: "808080",
  24: "9999FF", 25: "993366", 26: "FFFFCC", 27: "CCFFFF", 28: "660066", 29: "FF8080", 30: "0066CC", 31: "CCCCFF",
  32: "000080", 33: "FF00FF", 34: "FFFF00", 35: "00FFFF", 36: "800080", 37: "800000", 38: "008080", 39: "0000FF",
  40: "00CCFF", 41: "CCFFFF", 42: "CCFFCC", 43: "FFFF99", 44: "99CCFF", 45: "FF99CC", 46: "CC99FF", 47: "FFCC99",
  48: "3366FF", 49: "33CCCC", 50: "99CC00", 51: "FFCC00", 52: "FF9900", 53: "FF6600", 54: "666699", 55: "969696",
  56: "003366", 57: "339966", 58: "003300", 59: "333300", 60: "993300", 61: "993366", 62: "333399", 63: "333333"
};

function rgbAHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
  }

  return { h, s: s * 100, l: l * 100 };
}

function aplicarTintHex(hex6, tint) {
  const t = Number(tint || 0);
  if (!hex6 || hex6.length !== 6 || !t) return hex6;
  const canales = [
    parseInt(hex6.slice(0, 2), 16),
    parseInt(hex6.slice(2, 4), 16),
    parseInt(hex6.slice(4, 6), 16)
  ].map((c) => {
    const adj = t < 0 ? c * (1 + t) : c + (255 - c) * t;
    return Math.max(0, Math.min(255, Math.round(adj)))
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();
  });
  return canales.join("");
}

function resolverColorHexDesdeObj(colorObj, wb) {
  if (!colorObj) return "";

  if (colorObj.rgb) {
    const raw = String(colorObj.rgb).replace(/^#/, "").trim().toUpperCase();
    if (!raw || raw === "00000000") return "";
    const hex6 = raw.length === 8 ? raw.slice(2) : raw.length === 6 ? raw : "";
    return hex6 ? aplicarTintHex(hex6, colorObj.tint) : "";
  }

  if (colorObj.theme !== undefined && colorObj.theme !== null) {
    const idx = Number(colorObj.theme);
    const remap = { 0: 1, 1: 0, 2: 3, 3: 2 };
    const si = remap[idx] !== undefined ? remap[idx] : idx;
    const scheme = wb?.Themes?.themeElements?.clrScheme;
    let base = "";
    if (Array.isArray(scheme) && scheme[si]?.rgb) {
      base = String(scheme[si].rgb).replace(/^#/, "").toUpperCase().slice(-6);
    } else if (OFFICE_THEME_FALLBACK[si]) {
      base = OFFICE_THEME_FALLBACK[si];
    }
    return base ? aplicarTintHex(base, colorObj.tint) : "";
  }

  if (colorObj.indexed !== undefined && colorObj.indexed !== null) {
    const idx = Number(colorObj.indexed);
    if (idx === 64 || idx === 65) return "";
    return EXCEL_INDEXED_COLORS[idx] || "";
  }

  return "";
}

function clasificarColorHex(hex6) {
  if (!hex6 || hex6.length !== 6) {
    return { grupo: "SIN_COLOR", nombre: "Sin color / Blanco", hex: "#FFFFFF" };
  }
  const up = hex6.toUpperCase();
  if (up === "FFFFFF") {
    return { grupo: "SIN_COLOR", nombre: "Sin color / Blanco", hex: "#FFFFFF" };
  }
  if (up === "000000") {
    return { grupo: "OSCURO", nombre: "Negro / Oscuro", hex: "#1E293B" };
  }

  const r = parseInt(up.slice(0, 2), 16);
  const g = parseInt(up.slice(2, 4), 16);
  const b = parseInt(up.slice(4, 6), 16);
  const { h, s, l } = rgbAHsl(r, g, b);

  if (l >= 95 || (s < 12 && l >= 90)) {
    return { grupo: "SIN_COLOR", nombre: "Sin color / Blanco", hex: "#FFFFFF" };
  }
  if (s < 14) {
    return { grupo: "GRIS", nombre: "Gris", hex: `#${up}` };
  }
  if (h < 18 || h >= 330) {
    return { grupo: "ROJO", nombre: "Rojo / Rosado", hex: `#${up}` };
  }
  if (h < 45) {
    return { grupo: "NARANJA", nombre: "Naranja", hex: `#${up}` };
  }
  if (h < 72) {
    return { grupo: "AMARILLO", nombre: "Amarillo", hex: `#${up}` };
  }
  if (h < 165) {
    return { grupo: "VERDE", nombre: "Verde", hex: `#${up}` };
  }
  if (h < 255) {
    return { grupo: "AZUL", nombre: "Celeste / Azul", hex: `#${up}` };
  }
  return { grupo: "MORADO", nombre: "Morado / Lila", hex: `#${up}` };
}

function extraerColorCelda(cell, wb) {
  if (!cell || !cell.s) return null;
  const fill = cell.s.fill || cell.s;
  const pt = String(fill.patternType || "").toLowerCase();
  if (pt === "none" || pt === "gray125") return null;
  if (!pt && !fill.fgColor && !fill.bgColor) return null;

  const hex = resolverColorHexDesdeObj(fill.fgColor, wb) ||
    (pt === "solid" ? resolverColorHexDesdeObj(fill.bgColor, wb) : "");
  if (!hex) return null;

  return clasificarColorHex(hex);
}

function extraerColorFila(XLSX, sheet, rReal, cInicio, totalCols, wb) {
  const maxCols = Math.min(totalCols, 10);
  let colorRespaldo = { grupo: "SIN_COLOR", nombre: "Sin color / Blanco", hex: "#FFFFFF" };

  for (let c = 0; c < maxCols; c++) {
    const addr = XLSX.utils.encode_cell({ r: rReal, c: cInicio + c });
    const cell = sheet[addr];
    if (!cell) continue;
    const info = extraerColorCelda(cell, wb);
    if (info && info.grupo !== "SIN_COLOR") {
      return info;
    }
    if (info) colorRespaldo = info;
  }
  return colorRespaldo;
}

function inferirModoProveedor(nombreRaw, provRegistrado = null) {
  if (provRegistrado) {
    if (provRegistrado.modoLista) return provRegistrado.modoLista;
    if (provRegistrado.usaColores) return "colores";
    if (provRegistrado.sinStock) return "sin_stock";
  }
  const n = normalizarTexto(nombreRaw || provRegistrado?.nombre || "");
  if (n.includes("global")) return "colores";
  if (n === "adg" || n.startsWith("adg ") || n.endsWith(" adg")) return "sin_stock";
  return "normal";
}

const STOPWORDS = new Set([
  "de", "del", "la", "el", "los", "las", "para", "con", "sin", "en", "por", "tipo", "und", "pza", "unidad"
]);

function extraerFirmaTecnica(descripcion = "", marca = "") {
  const raw = `${descripcion} ${marca && marca !== "GENÉRICO" ? marca : ""}`
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/(\d+)[.\s-]+(\d+\/\d+)/g, "$1_$2")
    .replace(/[*×]/g, " ")
    .replace(/(\d)x(\d)/g, "$1 $2");

  const medidasMatch = raw.match(/\d+_\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?/g) || [];
  const medidas = Array.from(new Set(medidasMatch)).sort();

  const palabras = raw
    .replace(/[^a-z0-9/_]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w) && !/^\d+$/.test(w));

  const palabrasSet = new Set(palabras);
  const textoLimpio = palabras.join(" ");

  const bigramas = new Set();
  const plano = textoLimpio.replace(/\s+/g, "");
  for (let i = 0; i < plano.length - 1; i++) {
    bigramas.add(plano.slice(i, i + 2));
  }

  return { medidas, palabrasSet, bigramas, textoLimpio };
}

function similitudConjuntos(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const x of setA) {
    if (setB.has(x)) inter++;
  }
  return (2 * inter) / (setA.size + setB.size);
}

function medidasCompatibles(medA, medB) {
  if (!medA.length && !medB.length) return true;
  if (medA.length !== medB.length) return false;
  for (let i = 0; i < medA.length; i++) {
    if (medA[i] !== medB[i]) return false;
  }
  return true;
}

function crearIndiceExistentes(productosExistentes) {
  const porId = new Map();
  const porCodigoClave = new Map();
  const indiceTokens = new Map();
  const firmas = new Map();

  for (const p of productosExistentes) {
    porId.set(p.id, p);
    const ck = normalizarCodigoClave(p.codigo || p.id);
    if (ck && ck.length >= 3) porCodigoClave.set(ck, p);

    const firma = extraerFirmaTecnica(p.descripcion || "", p.marca || "");
    firmas.set(p.id, firma);

    const claves = [...firma.medidas, ...firma.palabrasSet];
    for (const cl of claves) {
      if (!indiceTokens.has(cl)) indiceTokens.set(cl, []);
      indiceTokens.get(cl).push(p);
    }
  }

  function buscarCoincidencia(itemExcel, idsYaEmparejados) {
    if (porId.has(itemExcel.id) && !idsYaEmparejados.has(itemExcel.id)) {
      return { prod: porId.get(itemExcel.id), metodo: "codigo" };
    }

    const ck = normalizarCodigoClave(itemExcel.codigo);
    if (ck && ck.length >= 3 && porCodigoClave.has(ck)) {
      const cand = porCodigoClave.get(ck);
      if (!idsYaEmparejados.has(cand.id)) {
        return { prod: cand, metodo: "codigo_norm" };
      }
    }

    const firmaNuevo = extraerFirmaTecnica(itemExcel.descripcion, itemExcel.marca);
    if (!firmaNuevo.palabrasSet.size) return null;

    const candidatos = new Set();
    const clavesBusqueda = firmaNuevo.medidas.length
      ? firmaNuevo.medidas
      : Array.from(firmaNuevo.palabrasSet).slice(0, 4);

    for (const cl of clavesBusqueda) {
      const lista = indiceTokens.get(cl);
      if (lista) {
        for (const c of lista) {
          if (!idsYaEmparejados.has(c.id)) candidatos.add(c);
        }
      }
    }

    let mejorProd = null;
    let mejorScore = 0;
    let metodoGanador = "";

    for (const cand of candidatos) {
      const ckCand = normalizarCodigoClave(cand.codigo || "");
      if (!itemExcel.sinCodigo && ck && ckCand && ck !== ckCand) continue;

      const firmaCand = firmas.get(cand.id);
      if (!firmaCand) continue;

      if (!medidasCompatibles(firmaNuevo.medidas, firmaCand.medidas)) continue;

      const simPalabras = similitudConjuntos(firmaNuevo.palabrasSet, firmaCand.palabrasSet);
      const simBigramas = similitudConjuntos(firmaNuevo.bigramas, firmaCand.bigramas);
      const score = simPalabras * 0.65 + simBigramas * 0.35;

      const umbral = firmaNuevo.medidas.length > 0 ? 0.82 : 0.92;
      if (score >= umbral && score > mejorScore) {
        mejorScore = score;
        mejorProd = cand;
        metodoGanador = firmaNuevo.medidas.length > 0 ? "medidas_nombre" : "parecido_extremo";
      }
    }

    return mejorProd ? { prod: mejorProd, metodo: metodoGanador, score: mejorScore } : null;
  }

  return { buscarCoincidencia };
}

function mapearFilaExcel(row, proveedorForzado = "", categoriaRespaldo = "", colorInfo = null) {
  const keys = Object.keys(row);
  const buscar = (patrones) => {
    const k = keys.find((key) => {
      const nk = normalizarTexto(key);
      return patrones.some((p) => nk.includes(p));
    });
    return k ? row[k] : "";
  };

  const codigoRaw = String(
    buscar(["codigo", "cod", "sku", "ref", "parte", "nro parte", "num parte", "item", "id"]) || ""
  )
    .trim()
    .toUpperCase();

  const descripcion = String(
    buscar(["descripcion", "nombre", "producto", "detalle", "articulo", "repuesto", "concepto"]) || ""
  ).trim();

  if (!codigoRaw && !descripcion) return null;

  const costoUsd = Number(
    parseNumero(
      buscar(["costo", "precio", "valor", "usd", "pvp", "neto", "unitario", "monto"])
    ).toFixed(2)
  );

  const stockPlanta = Math.max(
    0,
    Math.round(
      parseNumero(
        buscar(["stock", "cant", "cantidad", "existencia", "disponible", "planta", "inv", "und"])
      )
    )
  );

  if (costoUsd <= 0 && stockPlanta <= 0 && (!codigoRaw || codigoRaw.endsWith(":") || codigoRaw.length > 28)) {
    return null;
  }

  const sinCodigo = !codigoRaw;
  const codigo = codigoRaw || limpiarDocId(descripcion);
  const provFinal = String(
    proveedorForzado || buscar(["proveedor", "planta", "suplidor", "origen"]) || "GENERAL"
  )
    .trim()
    .toUpperCase();
  const provId = normalizarIdProveedor(provFinal) || "GENERAL";

  const catRaw = String(
    buscar(["categoria", "grupo", "linea", "familia", "rubro", "tipo"]) || ""
  ).trim();

  const docIdAislado = limpiarDocId(`${provId}__${limpiarDocId(codigo)}`);

  return {
    id: docIdAislado,
    codigo,
    sinCodigo,
    descripcion: descripcion || codigo,
    categoria: (catRaw || categoriaRespaldo || "SIN CATEGORÍA").toUpperCase(),
    marca: String(
      buscar(["marca", "aplicacion", "vehiculo", "fabricante", "modelo", "model"]) || "GENÉRICO"
    )
      .trim()
      .toUpperCase(),
    proveedor: provFinal,
    proveedorId: provId,
    costoUsd,
    stockPlanta,
    colorGrupo: colorInfo?.grupo || "SIN_COLOR",
    colorNombre: colorInfo?.nombre || "Sin color / Blanco",
    colorHex: colorInfo?.hex || "#FFFFFF"
  };
}

function extraerFilasDesdeHoja(XLSX, sheet, proveedorForzado = "", wb = null) {
  if (!sheet || !sheet["!ref"]) return [];
  const range = XLSX.utils.decode_range(sheet["!ref"]);
  const matriz = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", range });
  if (!matriz.length) return [];

  const patronesEncabezado = [
    "codigo", "cod", "sku", "ref", "parte", "item", "id",
    "descripcion", "nombre", "producto", "detalle", "articulo", "repuesto",
    "stock", "cant", "cantidad", "existencia", "disponible", "planta",
    "costo", "precio", "valor", "usd", "pvp", "neto"
  ];

  let filaHeaderIdx = 0;
  let mejorPuntaje = 0;

  for (let i = 0; i < Math.min(matriz.length, 30); i++) {
    const celdas = matriz[i].map(normalizarTexto).filter(Boolean);
    const puntaje = celdas.reduce(
      (acc, c) => acc + (patronesEncabezado.some((p) => c.includes(p)) ? 1 : 0),
      0
    );
    if (puntaje > mejorPuntaje) {
      mejorPuntaje = puntaje;
      filaHeaderIdx = i;
    }
  }

  const headers = matriz[filaHeaderIdx].map((h, idx) => {
    const lim = normalizarTexto(h);
    return lim || `col_${idx}`;
  });

  const items = [];
  let categoriaActual = "";
  const totalCols = Math.max(headers.length, range.e.c - range.s.c + 1);

  for (let r = filaHeaderIdx + 1; r < matriz.length; r++) {
    const fila = matriz[r];
    if (!fila || !fila.some((c) => String(c || "").trim() !== "")) continue;

    const obj = {};
    headers.forEach((h, cIdx) => {
      obj[h] = fila[cIdx];
    });

    const rReal = range.s.r + r;
    const colorInfo = extraerColorFila(XLSX, sheet, rReal, range.s.c, totalCols, wb);
    const item = mapearFilaExcel(obj, proveedorForzado, categoriaActual, colorInfo);

    if (item && item.id) {
      items.push(item);
    } else {
      const celdasNoVacias = fila
        .map((c) => String(c ?? "").trim())
        .filter(Boolean);
      if (
        celdasNoVacias.length === 1 &&
        celdasNoVacias[0].length >= 2 &&
        celdasNoVacias[0].length <= 60 &&
        !/^(total|subtotal|pagina|página|nota|observaci)/i.test(celdasNoVacias[0])
      ) {
        categoriaActual = celdasNoVacias[0].toUpperCase();
      }
    }
  }

  return items;
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const fMayor = Number(state.empresa?.precios?.factorMayor) || 2.0;
  const fDetal = Number(state.empresa?.precios?.factorDetal) || 2.5;

  root.innerHTML = `
    <div class="space-y-4 max-w-6xl mx-auto">
      <div class="grid grid-cols-2 gap-2">
        <button id="tabAlmacen" type="button" class="p-3.5 rounded-2xl border-2 text-left transition cursor-pointer bg-slate-950 text-white border-slate-950">
          <div class="text-[10px] font-extrabold uppercase tracking-wider opacity-75">Control Manual y Ubicaciones</div>
          <div class="text-sm font-extrabold">Almacén Físico</div>
        </button>
        <button id="tabPlanta" type="button" class="p-3.5 rounded-2xl border-2 text-left transition cursor-pointer bg-white text-slate-800 border-slate-200 hover:border-slate-400">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Listas por Proveedor</div>
          <div class="text-sm font-extrabold">Planta</div>
        </button>
      </div>

      <div class="ve-card p-3.5 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 id="tituloInv" class="text-base font-extrabold text-slate-900">Inventario Almacén Físico</h1>
            <p id="subResumenCat" class="text-xs text-slate-500">Cargando...</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button id="btnNuevaUbicacion" type="button" class="px-3.5 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
              + Añadir ubicación
            </button>
            <button id="btnModoSeleccion" type="button" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer">
              ☑ Seleccionar
            </button>
            <input id="fileExcelCat" type="file" accept=".xlsx,.xls,.csv" class="hidden" />
            <button id="btnAbrirPanelExcel" type="button" class="hidden px-4 py-2 rounded-xl bg-sky-900 hover:bg-sky-800 text-white text-xs font-extrabold cursor-pointer">
              ↑ Actualizar Excel Planta
            </button>
            <button id="btnRecargarCat" type="button" class="px-2.5 py-2 rounded-xl bg-white border border-slate-200 text-xs font-bold cursor-pointer" title="Sincronizar con servidor">
              ↻
            </button>
          </div>
        </div>

        <div id="panelSelectorProveedor" class="hidden p-3 rounded-xl bg-slate-50 border border-slate-300 space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <div class="text-xs font-extrabold text-slate-900">1. Selecciona o crea el Proveedor de la lista de Planta</div>
            <button id="btnCerrarPanelExcel" type="button" class="text-xs font-bold text-slate-500 cursor-pointer">✕</button>
          </div>

          <div class="flex flex-col sm:flex-row gap-2">
            <div class="relative flex-1">
              <input
                id="inpProveedorExcel"
                type="text"
                autocomplete="off"
                placeholder="Escribe el nombre del proveedor (ej. GLOBAL DIESEL o ADG)..."
                class="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs font-extrabold uppercase outline-none focus:border-slate-950"
              />
              <div id="sugerenciasProv" class="hidden mt-1 bg-white border border-slate-300 rounded-xl shadow-lg max-h-40 overflow-y-auto divide-y divide-slate-100"></div>
            </div>
            <button id="btnConfirmarSubirExcel" type="button" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer shrink-0">
              2. Elegir archivo Excel →
            </button>
          </div>

          <!-- Selector del tipo de lista del proveedor -->
          <div class="space-y-1.5">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
              Tipo de lista de este proveedor (se guarda como predeterminado)
            </div>
            <div id="selectorModoExcel" class="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
              <button type="button" data-modo="normal" class="btn-modo-excel p-2 rounded-xl border text-left cursor-pointer transition">
                <div class="text-xs font-extrabold">Con stock (Normal)</div>
                <div class="text-[10px] opacity-80">El Excel trae columna de cantidades</div>
              </button>
              <button type="button" data-modo="sin_stock" class="btn-modo-excel p-2 rounded-xl border text-left cursor-pointer transition">
                <div class="text-xs font-extrabold">No incluye stock</div>
                <div class="text-[10px] opacity-80">Solo costos (ej. ADG) • Visible en Caja</div>
              </button>
              <button type="button" data-modo="colores" class="btn-modo-excel p-2 rounded-xl border text-left cursor-pointer transition">
                <div class="text-xs font-extrabold">Por colores (Global)</div>
                <div class="text-[10px] opacity-80">Confirma leyenda de colores al subir</div>
              </button>
            </div>
          </div>

          <div id="estadoProvBadge" class="text-[11px] font-bold text-slate-500">
            Escribe la primera letra para ver proveedores registrados y evitar duplicados.
          </div>
        </div>

        <div id="progExcelWrap" class="hidden space-y-1 pt-1">
          <div class="flex justify-between text-[11px] font-bold text-slate-600">
            <span id="progExcelTxt">Procesando Excel...</span>
            <span id="progExcelPct">0%</span>
          </div>
          <div class="w-full h-2 bg-slate-200 rounded-full overflow-hidden">
            <div id="progExcelBar" class="h-full bg-emerald-600 transition-all" style="width:0%"></div>
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2 pt-1">
          <input id="busqCat" type="text" placeholder="Buscar código, medida, descripción o ubicación..." class="lg:col-span-2 bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-900" />
          <select id="filtroProv" class="bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold">
            <option value="">Todos los Proveedores</option>
          </select>
          <select id="filtroUbic" class="bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold">
            <option value="">Todas las Ubicaciones</option>
          </select>
          <select id="filtroCat" class="bg-slate-50 border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold">
            <option value="">Todas las Categorías</option>
          </select>
          <label class="flex items-center gap-2 text-xs font-bold text-slate-700 px-2 cursor-pointer">
            <input id="chkSoloStock" type="checkbox" />
            Ocultar en 0
          </label>
        </div>

        <!-- Barra de Ubicaciones (Solo Almacén Físico) -->
        <div id="bloqueUbicacionesAlmacen" class="pt-2 border-t border-slate-200 space-y-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
              Ubicaciones de Almacén (Estantes / Filas)
            </div>
            <div class="inline-flex rounded-xl bg-slate-100 p-0.5 text-[11px] font-extrabold">
              <button type="button" id="btnAgruparCat" class="px-2.5 py-1 rounded-lg cursor-pointer bg-white text-slate-900 shadow-xs">
                Por Categoría
              </button>
              <button type="button" id="btnAgruparUbic" class="px-2.5 py-1 rounded-lg cursor-pointer text-slate-500">
                Por Ubicación
              </button>
            </div>
          </div>

          <div id="chipsUbicaciones" class="flex flex-wrap gap-1.5"></div>

          <div id="bannerUbicActiva" class="hidden p-2.5 rounded-xl bg-slate-50 border border-slate-300 flex flex-wrap items-center justify-between gap-2">
            <div class="text-xs font-extrabold text-slate-900 flex items-center gap-1.5 flex-wrap">
              <span>📍</span>
              <span id="txtBannerUbicNombre"></span>
              <span id="txtBannerUbicCount" class="text-[11px] font-bold text-slate-500"></span>
            </div>
            <div class="flex items-center gap-2">
              <button id="btnAnadirProdsUbicActiva" type="button" class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-extrabold cursor-pointer">
                + Añadir productos aquí
              </button>
              <button id="btnEliminarUbicActiva" type="button" class="px-2.5 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold cursor-pointer">
                Eliminar
              </button>
            </div>
          </div>
        </div>

        <!-- Barra de Filtro por Colores (Solo Planta cuando hay productos con colores) -->
        <div id="bloqueColoresPlanta" class="hidden pt-2 border-t border-slate-200 space-y-2">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
            Filtro por Colores de Planta
          </div>
          <div id="chipsColoresPlanta" class="flex flex-wrap gap-1.5"></div>
        </div>
      </div>

      <!-- Barra flotante de selección múltiple (Almacén) -->
      <div id="barraSeleccionMasiva" class="hidden sticky top-20 z-20 ve-card border-2 border-slate-950 bg-slate-950 text-white p-3 flex flex-wrap items-center justify-between gap-2 shadow-lg">
        <div class="text-xs font-extrabold">
          <span id="cntSeleccionados">0</span> producto(s) seleccionado(s)
        </div>
        <div class="flex items-center gap-2">
          <button id="btnLimpiarSeleccion" type="button" class="px-3 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-white text-xs font-bold cursor-pointer">
            Cancelar
          </button>
          <button id="btnMoverSeleccionados" type="button" class="px-4 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-extrabold cursor-pointer">
            Mover ➜
          </button>
        </div>
      </div>

      <div id="panelCambiosPlanta" class="hidden ve-card border-sky-200 bg-sky-50/40 space-y-3">
        <div>
          <h2 class="text-xs font-extrabold uppercase tracking-wider text-sky-950">Últimas Novedades de Planta por Proveedor</h2>
          <p id="metaUltimaAct" class="text-[11px] text-sky-800 font-semibold"></p>
        </div>

        <div id="tabsReportesProv" class="flex flex-wrap gap-1.5"></div>
        <div id="boxCargaInicial" class="hidden p-3 rounded-xl bg-white border border-emerald-200 text-xs text-slate-700"></div>

        <div id="boxCambiosDetalle" class="space-y-2.5">
          <div id="resumenBadgesCambios" class="flex flex-wrap gap-1.5 text-[11px] font-extrabold"></div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
            <div class="bg-white rounded-xl border border-emerald-200 p-2.5 space-y-1">
              <div id="titNuevosPlanta" class="font-extrabold text-emerald-800">✦ Productos Nuevos (creados en Almacén en 0)</div>
              <div id="listNuevosPlanta" class="max-h-40 overflow-y-auto space-y-1 text-[11px] text-slate-700"></div>
            </div>

            <div class="bg-white rounded-xl border border-amber-300 p-2.5 space-y-1">
              <div id="titSubieronPrecio" class="font-extrabold text-amber-900">📈 Subieron de Precio Costo</div>
              <div id="listSubieronPrecio" class="max-h-40 overflow-y-auto space-y-1 text-[11px] text-slate-700"></div>
            </div>

            <div class="bg-white rounded-xl border border-sky-200 p-2.5 space-y-1">
              <div id="titLlegaronPlanta" class="font-extrabold text-sky-800">↑ No Había en Planta y Ahora Sí</div>
              <div id="listLlegaronPlanta" class="max-h-40 overflow-y-auto space-y-1 text-[11px] text-slate-700"></div>
            </div>

            <div class="bg-white rounded-xl border border-rose-200 p-2.5 space-y-1">
              <div id="titAgotadosPlanta" class="font-extrabold text-rose-800">↓ Había en Planta y Ya No Hay</div>
              <div id="listAgotadosPlanta" class="max-h-40 overflow-y-auto space-y-1 text-[11px] text-slate-700"></div>
            </div>
          </div>
        </div>
      </div>

      <div id="contenedorCat" class="space-y-2">
        <div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">Cargando inventario...</div>
      </div>
    </div>

    <!-- Modal 1: Crear nueva ubicación -->
    <div id="modalCrearUbic" class="hidden fixed inset-0 z-[70] bg-slate-950/50 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-3">
      <div class="bg-white w-full max-w-md rounded-2xl border border-slate-200 shadow-2xl p-4 space-y-3">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h3 class="text-sm font-extrabold text-slate-950">Crear Nueva Ubicación</h3>
            <p class="text-[11px] text-slate-500">Clasifica por estante, fila, pasillo o anaquel.</p>
          </div>
          <button type="button" class="btn-cerrar-modal text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer">✕</button>
        </div>

        <div>
          <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Nombre de la ubicación</label>
          <input
            id="inpNombreNuevaUbic"
            type="text"
            maxlength="60"
            placeholder="Ej: Estante 1 - Fila 3"
            class="w-full bg-slate-50 border border-slate-300 focus:border-slate-950 focus:bg-white rounded-xl px-3 py-2.5 text-xs font-extrabold uppercase outline-none"
          />
        </div>

        <div class="flex flex-col sm:flex-row gap-2 pt-1">
          <button id="btnGuardarUbicYAnadir" type="button" class="flex-1 py-2.5 px-3 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
            Crear y añadir productos →
          </button>
          <button id="btnGuardarSoloUbic" type="button" class="py-2.5 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer">
            Solo crear
          </button>
        </div>
      </div>
    </div>

    <!-- Modal 2: Mover producto(s) a una ubicación -->
    <div id="modalMoverUbic" class="hidden fixed inset-0 z-[70] bg-slate-950/50 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-3">
      <div class="bg-white w-full max-w-md max-h-[85vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-start justify-between gap-2">
          <div class="min-w-0">
            <h3 class="text-sm font-extrabold text-slate-950">Mover a ubicación</h3>
            <p id="subModalMover" class="text-[11px] font-semibold text-slate-600 truncate mt-0.5"></p>
          </div>
          <button type="button" class="btn-cerrar-modal text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>

        <div class="p-4 space-y-3 overflow-y-auto flex-1">
          <div class="p-3 rounded-xl bg-slate-50 border border-slate-300 space-y-2">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-600">+ Nueva ubicación (crear y mover)</div>
            <div class="flex gap-1.5">
              <input
                id="inpNuevaUbicMover"
                type="text"
                maxlength="60"
                placeholder="Ej: Estante 1 - Fila 3"
                class="flex-1 bg-white border border-slate-300 focus:border-slate-950 rounded-xl px-3 py-2 text-xs font-extrabold uppercase outline-none"
              />
              <button id="btnCrearYMoverModal" type="button" class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer shrink-0">
                Crear y mover
              </button>
            </div>
          </div>

          <div class="space-y-1.5">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Ubicaciones creadas</div>
            <div id="listaDestinosMover" class="space-y-1.5"></div>
          </div>
        </div>
      </div>
    </div>

    <!-- Modal 3: Añadir productos con casillas a una ubicación -->
    <div id="modalAnadirProds" class="hidden fixed inset-0 z-[70] bg-slate-950/50 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-2 sm:p-4">
      <div class="bg-white w-full max-w-2xl max-h-[88vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700">Añadir productos a ubicación</div>
            <h3 id="titModalAnadirUbic" class="text-sm font-extrabold text-slate-950 truncate">📍 ---</h3>
          </div>
          <button type="button" class="btn-cerrar-modal text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>

        <div class="p-3 border-b border-slate-200 bg-slate-50 space-y-2">
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <input id="busqModalAnadir" type="text" placeholder="Buscar código o descripción..." class="bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />
            <select id="provModalAnadir" class="bg-white border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold">
              <option value="">Todos los Proveedores</option>
            </select>
          </div>
          <div class="flex flex-wrap items-center gap-4 text-[11px] font-bold text-slate-700">
            <label class="flex items-center gap-1.5 cursor-pointer">
              <input id="chkModalSoloStock" type="checkbox" />
              Solo con stock en Almacén
            </label>
            <label class="flex items-center gap-1.5 cursor-pointer">
              <input id="chkModalSoloSinUbic" type="checkbox" />
              Solo sin ubicación
            </label>
          </div>
        </div>

        <div id="listaModalAnadir" class="p-3 space-y-1.5 overflow-y-auto flex-1"></div>

        <div class="p-3 border-t border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2">
          <div class="text-xs font-extrabold text-slate-700">
            <span id="cntModalAnadirSel">0</span> seleccionado(s)
          </div>
          <div class="flex items-center gap-2">
            <button type="button" class="btn-cerrar-modal px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer">
              Cancelar
            </button>
            <button id="btnConfirmarMoverModalAnadir" type="button" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-extrabold cursor-pointer">
              Mover seleccionados ➜
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Modal 4: Confirmar leyenda de colores del Excel -->
    <div id="modalColoresExcel" class="hidden fixed inset-0 z-[75] bg-slate-950/55 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-2 sm:p-4">
      <div class="bg-white w-full max-w-lg max-h-[88vh] flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="p-4 border-b border-slate-200 flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-sky-800">Confirmar leyenda de colores</div>
            <h3 id="titModalColores" class="text-sm font-extrabold text-slate-950 truncate">Proveedor</h3>
            <p class="text-[11px] text-slate-500 mt-0.5">
              Confirma qué significa cada color (puedes borrar y cambiar el nombre si varió) y deja marcada la casilla en los que están <strong>disponibles en Caja</strong>.
            </p>
          </div>
          <button type="button" class="btn-cerrar-modal text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>

        <div id="listaColoresExcel" class="p-4 space-y-2.5 overflow-y-auto flex-1"></div>

        <div class="p-3.5 border-t border-slate-200 bg-slate-50 space-y-2.5">
          <div id="resumenModalColores" class="flex items-center justify-between text-xs font-extrabold"></div>
          <div class="flex items-center justify-end gap-2">
            <button type="button" class="btn-cerrar-modal px-3.5 py-2 rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer">
              Cancelar
            </button>
            <button id="btnConfirmarColoresExcel" type="button" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">
              Confirmar y guardar catálogo →
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  let productos = [];
  let proveedores = [];
  let ubicacionesGuardadas = Array.isArray(state.empresa?.ubicacionesAlmacen)
    ? state.empresa.ubicacionesAlmacen.map(normalizarUbicacion).filter(Boolean)
    : [];
  let reportesPorProv = new Map();
  let provReporteActivo = null;
  let origen = "almacen";
  let modoAgrupar = "categoria";
  let modoSeleccion = false;
  let seleccionados = new Set();
  let moverObjetivosIds = [];
  let ubicDestinoAnadir = "";
  let seleccionadosModalAnadir = new Set();
  let proveedorActivoSubida = "";
  let modoCargaExcel = "normal"; // "normal" | "sin_stock" | "colores"
  let modoCargaEditadoManual = false;
  let colorFiltroPlanta = "";
  let cargaColoresPendiente = null;
  let coloresElegidosModal = new Set();
  let coloresEtiquetasModal = new Map();
  let cargando = false;
  let guardandoUbic = false;

  const tabAlm = root.querySelector("#tabAlmacen");
  const tabPla = root.querySelector("#tabPlanta");
  const tituloInv = root.querySelector("#tituloInv");
  const btnNuevaUbic = root.querySelector("#btnNuevaUbicacion");
  const btnModoSel = root.querySelector("#btnModoSeleccion");
  const btnAbrirExcel = root.querySelector("#btnAbrirPanelExcel");
  const btnRecargar = root.querySelector("#btnRecargarCat");
  const panelProv = root.querySelector("#panelSelectorProveedor");
  const inpProv = root.querySelector("#inpProveedorExcel");
  const selectorModoExcelEl = root.querySelector("#selectorModoExcel");
  const sugProv = root.querySelector("#sugerenciasProv");
  const estadoProv = root.querySelector("#estadoProvBadge");
  const fileInput = root.querySelector("#fileExcelCat");
  const busqEl = root.querySelector("#busqCat");
  const provFilterEl = root.querySelector("#filtroProv");
  const ubicFilterEl = root.querySelector("#filtroUbic");
  const catEl = root.querySelector("#filtroCat");
  const soloStockEl = root.querySelector("#chkSoloStock");
  const bloqueUbicAlmacen = root.querySelector("#bloqueUbicacionesAlmacen");
  const chipsUbicEl = root.querySelector("#chipsUbicaciones");
  const bannerUbicEl = root.querySelector("#bannerUbicActiva");
  const bloqueColoresPlanta = root.querySelector("#bloqueColoresPlanta");
  const chipsColoresPlantaEl = root.querySelector("#chipsColoresPlanta");
  const barraSelMasiva = root.querySelector("#barraSeleccionMasiva");
  const contEl = root.querySelector("#contenedorCat");
  const panelCambios = root.querySelector("#panelCambiosPlanta");

  const modalCrearUbic = root.querySelector("#modalCrearUbic");
  const inpNombreNuevaUbic = root.querySelector("#inpNombreNuevaUbic");
  const modalMoverUbic = root.querySelector("#modalMoverUbic");
  const inpNuevaUbicMover = root.querySelector("#inpNuevaUbicMover");
  const listaDestinosMover = root.querySelector("#listaDestinosMover");
  const modalAnadirProds = root.querySelector("#modalAnadirProds");
  const busqModalAnadir = root.querySelector("#busqModalAnadir");
  const provModalAnadir = root.querySelector("#provModalAnadir");
  const chkModalSoloStock = root.querySelector("#chkModalSoloStock");
  const chkModalSoloSinUbic = root.querySelector("#chkModalSoloSinUbic");
  const listaModalAnadir = root.querySelector("#listaModalAnadir");
  const modalColoresExcel = root.querySelector("#modalColoresExcel");
  const listaColoresExcel = root.querySelector("#listaColoresExcel");

  function renderSelectorModoExcel() {
    selectorModoExcelEl.querySelectorAll(".btn-modo-excel").forEach((btn) => {
      const activo = btn.dataset.modo === modoCargaExcel;
      btn.className = activo
        ? "btn-modo-excel p-2 rounded-xl border-2 text-left cursor-pointer transition bg-slate-950 text-white border-slate-950"
        : "btn-modo-excel p-2 rounded-xl border text-left cursor-pointer transition bg-white text-slate-700 border-slate-300 hover:border-slate-500";
    });
  }

  selectorModoExcelEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-modo-excel");
    if (!btn) return;
    modoCargaExcel = btn.dataset.modo || "normal";
    modoCargaEditadoManual = true;
    renderSelectorModoExcel();
  });

  function obtenerUbicacionesUnicas() {
    const set = new Set();
    for (const u of ubicacionesGuardadas) {
      const n = normalizarUbicacion(u);
      if (n) set.add(n);
    }
    for (const p of productos) {
      const n = normalizarUbicacion(p.ubicacion);
      if (n) set.add(n);
    }
    return Array.from(set).sort(ordenarNatural);
  }

  function contarProductosPorUbicacion() {
    const conteo = new Map();
    let sinUbic = 0;
    const provSel = provFilterEl.value;
    for (const p of productos) {
      if (provSel && (p.proveedor || "") !== provSel) continue;
      const u = normalizarUbicacion(p.ubicacion);
      if (!u) sinUbic++;
      else conteo.set(u, (conteo.get(u) || 0) + 1);
    }
    return { conteo, sinUbic };
  }

  async function guardarListaUbicacionesEmpresa(nuevaLista) {
    const limpia = Array.from(new Set(nuevaLista.map(normalizarUbicacion).filter(Boolean))).sort(ordenarNatural);
    await setDoc(
      refs.empresaRef,
      { ubicacionesAlmacen: limpia, actualizadoEn: serverTimestamp() },
      { merge: true }
    );
    ubicacionesGuardadas = limpia;
    if (state.empresa) state.empresa.ubicacionesAlmacen = limpia;
  }

  async function crearUbicacionSiNoExiste(nombreRaw) {
    const nombre = normalizarUbicacion(nombreRaw);
    if (!nombre || nombre.length < 2) {
      throw new Error("Escribe un nombre de ubicación válido (ej: Estante 1 - Fila 3).");
    }
    const actuales = obtenerUbicacionesUnicas();
    if (!actuales.includes(nombre)) {
      await guardarListaUbicacionesEmpresa([...actuales, nombre]);
    }
    return nombre;
  }

  async function moverProductosAUbicacion(idsArray, destinoRaw) {
    if (guardandoUbic) return false;
    const ids = Array.from(new Set(idsArray.filter(Boolean)));
    if (!ids.length) return false;

    const destino = normalizarUbicacion(destinoRaw);
    guardandoUbic = true;

    try {
      if (destino) {
        const actuales = obtenerUbicacionesUnicas();
        if (!actuales.includes(destino)) {
          await guardarListaUbicacionesEmpresa([...actuales, destino]);
        }
      }

      const colRef = refs.catalogo();
      const LOTE = 400;
      for (let i = 0; i < ids.length; i += LOTE) {
        const slice = ids.slice(i, i + LOTE);
        const batch = writeBatch(db);
        for (const pid of slice) {
          batch.set(
            doc(colRef, pid),
            { ubicacion: destino, actualizadoEn: serverTimestamp() },
            { merge: true }
          );
        }
        await batch.commit();
      }

      const idSet = new Set(ids);
      for (const p of productos) {
        if (idSet.has(p.id)) p.ubicacion = destino;
      }

      seleccionados.clear();
      modoSeleccion = false;
      poblarFiltros();
      render();
      return true;
    } catch (err) {
      alert("No se pudo mover la ubicación: " + err.message);
      return false;
    } finally {
      guardandoUbic = false;
    }
  }

  function cerrarTodosModales() {
    modalCrearUbic.classList.add("hidden");
    modalMoverUbic.classList.add("hidden");
    modalAnadirProds.classList.add("hidden");
    modalColoresExcel.classList.add("hidden");
    cargaColoresPendiente = null;
    root.querySelector("#progExcelWrap")?.classList.add("hidden");
  }

  root.querySelectorAll(".btn-cerrar-modal").forEach((b) => {
    b.addEventListener("click", cerrarTodosModales);
  });
  [modalCrearUbic, modalMoverUbic, modalAnadirProds, modalColoresExcel].forEach((m) => {
    m.addEventListener("click", (e) => {
      if (e.target === m) cerrarTodosModales();
    });
  });

  function abrirModalCrearUbicacion() {
    inpNombreNuevaUbic.value = "";
    modalCrearUbic.classList.remove("hidden");
    setTimeout(() => inpNombreNuevaUbic.focus(), 40);
  }

  function abrirModalMover(idsArray, descripcionTitulo = "") {
    moverObjetivosIds = Array.from(new Set(idsArray.filter(Boolean)));
    if (!moverObjetivosIds.length) return;

    const subEl = root.querySelector("#subModalMover");
    if (moverObjetivosIds.length === 1) {
      const prod = productos.find((p) => p.id === moverObjetivosIds[0]);
      const ubicActual = normalizarUbicacion(prod?.ubicacion);
      subEl.textContent = descripcionTitulo ||
        `${prod?.codigo || prod?.id || ""} — ${prod?.descripcion || ""}${ubicActual ? ` (Actual: ${ubicActual})` : ""}`;
    } else {
      subEl.textContent = `${moverObjetivosIds.length} producto(s) seleccionado(s)`;
    }

    inpNuevaUbicMover.value = "";
    const ubicaciones = obtenerUbicacionesUnicas();
    const { conteo } = contarProductosPorUbicacion();
    const prodUnico = moverObjetivosIds.length === 1
      ? productos.find((p) => p.id === moverObjetivosIds[0])
      : null;
    const ubicActualUnico = normalizarUbicacion(prodUnico?.ubicacion);

    if (!ubicaciones.length) {
      listaDestinosMover.innerHTML = `
        <div class="text-xs text-slate-400 font-bold text-center py-4">
          Aún no tienes ubicaciones creadas. Crea la primera arriba.
        </div>
      `;
    } else {
      listaDestinosMover.innerHTML = ubicaciones.map((u) => {
        const esActual = Boolean(ubicActualUnico && ubicActualUnico === u);
        const cnt = conteo.get(u) || 0;
        return `
          <button
            type="button"
            data-destino-ubic="${encodeURIComponent(u)}"
            class="btn-elegir-destino w-full p-2.5 rounded-xl border text-left flex items-center justify-between gap-2 cursor-pointer transition ${
              esActual
                ? "bg-emerald-50 border-emerald-300 text-emerald-950"
                : "bg-white border-slate-200 hover:border-slate-950 hover:bg-slate-50 text-slate-900"
            }"
          >
            <span class="text-xs font-extrabold truncate">📍 ${escaparHtml(u)}</span>
            <span class="text-[10px] font-bold shrink-0 ${esActual ? "text-emerald-700" : "text-slate-500"}">
              ${esActual ? "Ubicación actual" : `${cnt} ítems ➜`}
            </span>
          </button>
        `;
      }).join("");
    }

    const tieneAlgunoUbic = moverObjetivosIds.some((id) => {
      const p = productos.find((x) => x.id === id);
      return Boolean(normalizarUbicacion(p?.ubicacion));
    });

    if (tieneAlgunoUbic) {
      listaDestinosMover.innerHTML += `
        <button
          type="button"
          data-destino-ubic=""
          class="btn-elegir-destino w-full p-2.5 rounded-xl border border-rose-200 bg-rose-50/70 hover:bg-rose-100 text-rose-800 text-xs font-extrabold text-center cursor-pointer mt-2"
        >
          Quitar ubicación (dejar Sin ubicación)
        </button>
      `;
    }

    modalMoverUbic.classList.remove("hidden");
  }

  function actualizarFooterModalAnadir() {
    const cnt = seleccionadosModalAnadir.size;
    root.querySelector("#cntModalAnadirSel").textContent = String(cnt);
    const btn = root.querySelector("#btnConfirmarMoverModalAnadir");
    btn.disabled = cnt === 0;
    btn.textContent = cnt > 0
      ? `Mover (${cnt}) a ${ubicDestinoAnadir} ➜`
      : `Mover seleccionados ➜`;
  }

  function renderListaModalAnadir() {
    const q = busqModalAnadir.value.trim().toLowerCase();
    const provSel = provModalAnadir.value;
    const soloStock = chkModalSoloStock.checked;
    const soloSinUbic = chkModalSoloSinUbic.checked;

    const filtrados = productos
      .filter((p) => {
        const u = normalizarUbicacion(p.ubicacion);
        if (u === ubicDestinoAnadir) return false;
        if (provSel && (p.proveedor || "") !== provSel) return false;
        if (soloStock && Number(p.stockAlmacen || 0) <= 0) return false;
        if (soloSinUbic && u) return false;
        if (q) {
          const txt = `${p.codigo || ""} ${p.descripcion || ""} ${p.marca || ""} ${p.proveedor || ""} ${u}`.toLowerCase();
          if (!txt.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => Number(b.stockAlmacen || 0) - Number(a.stockAlmacen || 0) || (a.descripcion || "").localeCompare(b.descripcion || "", "es"));

    if (!filtrados.length) {
      listaModalAnadir.innerHTML = `<div class="text-xs text-slate-400 font-bold text-center py-8">No hay productos para mostrar con estos filtros.</div>`;
      return;
    }

    const slice = filtrados.slice(0, 100);
    listaModalAnadir.innerHTML = slice.map((p) => {
      const checked = seleccionadosModalAnadir.has(p.id);
      const ubicActual = normalizarUbicacion(p.ubicacion);
      const stockAlm = Number(p.stockAlmacen || 0);
      return `
        <label
          data-mpid="${encodeURIComponent(p.id)}"
          class="fila-modal-anadir flex items-center gap-2.5 p-2.5 rounded-xl border cursor-pointer select-none transition ${
            checked ? "bg-emerald-50 border-emerald-400" : "bg-slate-50 border-slate-200 hover:bg-slate-100"
          }"
        >
          <input type="checkbox" class="chk-modal-prod w-4 h-4 cursor-pointer shrink-0" ${checked ? "checked" : ""} />
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(p.codigo || p.id)}</span>
              ${p.proveedor ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-sky-50 border border-sky-200 text-sky-900">${escaparHtml(p.proveedor)}</span>` : ""}
              ${ubicActual ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-900">Actual: ${escaparHtml(ubicActual)}</span>` : ""}
            </div>
            <div class="text-[11px] font-semibold text-slate-700 truncate mt-0.5">${escaparHtml(p.descripcion || "")}</div>
          </div>
          <div class="text-right shrink-0">
            <div class="text-[9px] font-extrabold uppercase text-slate-400">Almacén</div>
            <div class="font-mono-ve text-xs font-extrabold ${stockAlm > 0 ? "text-emerald-700" : "text-slate-400"}">${stockAlm}</div>
          </div>
        </label>
      `;
    }).join("") +
    (filtrados.length > 100
      ? `<div class="text-[11px] text-center text-slate-400 font-bold py-2">Mostrando 100 de ${filtrados.length}. Usa el buscador o filtra por proveedor.</div>`
      : "");
  }

  function abrirModalAnadirProductos(nombreUbic) {
    ubicDestinoAnadir = normalizarUbicacion(nombreUbic);
    if (!ubicDestinoAnadir) return;
    seleccionadosModalAnadir.clear();

    root.querySelector("#titModalAnadirUbic").textContent = `📍 ${ubicDestinoAnadir}`;
    busqModalAnadir.value = "";
    chkModalSoloStock.checked = false;
    chkModalSoloSinUbic.checked = false;

    const provs = Array.from(new Set([
      ...proveedores.map((pr) => pr.nombre),
      ...productos.map((p) => p.proveedor).filter(Boolean)
    ])).sort((a, b) => a.localeCompare(b, "es"));

    const provPre = provFilterEl.value;
    provModalAnadir.innerHTML = `<option value="">Todos los Proveedores (${provs.length})</option>` +
      provs.map((pr) => `<option value="${escaparHtml(pr)}" ${pr === provPre ? "selected" : ""}>${escaparHtml(pr)}</option>`).join("");

    actualizarFooterModalAnadir();
    renderListaModalAnadir();
    modalAnadirProds.classList.remove("hidden");
    setTimeout(() => busqModalAnadir.focus(), 40);
  }

  function actualizarResumenModalColores() {
    if (!cargaColoresPendiente) return;
    const { resumenColores, itemsExcel } = cargaColoresPendiente;
    let dispCount = 0;
    let ocultosCount = 0;
    for (const c of resumenColores) {
      if (coloresElegidosModal.has(c.grupo)) dispCount += c.cantidad;
      else ocultosCount += c.cantidad;
    }
    root.querySelector("#resumenModalColores").innerHTML = `
      <span class="text-emerald-800">Disponibles: ${dispCount}</span>
      <span class="text-slate-500">Ocultos (0): ${ocultosCount}</span>
      <span class="text-slate-900">Total: ${itemsExcel.length}</span>
    `;
  }

  function renderModalColoresExcel() {
    if (!cargaColoresPendiente) return;
    const { resumenColores } = cargaColoresPendiente;

    listaColoresExcel.innerHTML = resumenColores.map((c) => {
      const checked = coloresElegidosModal.has(c.grupo);
      const etiquetaVal = coloresEtiquetasModal.get(c.grupo) ?? c.nombre;
      return `
        <div
          data-color-grupo="${c.grupo}"
          class="fila-color-excel p-3 rounded-xl border-2 space-y-2 transition ${
            checked ? "bg-emerald-50/70 border-emerald-500" : "bg-slate-50 border-slate-200"
          }"
        >
          <div class="flex items-center justify-between gap-2">
            <label class="flex items-center gap-2.5 cursor-pointer select-none min-w-0 flex-1">
              <input type="checkbox" class="chk-color-excel w-4 h-4 cursor-pointer shrink-0" ${checked ? "checked" : ""} />
              <span
                class="w-5 h-5 rounded-md border border-slate-300 shrink-0 shadow-xs"
                style="background:${c.hex}"
              ></span>
              <span class="text-xs font-extrabold text-slate-900 truncate">${escaparHtml(c.nombre)}</span>
            </label>
            <span class="font-mono-ve text-[11px] font-extrabold px-2 py-0.5 rounded-full shrink-0 ${
              checked ? "bg-emerald-100 text-emerald-900" : "bg-slate-200 text-slate-600"
            }">${c.cantidad} ítems</span>
          </div>

          <div class="flex items-center gap-2">
            <span class="text-[10px] font-extrabold uppercase text-slate-500 shrink-0">Significa:</span>
            <input
              type="text"
              maxlength="36"
              value="${escaparHtml(etiquetaVal)}"
              placeholder="Ej: ${escaparHtml(c.nombre)}"
              class="inp-etiqueta-color flex-1 bg-white border border-slate-300 focus:border-slate-950 rounded-lg px-2.5 py-1.5 text-xs font-extrabold text-slate-900 outline-none"
            />
          </div>

          <div class="flex items-center justify-between gap-2 text-[10px]">
            <span class="font-bold ${checked ? "text-emerald-800" : "text-slate-500"}">
              ${checked ? "✓ Disponible en Caja y Cotizaciones" : "✕ Quedará en 0 (oculto en Caja)"}
            </span>
            <span class="text-slate-400 truncate max-w-[50%]">Ej: ${escaparHtml(c.ejemplo)}</span>
          </div>
        </div>
      `;
    }).join("");

    actualizarResumenModalColores();
  }

  function abrirModalColoresExcel(contexto) {
    cargaColoresPendiente = contexto;
    const provReg = proveedores.find(
      (p) => normalizarIdProveedor(p.nombre || p.id) === contexto.provId
    );
    const guardadosDisp = Array.isArray(provReg?.coloresDisponibles)
      ? provReg.coloresDisponibles
      : null;
    const guardadosEtiq = (provReg?.coloresEtiquetas && typeof provReg.coloresEtiquetas === "object")
      ? provReg.coloresEtiquetas
      : {};

    coloresElegidosModal = new Set();
    coloresEtiquetasModal = new Map();

    for (const c of contexto.resumenColores) {
      const def = LEYENDA_DEFAULT_COLORES[c.grupo] || { etiqueta: c.nombre, disponible: c.grupo !== "SIN_COLOR" };

      const estaDisp = guardadosDisp
        ? guardadosDisp.includes(c.grupo)
        : def.disponible;
      if (estaDisp) coloresElegidosModal.add(c.grupo);

      const etiqGuardada = String(guardadosEtiq[c.grupo] || "").trim();
      coloresEtiquetasModal.set(c.grupo, etiqGuardada || def.etiqueta || c.nombre);
    }

    root.querySelector("#titModalColores").textContent = `${contexto.provNombre} • ${contexto.file.name}`;
    renderModalColoresExcel();
    modalColoresExcel.classList.remove("hidden");
  }

  listaColoresExcel.addEventListener("change", (e) => {
    if (!e.target.classList.contains("chk-color-excel")) return;
    const row = e.target.closest(".fila-color-excel");
    if (!row) return;
    const grp = row.dataset.colorGrupo;
    if (e.target.checked) coloresElegidosModal.add(grp);
    else coloresElegidosModal.delete(grp);
    renderModalColoresExcel();
  });

  listaColoresExcel.addEventListener("input", (e) => {
    if (!e.target.classList.contains("inp-etiqueta-color")) return;
    const row = e.target.closest(".fila-color-excel");
    if (!row) return;
    const grp = row.dataset.colorGrupo;
    coloresEtiquetasModal.set(grp, e.target.value);
  });

  root.querySelector("#btnConfirmarColoresExcel").addEventListener("click", async () => {
    if (!cargaColoresPendiente) return;
    const ctx = cargaColoresPendiente;
    const elegidos = new Set(coloresElegidosModal);
    const etiquetasFinales = {};
    for (const c of ctx.resumenColores) {
      const raw = String(coloresEtiquetasModal.get(c.grupo) || "").trim();
      etiquetasFinales[c.grupo] = raw || c.nombre;
    }

    cargaColoresPendiente = null;
    modalColoresExcel.classList.add("hidden");

    await ejecutarGuardadoExcel({
      ...ctx,
      modoLista: "colores",
      noIncluyeStock: true,
      usaColores: true,
      coloresDisponiblesSet: elegidos,
      coloresEtiquetasObj: etiquetasFinales
    });
  });

  btnNuevaUbic.addEventListener("click", abrirModalCrearUbicacion);

  root.querySelector("#btnGuardarSoloUbic").addEventListener("click", async () => {
    try {
      const nombre = await crearUbicacionSiNoExiste(inpNombreNuevaUbic.value);
      cerrarTodosModales();
      poblarFiltros();
      ubicFilterEl.value = nombre;
      render();
    } catch (err) {
      alert(err.message);
    }
  });

  root.querySelector("#btnGuardarUbicYAnadir").addEventListener("click", async () => {
    try {
      const nombre = await crearUbicacionSiNoExiste(inpNombreNuevaUbic.value);
      cerrarTodosModales();
      poblarFiltros();
      ubicFilterEl.value = nombre;
      render();
      abrirModalAnadirProductos(nombre);
    } catch (err) {
      alert(err.message);
    }
  });

  inpNombreNuevaUbic.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      root.querySelector("#btnGuardarUbicYAnadir").click();
    }
  });

  listaDestinosMover.addEventListener("click", async (e) => {
    const btn = e.target.closest(".btn-elegir-destino");
    if (!btn) return;
    const destino = decodeURIComponent(btn.dataset.destinoUbic || "");
    const ok = await moverProductosAUbicacion(moverObjetivosIds, destino);
    if (ok) cerrarTodosModales();
  });

  root.querySelector("#btnCrearYMoverModal").addEventListener("click", async () => {
    const nombre = normalizarUbicacion(inpNuevaUbicMover.value);
    if (!nombre || nombre.length < 2) {
      return alert("Escribe el nombre de la nueva ubicación (ej: Estante 1 - Fila 3).");
    }
    const ok = await moverProductosAUbicacion(moverObjetivosIds, nombre);
    if (ok) cerrarTodosModales();
  });

  inpNuevaUbicMover.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      root.querySelector("#btnCrearYMoverModal").click();
    }
  });

  busqModalAnadir.addEventListener("input", renderListaModalAnadir);
  provModalAnadir.addEventListener("change", renderListaModalAnadir);
  chkModalSoloStock.addEventListener("change", renderListaModalAnadir);
  chkModalSoloSinUbic.addEventListener("change", renderListaModalAnadir);

  listaModalAnadir.addEventListener("change", (e) => {
    if (!e.target.classList.contains("chk-modal-prod")) return;
    const row = e.target.closest(".fila-modal-anadir");
    if (!row) return;
    const pid = decodeURIComponent(row.dataset.mpid || "");
    if (e.target.checked) {
      seleccionadosModalAnadir.add(pid);
      row.className = "fila-modal-anadir flex items-center gap-2.5 p-2.5 rounded-xl border cursor-pointer select-none transition bg-emerald-50 border-emerald-400";
    } else {
      seleccionadosModalAnadir.delete(pid);
      row.className = "fila-modal-anadir flex items-center gap-2.5 p-2.5 rounded-xl border cursor-pointer select-none transition bg-slate-50 border-slate-200 hover:bg-slate-100";
    }
    actualizarFooterModalAnadir();
  });

  root.querySelector("#btnConfirmarMoverModalAnadir").addEventListener("click", async () => {
    const ids = Array.from(seleccionadosModalAnadir);
    if (!ids.length) return;
    const btn = root.querySelector("#btnConfirmarMoverModalAnadir");
    btn.disabled = true;
    btn.textContent = "Moviendo...";
    const ok = await moverProductosAUbicacion(ids, ubicDestinoAnadir);
    if (ok) {
      ubicFilterEl.value = ubicDestinoAnadir;
      cerrarTodosModales();
      render();
    } else {
      actualizarFooterModalAnadir();
    }
  });

  function actualizarBarraSeleccion() {
    if (origen !== "almacen" || !modoSeleccion) {
      barraSelMasiva.classList.add("hidden");
      btnModoSel.className = "px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer";
      btnModoSel.textContent = "☑ Seleccionar";
      return;
    }
    btnModoSel.className = "px-3 py-2 rounded-xl bg-emerald-600 text-white text-xs font-extrabold cursor-pointer";
    btnModoSel.textContent = `☑ Seleccionando (${seleccionados.size})`;
    root.querySelector("#cntSeleccionados").textContent = String(seleccionados.size);
    barraSelMasiva.classList.toggle("hidden", seleccionados.size === 0);
  }

  btnModoSel.addEventListener("click", () => {
    modoSeleccion = !modoSeleccion;
    if (!modoSeleccion) seleccionados.clear();
    render();
  });

  root.querySelector("#btnLimpiarSeleccion").addEventListener("click", () => {
    seleccionados.clear();
    modoSeleccion = false;
    render();
  });

  root.querySelector("#btnMoverSeleccionados").addEventListener("click", () => {
    if (!seleccionados.size) return;
    abrirModalMover(Array.from(seleccionados));
  });

  root.querySelector("#btnAgruparCat").addEventListener("click", () => {
    modoAgrupar = "categoria";
    render();
  });

  root.querySelector("#btnAgruparUbic").addEventListener("click", () => {
    modoAgrupar = "ubicacion";
    render();
  });

  root.querySelector("#btnAnadirProdsUbicActiva").addEventListener("click", () => {
    const u = ubicFilterEl.value;
    if (u && u !== "__SIN_UBIC__") abrirModalAnadirProductos(u);
  });

  root.querySelector("#btnEliminarUbicActiva").addEventListener("click", async () => {
    const u = ubicFilterEl.value;
    if (!u || u === "__SIN_UBIC__") return;
    const afectados = productos.filter((p) => normalizarUbicacion(p.ubicacion) === u);
    const msg = afectados.length
      ? `¿Eliminar la ubicación "${u}"?\n\nLos ${afectados.length} producto(s) asignados quedarán como "Sin ubicación" (no se borra ningún producto ni stock).`
      : `¿Eliminar la ubicación "${u}"?`;
    if (!confirm(msg)) return;

    try {
      if (afectados.length) {
        await moverProductosAUbicacion(afectados.map((p) => p.id), "");
      }
      const nuevaLista = obtenerUbicacionesUnicas().filter((x) => x !== u);
      await guardarListaUbicacionesEmpresa(nuevaLista);
      ubicFilterEl.value = "";
      poblarFiltros();
      render();
    } catch (err) {
      alert("No se pudo eliminar la ubicación: " + err.message);
    }
  });

  chipsUbicEl.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-chip-ubic]");
    if (!chip) return;
    ubicFilterEl.value = decodeURIComponent(chip.dataset.chipUbic || "");
    render();
  });

  chipsColoresPlantaEl.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-chip-color]");
    if (!chip) return;
    colorFiltroPlanta = decodeURIComponent(chip.dataset.chipColor || "");
    render();
  });

  contEl.addEventListener("click", (e) => {
    const btnAddGrupo = e.target.closest(".btn-add-ubic-grupo");
    if (btnAddGrupo) {
      e.preventDefault();
      e.stopPropagation();
      abrirModalAnadirProductos(decodeURIComponent(btnAddGrupo.dataset.ubic || ""));
      return;
    }

    const btnMoverUno = e.target.closest(".btn-mover-prod");
    if (btnMoverUno) {
      e.preventDefault();
      e.stopPropagation();
      const pid = decodeURIComponent(btnMoverUno.dataset.pid || "");
      abrirModalMover([pid]);
      return;
    }
  });

  contEl.addEventListener("change", (e) => {
    if (!e.target.classList.contains("chk-sel-prod")) return;
    const pid = decodeURIComponent(e.target.dataset.pid || "");
    const card = e.target.closest(".fila-prod-cat");
    if (e.target.checked) {
      seleccionados.add(pid);
      if (card) card.classList.add("ring-2", "ring-emerald-500", "bg-emerald-50/50");
    } else {
      seleccionados.delete(pid);
      if (card) card.classList.remove("ring-2", "ring-emerald-500", "bg-emerald-50/50");
    }
    actualizarBarraSeleccion();
  });

  function renderSugerenciasProveedor() {
    const raw = inpProv.value.trim();
    const norm = normalizarTexto(raw);

    const exacto = proveedores.find((p) => normalizarTexto(p.nombre) === norm);
    const coincidencias = norm
      ? proveedores.filter((p) => normalizarTexto(p.nombre).includes(norm))
      : proveedores;

    if (!modoCargaEditadoManual) {
      modoCargaExcel = inferirModoProveedor(raw, exacto || null);
      renderSelectorModoExcel();
    }

    if (!raw) {
      estadoProv.textContent = proveedores.length
        ? `Tienes ${proveedores.length} proveedor(es) registrado(s). Escribe o selecciona uno.`
        : "No hay proveedores aún. Escribe el nombre para crear el primero.";
      estadoProv.className = "text-[11px] font-bold text-slate-500";
    } else if (exacto) {
      const m = inferirModoProveedor(exacto.nombre, exacto);
      const descModo = m === "colores"
        ? "lista por colores (Global)"
        : (m === "sin_stock" ? "lista sin stock" : "con stock normal");
      estadoProv.textContent = `✓ Proveedor registrado: ${exacto.nombre} (${descModo}).`;
      estadoProv.className = "text-[11px] font-extrabold text-emerald-700";
    } else {
      estadoProv.textContent = `✦ Nuevo proveedor: "${raw.toUpperCase()}". Se creará automáticamente al subir el Excel.`;
      estadoProv.className = "text-[11px] font-extrabold text-sky-700";
    }

    if (!coincidencias.length) {
      sugProv.classList.add("hidden");
      return;
    }

    sugProv.innerHTML = coincidencias.slice(0, 12).map((p) => {
      const m = inferirModoProveedor(p.nombre, p);
      return `
        <button type="button" class="btn-pick-prov w-full text-left px-3 py-2 text-xs font-extrabold text-slate-800 hover:bg-slate-100 flex items-center justify-between cursor-pointer" data-nombre="${encodeURIComponent(p.nombre)}">
          <span>${escaparHtml(p.nombre)}</span>
          <span class="text-[10px] font-bold ${m !== "normal" ? "text-sky-700" : "text-emerald-700"}">${m === "colores" ? "Por colores" : (m === "sin_stock" ? "Sin stock" : "Con stock")}</span>
        </button>
      `;
    }).join("");
    sugProv.classList.remove("hidden");
  }

  btnAbrirExcel.addEventListener("click", () => {
    panelProv.classList.toggle("hidden");
    if (!panelProv.classList.contains("hidden")) {
      modoCargaEditadoManual = false;
      inpProv.focus();
      renderSugerenciasProveedor();
    }
  });

  root.querySelector("#btnCerrarPanelExcel").addEventListener("click", () => {
    panelProv.classList.add("hidden");
  });

  inpProv.addEventListener("input", () => {
    modoCargaEditadoManual = false;
    renderSugerenciasProveedor();
  });
  inpProv.addEventListener("focus", renderSugerenciasProveedor);

  sugProv.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-pick-prov");
    if (!btn) return;
    const nomSel = decodeURIComponent(btn.dataset.nombre || "");
    inpProv.value = nomSel;
    modoCargaEditadoManual = false;
    const pr = proveedores.find((p) => p.nombre === nomSel);
    modoCargaExcel = inferirModoProveedor(nomSel, pr || null);
    renderSelectorModoExcel();
    renderSugerenciasProveedor();
    sugProv.classList.add("hidden");
  });

  root.querySelector("#btnConfirmarSubirExcel").addEventListener("click", async () => {
    const nombreLimpio = inpProv.value.trim().toUpperCase();
    if (!nombreLimpio || nombreLimpio.length < 2) {
      return alert("Escribe o selecciona el nombre del proveedor antes de cargar el Excel.");
    }

    const norm = normalizarTexto(nombreLimpio);
    const existente = proveedores.find((p) => normalizarTexto(p.nombre) === norm);

    if (!existente) {
      const parecido = proveedores.find((p) => {
        const np = normalizarTexto(p.nombre);
        return np.includes(norm) || norm.includes(np);
      });
      if (parecido) {
        if (confirm(`¿Te refieres al proveedor ya registrado "${parecido.nombre}"?\n\nPulsa ACEPTAR para usar "${parecido.nombre}" o CANCELAR para crear "${nombreLimpio}" como nuevo.`)) {
          inpProv.value = parecido.nombre;
          if (!modoCargaEditadoManual) {
            modoCargaExcel = inferirModoProveedor(parecido.nombre, parecido);
            renderSelectorModoExcel();
          }
          proveedorActivoSubida = parecido.nombre;
          fileInput.click();
          return;
        }
      }
    }

    proveedorActivoSubida = existente ? existente.nombre : nombreLimpio;
    fileInput.click();
  });

  function actualizarTabsUI() {
    const esAlm = origen === "almacen";
    tabAlm.className = esAlm
      ? "p-3.5 rounded-2xl border-2 text-left transition cursor-pointer bg-slate-950 text-white border-slate-950"
      : "p-3.5 rounded-2xl border-2 text-left transition cursor-pointer bg-white text-slate-800 border-slate-200 hover:border-slate-400";
    tabPla.className = !esAlm
      ? "p-3.5 rounded-2xl border-2 text-left transition cursor-pointer bg-sky-900 text-white border-sky-900"
      : "p-3.5 rounded-2xl border-2 text-left transition cursor-pointer bg-white text-slate-800 border-slate-200 hover:border-slate-400";

    tituloInv.textContent = esAlm ? "Inventario Almacén Físico" : "Inventario Planta (Por Proveedor)";
    btnAbrirExcel.classList.toggle("hidden", esAlm);
    btnNuevaUbic.classList.toggle("hidden", !esAlm);
    btnModoSel.classList.toggle("hidden", !esAlm);
    ubicFilterEl.classList.toggle("hidden", !esAlm);
    bloqueUbicAlmacen.classList.toggle("hidden", !esAlm);

    if (esAlm) {
      panelProv.classList.add("hidden");
      bloqueColoresPlanta.classList.add("hidden");
    } else {
      modoSeleccion = false;
      seleccionados.clear();
    }

    const btnAgCat = root.querySelector("#btnAgruparCat");
    const btnAgUbic = root.querySelector("#btnAgruparUbic");
    if (modoAgrupar === "ubicacion") {
      btnAgUbic.className = "px-2.5 py-1 rounded-lg cursor-pointer bg-white text-slate-900 shadow-xs";
      btnAgCat.className = "px-2.5 py-1 rounded-lg cursor-pointer text-slate-500";
    } else {
      btnAgCat.className = "px-2.5 py-1 rounded-lg cursor-pointer bg-white text-slate-900 shadow-xs";
      btnAgUbic.className = "px-2.5 py-1 rounded-lg cursor-pointer text-slate-500";
    }

    actualizarBarraSeleccion();
  }

  function renderBarraUbicaciones() {
    if (origen !== "almacen") return;
    const ubicaciones = obtenerUbicacionesUnicas();
    const { conteo, sinUbic } = contarProductosPorUbicacion();
    const sel = ubicFilterEl.value;

    const btnCls = (activo) =>
      activo
        ? "px-2.5 py-1 rounded-full text-[11px] font-extrabold cursor-pointer bg-slate-950 text-white border border-slate-950"
        : "px-2.5 py-1 rounded-full text-[11px] font-bold cursor-pointer bg-white text-slate-700 border border-slate-300 hover:border-slate-950";

    const chips = [
      `<button type="button" data-chip-ubic="" class="${btnCls(sel === "")}">Todas</button>`,
      `<button type="button" data-chip-ubic="${encodeURIComponent("__SIN_UBIC__")}" class="${btnCls(sel === "__SIN_UBIC__")}">Sin ubicación (${sinUbic})</button>`,
      ...ubicaciones.map((u) => `
        <button type="button" data-chip-ubic="${encodeURIComponent(u)}" class="${btnCls(sel === u)}">
          📍 ${escaparHtml(u)} (${conteo.get(u) || 0})
        </button>
      `)
    ];

    chipsUbicEl.innerHTML = chips.join("");

    if (sel && sel !== "__SIN_UBIC__") {
      const cnt = conteo.get(sel) || 0;
      const provSel = provFilterEl.value;
      root.querySelector("#txtBannerUbicNombre").textContent = sel;
      root.querySelector("#txtBannerUbicCount").textContent = provSel
        ? `• ${cnt} ítem(s) de ${provSel}`
        : `• ${cnt} ítem(s) en total`;
      bannerUbicEl.classList.remove("hidden");
    } else {
      bannerUbicEl.classList.add("hidden");
    }
  }

  function renderBarraColoresPlanta() {
    if (origen !== "planta") {
      bloqueColoresPlanta.classList.add("hidden");
      return;
    }

    const provSel = provFilterEl.value;
    const mapa = new Map();
    let totalConColor = 0;

    for (const p of productos) {
      if (provSel && (p.proveedor || "") !== provSel) continue;
      const grp = String(p.colorPlantaGrupo || "").trim();
      if (!grp) continue;
      totalConColor++;
      if (!mapa.has(grp)) {
        mapa.set(grp, {
          grupo: grp,
          nombre: p.colorPlantaNombre || LEYENDA_DEFAULT_COLORES[grp]?.etiqueta || grp,
          hex: p.colorPlantaHex || "#FFFFFF",
          cantidad: 0
        });
      }
      mapa.get(grp).cantidad += 1;
    }

    if (!mapa.size) {
      colorFiltroPlanta = "";
      bloqueColoresPlanta.classList.add("hidden");
      return;
    }

    if (colorFiltroPlanta && !mapa.has(colorFiltroPlanta)) {
      colorFiltroPlanta = "";
    }

    const lista = Array.from(mapa.values()).sort((a, b) => {
      if (a.grupo === "SIN_COLOR") return 1;
      if (b.grupo === "SIN_COLOR") return -1;
      return b.cantidad - a.cantidad;
    });

    const btnCls = (activo) =>
      activo
        ? "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-extrabold cursor-pointer bg-slate-950 text-white border border-slate-950"
        : "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold cursor-pointer bg-white text-slate-700 border border-slate-300 hover:border-slate-950";

    chipsColoresPlantaEl.innerHTML =
      `<button type="button" data-chip-color="" class="${btnCls(colorFiltroPlanta === "")}">Todos (${totalConColor})</button>` +
      lista.map((c) => `
        <button type="button" data-chip-color="${encodeURIComponent(c.grupo)}" class="${btnCls(colorFiltroPlanta === c.grupo)}">
          <span class="w-2.5 h-2.5 rounded-full border border-slate-400 inline-block shrink-0" style="background:${escaparHtml(c.hex)}"></span>
          <span>${escaparHtml(c.nombre)} (${c.cantidad})</span>
        </button>
      `).join("");

    bloqueColoresPlanta.classList.remove("hidden");
  }

  function renderPanelCambios() {
    const listaReportes = Array.from(reportesPorProv.values()).sort(
      (a, b) => Number(b.actualizadoTs || 0) - Number(a.actualizadoTs || 0)
    );

    if (!listaReportes.length) {
      panelCambios.classList.add("hidden");
      return;
    }

    if (!provReporteActivo || !reportesPorProv.has(provReporteActivo)) {
      provReporteActivo = listaReportes[0].proveedorId;
    }

    panelCambios.classList.remove("hidden");

    root.querySelector("#tabsReportesProv").innerHTML = listaReportes.map((rep) => {
      const activo = rep.proveedorId === provReporteActivo;
      return `
        <button type="button" class="btn-tab-rep px-3 py-1 rounded-full text-[11px] font-extrabold cursor-pointer ${
          activo ? "bg-slate-950 text-white" : "bg-white border border-slate-300 text-slate-700 hover:bg-slate-100"
        }" data-provid="${rep.proveedorId}">
          ${escaparHtml(rep.proveedor || rep.proveedorId)}
        </button>
      `;
    }).join("");

    const r = reportesPorProv.get(provReporteActivo);
    const boxInicial = root.querySelector("#boxCargaInicial");
    const boxDetalle = root.querySelector("#boxCambiosDetalle");

    const esColores = Boolean(r.usaColores);
    const esSinStock = Boolean(r.noIncluyeStock) && !esColores;

    const crucesInteligentes = Number(r.crucesInteligentes || 0);
    const tagModo = esColores
      ? " • Modo: Por colores"
      : (esSinStock ? " • Modo: Sin stock (solo costos)" : " • Modo: Con stock");
    root.querySelector("#metaUltimaAct").textContent =
      `Proveedor: ${r.proveedor || "GENERAL"} • Archivo: ${r.archivo || "Excel"} • Fecha: ${r.fechaIso || "---"}${tagModo}${crucesInteligentes > 0 ? ` • ${crucesInteligentes} cruce(s) inteligente(s)` : ""}`;

    if (r.esCargaInicial) {
      boxInicial.classList.remove("hidden");
      boxDetalle.classList.add("hidden");
      boxInicial.innerHTML = esColores
        ? `
          <div class="font-extrabold text-emerald-800 mb-1">✓ Carga Inicial por Colores de ${escaparHtml(r.proveedor)}</div>
          <div>
            Se procesaron <strong>${r.totalCargados || 0} productos</strong>: <strong>${r.totalDisponiblesColor || 0} habilitados</strong> en Caja/Cotizaciones y <strong>${r.totalOcultosColor || 0} en 0</strong> (ocultos). En la próxima actualización verás aquí los productos nuevos, cambios de precio y cambios de disponibilidad.
          </div>
        `
        : (esSinStock
            ? `
              <div class="font-extrabold text-emerald-800 mb-1">✓ Carga Inicial (Sin Stock) de ${escaparHtml(r.proveedor)}</div>
              <div>
                Se registraron <strong>${r.totalCargados || 0} productos</strong> solo con su precio costo y habilitados en Caja/Cotizaciones. En la próxima actualización verás aquí los productos nuevos agregados a la lista, los que subieron de precio y los que salieron.
              </div>
            `
            : `
              <div class="font-extrabold text-emerald-800 mb-1">✓ Carga Inicial de ${escaparHtml(r.proveedor)}</div>
              <div>
                Se registraron <strong>${r.totalCargados || 0} productos</strong> con su precio costo, <strong>Almacén en 0</strong> y el <strong>stock de Planta</strong> enviado en el Excel.
              </div>
            `);
      return;
    }

    boxInicial.classList.add("hidden");
    boxDetalle.classList.remove("hidden");

    const nuevos = r.nuevos || [];
    const llegaron = r.llegaron || [];
    const agotados = r.agotados || [];
    const subieronPrecio = r.subieronPrecio || [];

    const cntSub = r.totalSubieronPrecio ?? subieronPrecio.length;
    const cntNue = r.totalNuevos ?? nuevos.length;
    const cntLle = r.totalLlegaron ?? llegaron.length;
    const cntAgo = r.totalAgotados ?? agotados.length;

    // Textos adaptados al modo real del proveedor
    const textos = esSinStock
      ? {
          bNue: `Nuevos en lista: ${cntNue}`,
          bSub: `Subió precio: ${cntSub}`,
          bLle: `Volvieron a lista: ${cntLle}`,
          bAgo: `Salieron de lista: ${cntAgo}`,
          tNue: "✦ Productos Nuevos Agregados a la Lista (Almacén en 0)",
          tSub: "📈 Subieron de Precio Costo",
          tLle: "↑ Volvieron a Aparecer en la Lista",
          tAgo: "↓ Salieron / Ya No Vienen en la Lista",
          vNue: "No se agregaron productos nuevos en este Excel.",
          vLle: "Ningún producto retirado volvió a aparecer en la lista.",
          vAgo: "Ningún producto salió de la lista en esta actualización."
        }
      : esColores
        ? {
            bNue: `Nuevos en lista: ${cntNue}`,
            bSub: `Subió precio: ${cntSub}`,
            bLle: `Ahora disponibles: ${cntLle}`,
            bAgo: `No disponibles / salieron: ${cntAgo}`,
            tNue: "✦ Productos Nuevos en la Lista (Almacén en 0)",
            tSub: "📈 Subieron de Precio Costo",
            tLle: "↑ No Había y Ahora Sí (Pasaron a Color Activo)",
            tAgo: "↓ Había y Ya No Hay (Blanco / Salieron de Lista)",
            vNue: "Sin productos nuevos en este Excel.",
            vLle: "Ningún producto agotado pasó a disponible.",
            vAgo: "Ningún producto pasó a agotado ni salió de la lista."
          }
        : {
            bNue: `Nuevos: ${cntNue}`,
            bSub: `Subió precio: ${cntSub}`,
            bLle: `Llegaron a Planta: ${cntLle}`,
            bAgo: `Ya no hay en Planta: ${cntAgo}`,
            tNue: "✦ Productos Nuevos (creados en Almacén en 0)",
            tSub: "📈 Subieron de Precio Costo",
            tLle: "↑ No Había en Planta y Ahora Sí",
            tAgo: "↓ Había en Planta y Ya No Hay",
            vNue: "Sin productos nuevos en este Excel.",
            vLle: "Ningún producto sin existencia reingresó en Planta.",
            vAgo: "Ningún producto pasó a sin existencia en Planta."
          };

    root.querySelector("#titNuevosPlanta").textContent = textos.tNue;
    root.querySelector("#titSubieronPrecio").textContent = textos.tSub;
    root.querySelector("#titLlegaronPlanta").textContent = textos.tLle;
    root.querySelector("#titAgotadosPlanta").textContent = textos.tAgo;

    root.querySelector("#resumenBadgesCambios").innerHTML = `
      <span class="px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-900">${textos.bNue}</span>
      <span class="px-2.5 py-1 rounded-full bg-amber-100 text-amber-900">${textos.bSub}</span>
      <span class="px-2.5 py-1 rounded-full bg-sky-100 text-sky-900">${textos.bLle}</span>
      <span class="px-2.5 py-1 rounded-full bg-rose-100 text-rose-900">${textos.bAgo}</span>
    `;

    root.querySelector("#listSubieronPrecio").innerHTML = subieronPrecio.length
      ? subieronPrecio.slice(0, 100).map((x) => `
          <div class="py-1 border-b border-slate-100 last:border-0 flex items-center justify-between gap-2">
            <div class="min-w-0">
              <strong class="font-mono-ve text-slate-900">${escaparHtml(x.codigo)}</strong> - ${escaparHtml(x.descripcion)}
            </div>
            <div class="font-mono-ve text-right shrink-0 text-amber-900 font-extrabold">
              $${Number(x.costoAnterior || 0).toFixed(2)} → $${Number(x.costoNuevo || 0).toFixed(2)}
              <span class="text-rose-600">(+${Number(x.pctSubida || 0).toFixed(1)}%)</span>
            </div>
          </div>
        `).join("")
      : `<div class="text-slate-400 py-2">Ningún producto subió de precio costo.</div>`;

    const pintLista = (arr, vacio, mostrarCosto = true) => arr.length
      ? arr.slice(0, 100).map((x) => {
          const pillColor = x.colorNombre
            ? `<span class="inline-flex items-center gap-1 text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-700 ml-1"><span class="w-2 h-2 rounded-full border border-slate-400 inline-block" style="background:${escaparHtml(x.colorHex || "#FFFFFF")}"></span>${escaparHtml(x.colorNombre)}</span>`
            : "";
          return `
            <div class="py-0.5 border-b border-slate-100 last:border-0 flex items-center justify-between gap-2">
              <div class="min-w-0 truncate"><strong class="font-mono-ve">${escaparHtml(x.codigo)}</strong> - ${escaparHtml(x.descripcion)}${pillColor}</div>
              ${mostrarCosto && x.costoUsd !== undefined ? `<span class="font-mono-ve font-extrabold text-slate-700 shrink-0">$${Number(x.costoUsd || 0).toFixed(2)}</span>` : ""}
            </div>
          `;
        }).join("")
      : `<div class="text-slate-400 py-2">${vacio}</div>`;

    root.querySelector("#listNuevosPlanta").innerHTML = pintLista(nuevos, textos.vNue, true);
    root.querySelector("#listLlegaronPlanta").innerHTML = pintLista(llegaron, textos.vLle, true);
    root.querySelector("#listAgotadosPlanta").innerHTML = pintLista(agotados, textos.vAgo, false);
  }

  root.querySelector("#tabsReportesProv").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-tab-rep");
    if (!btn) return;
    provReporteActivo = btn.dataset.provid;
    renderPanelCambios();
  });

  function poblarFiltros() {
    const catActual = catEl.value;
    const provActual = provFilterEl.value;
    const ubicActual = ubicFilterEl.value;

    const cats = Array.from(new Set(productos.map((p) => p.categoria || "SIN CATEGORÍA"))).sort((a, b) => a.localeCompare(b, "es"));
    catEl.innerHTML = `<option value="">Todas las Categorías (${cats.length})</option>` +
      cats.map((c) => `<option value="${escaparHtml(c)}" ${c === catActual ? "selected" : ""}>${escaparHtml(c)}</option>`).join("");

    const provs = Array.from(new Set([
      ...proveedores.map((pr) => pr.nombre),
      ...productos.map((p) => p.proveedor).filter(Boolean)
    ])).sort((a, b) => a.localeCompare(b, "es"));
    provFilterEl.innerHTML = `<option value="">Todos los Proveedores (${provs.length})</option>` +
      provs.map((pr) => `<option value="${escaparHtml(pr)}" ${pr === provActual ? "selected" : ""}>${escaparHtml(pr)}</option>`).join("");

    const ubics = obtenerUbicacionesUnicas();
    ubicFilterEl.innerHTML =
      `<option value="">Todas las Ubicaciones (${ubics.length})</option>` +
      `<option value="__SIN_UBIC__" ${ubicActual === "__SIN_UBIC__" ? "selected" : ""}>Sin ubicación</option>` +
      ubics.map((u) => `<option value="${escaparHtml(u)}" ${u === ubicActual ? "selected" : ""}>📍 ${escaparHtml(u)}</option>`).join("");
  }

  function obtenerFiltrados() {
    const q = busqEl.value.trim().toLowerCase();
    const cat = catEl.value;
    const prov = provFilterEl.value;
    const ubicSel = origen === "almacen" ? ubicFilterEl.value : "";
    const colorSel = origen === "planta" ? colorFiltroPlanta : "";
    const soloConStock = soloStockEl.checked;

    return productos
      .filter((p) => {
        if (cat && (p.categoria || "SIN CATEGORÍA") !== cat) return false;
        if (prov && (p.proveedor || "") !== prov) return false;
        if (ubicSel) {
          const u = normalizarUbicacion(p.ubicacion);
          if (ubicSel === "__SIN_UBIC__" && u) return false;
          if (ubicSel !== "__SIN_UBIC__" && u !== ubicSel) return false;
        }
        if (colorSel && String(p.colorPlantaGrupo || "") !== colorSel) return false;
        if (soloConStock) {
          const disponible = origen === "almacen"
            ? Number(p.stockAlmacen || 0) > 0
            : (Boolean(p.plantaSinStock) || Number(p.stockPlanta || 0) > 0);
          if (!disponible) return false;
        }
        if (q) {
          const txt = `${p.codigo || ""} ${p.descripcion || ""} ${p.marca || ""} ${p.categoria || ""} ${p.proveedor || ""} ${p.ubicacion || ""} ${p.colorPlantaNombre || ""}`.toLowerCase();
          if (!txt.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => (a.descripcion || "").localeCompare(b.descripcion || "", "es"));
  }

  function filaProductoHTML(p) {
    const costo = Number(p.costoUsd || 0);
    const pMayor = (costo * fMayor).toFixed(2);
    const pDetal = (costo * fDetal).toFixed(2);
    const esAlm = origen === "almacen";
    const esSinStockPlanta = !esAlm && Boolean(p.plantaSinStock);
    const stock = esAlm ? (p.stockAlmacen ?? 0) : (p.stockPlanta ?? 0);
    const colorStock = stock > 0
      ? (esAlm ? "text-emerald-700" : "text-sky-700")
      : "text-slate-400";
    const ubic = normalizarUbicacion(p.ubicacion);
    const estaSel = esAlm && modoSeleccion && seleccionados.has(p.id);

    const badgeColorPlanta = !esAlm && p.colorPlantaNombre
      ? `<span class="inline-flex items-center gap-1 text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-white border border-slate-300 text-slate-700"><span class="w-2.5 h-2.5 rounded-full border border-slate-400 inline-block" style="background:${escaparHtml(p.colorPlantaHex || "#FFFFFF")}"></span>${escaparHtml(p.colorPlantaNombre)}</span>`
      : "";

    const bloqueStock = esSinStockPlanta
      ? `
        <div>
          <div class="text-[9px] font-extrabold uppercase text-slate-400">Planta</div>
          <div class="text-[11px] font-extrabold text-sky-700 whitespace-nowrap">Sin stock</div>
        </div>
      `
      : `
        <div>
          <div class="text-[9px] font-extrabold uppercase text-slate-400">${esAlm ? "Almacén" : "Planta"}</div>
          <div class="font-mono-ve text-sm font-extrabold ${colorStock}">${stock}</div>
        </div>
      `;

    return `
      <div class="fila-prod-cat p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2 ${estaSel ? "ring-2 ring-emerald-500 bg-emerald-50/50" : ""}">
        <div class="flex items-start gap-2.5 min-w-0 flex-1">
          ${esAlm && modoSeleccion ? `
            <input
              type="checkbox"
              data-pid="${encodeURIComponent(p.id)}"
              class="chk-sel-prod mt-1 w-4 h-4 cursor-pointer shrink-0"
              ${estaSel ? "checked" : ""}
            />
          ` : ""}
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(p.codigo || p.id)}</span>
              <span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-white border border-slate-200 text-slate-600">${escaparHtml(p.marca || "GENÉRICO")}</span>
              ${p.proveedor ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-50 border border-sky-200 text-sky-900">${escaparHtml(p.proveedor)}</span>` : ""}
              <span class="text-[10px] font-mono-ve font-extrabold px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-900">Costo: $${costo.toFixed(2)}</span>
              ${badgeColorPlanta}
              ${esAlm
                ? (ubic
                    ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-900">📍 ${escaparHtml(ubic)}</span>`
                    : `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-400">Sin ubicación</span>`)
                : ""}
            </div>
            <div class="text-xs font-semibold text-slate-800 mt-0.5">${escaparHtml(p.descripcion || "")}</div>
          </div>
        </div>
        <div class="flex items-center gap-3 text-right">
          ${bloqueStock}
          <div class="pl-2 border-l border-slate-200">
            <div class="text-[10px] font-bold text-slate-500">Detal: <span class="font-mono-ve text-slate-900 font-extrabold">$${pDetal}</span></div>
            <div class="text-[10px] font-bold text-slate-400">Mayor: <span class="font-mono-ve text-slate-700">$${pMayor}</span></div>
          </div>
          ${esAlm ? `
            <button
              type="button"
              data-pid="${encodeURIComponent(p.id)}"
              title="Mover a ubicación"
              class="btn-mover-prod w-8 h-8 rounded-xl bg-white hover:bg-slate-950 hover:text-white border border-slate-300 text-slate-800 flex items-center justify-center text-sm font-extrabold cursor-pointer transition shrink-0"
            >
              ➜
            </button>
          ` : ""}
        </div>
      </div>
    `;
  }

  function render() {
    if (!root.isConnected) return;
    actualizarTabsUI();
    renderBarraUbicaciones();
    renderBarraColoresPlanta();
    renderPanelCambios();

    const filtrados = obtenerFiltrados();
    const cantUbics = obtenerUbicacionesUnicas().length;
    root.querySelector("#subResumenCat").textContent = origen === "almacen"
      ? `${filtrados.length} productos en Almacén Físico • ${cantUbics} ubicación(es) • ${proveedores.length} proveedor(es)`
      : `${filtrados.length} productos en Planta • ${proveedores.length} proveedor(es)`;

    if (!filtrados.length) {
      const ubicSel = origen === "almacen" ? ubicFilterEl.value : "";
      if (origen === "almacen" && ubicSel && ubicSel !== "__SIN_UBIC__") {
        contEl.innerHTML = `
          <div class="ve-card text-center py-10 space-y-2.5">
            <div class="text-xs text-slate-600 font-bold">No hay productos en <strong>📍 ${escaparHtml(ubicSel)}</strong> con los filtros actuales.</div>
            <button type="button" data-ubic="${encodeURIComponent(ubicSel)}" class="btn-add-ubic-grupo px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">
              + Añadir productos a ${escaparHtml(ubicSel)}
            </button>
          </div>
        `;
        return;
      }

      contEl.innerHTML = origen === "almacen"
        ? `<div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No se encontraron productos en Almacén con estos filtros.</div>`
        : `<div class="ve-card text-center py-10 text-xs text-slate-500 font-bold">No hay productos en Planta con estos filtros.</div>`;
      return;
    }

    const agruparPorUbic = origen === "almacen" && modoAgrupar === "ubicacion";
    const grupos = new Map();
    for (const p of filtrados) {
      const clave = agruparPorUbic
        ? (normalizarUbicacion(p.ubicacion) || "SIN UBICACIÓN")
        : (p.categoria || "SIN CATEGORÍA");
      if (!grupos.has(clave)) grupos.set(clave, []);
      grupos.get(clave).push(p);
    }

    const clavesOrdenadas = Array.from(grupos.keys()).sort((a, b) => {
      if (a === "SIN UBICACIÓN") return 1;
      if (b === "SIN UBICACIÓN") return -1;
      return ordenarNatural(a, b);
    });

    contEl.innerHTML = clavesOrdenadas.map((clave) => {
      const items = grupos.get(clave);
      const esGrupoUbicReal = agruparPorUbic && clave !== "SIN UBICACIÓN";
      return `
        <details class="ve-card p-3" open>
          <summary class="cursor-pointer flex items-center justify-between gap-2 text-xs font-extrabold text-slate-900">
            <span>${esGrupoUbicReal ? `📍 ${escaparHtml(clave)}` : escaparHtml(clave)}</span>
            <div class="flex items-center gap-2">
              ${esGrupoUbicReal ? `
                <button type="button" data-ubic="${encodeURIComponent(clave)}" class="btn-add-ubic-grupo px-2.5 py-0.5 rounded-full bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 text-[10px] font-extrabold cursor-pointer">
                  + Añadir
                </button>
              ` : ""}
              <span class="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[10px]">${items.length} ítems</span>
            </div>
          </summary>
          <div class="mt-3 space-y-2">
            ${items.slice(0, 120).map(filaProductoHTML).join("")}
            ${items.length > 120 ? `<div class="text-[11px] text-center text-slate-400 font-bold">Mostrando 120 de ${items.length}. Usa el buscador para filtrar.</div>` : ""}
          </div>
        </details>
      `;
    }).join("");
  }

  async function ejecutarGuardadoExcel({
    file,
    provNombre,
    provId,
    itemsExcel,
    modoLista = "normal",
    noIncluyeStock = false,
    usaColores = false,
    coloresDisponiblesSet = null,
    coloresEtiquetasObj = null
  }) {
    const progWrap = root.querySelector("#progExcelWrap");
    const progBar = root.querySelector("#progExcelBar");
    const progPct = root.querySelector("#progExcelPct");
    const progTxt = root.querySelector("#progExcelTxt");
    progWrap.classList.remove("hidden");
    progBar.style.width = "0%";
    progPct.textContent = "0%";
    progTxt.textContent = `Preparando actualización de ${provNombre}...`;

    try {
      const productosDelProveedor = productos.filter(
        (p) => normalizarIdProveedor(p.proveedor || "") === provId || p.proveedorId === provId
      );
      const esCargaInicial = productosDelProveedor.length === 0;
      const fechaLocalHoy = obtenerFechaLocalIso();

      const provPayload = {
        id: provId,
        nombre: provNombre,
        modoLista,
        sinStock: Boolean(noIncluyeStock),
        usaColores: Boolean(usaColores),
        ultimaActualizacionIso: fechaLocalHoy,
        actualizadoEn: serverTimestamp()
      };
      if (usaColores && coloresDisponiblesSet) {
        provPayload.coloresDisponibles = Array.from(coloresDisponiblesSet);
      }
      if (usaColores && coloresEtiquetasObj) {
        provPayload.coloresEtiquetas = coloresEtiquetasObj;
      }

      await setDoc(doc(refs.proveedores(), provId), provPayload, { merge: true });

      const indice = crearIndiceExistentes(productosDelProveedor);
      const idsVistosEnExcel = new Set();
      const operaciones = [];

      const nuevos = [];
      const llegaron = [];
      const agotados = [];
      const subieronPrecio = [];
      let crucesInteligentes = 0;
      let totalDisponiblesColor = 0;
      let totalOcultosColor = 0;

      for (const it of itemsExcel) {
        const match = indice.buscarCoincidencia(it, idsVistosEnExcel);
        const prev = match ? match.prod : null;
        const targetId = prev ? prev.id : it.id;
        idsVistosEnExcel.add(targetId);

        if (match && (match.metodo === "medidas_nombre" || match.metodo === "parecido_extremo")) {
          crucesInteligentes++;
        }

        const prevCosto = Number(prev?.costoUsd || 0);
        const nuevoCosto = Number(it.costoUsd || 0);
        const prevDisponiblePlanta = Boolean(prev?.plantaSinStock) || Number(prev?.stockPlanta || 0) > 0;
        const etiqColor = usaColores
          ? (coloresEtiquetasObj?.[it.colorGrupo] || it.colorNombre || "")
          : "";

        let nuevoStockPlanta = 0;
        let nuevoPlantaSinStock = false;

        if (usaColores && coloresDisponiblesSet) {
          const dispPorColor = coloresDisponiblesSet.has(it.colorGrupo);
          nuevoStockPlanta = 0;
          nuevoPlantaSinStock = dispPorColor;
          if (dispPorColor) totalDisponiblesColor++;
          else totalOcultosColor++;
        } else if (noIncluyeStock) {
          nuevoStockPlanta = 0;
          nuevoPlantaSinStock = true;
        } else {
          nuevoStockPlanta = it.stockPlanta;
          nuevoPlantaSinStock = false;
        }

        const nuevoDisponiblePlanta = nuevoPlantaSinStock || nuevoStockPlanta > 0;

        if (!esCargaInicial) {
          if (!prev) {
            nuevos.push({
              codigo: it.codigo,
              descripcion: it.descripcion,
              costoUsd: nuevoCosto,
              colorNombre: etiqColor,
              colorHex: usaColores ? it.colorHex : ""
            });
          } else {
            if (prevCosto > 0 && nuevoCosto > prevCosto + 0.009) {
              const pctSubida = ((nuevoCosto - prevCosto) / prevCosto) * 100;
              subieronPrecio.push({
                codigo: prev.codigo || it.codigo,
                descripcion: it.descripcion || prev.descripcion,
                costoAnterior: prevCosto,
                costoNuevo: nuevoCosto,
                pctSubida: Number(pctSubida.toFixed(1))
              });
            }

            if (!prevDisponiblePlanta && nuevoDisponiblePlanta) {
              llegaron.push({
                codigo: prev.codigo || it.codigo,
                descripcion: it.descripcion || prev.descripcion,
                costoUsd: nuevoCosto,
                colorNombre: etiqColor,
                colorHex: usaColores ? it.colorHex : ""
              });
            } else if (prevDisponiblePlanta && !nuevoDisponiblePlanta) {
              agotados.push({
                codigo: prev.codigo || it.codigo,
                descripcion: it.descripcion || prev.descripcion
              });
            }
          }
        }

        operaciones.push({
          targetId,
          prev,
          it,
          nuevoStockPlanta,
          nuevoPlantaSinStock,
          etiqColor
        });
      }

      const faltantesEnExcel = [];
      if (!esCargaInicial) {
        for (const prev of productosDelProveedor) {
          const prevDisp = Boolean(prev.plantaSinStock) || Number(prev.stockPlanta || 0) > 0;
          if (!idsVistosEnExcel.has(prev.id) && prevDisp) {
            faltantesEnExcel.push(prev);
            agotados.push({
              codigo: prev.codigo || prev.id,
              descripcion: prev.descripcion || ""
            });
          }
        }
      }

      subieronPrecio.sort((a, b) => b.pctSubida - a.pctSubida);

      const colRef = refs.catalogo();
      const LOTE = 400;
      const totalOps = Math.max(1, operaciones.length + faltantesEnExcel.length);
      let hechas = 0;

      const actualizarProgreso = () => {
        const pct = Math.min(100, Math.round((hechas / totalOps) * 100));
        progBar.style.width = `${pct}%`;
        progPct.textContent = `${pct}%`;
        progTxt.textContent = `Guardando ${hechas} de ${totalOps}...`;
      };

      for (let i = 0; i < operaciones.length; i += LOTE) {
        const slice = operaciones.slice(i, i + LOTE);
        const batch = writeBatch(db);
        for (const { targetId, prev, it, nuevoStockPlanta, nuevoPlantaSinStock, etiqColor } of slice) {
          const payload = {
            codigo: it.sinCodigo && prev?.codigo ? prev.codigo : it.codigo,
            descripcion: it.descripcion,
            categoria: it.categoria,
            marca: it.marca,
            proveedor: provNombre,
            proveedorId: provId,
            costoUsd: it.costoUsd,
            stockPlanta: nuevoStockPlanta,
            plantaSinStock: nuevoPlantaSinStock,
            colorPlantaGrupo: usaColores ? it.colorGrupo : "",
            colorPlantaNombre: etiqColor,
            colorPlantaHex: usaColores ? it.colorHex : "",
            actualizadoEn: serverTimestamp()
          };

          if (!prev) {
            payload.stockAlmacen = 0;
            payload.contado = false;
            payload.ubicacion = "";
          }

          batch.set(doc(colRef, targetId), payload, { merge: true });
        }
        await batch.commit();
        hechas += slice.length;
        actualizarProgreso();
      }

      if (faltantesEnExcel.length) {
        for (let i = 0; i < faltantesEnExcel.length; i += LOTE) {
          const slice = faltantesEnExcel.slice(i, i + LOTE);
          const batch = writeBatch(db);
          for (const p of slice) {
            batch.set(doc(colRef, p.id), {
              stockPlanta: 0,
              plantaSinStock: false,
              colorPlantaGrupo: "",
              colorPlantaNombre: "",
              colorPlantaHex: "",
              actualizadoEn: serverTimestamp()
            }, { merge: true });
          }
          await batch.commit();
          hechas += slice.length;
          actualizarProgreso();
        }
      }

      const reportePayload = {
        archivo: file.name,
        proveedor: provNombre,
        proveedorId: provId,
        fechaIso: fechaLocalHoy,
        actualizadoTs: Date.now(),
        origenActualizado: "planta",
        modoLista,
        noIncluyeStock: Boolean(noIncluyeStock),
        usaColores: Boolean(usaColores),
        totalDisponiblesColor,
        totalOcultosColor,
        esCargaInicial,
        totalCargados: itemsExcel.length,
        crucesInteligentes,
        totalNuevos: nuevos.length,
        totalLlegaron: llegaron.length,
        totalAgotados: agotados.length,
        totalSubieronPrecio: subieronPrecio.length,
        nuevos: nuevos.slice(0, 250),
        llegaron: llegaron.slice(0, 250),
        agotados: agotados.slice(0, 250),
        subieronPrecio: subieronPrecio.slice(0, 250),
        actualizadoEn: serverTimestamp()
      };

      await setDoc(doc(refs.historialNovedades(), `prov_${provId}`), reportePayload);
      reportesPorProv.set(provId, reportePayload);
      provReporteActivo = provId;

      panelProv.classList.add("hidden");
      progWrap.classList.add("hidden");

      const detalleNuevosTxt = nuevos.length ? resumenItemsAlerta(nuevos, 5) : "";
      let msgFinal = "";

      if (esCargaInicial) {
        msgFinal = usaColores
          ? `¡Carga inicial por colores de ${provNombre} lista!\n• Disponibles en Caja/Cotizaciones: ${totalDisponiblesColor}\n• En 0 / Ocultos: ${totalOcultosColor}`
          : noIncluyeStock
            ? `¡Carga inicial SIN STOCK de ${provNombre} lista!\n• ${itemsExcel.length} productos cargados solo con costo y habilitados en Caja y Cotizaciones.`
            : `¡Carga inicial de ${provNombre} lista!\n• ${itemsExcel.length} productos registrados en Planta y creados en Almacén en 0 para contar.`;
      } else if (usaColores) {
        msgFinal =
          `¡Lista por colores actualizada para ${provNombre}!\n` +
          `• Disponibles en Caja: ${totalDisponiblesColor} | Ocultos (0): ${totalOcultosColor}\n` +
          `• Productos nuevos en lista: ${nuevos.length}${detalleNuevosTxt}\n` +
          `• Subieron de precio costo: ${subieronPrecio.length}\n` +
          `• Pasaron a disponibles: ${llegaron.length}\n` +
          `• Pasaron a no disponibles / salieron: ${agotados.length}`;
      } else if (noIncluyeStock) {
        msgFinal =
          `¡Lista SIN STOCK actualizada para ${provNombre}!\n` +
          `• Productos nuevos agregados a la lista: ${nuevos.length}${detalleNuevosTxt}\n` +
          `• Subieron de precio costo: ${subieronPrecio.length}\n` +
          `• Volvieron a aparecer en lista: ${llegaron.length}\n` +
          `• Salieron de la lista: ${agotados.length}`;
      } else {
        msgFinal =
          `¡Planta actualizada para ${provNombre}!\n` +
          `• Nuevos en Almacén (en 0): ${nuevos.length}${detalleNuevosTxt}\n` +
          `• Subieron de precio costo: ${subieronPrecio.length}\n` +
          `• No había y ahora sí en Planta: ${llegaron.length}\n` +
          `• Había y ya no hay en Planta: ${agotados.length}` +
          (crucesInteligentes > 0 ? `\n• Cruces inteligentes: ${crucesInteligentes}` : "");
      }

      alert(msgFinal);
      state.invalidarCacheCatalogo?.();
      await cargarCatalogo(true);
    } catch (err) {
      progWrap.classList.add("hidden");
      alert("Error actualizando Excel: " + err.message);
    }
  }

  fileInput.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    fileInput.value = "";

    const provNombre = (proveedorActivoSubida || inpProv.value.trim() || "GENERAL").toUpperCase();
    const provId = normalizarIdProveedor(provNombre) || "GENERAL";

    const progWrap = root.querySelector("#progExcelWrap");
    const progBar = root.querySelector("#progExcelBar");
    const progPct = root.querySelector("#progExcelPct");
    const progTxt = root.querySelector("#progExcelTxt");
    progWrap.classList.remove("hidden");
    progBar.style.width = "15%";
    progPct.textContent = "15%";
    progTxt.textContent = `Leyendo datos de ${file.name}...`;

    try {
      const XLSX = await cargarSheetJS();
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array", cellStyles: true });

      const mapaExcel = new Map();
      for (const nombreHoja of wb.SheetNames) {
        const extraidos = extraerFilasDesdeHoja(XLSX, wb.Sheets[nombreHoja], provNombre, wb);
        for (const it of extraidos) {
          if (it && it.id) mapaExcel.set(it.id, it);
        }
      }

      const itemsExcel = Array.from(mapaExcel.values());
      if (!itemsExcel.length) {
        progWrap.classList.add("hidden");
        return alert("No se encontraron productos válidos en el Excel.");
      }

      // Modo "Por colores" (Global): abrir confirmación de leyenda de colores
      if (modoCargaExcel === "colores") {
        const mapaColores = new Map();
        for (const it of itemsExcel) {
          const grp = it.colorGrupo || "SIN_COLOR";
          if (!mapaColores.has(grp)) {
            mapaColores.set(grp, {
              grupo: grp,
              nombre: it.colorNombre || "Sin color / Blanco",
              hex: it.colorHex || "#FFFFFF",
              cantidad: 0,
              ejemplo: `${it.codigo} - ${it.descripcion}`
            });
          }
          mapaColores.get(grp).cantidad += 1;
        }

        const resumenColores = Array.from(mapaColores.values()).sort((a, b) => {
          if (a.grupo === "SIN_COLOR") return 1;
          if (b.grupo === "SIN_COLOR") return -1;
          return b.cantidad - a.cantidad;
        });

        progWrap.classList.add("hidden");
        abrirModalColoresExcel({
          file,
          provNombre,
          provId,
          itemsExcel,
          resumenColores
        });
        return;
      }

      // Modo "No incluye stock" (ADG) o "Con stock (Normal)"
      const noIncluyeStock = modoCargaExcel === "sin_stock";
      const productosDelProveedor = productos.filter(
        (p) => normalizarIdProveedor(p.proveedor || "") === provId || p.proveedorId === provId
      );
      const esCargaInicial = productosDelProveedor.length === 0;

      const msg = noIncluyeStock
        ? (esCargaInicial
            ? `Carga Inicial SIN STOCK para ${provNombre}:\nSe registrarán ${itemsExcel.length} productos solo con su costo (habilitados en Caja y Cotizaciones como "Sin stock") y creados en Almacén en 0. ¿Continuar?`
            : `Actualizar Lista SIN STOCK para ${provNombre}:\nSe procesarán ${itemsExcel.length} productos solo con su costo. Se te notificará si hay productos nuevos agregados, cambios de precio o productos que salieron de la lista. Tu stock y ubicaciones de Almacén NO se modificarán. ¿Continuar?`)
        : (esCargaInicial
            ? `Carga Inicial de Planta para ${provNombre}:\nSe registrarán ${itemsExcel.length} productos con su stock de Planta y se crearán en Almacén en 0 para contarlos manualmente. ¿Continuar?`
            : `Actualizar Planta para ${provNombre}:\nSe procesarán ${itemsExcel.length} productos. Tu stock y ubicaciones de Almacén NO se modificarán; solo se crearán en 0 los productos nuevos que no existían. ¿Continuar?`);

      if (!confirm(msg)) {
        progWrap.classList.add("hidden");
        return;
      }

      await ejecutarGuardadoExcel({
        file,
        provNombre,
        provId,
        itemsExcel,
        modoLista: modoCargaExcel,
        noIncluyeStock,
        usaColores: false,
        coloresDisponiblesSet: null,
        coloresEtiquetasObj: null
      });
    } catch (err) {
      progWrap.classList.add("hidden");
      alert("Error leyendo Excel: " + err.message);
    }
  });

  async function cargarCatalogo(forzar = false) {
    if (cargando) return;
    cargando = true;
    btnRecargar.disabled = true;
    btnRecargar.textContent = "...";

    try {
      const [listaCat, snapNov, listaProv, snapEmp] = await Promise.all([
        typeof state.obtenerCatalogo === "function"
          ? state.obtenerCatalogo({ forzar })
          : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        getDocs(refs.historialNovedades()),
        typeof state.obtenerProveedores === "function"
          ? state.obtenerProveedores({ forzar })
          : getDocs(refs.proveedores()).then((s) =>
              s.docs.map((d) => ({ id: d.id, ...d.data() }))
                .sort((a, b) => (a.nombre || "").localeCompare(b.nombre || "", "es"))
            ),
        getDoc(refs.empresaRef).catch(() => null)
      ]);

      if (!root.isConnected) return;

      productos = listaCat;
      proveedores = listaProv;

      const empUbics = snapEmp?.data()?.ubicacionesAlmacen;
      if (Array.isArray(empUbics)) {
        ubicacionesGuardadas = empUbics.map(normalizarUbicacion).filter(Boolean);
        if (state.empresa) state.empresa.ubicacionesAlmacen = ubicacionesGuardadas;
      }

      reportesPorProv = new Map();
      snapNov.docs.forEach((d) => {
        if (d.id.startsWith("prov_")) {
          const data = d.data();
          const pid = data.proveedorId || d.id.replace(/^prov_/, "");
          reportesPorProv.set(pid, { ...data, proveedorId: pid });
        }
      });

      poblarFiltros();
      render();
    } catch (err) {
      if (!root.isConnected) return;
      root.querySelector("#subResumenCat").textContent = "Error al sincronizar inventario";
      contEl.innerHTML = `
        <div class="ve-card text-center py-10 space-y-3">
          <div class="text-xs font-extrabold text-rose-700">No se pudo cargar el inventario.</div>
          <div class="text-[11px] text-slate-500">${escaparHtml(err?.message || "Verifica tu conexión e intenta de nuevo.")}</div>
          <button type="button" id="btnReintentarCat" class="px-4 py-2 rounded-xl bg-slate-950 text-white text-xs font-extrabold cursor-pointer">
            ↻ Reintentar
          </button>
        </div>
      `;
      contEl.querySelector("#btnReintentarCat")?.addEventListener("click", () => cargarCatalogo(true));
    } finally {
      cargando = false;
      if (root.isConnected) {
        btnRecargar.disabled = false;
        btnRecargar.textContent = "↻";
      }
    }
  }

  tabAlm.addEventListener("click", () => { origen = "almacen"; render(); });
  tabPla.addEventListener("click", () => { origen = "planta"; render(); });
  busqEl.addEventListener("input", render);
  provFilterEl.addEventListener("change", () => {
    const provSel = provFilterEl.value;
    if (provSel) {
      const pid = normalizarIdProveedor(provSel);
      if (reportesPorProv.has(pid)) provReporteActivo = pid;
    }
    render();
  });
  ubicFilterEl.addEventListener("change", render);
  catEl.addEventListener("change", render);
  soloStockEl.addEventListener("change", render);
  btnRecargar.addEventListener("click", () => cargarCatalogo(true));

  renderSelectorModoExcel();
  await cargarCatalogo(false);
}
