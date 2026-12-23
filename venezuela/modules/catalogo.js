// venezuela/modules/catalogo.js
import {
  db,
  getTenantRefs,
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  writeBatch,
  serverTimestamp,
  obtenerFechaLocalIso
} from "../core/db.js";
import {
  solicitarAutorizacionPin,
  registrarEventoAuditoria
} from "../core/pin-audit.js";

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
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function textoSeguro(val) {
  if (val === undefined || val === null) return "";
  return String(val);
}

function normalizarTexto(txt) {
  return textoSeguro(txt)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizarUbicacion(raw) {
  return textoSeguro(raw)
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .slice(0, 60);
}

function ordenarNatural(a, b) {
  return textoSeguro(a).localeCompare(textoSeguro(b), "es", {
    numeric: true,
    sensitivity: "base"
  });
}

function normalizarCodigoClave(cod) {
  return textoSeguro(cod)
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z0-9]/g, "");
}

function normalizarIdProveedor(nombre) {
  return textoSeguro(nombre)
    .trim()
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

function limpiarDocId(codigo) {
  return textoSeguro(codigo)
    .trim()
    .toUpperCase()
    .replace(/[\/\\#?\[\]]/g, "_")
    .slice(0, 120);
}

function abreviarColorSku(colorRaw = "") {
  const limpio = textoSeguro(colorRaw)
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z0-9/]+/g, " ")
    .trim();
  if (!limpio) return "";
  if (limpio.includes("/")) {
    return limpio
      .split("/")
      .map((p) => p.trim().slice(0, 2))
      .filter(Boolean)
      .join("");
  }
  const partes = limpio.split(/\s+/).filter(Boolean);
  if (partes.length >= 2) {
    return partes.map((p) => p.slice(0, 2)).join("").slice(0, 6);
  }
  return limpio.slice(0, 3);
}

function parseNumero(val) {
  if (val === undefined || val === null) return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const limpia = String(val).replace(/[^0-9.,-]/g, "").trim();
  if (!limpia) return 0;

  if (limpia.includes(",") && limpia.includes(".")) {
    const ultComa = limpia.lastIndexOf(",");
    const ultPunto = limpia.lastIndexOf(".");
    if (ultComa > ultPunto) {
      const n = parseFloat(limpia.replace(/\./g, "").replace(",", "."));
      return Number.isFinite(n) ? n : 0;
    }
    const n = parseFloat(limpia.replace(/,/g, ""));
    return Number.isFinite(n) ? n : 0;
  }
  const n = parseFloat(limpia.replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}

async function comprimirFotoModelo(file) {
  if (!file || !file.type.startsWith("image/")) {
    throw new Error("Selecciona una imagen válida (JPG, PNG o WEBP).");
  }
  const dataUrlOrig = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("No se pudo leer la imagen."));
    reader.readAsDataURL(file);
  });

  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Formato de imagen no compatible."));
    el.src = dataUrlOrig;
  });

  const maxSide = 440;
  let w = img.width || maxSide;
  let h = img.height || maxSide;
  if (w > maxSide || h > maxSide) {
    if (w >= h) {
      h = Math.round((h * maxSide) / w);
      w = maxSide;
    } else {
      w = Math.round((w * maxSide) / h);
      h = maxSide;
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", 0.78);
}

function resumenItemsAlerta(lista = [], max = 5) {
  if (!Array.isArray(lista) || !lista.length) return "";
  const lineas = lista.slice(0, max).map((x) => {
    const desc = textoSeguro(x?.descripcion).slice(0, 42);
    const costo = x?.costoUsd !== undefined ? ` ($${Number(x.costoUsd || 0).toFixed(2)})` : "";
    return `   - ${textoSeguro(x?.codigo)}: ${desc}${costo}`;
  });
  if (lista.length > max) {
    lineas.push(`   ... y ${lista.length - max} más (ver panel de Reporte).`);
  }
  return "\n" + lineas.join("\n");
}

const TALLAS_CALZADO = ["35", "36", "37", "38", "39", "40", "41", "42", "43", "44", "45"];
const TALLAS_ROPA = ["XS", "S", "M", "L", "XL", "XXL"];

const COLORES_PREDEFINIDOS = [
  "NEGRO", "BLANCO", "ROJO", "AZUL", "VERDE", "MORADO",
  "GRIS", "BEIGE", "MARRÓN", "ROSADO", "DORADO", "PLATEADO",
  "AZUL MARINO", "VINOTINTO", "CAMEL", "NARANJA", "AMARILLO",
  "BLANCO/NEGRO", "NEGRO/BLANCO", "VERDE/BLANCO", "VERDE/NEGRO",
  "ROJO/AZUL", "ROJO/VERDE", "NEGRO/ROJO"
];

function inferirTipoTallaPorNombre(catRaw = "") {
  const norm = normalizarTexto(catRaw).toUpperCase();
  if (!norm) return "ninguna";
  if (
    norm.includes("ZAPATO") || norm.includes("CALZADO") || norm.includes("BOTA") ||
    norm.includes("BOTIN") || norm.includes("TENIS") || norm.includes("DEPORTIV") ||
    norm.includes("CASUAL") || norm.includes("RUNNING") || norm.includes("SANDALIA") ||
    norm.includes("MOCASIN") || norm.includes("TACON") || norm.includes("ESCOLAR")
  ) {
    return "calzado";
  }
  if (
    norm.includes("SUETER") || norm.includes("FRANELA") || norm.includes("CAMISA") ||
    norm.includes("CHAQUETA") || norm.includes("HOODIE") || norm.includes("POLO") ||
    norm.includes("ROPA") || norm.includes("BUZO") || norm.includes("CONJUNTO") ||
    norm.includes("PANTALON") || norm.includes("VESTIDO")
  ) {
    return "ropa";
  }
  return "ninguna";
}

function obtenerTallasPorTipo(tipoTalla = "ninguna") {
  if (tipoTalla === "calzado") return [...TALLAS_CALZADO];
  if (tipoTalla === "ropa") return [...TALLAS_ROPA];
  return [];
}

function construirNivelesDesdeCasillas(cat = {}) {
  const niveles = [];
  if (cat.usaTalla) niveles.push("talla");
  if (cat.usaColor) niveles.push("color");
  if (cat.usaMarca) niveles.push("marca");
  return niveles.length ? niveles : ["marca", "color"];
}

function normalizarNodoCategoria(c = {}) {
  const nombre = textoSeguro(c?.nombre || c?.id).trim() || "General";
  const id = textoSeguro(c?.id || nombre).trim().toUpperCase() || "GENERAL";
  const nivelesPrev = Array.isArray(c?.niveles) ? c.niveles : [];

  const usaTalla = c?.usaTalla !== undefined
    ? Boolean(c.usaTalla)
    : (nivelesPrev.includes("talla") || inferirTipoTallaPorNombre(id) !== "ninguna");
  const usaColor = c?.usaColor !== undefined ? Boolean(c.usaColor) : (nivelesPrev.length ? nivelesPrev.includes("color") : true);
  const usaMarca = c?.usaMarca !== undefined ? Boolean(c.usaMarca) : (nivelesPrev.length ? nivelesPrev.includes("marca") : true);
  const usaFoto = c?.usaFoto !== undefined ? Boolean(c.usaFoto) : true;

  let tipoTalla = c?.tipoTalla;
  if (!usaTalla) {
    tipoTalla = "ninguna";
  } else if (!["calzado", "ropa", "libre"].includes(tipoTalla)) {
    const inf = inferirTipoTallaPorNombre(id);
    tipoTalla = inf !== "ninguna" ? inf : "libre";
  }

  const niveles = nivelesPrev.length ? [...nivelesPrev] : construirNivelesDesdeCasillas({ usaTalla, usaColor, usaMarca });

  return {
    id,
    nombre,
    usaMarca,
    usaColor,
    usaTalla,
    tipoTalla,
    usaFoto,
    niveles,
    incluyeSubcategoriasZapato: Boolean(c?.incluyeSubcategoriasZapato || tipoTalla === "calzado")
  };
}

// Esqueleto 100% vacío para empresas nuevas (sin categorías quemadas)
const CONFIG_FILTROS_VACIO = {
  categorias: [],
  rangosTalla: [
    { id: "r_35_40", nombre: "35 – 40", min: 35, max: 40 },
    { id: "r_40_45", nombre: "40 – 45", min: 40, max: 45 }
  ]
};

function clonarConfigFiltros(cfg) {
  const base = cfg && Array.isArray(cfg.categorias) ? cfg : CONFIG_FILTROS_VACIO;
  return {
    categorias: base.categorias.map(normalizarNodoCategoria),
    rangosTalla: Array.isArray(base.rangosTalla)
      ? base.rangosTalla.map((r, idx) => ({
          id: textoSeguro(r?.id) || `r_${idx}_${Date.now()}`,
          nombre: textoSeguro(r?.nombre || `${r?.min ?? 35} – ${r?.max ?? 45}`).trim(),
          min: Number(r?.min ?? 35),
          max: Number(r?.max ?? 45)
        }))
      : CONFIG_FILTROS_VACIO.rangosTalla.map((r) => ({ ...r }))
  };
}

const MARCAS_CONOCIDAS = [
  "LOUIS VUITTON", "MICHAEL KORS", "NEW BALANCE", "UNDER ARMOUR", "RALPH LAUREN",
  "TOMMY HILFIGER", "CALVIN KLEIN", "DOLCE GABBANA", "CHRISTIAN DIOR",
  "VALENTINO", "BALENCIAGA", "VERSACE", "ARMANI", "JORDAN", "ADIDAS",
  "REEBOK", "CONVERSE", "LACOSTE", "SKECHERS", "ONCLOUD", "OUNCLOUD",
  "DIOR", "NIKE", "PUMA", "COACH", "AMIRI", "GUCCI", "PRADA", "FENDI",
  "VANS", "FILA", "ASICS", "CASIO", "ROLEX", "FOSSIL", "INVICTA", "TISSOT", "GUESS", "RAY BAN"
];

const COLORES_CONOCIDOS = [
  "GRIS CON NEGRO", "NEGRO CON BLANCO", "NEGROS CON BLANCO", "BLANCO CON NEGRO",
  "NEGRO/ROJO", "BLANCO/NEGRO", "NEGRO/BLANCO", "VERDE/BLANCO", "VERDE/NEGRO", "ROJO/AZUL", "ROJO/VERDE",
  "NEGROS COMPLETOS", "NEGRO COMPLETO", "BLANCO COMPLETO", "AZUL MARINO",
  "AZUL CLARO", "VERDE OLIVA", "PALO ROSA", "ORO ROSA",
  "BLANCO", "BLANCOS", "BLANCA", "NEGRO", "NEGROS", "NEGRA",
  "ROJO", "ROJOS", "ROJA", "ROSA", "ROSADO", "ROSADA",
  "NARANJA", "NARANJAS", "GRIS", "GRISES", "AZUL", "AZULES",
  "VERDE", "VERDES", "AMARILLO", "AMARILLA", "BEIGE", "CREMA",
  "MARRON", "MARRÓN", "CAFE", "DORADO", "DORADA", "PLATEADO", "PLATEADA",
  "MORADO", "LILA", "VINOTINTO", "TURQUESA", "FUCSIA", "CAMEL", "PLATA"
];

function normalizarNombreColor(raw = "") {
  const up = textoSeguro(raw).trim().toUpperCase();
  if (!up) return "";
  if (up === "BLANCOS" || up === "BLANCA") return "BLANCO";
  if (up === "NEGROS" || up === "NEGRA" || up === "NEGROS COMPLETOS" || up === "NEGRO COMPLETO") return "NEGRO";
  if (up === "NEGROS CON BLANCO") return "NEGRO CON BLANCO";
  if (up === "ROJOS" || up === "ROJA") return "ROJO";
  if (up === "ROSADA" || up === "ROSA") return "ROSADO";
  if (up === "NARANJAS") return "NARANJA";
  if (up === "GRISES") return "GRIS";
  if (up === "AZULES") return "AZUL";
  if (up === "VERDES") return "VERDE";
  if (up === "MARRON") return "MARRÓN";
  return up;
}

function inferirMarcaYColorDesdeNombre(nombreRaw = "") {
  const rawUp = textoSeguro(nombreRaw).toUpperCase();
  const norm = normalizarTexto(nombreRaw).toUpperCase();
  let marca = "GENÉRICO";
  for (const m of MARCAS_CONOCIDAS) {
    if (norm && norm.includes(m)) {
      marca = m === "OUNCLOUD" ? "ONCLOUD" : m;
      break;
    }
  }
  let color = "";
  for (const c of COLORES_CONOCIDOS) {
    if (c.includes("/") && rawUp.includes(c)) {
      color = c;
      break;
    }
    const regex = new RegExp(`(^|\\s)${normalizarTexto(c).toUpperCase()}(\\s|$)`);
    if (regex.test(norm)) {
      color = normalizarNombreColor(c);
      break;
    }
  }
  return { marca, color };
}

const SUBCATEGORIAS_ZAPATOS = new Set([
  "CASUAL", "DEPORTIVO", "DEPORTIVOS", "RUNNING", "BOTA", "BOTAS", "BOTIN", "BOTINES",
  "SANDALIA", "SANDALIAS", "TACON", "TACONES", "MOCASIN", "MOCASINES", "ESCOLAR"
]);

function esColumnaTallaMatricial(headerRaw) {
  const h = textoSeguro(headerRaw).trim().toUpperCase().replace(/^T(?=\d)/, "");
  if (!h) return false;
  if (/^(3[3-9]|4[0-7])(\.5)?$/.test(h)) return true;
  if (/^(XS|S|M|L|XL|XXL|UNICA|ÚNICA)$/.test(h)) return true;
  return false;
}

function detectarYExtraerOrdenFabrica(XLSX, wb) {
  const modelos = [];
  if (!wb || !Array.isArray(wb.SheetNames)) return modelos;

  for (const nombreHoja of wb.SheetNames) {
    if (/guia|instruccion|ayuda/i.test(textoSeguro(nombreHoja))) continue;
    const sheet = wb.Sheets?.[nombreHoja];
    if (!sheet || !sheet["!ref"]) continue;
    const matriz = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" });
    if (!Array.isArray(matriz) || matriz.length < 3) continue;

    let headerIdx = -1;
    let colShipping = -1;
    let colSizeStart = -1;
    let colCtm = -1;
    let colQty = -1;

    for (let r = 0; r < Math.min(10, matriz.length); r++) {
      const filaActual = Array.isArray(matriz[r]) ? matriz[r] : [];
      const filaNorm = filaActual.map((c) => normalizarTexto(c));
      const idxShip = filaNorm.findIndex((x) => x && (x.includes("shipping") || x.includes("style") || x.includes("modelo")));
      const idxSize = filaNorm.findIndex((x) => x === "size" || x === "talla" || x === "tallas");
      const idxCtm = filaNorm.findIndex((x) => x === "ctm" || x === "ctn" || x === "cajas");
      const idxQty = filaNorm.findIndex((x) => x === "qty" || x === "total");

      if (idxSize >= 0 && (idxShip >= 0 || idxCtm >= 0 || idxQty >= 0)) {
        headerIdx = r;
        colShipping = idxShip >= 0 ? idxShip : 3;
        colSizeStart = idxSize;
        colCtm = idxCtm;
        colQty = idxQty;
        break;
      }
    }

    if (headerIdx < 0) continue;
    const colSizeEnd = colCtm > colSizeStart ? colCtm : (colQty > colSizeStart ? colQty : colSizeStart + 10);

    for (let r = headerIdx + 1; r < matriz.length; r++) {
      const fila = Array.isArray(matriz[r]) ? matriz[r] : [];
      const txtShip = textoSeguro(fila[colShipping]).trim();
      if (!txtShip) continue;

      let codigoModelo = "";
      const matchChino = txtShip.match(/款号[:：\s]*([A-Za-z0-9._-]+)/i);
      if (matchChino) {
        codigoModelo = matchChino[1].trim().toUpperCase();
      } else if (/^[A-Za-z0-9._-]{1,20}$/.test(txtShip)) {
        codigoModelo = txtShip.toUpperCase();
      } else {
        continue;
      }

      const filaCants = Array.isArray(matriz[r + 1]) ? matriz[r + 1] : [];
      const ctm = colCtm >= 0 ? Math.max(1, Math.round(parseNumero(fila[colCtm])) || 1) : 1;
      const qtyReportado = colQty >= 0 ? Math.max(0, Math.round(parseNumero(fila[colQty]))) : 0;

      const tallasArr = [];
      for (let c = colSizeStart; c < colSizeEnd; c++) {
        const tRaw = textoSeguro(fila[c]).trim();
        if (!tRaw || !esColumnaTallaMatricial(tRaw)) continue;
        const paresCaja = Math.max(0, Math.round(parseNumero(filaCants[c])));
        const paresTotales = paresCaja * ctm;
        if (paresTotales > 0) {
          tallasArr.push({ talla: tRaw.toUpperCase().replace(/^T(?=\d)/, ""), pares: paresTotales });
        }
      }

      if (!tallasArr.length) continue;

      const sumaPares = tallasArr.reduce((acc, x) => acc + x.pares, 0);
      const descuadre = qtyReportado > 0 && sumaPares !== qtyReportado;

      modelos.push({
        codigoModelo,
        marca: "",
        descripcion: "",
        colorProducto: "",
        categoria: "ZAPATOS",
        ctm,
        qtyReportado,
        sumaPares,
        descuadre,
        tallas: tallasArr
      });
    }
  }

  return modelos;
}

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
  "000000", "FFFFFF", "0E2841", "E8E8E8", "156082", "E97132",
  "196B24", "0F9ED5", "A02B93", "4EA72E", "467886", "96607D"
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
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0, s = 0;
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
  return [parseInt(hex6.slice(0, 2), 16), parseInt(hex6.slice(2, 4), 16), parseInt(hex6.slice(4, 6), 16)]
    .map((c) => {
      const adj = t < 0 ? c * (1 + t) : c + (255 - c) * t;
      return Math.max(0, Math.min(255, Math.round(adj))).toString(16).padStart(2, "0").toUpperCase();
    })
    .join("");
}

function resolverColorHexDesdeObj(colorObj, wb) {
  if (!colorObj || typeof colorObj !== "object") return "";
  if (colorObj.rgb) {
    const raw = textoSeguro(colorObj.rgb).replace(/^#/, "").trim().toUpperCase();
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
      base = textoSeguro(scheme[si].rgb).replace(/^#/, "").toUpperCase().slice(-6);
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
  if (!hex6 || hex6.length !== 6) return { grupo: "SIN_COLOR", nombre: "Sin color / Blanco", hex: "#FFFFFF" };
  const up = hex6.toUpperCase();
  if (up === "FFFFFF") return { grupo: "SIN_COLOR", nombre: "Sin color / Blanco", hex: "#FFFFFF" };
  if (up === "000000") return { grupo: "OSCURO", nombre: "Negro / Oscuro", hex: "#1E293B" };
  const { h, s, l } = rgbAHsl(parseInt(up.slice(0, 2), 16), parseInt(up.slice(2, 4), 16), parseInt(up.slice(4, 6), 16));
  if (l >= 95 || (s < 12 && l >= 90)) return { grupo: "SIN_COLOR", nombre: "Sin color / Blanco", hex: "#FFFFFF" };
  if (s < 14) return { grupo: "GRIS", nombre: "Gris", hex: `#${up}` };
  if (h < 18 || h >= 330) return { grupo: "ROJO", nombre: "Rojo / Rosado", hex: `#${up}` };
  if (h < 45) return { grupo: "NARANJA", nombre: "Naranja", hex: `#${up}` };
  if (h < 72) return { grupo: "AMARILLO", nombre: "Amarillo", hex: `#${up}` };
  if (h < 165) return { grupo: "VERDE", nombre: "Verde", hex: `#${up}` };
  if (h < 255) return { grupo: "AZUL", nombre: "Celeste / Azul", hex: `#${up}` };
  return { grupo: "MORADO", nombre: "Morado / Lila", hex: `#${up}` };
}

function extraerColorCelda(cell, wb) {
  if (!cell || typeof cell !== "object" || !cell.s) return null;
  const fill = cell.s.fill || cell.s;
  if (!fill || typeof fill !== "object") return null;
  const pt = textoSeguro(fill.patternType).toLowerCase();
  if (pt === "none" || pt === "gray125") return null;
  if (!pt && !fill.fgColor && !fill.bgColor) return null;
  const hex = resolverColorHexDesdeObj(fill.fgColor, wb) ||
    (pt === "solid" ? resolverColorHexDesdeObj(fill.bgColor, wb) : "");
  return hex ? clasificarColorHex(hex) : null;
}

function extraerColorFila(XLSX, sheet, rReal, cInicio, totalCols, wb) {
  const maxCols = Math.min(totalCols, 10);
  let colorRespaldo = { grupo: "SIN_COLOR", nombre: "Sin color / Blanco", hex: "#FFFFFF" };
  for (let c = 0; c < maxCols; c++) {
    const addr = XLSX.utils.encode_cell({ r: rReal, c: cInicio + c });
    const cell = sheet[addr];
    if (!cell) continue;
    const info = extraerColorCelda(cell, wb);
    if (info && info.grupo !== "SIN_COLOR") return info;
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
  if (n && n.includes("global")) return "colores";
  if (n === "adg" || n.startsWith("adg ") || n.endsWith(" adg")) return "sin_stock";
  return "normal";
}

const STOPWORDS = new Set([
  "de", "del", "la", "el", "los", "las", "para", "con", "sin", "en", "por", "tipo", "und", "pza", "unidad"
]);

function extraerFirmaTecnica(descripcion = "", marca = "", talla = "") {
  const raw = `${textoSeguro(descripcion)} ${marca && marca !== "GENÉRICO" ? textoSeguro(marca) : ""} ${talla ? `talla_${textoSeguro(talla)}` : ""}`
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/(\d+)[.\s-]+(\d+\/\d+)/g, "$1_$2")
    .replace(/[*×]/g, " ")
    .replace(/(\d)x(\d)/g, "$1 $2");

  const medidasMatch = raw.match(/talla_[a-z0-9]+|\d+_\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?/g) || [];
  const medidas = Array.from(new Set(medidasMatch)).sort();
  const palabras = raw.replace(/[^a-z0-9/_]+/g, " ").split(/\s+/).filter((w) => w.length >= 2 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
  const palabrasSet = new Set(palabras);
  const textoLimpio = palabras.join(" ");
  const bigramas = new Set();
  const plano = textoLimpio.replace(/\s+/g, "");
  for (let i = 0; i < plano.length - 1; i++) bigramas.add(plano.slice(i, i + 2));
  return { medidas, palabrasSet, bigramas, textoLimpio };
}

function similitudConjuntos(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter++;
  return (2 * inter) / (setA.size + setB.size);
}

function medidasCompatibles(medA, medB) {
  if (!medA.length && !medB.length) return true;
  if (medA.length !== medB.length) return false;
  for (let i = 0; i < medA.length; i++) if (medA[i] !== medB[i]) return false;
  return true;
}

function crearIndiceExistentes(productosExistentes) {
  const porId = new Map();
  const porCodigoClave = new Map();
  const indiceTokens = new Map();
  const firmas = new Map();

  for (const p of productosExistentes) {
    if (!p || !p.id) continue;
    porId.set(p.id, p);
    const ck = normalizarCodigoClave(p.codigo || p.id);
    if (ck && ck.length >= 3) porCodigoClave.set(ck, p);

    const firma = extraerFirmaTecnica(p.descripcion || "", p.marca || "", p.talla || "");
    firmas.set(p.id, firma);

    for (const cl of [...firma.medidas, ...firma.palabrasSet]) {
      if (!indiceTokens.has(cl)) indiceTokens.set(cl, []);
      indiceTokens.get(cl).push(p);
    }
  }

  function buscarCoincidencia(itemExcel, idsYaEmparejados) {
    if (!itemExcel) return null;
    if (porId.has(itemExcel.id) && !idsYaEmparejados.has(itemExcel.id)) {
      return { prod: porId.get(itemExcel.id), metodo: "codigo" };
    }

    const ck = normalizarCodigoClave(itemExcel.codigo);
    if (ck && ck.length >= 3 && porCodigoClave.has(ck)) {
      const cand = porCodigoClave.get(ck);
      if (!idsYaEmparejados.has(cand.id) && textoSeguro(cand.talla) === textoSeguro(itemExcel.talla)) {
        return { prod: cand, metodo: "codigo_norm" };
      }
    }

    const firmaNuevo = extraerFirmaTecnica(itemExcel.descripcion, itemExcel.marca, itemExcel.talla);
    if (!firmaNuevo.palabrasSet.size) return null;

    const candidatos = new Set();
    const clavesBusqueda = firmaNuevo.medidas.length
      ? firmaNuevo.medidas
      : Array.from(firmaNuevo.palabrasSet).slice(0, 4);

    for (const cl of clavesBusqueda) {
      const lista = indiceTokens.get(cl);
      if (lista) {
        for (const c of lista) if (!idsYaEmparejados.has(c.id)) candidatos.add(c);
      }
    }

    let mejorProd = null, mejorScore = 0, metodoGanador = "";
    for (const cand of candidatos) {
      if (textoSeguro(cand.talla) !== textoSeguro(itemExcel.talla)) continue;
      const ckCand = normalizarCodigoClave(cand.codigo || "");
      if (!itemExcel.sinCodigo && ck && ckCand && ck !== ckCand) continue;
      const firmaCand = firmas.get(cand.id);
      if (!firmaCand || !medidasCompatibles(firmaNuevo.medidas, firmaCand.medidas)) continue;

      const score = similitudConjuntos(firmaNuevo.palabrasSet, firmaCand.palabrasSet) * 0.65 +
        similitudConjuntos(firmaNuevo.bigramas, firmaCand.bigramas) * 0.35;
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

function extraerFilasDesdeHoja(XLSX, sheet, proveedorForzado = "", wb = null, permitirTallasCero = false, recargoBcv = 10, recargoEur = 5) {
  if (!sheet || !sheet["!ref"]) return [];
  const range = XLSX.utils.decode_range(sheet["!ref"]);
  const matriz = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", range });
  if (!Array.isArray(matriz) || !matriz.length) return [];

  const patronesEncabezado = [
    "codigo", "cod", "sku", "ref", "parte", "item", "id",
    "descripcion", "nombre", "nombre del zapato", "zapato", "producto", "detalle", "articulo", "repuesto", "modelo",
    "categoria", "stock", "stock total", "cant", "cantidad", "existencia", "disponible", "planta", "pares",
    "costo", "precio", "venta", "usdt", "bcv", "eur", "euro", "valor", "usd", "pvp", "neto"
  ];

  let filaHeaderIdx = -1;
  let mejorPuntaje = 0;
  for (let i = 0; i < Math.min(matriz.length, 30); i++) {
    const filaActual = Array.isArray(matriz[i]) ? matriz[i] : [];
    const celdas = filaActual.map((c) => normalizarTexto(c)).filter(Boolean);
    const colsTallaEnFila = filaActual.filter(esColumnaTallaMatricial).length;
    const puntaje = celdas.reduce((acc, c) => acc + (patronesEncabezado.some((p) => c && c.includes(p)) ? 1 : 0), 0) +
      (colsTallaEnFila >= 2 ? 4 : 0);
    if (puntaje > mejorPuntaje) {
      mejorPuntaje = puntaje;
      filaHeaderIdx = i;
    }
  }

  if (filaHeaderIdx < 0 || mejorPuntaje < 1) return [];

  const rawHeaders = Array.isArray(matriz[filaHeaderIdx]) ? matriz[filaHeaderIdx] : [];
  const headersNorm = rawHeaders.map((h, idx) => normalizarTexto(h) || `col_${idx}`);

  const indicesTallas = [];
  rawHeaders.forEach((h, cIdx) => {
    if (esColumnaTallaMatricial(h)) {
      indicesTallas.push({ cIdx, talla: textoSeguro(h).trim().toUpperCase().replace(/^T(?=\d)/, "") });
    }
  });

  const encontrarColIdx = (patrones, excluir = []) =>
    headersNorm.findIndex((nk) => nk && !excluir.some((ex) => nk.includes(ex)) && patrones.some((p) => nk === p || nk.includes(p)));

  const idxCodigo = encontrarColIdx(["codigo", "cod", "sku", "ref", "parte", "item"]);
  const idxDesc = encontrarColIdx(["nombre del zapato", "zapato", "descripcion", "nombre", "producto", "detalle", "articulo", "repuesto", "modelo"]);
  const idxCat = encontrarColIdx(["categoria", "grupo", "linea", "familia", "rubro", "tipo"]);
  const idxMarca = encontrarColIdx(["marca", "fabricante", "brand"]);
  const idxColor = encontrarColIdx(["color", "tono", "acabado"]);
  const idxTallaCol = encontrarColIdx(["talla", "medida", "numero", "size"]);
  const idxProv = encontrarColIdx(["proveedor", "planta", "suplidor", "origen"]);
  const idxCosto = encontrarColIdx(["costo", "neto", "unitario"]);
  const idxVentaUsdt = encontrarColIdx(["venta usdt", "usdt", "venta", "pvp", "precio", "valor", "usd", "monto"], ["venta en stock", "bcv", "eur", "euro", "ganancia"]);
  const idxVentaBcv = encontrarColIdx(["venta bcv", "bcv usd", "bcv dolar", "precio bcv"], ["eur", "euro", "ganancia"]);
  const idxVentaEur = encontrarColIdx(["venta eur", "eur bcv", "euro bcv", "precio eur", "precio euro"], ["ganancia"]);
  const idxStock = encontrarColIdx(["stock", "cant", "cantidad", "existencia", "disponible", "planta", "inv", "und", "pares"], ["stock total"]);

  if (idxCodigo < 0 && idxDesc < 0 && indicesTallas.length === 0) return [];

  const items = [];
  let categoriaActual = "";
  const totalCols = Math.max(headersNorm.length, range.e.c - range.s.c + 1);
  const provFinal = textoSeguro(proveedorForzado || "GENERAL").trim().toUpperCase();
  const provId = normalizarIdProveedor(provFinal) || "GENERAL";

  for (let r = filaHeaderIdx + 1; r < matriz.length; r++) {
    const fila = Array.isArray(matriz[r]) ? matriz[r] : [];
    if (!fila.some((c) => textoSeguro(c).trim() !== "")) continue;

    const textosFila = fila.map((c) => textoSeguro(c).trim()).filter(Boolean);
    const primerTexto = textosFila[0] || "";
    if (
      /^(total general|total promedio|inversion total|inversión total|registro de ventas|registro de gastos)/i.test(primerTexto) ||
      textosFila.some((t) => /^(total general|total promedio|registro de ventas|registro de gastos)/i.test(t))
    ) {
      break;
    }

    const rReal = range.s.r + r;
    const colorInfo = extraerColorFila(XLSX, sheet, rReal, range.s.c, totalCols, wb);
    const codigoBaseRaw = idxCodigo >= 0 ? textoSeguro(fila[idxCodigo]).trim().toUpperCase() : "";
    const descRaw = idxDesc >= 0 ? textoSeguro(fila[idxDesc]).trim() : "";

    if (!codigoBaseRaw && !descRaw) {
      if (textosFila.length === 1 && textosFila[0].length >= 2 && textosFila[0].length <= 60 &&
          !/^(total|subtotal|pagina|página|nota|observaci|imagen|guia|instruccion)/i.test(textosFila[0])) {
        categoriaActual = textosFila[0].toUpperCase();
      }
      continue;
    }
    if (/^(total|subtotal|imagen)$/i.test(descRaw)) continue;

    const catRaw = idxCat >= 0 ? textoSeguro(fila[idxCat]).trim() : "";
    const categoriaFinal = (catRaw || categoriaActual || (indicesTallas.length >= 2 ? "ZAPATOS" : "SIN CATEGORÍA")).toUpperCase();
    const inferido = inferirMarcaYColorDesdeNombre(descRaw);
    const marcaFinal = (idxMarca >= 0 ? textoSeguro(fila[idxMarca]).trim().toUpperCase() : "") || inferido.marca || "GENÉRICO";
    const colorProdFinal = (idxColor >= 0 ? normalizarNombreColor(fila[idxColor]) : "") || inferido.color || "";
    const provFila = idxProv >= 0 ? textoSeguro(fila[idxProv]).trim().toUpperCase() : "";
    const provUsar = proveedorForzado ? provFinal : (provFila || provFinal);
    const provIdUsar = normalizarIdProveedor(provUsar) || provId;

    let costoUsd = idxCosto >= 0 ? Number(parseNumero(fila[idxCosto]).toFixed(2)) : 0;
    const rawUsdt = idxVentaUsdt >= 0 ? Number(parseNumero(fila[idxVentaUsdt]).toFixed(2)) : 0;
    const rawBcv = idxVentaBcv >= 0 ? Number(parseNumero(fila[idxVentaBcv]).toFixed(2)) : 0;
    const rawEur = idxVentaEur >= 0 ? Number(parseNumero(fila[idxVentaEur]).toFixed(2)) : 0;

    if (costoUsd <= 0 && rawUsdt > 0) costoUsd = rawUsdt;
    const ventaUsdtFinal = rawUsdt > 0 ? rawUsdt : costoUsd;
    const ventaBcvFinal = rawBcv > 0 ? rawBcv : (ventaUsdtFinal > 0 ? Number((ventaUsdtFinal + recargoBcv).toFixed(2)) : 0);
    const ventaEurFinal = rawEur > 0 ? rawEur : (ventaUsdtFinal > 0 ? Number((ventaUsdtFinal + recargoEur).toFixed(2)) : 0);
    const tieneCostoYVenta = idxCosto >= 0 && idxVentaUsdt >= 0 && idxCosto !== idxVentaUsdt;
    const precioFijoFinal = tieneCostoYVenta && ventaUsdtFinal > 0 ? ventaUsdtFinal : 0;

    if (indicesTallas.length >= 2) {
      const baseNombre = descRaw || codigoBaseRaw;
      const baseCode = codigoBaseRaw || limpiarDocId(baseNombre).slice(0, 18);
      for (const { cIdx, talla } of indicesTallas) {
        const cantTalla = Math.max(0, Math.round(parseNumero(fila[cIdx])));
        if (!permitirTallasCero && cantTalla <= 0) continue;
        items.push({
          id: limpiarDocId(`${provIdUsar}__${limpiarDocId(baseNombre)}__T_${talla}`),
          codigo: `${baseCode}-T${talla}`,
          sinCodigo: !codigoBaseRaw,
          descripcion: baseNombre,
          categoria: categoriaFinal,
          marca: marcaFinal,
          talla,
          colorProducto: colorProdFinal,
          proveedor: provUsar,
          proveedorId: provIdUsar,
          costoUsd,
          precioVentaFijoUsd: precioFijoFinal,
          precioVentaUsdt: ventaUsdtFinal,
          precioVentaBcvUsd: ventaBcvFinal,
          precioVentaEurBcv: ventaEurFinal,
          stockPlanta: cantTalla,
          colorGrupo: colorInfo?.grupo || "SIN_COLOR",
          colorNombre: colorInfo?.nombre || "Sin color / Blanco",
          colorHex: colorInfo?.hex || "#FFFFFF"
        });
      }
      continue;
    }

    const tallaSingle = idxTallaCol >= 0 ? textoSeguro(fila[idxTallaCol]).trim().toUpperCase() : "";
    const stockSingle = idxStock >= 0 ? Math.max(0, Math.round(parseNumero(fila[idxStock]))) : 0;
    if (costoUsd <= 0 && stockSingle <= 0 && (!codigoBaseRaw || codigoBaseRaw.endsWith(":") || codigoBaseRaw.length > 28)) {
      continue;
    }

    const codigo = codigoBaseRaw
      ? (tallaSingle && !codigoBaseRaw.includes(`T${tallaSingle}`) ? `${codigoBaseRaw}-T${tallaSingle}` : codigoBaseRaw)
      : limpiarDocId(`${descRaw}${tallaSingle ? `_T${tallaSingle}` : ""}`);

    items.push({
      id: limpiarDocId(`${provIdUsar}__${limpiarDocId(codigoBaseRaw || descRaw)}${tallaSingle ? `__T_${tallaSingle}` : ""}`),
      codigo,
      sinCodigo: !codigoBaseRaw,
      descripcion: descRaw || codigo,
      categoria: categoriaFinal,
      marca: marcaFinal,
      talla: tallaSingle,
      colorProducto: colorProdFinal,
      proveedor: provUsar,
      proveedorId: provIdUsar,
      costoUsd,
      precioVentaFijoUsd: precioFijoFinal,
      precioVentaUsdt: ventaUsdtFinal,
      precioVentaBcvUsd: ventaBcvFinal,
      precioVentaEurBcv: ventaEurFinal,
      stockPlanta: stockSingle,
      colorGrupo: colorInfo?.grupo || "SIN_COLOR",
      colorNombre: colorInfo?.nombre || "Sin color / Blanco",
      colorHex: colorInfo?.hex || "#FFFFFF"
    });
  }

  return items;
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const fMayor = Number(state.empresa?.precios?.factorMayor) || 2.0;
  const fDetal = Number(state.empresa?.precios?.factorDetal) || 2.5;
  const recargoBcv = Number(state.empresa?.precios?.recargoBcv ?? 10);
  const recargoEur = Number(state.empresa?.precios?.recargoEur ?? 5);

  // Interruptores independientes (retrocompatibles con empresas ya existentes)
  const usaDobleInventario = state.empresa?.modulos?.dobleInventario !== false;
  const esLegacyModa = Boolean(
    state.empresa?.modoCalzadoAccesorios || state.empresa?.modulos?.modoCalzadoAccesorios
  );
  const usaCategoriasDinamicas = state.empresa?.modulos?.categoriasDinamicas !== undefined
    ? Boolean(state.empresa.modulos.categoriasDinamicas)
    : esLegacyModa;
  const usaPrecioDirecto = state.empresa?.precios?.modo
    ? state.empresa.precios.modo === "precio_directo"
    : esLegacyModa;
  const usaCargarFactura = state.empresa?.modulos?.cargarFactura !== undefined
    ? Boolean(state.empresa.modulos.cargarFactura)
    : esLegacyModa;

  const lblAlmTitulo = usaDobleInventario
    ? (usaCategoriasDinamicas ? "Tienda / Vitrina" : "Almacén Físico")
    : "Inventario";
  const lblAlmSub = usaCategoriasDinamicas ? "Existencias y Exhibidores" : "Control Manual y Ubicaciones";
  const lblPlaTitulo = usaCategoriasDinamicas ? "Depósito / Suplidor" : "Planta";
  const lblPlaSub = usaCategoriasDinamicas ? "Bodega Extra o Listas" : "Listas por Proveedor";
  const lblUbicGrupo = "Ubicaciones de Almacén (Estantes / Filas)";

  root.innerHTML = `
    <div class="space-y-3 w-full pb-8">
      <div class="${usaDobleInventario ? "grid grid-cols-2 gap-2" : "hidden"}">
        <button id="tabAlmacen" type="button" class="p-3 rounded-2xl border-2 text-left transition cursor-pointer bg-slate-950 text-white border-slate-950">
          <div class="text-[10px] font-extrabold uppercase tracking-wider opacity-75">${lblAlmSub}</div>
          <div class="text-sm font-extrabold">${lblAlmTitulo}</div>
        </button>
        <button id="tabPlanta" type="button" class="p-3 rounded-2xl border-2 text-left transition cursor-pointer bg-white text-slate-800 border-slate-200 hover:border-slate-400">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">${lblPlaSub}</div>
          <div class="text-sm font-extrabold">${lblPlaTitulo}</div>
        </button>
      </div>

      <div class="ve-card p-3 bg-white space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <h1 id="tituloInv" class="text-base font-extrabold text-slate-900">${usaDobleInventario ? `Inventario ${lblAlmTitulo}` : "Inventario General"}</h1>
            <p id="subResumenCat" class="text-xs font-semibold text-slate-500">Cargando...</p>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            ${usaCategoriasDinamicas ? `<button id="btnEditarFiltros" type="button" class="px-3 py-1.5 rounded-xl bg-violet-700 hover:bg-violet-800 text-white text-xs font-extrabold cursor-pointer">⚙ Categorías</button>` : ""}
            <button id="btnNuevoProductoManual" type="button" class="px-3 py-1.5 rounded-xl ${usaCategoriasDinamicas ? "bg-emerald-600 hover:bg-emerald-700 text-white" : "bg-slate-100 hover:bg-slate-200 text-slate-900"} text-xs font-extrabold cursor-pointer">+ Nuevo</button>
            <button id="btnNuevaUbicacion" type="button" class="${usaDobleInventario ? "" : "hidden "}px-3 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">+ Ubicación</button>
            <button id="btnModoSeleccion" type="button" class="${usaDobleInventario ? "" : "hidden "}px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer">☑ Seleccionar</button>
            <input id="fileExcelCat" type="file" accept=".xlsx,.xls,.csv" class="hidden" />
            <input id="fileFotoModelo" type="file" accept="image/jpeg,image/png,image/webp" class="hidden" />
            <button id="btnAbrirPanelExcel" type="button" class="${(!usaDobleInventario || usaCategoriasDinamicas) ? "" : "hidden "}px-3.5 py-1.5 rounded-xl bg-sky-900 hover:bg-sky-800 text-white text-xs font-extrabold cursor-pointer">↑ Excel</button>
            <button id="btnRecargarCat" type="button" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-200 text-xs font-bold cursor-pointer" title="Sincronizar con servidor">↻</button>
          </div>
        </div>

        <div class="flex flex-col lg:flex-row lg:items-center gap-2">
          <div id="bloqueArbolFiltros" class="${usaCategoriasDinamicas ? "flex flex-wrap items-center gap-1.5 flex-1 min-w-0" : "hidden"}">
            <div id="nivelCategoriasTree" class="flex flex-wrap gap-1.5"></div>
            <button id="btnLimpiarArbolFiltros" type="button" class="hidden text-[11px] font-extrabold text-rose-600 hover:underline cursor-pointer px-1.5">✕ Limpiar</button>
          </div>
          <div class="flex items-center gap-2 ${usaCategoriasDinamicas ? "lg:w-96 shrink-0" : "w-full"}">
            <input id="busqCat" type="text" placeholder="${usaCategoriasDinamicas ? "Buscar modelo, talla, color, marca..." : "Buscar código, medida, descripción o ubicación..."}" class="flex-1 min-w-0 bg-slate-50 border border-slate-300 rounded-xl px-3 py-1.5 text-xs font-bold outline-none focus:border-slate-900" />
            <select id="filtroProv" class="${usaDobleInventario ? "" : "hidden "}bg-slate-50 border border-slate-300 rounded-xl px-2 py-1.5 text-xs font-bold max-w-[140px]"><option value="">Proveedores</option></select>
            <select id="filtroUbic" class="${usaDobleInventario ? "" : "hidden "}bg-slate-50 border border-slate-300 rounded-xl px-2 py-1.5 text-xs font-bold max-w-[140px]"><option value="">Ubicaciones</option></select>
            <label class="flex items-center gap-1.5 text-xs font-bold text-slate-700 cursor-pointer shrink-0 whitespace-nowrap"><input id="chkSoloStock" type="checkbox" /> Ocultar 0</label>
          </div>
        </div>

        <div id="subnivelesArbolTree" class="space-y-2 empty:hidden"></div>

        <div id="panelSelectorProveedor" class="hidden p-3 rounded-xl bg-slate-50 border border-slate-300 space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <div id="titPanelExcelProv" class="text-xs font-extrabold text-slate-900">1. Selecciona o crea el Proveedor de la lista Excel</div>
            <button id="btnCerrarPanelExcel" type="button" class="text-xs font-bold text-slate-500 cursor-pointer">✕</button>
          </div>
          <div class="flex flex-col sm:flex-row gap-2">
            <div class="relative flex-1 min-w-0">
              <input id="inpProveedorExcel" type="text" autocomplete="off" placeholder="Escribe el nombre del proveedor o catálogo..." class="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs font-extrabold uppercase outline-none focus:border-slate-950" />
              <div id="sugerenciasProv" class="hidden mt-1 bg-white border border-slate-300 rounded-xl shadow-lg max-h-40 overflow-y-auto divide-y divide-slate-100"></div>
            </div>
            <button id="btnConfirmarSubirExcel" type="button" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer shrink-0">Elegir archivo Excel →</button>
          </div>
          <div class="${usaDobleInventario ? "space-y-1.5" : "hidden"}">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Tipo de lista de este proveedor (se guarda como predeterminado)</div>
            <div id="selectorModoExcel" class="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
              <button type="button" data-modo="normal" class="btn-modo-excel p-2 rounded-xl border text-left cursor-pointer transition">
                <div class="text-xs font-extrabold">Con stock (Normal / Tallas)</div>
                <div class="text-[10px] opacity-80">Lee cantidades o matriz de tallas</div>
              </button>
              <button type="button" data-modo="sin_stock" class="btn-modo-excel p-2 rounded-xl border text-left cursor-pointer transition">
                <div class="text-xs font-extrabold">No incluye stock</div>
                <div class="text-[10px] opacity-80">Solo costos • Visible en Caja</div>
              </button>
              <button type="button" data-modo="colores" class="btn-modo-excel p-2 rounded-xl border text-left cursor-pointer transition">
                <div class="text-xs font-extrabold">Por colores</div>
                <div class="text-[10px] opacity-80">Confirma leyenda de colores al subir</div>
              </button>
            </div>
          </div>
          <div id="estadoProvBadge" class="text-[11px] font-bold text-slate-500">Escribe el proveedor o selecciona uno.</div>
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

        <div id="bloqueUbicacionesAlmacen" class="${usaDobleInventario ? "" : "hidden "}pt-2 border-t border-slate-200 space-y-2">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">${lblUbicGrupo}</div>
          <div id="chipsUbicaciones" class="flex flex-wrap gap-1.5"></div>
          <div id="bannerUbicActiva" class="hidden p-2.5 rounded-xl bg-slate-50 border border-slate-300 flex flex-wrap items-center justify-between gap-2">
            <div class="text-xs font-extrabold text-slate-900 flex items-center gap-1.5 flex-wrap">
              <span>📍</span><span id="txtBannerUbicNombre"></span><span id="txtBannerUbicCount" class="text-[11px] font-bold text-slate-500"></span>
            </div>
            <div class="flex items-center gap-2">
              <button id="btnAnadirProdsUbicActiva" type="button" class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-extrabold cursor-pointer">+ Añadir productos aquí</button>
              <button id="btnEliminarUbicActiva" type="button" class="px-2.5 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold cursor-pointer">Eliminar</button>
            </div>
          </div>
        </div>

        <div id="bloqueColoresPlanta" class="hidden pt-2 border-t border-slate-200 space-y-2">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Filtro por Colores de ${lblPlaTitulo}</div>
          <div id="chipsColoresPlanta" class="flex flex-wrap gap-1.5"></div>
        </div>
      </div>

      <div id="barraSeleccionMasiva" class="hidden sticky top-20 z-20 ve-card border-2 border-slate-950 bg-slate-950 text-white p-3 flex flex-wrap items-center justify-between gap-2 shadow-lg">
        <div class="text-xs font-extrabold"><span id="cntSeleccionados">0</span> producto(s) seleccionado(s)</div>
        <div class="flex items-center gap-2">
          <button id="btnLimpiarSeleccion" type="button" class="px-3 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-white text-xs font-bold cursor-pointer">Cancelar</button>
          <button id="btnMoverSeleccionados" type="button" class="px-4 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-extrabold cursor-pointer">Mover ➜</button>
        </div>
      </div>

      <details id="panelCambiosPlanta" class="hidden ve-card border-sky-200 bg-sky-50/50 px-3.5 py-2.5">
        <summary class="cursor-pointer list-none flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 min-w-0">
            <span class="text-[11px] font-extrabold uppercase tracking-wider text-sky-950">📊 Reporte Excel</span>
            <span id="metaUltimaAct" class="text-[11px] text-sky-800 font-semibold truncate"></span>
          </div>
          <span class="text-[11px] font-extrabold text-sky-700 shrink-0">Ver novedades ▾</span>
        </summary>
        <div class="pt-3 mt-2.5 border-t border-sky-200/80 space-y-2.5">
          <div id="tabsReportesProv" class="flex flex-wrap gap-1.5"></div>
          <div id="boxCargaInicial" class="hidden p-3 rounded-xl bg-white border border-emerald-200 text-xs text-slate-700"></div>
          <div id="boxCambiosDetalle" class="space-y-2.5">
            <div id="hintReporteBotones" class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Toca un cambio detectado para desplegar el detalle:</div>
            <div id="botonesReporteCambios" class="flex flex-wrap gap-2"></div>
            <div id="detalleReporteActivo" class="hidden bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden"></div>
          </div>
        </div>
      </details>

      <div id="contenedorCat" class="space-y-3">
        <div class="ve-card bg-white text-center py-10 text-xs text-slate-500 font-bold">Cargando inventario...</div>
      </div>
    </div>

    <div id="modalDetalleModelo" class="hidden fixed inset-0 z-[72] bg-slate-950/55 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-hidden" style="height:100dvh;">
      <div class="bg-white w-full sm:max-w-xl flex flex-col rounded-t-3xl sm:rounded-2xl border border-slate-200 shadow-2xl overflow-hidden" style="max-height:90dvh;">
        <div id="bodyModalDetalleModelo" class="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1 min-h-0"></div>
      </div>
    </div>

    <div id="modalCrearUbic" class="hidden fixed inset-0 z-[70] bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-3 overflow-hidden" style="height:100dvh;">
      <div class="bg-white w-full max-w-md rounded-2xl border border-slate-200 shadow-2xl p-4 space-y-3 overflow-hidden" style="max-height:calc(100dvh - 24px);">
        <div class="flex items-center justify-between gap-2 shrink-0">
          <div class="min-w-0">
            <h3 class="text-sm font-extrabold text-slate-950">Crear Nueva Ubicación</h3>
            <p class="text-[11px] text-slate-500">Clasifica por estante, fila, pasillo o anaquel.</p>
          </div>
          <button type="button" class="btn-cerrar-modal text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>
        <div>
          <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Nombre de la ubicación</label>
          <input id="inpNombreNuevaUbic" type="text" maxlength="60" placeholder="Ej: Estante 1 - Fila 3" class="w-full min-w-0 bg-slate-50 border border-slate-300 focus:border-slate-950 focus:bg-white rounded-xl px-3 py-2.5 text-xs font-extrabold uppercase outline-none" />
        </div>
        <div class="flex flex-col sm:flex-row gap-2 pt-1">
          <button id="btnGuardarUbicYAnadir" type="button" class="flex-1 py-2.5 px-3 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">Crear y añadir productos →</button>
          <button id="btnGuardarSoloUbic" type="button" class="py-2.5 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer">Solo crear</button>
        </div>
      </div>
    </div>

    <div id="modalMoverUbic" class="hidden fixed inset-0 z-[70] bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-3 overflow-hidden" style="height:100dvh;">
      <div class="bg-white w-full max-w-md flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden" style="max-height:calc(100dvh - 24px);">
        <div class="p-4 border-b border-slate-200 flex items-start justify-between gap-2 shrink-0">
          <div class="min-w-0">
            <h3 class="text-sm font-extrabold text-slate-950">Mover a ubicación</h3>
            <p id="subModalMover" class="text-[11px] font-semibold text-slate-600 truncate mt-0.5"></p>
          </div>
          <button type="button" class="btn-cerrar-modal text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>
        <div class="p-4 space-y-3 overflow-y-auto overflow-x-hidden flex-1 min-h-0">
          <div class="p-3 rounded-xl bg-slate-50 border border-slate-300 space-y-2">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-600">+ Nueva ubicación (crear y mover)</div>
            <div class="flex gap-1.5">
              <input id="inpNuevaUbicMover" type="text" maxlength="60" placeholder="Ej: Estante 1 - Fila 2" class="flex-1 min-w-0 bg-white border border-slate-300 focus:border-slate-950 rounded-xl px-3 py-2 text-xs font-extrabold uppercase outline-none" />
              <button id="btnCrearYMoverModal" type="button" class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer shrink-0">Crear y mover</button>
            </div>
          </div>
          <div class="space-y-1.5">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">Ubicaciones creadas</div>
            <div id="listaDestinosMover" class="space-y-1.5"></div>
          </div>
        </div>
      </div>
    </div>

    <div id="modalAnadirProds" class="hidden fixed inset-0 z-[70] bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-2.5 sm:p-4 overflow-hidden" style="height:100dvh;">
      <div class="bg-white w-full max-w-2xl flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden" style="max-height:calc(100dvh - 24px);">
        <div class="p-3.5 sm:p-4 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0">
          <div class="min-w-0">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700">Añadir productos a ubicación</div>
            <h3 id="titModalAnadirUbic" class="text-sm font-extrabold text-slate-950 truncate">📍 ---</h3>
          </div>
          <button type="button" class="btn-cerrar-modal text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>
        <div class="p-3 border-b border-slate-200 bg-slate-50 space-y-2 shrink-0">
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <input id="busqModalAnadir" type="text" placeholder="Buscar código o descripción..." class="w-full min-w-0 bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:border-slate-950" />
            <select id="provModalAnadir" class="w-full min-w-0 bg-white border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold"><option value="">Todos los Proveedores</option></select>
          </div>
          <div class="flex flex-wrap items-center gap-4 text-[11px] font-bold text-slate-700">
            <label class="flex items-center gap-1.5 cursor-pointer"><input id="chkModalSoloStock" type="checkbox" /> Solo con stock</label>
            <label class="flex items-center gap-1.5 cursor-pointer"><input id="chkModalSoloSinUbic" type="checkbox" /> Solo sin ubicación</label>
          </div>
        </div>
        <div id="listaModalAnadir" class="p-3 space-y-1.5 overflow-y-auto overflow-x-hidden flex-1 min-h-0"></div>
        <div class="p-3 border-t border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div class="text-xs font-extrabold text-slate-700"><span id="cntModalAnadirSel">0</span> seleccionado(s)</div>
          <div class="flex items-center gap-2">
            <button type="button" class="btn-cerrar-modal px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer">Cancelar</button>
            <button id="btnConfirmarMoverModalAnadir" type="button" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-extrabold cursor-pointer">Mover seleccionados ➜</button>
          </div>
        </div>
      </div>
    </div>

    <div id="modalColoresExcel" class="hidden fixed inset-0 z-[75] bg-slate-950/55 backdrop-blur-[1px] flex items-center justify-center p-2.5 sm:p-4 overflow-hidden" style="height:100dvh;">
      <div class="bg-white w-full max-w-lg flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden" style="max-height:calc(100dvh - 24px);">
        <div class="p-3.5 sm:p-4 border-b border-slate-200 flex items-start justify-between gap-2 shrink-0">
          <div class="min-w-0">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-sky-800">Confirmar leyenda de colores</div>
            <h3 id="titModalColores" class="text-sm font-extrabold text-slate-950 truncate">Proveedor</h3>
            <p class="text-[11px] text-slate-500 mt-0.5">Confirma qué significa cada color y deja marcada la casilla en los que están <strong>disponibles en Caja</strong>.</p>
          </div>
          <button type="button" class="btn-cerrar-modal text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>
        <div id="listaColoresExcel" class="p-3.5 sm:p-4 space-y-2.5 overflow-y-auto overflow-x-hidden flex-1 min-h-0"></div>
        <div class="p-3.5 border-t border-slate-200 bg-slate-50 space-y-2.5 shrink-0">
          <div id="resumenModalColores" class="flex items-center justify-between text-xs font-extrabold"></div>
          <div class="flex items-center justify-end gap-2">
            <button type="button" class="btn-cerrar-modal px-3.5 py-2 rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer">Cancelar</button>
            <button id="btnConfirmarColoresExcel" type="button" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">Confirmar y guardar catálogo →</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Modal Producto Manual (se adapta 100% a Categorías Dinámicas vs. Clásico Repuestos) -->
    <div id="modalProductoManual" class="hidden fixed inset-0 z-[75] bg-slate-950/55 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-hidden" style="height:100dvh;">
      <div class="bg-white w-full sm:max-w-2xl flex flex-col rounded-t-3xl sm:rounded-2xl border border-slate-200 shadow-2xl overflow-hidden" style="max-height:92dvh;">
        <div class="p-3.5 sm:p-4 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0 bg-white">
          <div class="min-w-0">
            <div id="subModalProdManual" class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700">Registro de Producto</div>
            <h3 id="titModalProdManual" class="text-sm font-extrabold text-slate-950 truncate">Nuevo Producto</h3>
          </div>
          <button type="button" class="btn-cerrar-modal w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-600 flex items-center justify-center cursor-pointer shrink-0">✕</button>
        </div>

        <form id="formProdManual" class="p-3.5 sm:p-4 space-y-3 overflow-y-auto overflow-x-hidden flex-1 min-h-0 text-xs">
          <!-- Selector visual de Categoría (solo si Categorías Dinámicas está encendido) -->
          <div id="wrapCatDinamicaModal" class="${usaCategoriasDinamicas ? "space-y-1.5" : "hidden"}">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label class="text-[10px] font-extrabold uppercase text-slate-500">1. Categoría *</label>
              <div class="flex items-center gap-1.5">
                <span id="lblTipoTallaCat" class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">Selecciona categoría</span>
                <button type="button" id="btnToggleNuevaCatRapida" class="px-2 py-0.5 rounded-lg bg-violet-100 hover:bg-violet-200 text-violet-900 text-[10px] font-extrabold cursor-pointer">+ Nueva Categoría</button>
              </div>
            </div>

            <!-- Creador rápido de Categoría con Casillas Preguntonas -->
            <div id="panelNuevaCatRapida" class="hidden p-3 rounded-xl bg-violet-50/70 border border-violet-200 space-y-2.5">
              <div class="text-[10px] font-extrabold uppercase tracking-wider text-violet-900">Crear Categoría (marca qué lleva):</div>
              <input id="inpQuickCatNombre" type="text" placeholder="Ej: Zapatos, Relojes, Perfumes, Carteras..." class="w-full bg-white border border-violet-300 rounded-xl px-3 py-2 text-xs font-extrabold uppercase outline-none focus:border-violet-700" />
              <div class="flex flex-wrap items-center gap-3 text-[11px] font-bold text-slate-800">
                <label class="flex items-center gap-1.5 cursor-pointer"><input id="chkQuickCatMarca" type="checkbox" checked /> Marca</label>
                <label class="flex items-center gap-1.5 cursor-pointer"><input id="chkQuickCatColor" type="checkbox" checked /> Color</label>
                <label class="flex items-center gap-1.5 cursor-pointer"><input id="chkQuickCatTalla" type="checkbox" /> Talla / Medida</label>
                <label class="flex items-center gap-1.5 cursor-pointer"><input id="chkQuickCatFoto" type="checkbox" checked /> Foto</label>
              </div>
              <div id="wrapQuickTipoTalla" class="hidden flex flex-wrap items-center gap-1.5">
                <span class="text-[10px] font-extrabold uppercase text-violet-800">Tipo de talla:</span>
                <select id="selQuickTipoTalla" class="bg-white border border-violet-300 rounded-lg px-2 py-1 text-xs font-extrabold text-slate-900">
                  <option value="calzado">Calzado (35–45)</option>
                  <option value="ropa">Ropa (XS–XXL)</option>
                  <option value="libre">Medida libre (ej: 40mm, 100ml)</option>
                </select>
              </div>
              <div class="flex justify-end gap-1.5">
                <button type="button" id="btnCancelarQuickCat" class="px-2.5 py-1.5 rounded-lg bg-white border border-slate-300 text-slate-600 text-[11px] font-bold cursor-pointer">Cancelar</button>
                <button type="button" id="btnGuardarQuickCat" class="px-3 py-1.5 rounded-lg bg-violet-700 hover:bg-violet-800 text-white text-[11px] font-extrabold cursor-pointer">✓ Crear Categoría</button>
              </div>
            </div>

            <div id="chipsCatModalProd" class="flex flex-wrap gap-1.5"></div>
            <input id="pmCategoria" list="listaCategoriasSug" type="text" placeholder="O escribe una categoría..." class="w-full min-w-0 bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-1.5 text-xs font-bold uppercase outline-none focus:border-slate-950" />
            <datalist id="listaCategoriasSug"></datalist>
          </div>

          <!-- Categoría simple (solo para modo clásico / repuestos) -->
          <div id="wrapCatClasicaModal" class="${usaCategoriasDinamicas ? "hidden" : "grid grid-cols-1 sm:grid-cols-2 gap-2.5"}">
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Código / SKU *</label>
              <input id="pmCodigoClasico" type="text" placeholder="Ej: FIL-1020" class="w-full min-w-0 bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 font-mono-ve font-extrabold uppercase outline-none focus:border-slate-950" />
            </div>
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Categoría</label>
              <input id="pmCategoriaClasica" type="text" placeholder="Ej: FILTROS, FRENOS, MOTOR..." class="w-full min-w-0 bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 font-bold uppercase outline-none focus:border-slate-950" />
            </div>
          </div>

          <!-- Datos generales del Modelo / Artículo -->
          <div class="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
            <div id="wrapPmMarca" class="sm:col-span-5">
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Marca</label>
              <input id="pmMarca" list="listaMarcasSug" type="text" autocomplete="off" placeholder="${usaCategoriasDinamicas ? "Ej: Nike, Casio, Coach..." : "Ej: Toyota, Bosch, Genérico..."}" class="w-full min-w-0 bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 font-bold uppercase outline-none focus:border-slate-950" />
              <datalist id="listaMarcasSug"></datalist>
            </div>
            <div id="wrapPmDescripcion" class="sm:col-span-7">
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">${usaCategoriasDinamicas ? "Modelo / Descripción *" : "Descripción del Artículo *"}</label>
              <input id="pmDescripcion" type="text" required placeholder="${usaCategoriasDinamicas ? "Ej: Air Force 1 / Submariner" : "Ej: Filtro de aceite motor 1.8"}" class="w-full min-w-0 bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 font-bold outline-none focus:border-slate-950" />
            </div>
          </div>

          <!-- Código / SKU base (solo en modo Categorías Dinámicas) -->
          <div id="wrapSkuDinamico" class="${usaCategoriasDinamicas ? "grid grid-cols-1 sm:grid-cols-12 gap-2.5" : "hidden"}">
            <div class="sm:col-span-6">
              <label id="lblPmCodigo" class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Código / SKU Base (opcional)</label>
              <input id="pmCodigo" type="text" placeholder="Auto si lo dejas vacío" class="w-full min-w-0 bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 font-mono-ve font-extrabold uppercase outline-none focus:border-slate-950" />
            </div>
            <div id="wrapPmStockInicialLote" class="sm:col-span-6">
              <label class="text-[10px] font-extrabold uppercase text-emerald-800 block mb-1">Stock inicial por variante (${usaCargarFactura ? "0 = cargar en factura" : "unidades"})</label>
              <input id="pmStockInicialLote" type="number" min="0" step="1" value="0" class="w-full min-w-0 bg-slate-50 border border-slate-300 focus:bg-white rounded-xl px-3 py-2 font-mono-ve font-extrabold text-center outline-none focus:border-slate-950" />
            </div>
          </div>

          <!-- MODO LOTE / CORRIDA (solo en Categorías Dinámicas) -->
          <div id="wrapModoLote" class="${usaCategoriasDinamicas ? "space-y-2.5" : "hidden"}">
            <div class="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-100">
              <div>
                <div id="titBloquesColor" class="text-[10px] font-extrabold uppercase tracking-wider text-slate-700">2. Variantes</div>
                <p id="subBloquesColor" class="text-[10px] text-slate-500">Define las variantes según las casillas de la categoría.</p>
              </div>
              <button id="btnAddBloqueColor" type="button" class="px-3 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-[11px] font-extrabold cursor-pointer shrink-0">
                + Agregar otro color
              </button>
            </div>

            <div id="listaBloquesColorLote" class="space-y-2.5"></div>
            <div id="resumenVariantesLote" class="p-2.5 rounded-xl bg-emerald-50/70 border border-emerald-200 text-[11px] font-bold text-emerald-950"></div>
          </div>

          <!-- MODO ÚNICO (Edición puntual o Modo Clásico Repuestos) -->
          <div id="wrapModoUnico" class="${usaCategoriasDinamicas ? "hidden " : ""}space-y-2.5 pt-1 border-t border-slate-100">
            <div id="wrapCamposVarUnico" class="${usaCategoriasDinamicas ? "grid grid-cols-2 gap-2.5" : "hidden"}">
              <div id="wrapPmTallaUnico">
                <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Talla / Medida</label>
                <input id="pmTalla" type="text" placeholder="Ej: 38, M, 40mm" class="w-full min-w-0 bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 font-bold uppercase outline-none focus:border-slate-950" />
              </div>
              <div id="wrapPmColorUnico">
                <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Color</label>
                <input id="pmColor" list="listaColoresSugGlobal" type="text" placeholder="Ej: Negro, Blanco..." class="w-full min-w-0 bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 font-bold uppercase outline-none focus:border-slate-950" />
              </div>
            </div>

            <div class="grid grid-cols-2 gap-2.5 items-center">
              <div>
                <label class="text-[10px] font-extrabold uppercase text-emerald-800 block mb-1">${usaDobleInventario ? `Stock ${lblAlmTitulo}` : "Stock / Unidades"}</label>
                <input id="pmStockAlm" type="number" min="0" step="1" value="0" class="w-full min-w-0 bg-white border border-slate-300 rounded-xl px-2.5 py-2 font-mono-ve font-extrabold text-center outline-none focus:border-slate-950" />
              </div>
              <div class="${usaDobleInventario ? "" : "hidden"}">
                <label class="text-[10px] font-extrabold uppercase text-sky-800 block mb-1">Stock ${lblPlaTitulo}</label>
                <input id="pmStockPla" type="number" min="0" step="1" value="0" class="w-full min-w-0 bg-white border border-slate-300 rounded-xl px-2.5 py-2 font-mono-ve font-extrabold text-center outline-none focus:border-slate-950" />
              </div>
              <label class="${usaCargarFactura ? (usaDobleInventario ? "col-span-2 " : "") + "flex items-center gap-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer" : "hidden"}">
                <input id="pmActivoFactura" type="checkbox" checked class="w-4 h-4 accent-slate-950 cursor-pointer" />
                <span class="text-[11px] font-extrabold text-slate-800">Mostrar en "Cargar Factura"</span>
              </label>
            </div>
          </div>

          <datalist id="listaColoresSugGlobal"></datalist>

          <div class="${usaDobleInventario ? "grid grid-cols-1 sm:grid-cols-2 gap-2.5" : "hidden"}">
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Proveedor / Suplidor</label>
              <input id="pmProveedor" list="listaProvsManual" type="text" placeholder="Ej: GENERAL" class="w-full min-w-0 bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 font-extrabold uppercase outline-none focus:border-slate-950" />
              <datalist id="listaProvsManual"></datalist>
            </div>
            <div>
              <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Ubicación física (opcional)</label>
              <input id="pmUbicacion" list="listaUbicsManual" type="text" placeholder="Ej: Estante 1 - Fila 2" class="w-full min-w-0 bg-slate-50 border border-slate-300 rounded-xl px-3 py-2 font-bold uppercase outline-none focus:border-slate-950" />
              <datalist id="listaUbicsManual"></datalist>
            </div>
          </div>

          <!-- Precios (respeta Motor de Precios: Directo vs Multiplicador) -->
          <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
            <div class="grid grid-cols-2 gap-2.5">
              <div>
                <label class="text-[10px] font-extrabold uppercase text-slate-600 block mb-1">Costo USD ($)</label>
                <input id="pmCostoUsd" type="number" step="0.01" min="0" value="0.00" class="w-full min-w-0 bg-white border border-slate-300 rounded-xl px-2.5 py-2 font-mono-ve font-extrabold text-right outline-none focus:border-slate-950" />
              </div>
              <div>
                <label class="text-[10px] font-extrabold uppercase text-indigo-800 block mb-1">${usaPrecioDirecto ? "Venta USDT ($)" : "Venta Fijo ($) opc."}</label>
                <input id="pmPrecioVentaFijo" type="number" step="0.01" min="0" placeholder="${usaPrecioDirecto ? "0.00" : "Auto (×factor)"}" class="w-full min-w-0 bg-white border border-indigo-300 rounded-xl px-2.5 py-2 font-mono-ve font-extrabold text-right outline-none focus:border-indigo-700" />
              </div>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] font-bold text-slate-600 pt-1 border-t border-slate-200">
              <span id="pmLblPreviewDetal">Detal (×${fDetal}): <strong id="pmPreviewDetal" class="font-mono-ve text-slate-950">$0.00</strong></span>
              <span id="pmWrapPreviewMayor" class="${usaPrecioDirecto ? "hidden" : ""}">Mayor (×${fMayor}): <strong id="pmPreviewMayor" class="font-mono-ve text-slate-950">$0.00</strong></span>
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button type="button" id="btnEliminarProdManual" class="hidden px-3 py-2.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-bold cursor-pointer">🗑 Eliminar</button>
            <div class="flex items-center gap-2 ml-auto">
              <button type="button" class="btn-cerrar-modal px-3.5 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold cursor-pointer">Cancelar</button>
              <button id="btnGuardarProdManual" type="submit" class="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold cursor-pointer">✓ Guardar Producto</button>
            </div>
          </div>
        </form>
      </div>
    </div>

    <!-- Modal Constructor de Categorías con Casillas Preguntonas -->
    <div id="modalEditorFiltros" class="hidden fixed inset-0 z-[80] bg-slate-950/60 backdrop-blur-[1px] flex items-center justify-center p-2.5 sm:p-4 overflow-hidden" style="height:100dvh;">
      <div class="bg-white w-full max-w-2xl flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden" style="max-height:calc(100dvh - 24px); max-width:100%;">
        <div class="p-3.5 sm:p-4 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0 bg-white">
          <div class="min-w-0 flex-1">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-violet-700">Constructor de Categorías</div>
            <h3 class="text-sm font-extrabold text-slate-950 leading-tight truncate">⚙ Categorías y Casillas de Datos</h3>
          </div>
          <button type="button" class="btn-cerrar-modal w-8 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-extrabold text-slate-600 flex items-center justify-center cursor-pointer shrink-0">✕</button>
        </div>
        <div class="p-3.5 sm:p-4 space-y-4 overflow-y-auto overflow-x-hidden flex-1 min-h-0 text-xs">
          <div class="space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-[11px] font-extrabold uppercase tracking-wider text-slate-600">1. Tus Categorías (marca qué campos pide cada una)</span>
              <button id="btnAddCategoriaEditor" type="button" class="px-3 py-1.5 rounded-xl bg-violet-700 hover:bg-violet-800 text-white text-[11px] font-extrabold cursor-pointer shrink-0">+ Nueva Categoría</button>
            </div>
            <p class="text-[11px] text-slate-500 leading-snug">Cada categoría solo preguntará y filtrará las casillas que le marques (Marca, Color, Talla/Medida, Foto).</p>
            <div id="listaEditorCategorias" class="space-y-2.5"></div>
          </div>
          <div class="space-y-2.5 pt-3 border-t border-slate-200">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-[11px] font-extrabold uppercase tracking-wider text-slate-600">2. Rangos Rápidos de Talla (opcional)</span>
              <button id="btnAddRangoEditor" type="button" class="px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-extrabold cursor-pointer shrink-0">+ Añadir Rango</button>
            </div>
            <div id="listaEditorRangos" class="space-y-2"></div>
          </div>
        </div>
        <div class="p-3 sm:p-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-end gap-2 shrink-0">
          <button type="button" class="btn-cerrar-modal px-3 py-2 rounded-xl bg-white border border-slate-300 text-slate-700 text-xs font-bold cursor-pointer">Cancelar</button>
          <button id="btnGuardarConfigFiltros" type="button" class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">✓ Guardar Categorías</button>
        </div>
      </div>
    </div>

    <div id="modalOrdenFabrica" class="hidden fixed inset-0 z-[85] bg-slate-950/65 backdrop-blur-[1px] flex items-center justify-center p-2.5 sm:p-4 overflow-hidden" style="height:100dvh;">
      <div class="bg-white w-full max-w-3xl flex flex-col rounded-2xl border border-slate-200 shadow-2xl overflow-hidden" style="max-height:calc(100dvh - 24px);">
        <div class="p-3.5 sm:p-4 border-b border-slate-200 flex items-start justify-between gap-2 shrink-0">
          <div class="min-w-0">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700">Recepción Estricta de Pedido (Pares &gt; 0)</div>
            <h3 id="titOrdenFabrica" class="text-sm font-extrabold text-slate-950 truncate">Orden de Fábrica</h3>
            <p class="text-[11px] text-slate-500 mt-0.5">Solo se muestran las tallas que llegaron. Completa Marca, Modelo y Color (o ajusta pares si hubo descuadre) antes de confirmar.</p>
          </div>
          <button type="button" class="btn-cerrar-modal text-xs font-bold text-slate-500 px-2 py-1 cursor-pointer shrink-0">✕</button>
        </div>

        <div class="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div id="resumenOrdenFabrica" class="font-extrabold text-slate-800"></div>
          <div class="flex items-center gap-2">
            <label class="text-[11px] font-extrabold text-slate-600">Al guardar:</label>
            <select id="selModoStockOrden" class="bg-white border border-slate-300 rounded-lg px-2 py-1 text-xs font-extrabold text-slate-900">
              <option value="sumar">➕ Sumar al stock actual</option>
              <option value="reemplazar">↻ Reemplazar stock</option>
            </select>
          </div>
        </div>

        <div id="listaOrdenFabrica" class="p-3.5 space-y-2.5 overflow-y-auto flex-1 min-h-0"></div>

        <div class="p-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-end gap-2 shrink-0">
          <button type="button" class="btn-cerrar-modal px-3.5 py-2 rounded-xl bg-white border border-slate-300 text-slate-700 text-xs font-bold cursor-pointer">Cancelar</button>
          <button id="btnConfirmarOrdenFabrica" type="button" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">
            ✓ Confirmar y Cargar Pares al Inventario
          </button>
        </div>
      </div>
    </div>
  `;

// === FIN PARTE 1 DE 2 — PEGA LA PARTE 2 JUSTO DEBAJO ===
  let productos = [];
  let proveedores = [];
  let ubicacionesGuardadas = Array.isArray(state.empresa?.ubicacionesAlmacen)
    ? state.empresa.ubicacionesAlmacen.map(normalizarUbicacion).filter(Boolean)
    : [];
  let coloresGuardados = Array.isArray(state.empresa?.coloresCatalogo)
    ? state.empresa.coloresCatalogo.map(normalizarNombreColor).filter(Boolean)
    : [];
  let configFiltros = clonarConfigFiltros(state.empresa?.configFiltrosCatalogo);
  let draftConfigFiltros = null;

  let catArbolActiva = "";
  let selSubcategorias = new Set();
  let selTallas = new Set();
  let selColores = new Set();
  let selMarcas = new Set();

  let modeloModalClave = "";
  let tallaSeleccionadaPorModelo = new Map();
  let modeloFotoTarget = null;

  let reportesPorProv = new Map();
  let provReporteActivo = null;
  let seccionReporteActiva = null;
  let origen = "almacen";
  let modoSeleccion = false;
  let seleccionados = new Set();
  let moverObjetivosIds = [];
  let ubicDestinoAnadir = "";
  let seleccionadosModalAnadir = new Set();
  let proveedorActivoSubida = "";
  let modoCargaExcel = "normal";
  let modoCargaEditadoManual = false;
  let colorFiltroPlanta = "";
  let cargaColoresPendiente = null;
  let coloresElegidosModal = new Set();
  let coloresEtiquetasModal = new Map();
  let ordenFabricaDraft = null;

  // Estado del Modal de Producto
  let modoModalProd = usaCategoriasDinamicas ? "nuevo_lote" : "editar_unico"; // "nuevo_lote" | "editar_corrida" | "editar_unico"
  let productoEditandoId = null;
  let modeloEditandoCorrida = null;
  let bloquesColorLote = []; // [{ color: "", tallas: Set, tallasLibresTxt: "", menuAbierto: false, esExistente: false, existentesPorTalla: Map }]

  let cargando = false;
  let guardandoUbic = false;
  let guardandoManual = false;
  let guardandoExcel = false;

  const tabAlm = root.querySelector("#tabAlmacen");
  const tabPla = root.querySelector("#tabPlanta");
  const tituloInv = root.querySelector("#tituloInv");
  const btnNuevoProdManual = root.querySelector("#btnNuevoProductoManual");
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
  const fileFotoModeloEl = root.querySelector("#fileFotoModelo");
  const busqEl = root.querySelector("#busqCat");
  const provFilterEl = root.querySelector("#filtroProv");
  const ubicFilterEl = root.querySelector("#filtroUbic");
  const soloStockEl = root.querySelector("#chkSoloStock");
  const bloqueUbicAlmacen = root.querySelector("#bloqueUbicacionesAlmacen");
  const chipsUbicEl = root.querySelector("#chipsUbicaciones");
  const bannerUbicEl = root.querySelector("#bannerUbicActiva");
  const bloqueColoresPlanta = root.querySelector("#bloqueColoresPlanta");
  const chipsColoresPlantaEl = root.querySelector("#chipsColoresPlanta");
  const barraSelMasiva = root.querySelector("#barraSeleccionMasiva");
  const contEl = root.querySelector("#contenedorCat");
  const panelCambios = root.querySelector("#panelCambiosPlanta");

  const modalDetalleModelo = root.querySelector("#modalDetalleModelo");
  const bodyModalDetalleModelo = root.querySelector("#bodyModalDetalleModelo");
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
  const modalProdManual = root.querySelector("#modalProductoManual");
  const modalEditorFiltros = root.querySelector("#modalEditorFiltros");
  const modalOrdenFabrica = root.querySelector("#modalOrdenFabrica");

  /* ===== RESOLUCIÓN DINÁMICA DE CATEGORÍAS Y SUS CASILLAS ===== */
  function obtenerCategoriasCombinadas() {
    const lista = configFiltros.categorias.map(normalizarNodoCategoria);
    const idsExist = new Set(lista.map((c) => normalizarTexto(c.id).toUpperCase()));

    for (const p of productos) {
      const cRaw = textoSeguro(p?.categoria).trim().toUpperCase();
      const cNorm = normalizarTexto(cRaw).toUpperCase();
      if (!cNorm || cRaw === "SIN CATEGORÍA" || idsExist.has(cNorm)) continue;
      if (SUBCATEGORIAS_ZAPATOS.has(cNorm) && idsExist.has("ZAPATOS")) continue;
      if ((cNorm === "RELOJ" && idsExist.has("RELOJES")) || (cNorm === "RELOJES" && idsExist.has("RELOJ"))) continue;
      idsExist.add(cNorm);
      const tipoInf = inferirTipoTallaPorNombre(cRaw);
      lista.push(normalizarNodoCategoria({
        id: cRaw,
        nombre: cRaw.charAt(0) + cRaw.slice(1).toLowerCase(),
        usaMarca: true,
        usaColor: true,
        usaTalla: tipoInf !== "ninguna",
        tipoTalla: tipoInf,
        usaFoto: true
      }));
    }
    return lista;
  }

  function resolverConfigCategoria(catRaw = "") {
    const clean = textoSeguro(catRaw).trim().toUpperCase();
    const norm = normalizarTexto(clean).toUpperCase();
    if (!norm) {
      return normalizarNodoCategoria({
        id: "GENERAL", nombre: "General",
        usaMarca: true, usaColor: true, usaTalla: false, tipoTalla: "ninguna", usaFoto: true
      });
    }
    const lista = obtenerCategoriasCombinadas();
    const match = lista.find((c) => {
      const cid = normalizarTexto(c.id).toUpperCase();
      if (cid === norm) return true;
      if ((cid === "RELOJ" && norm === "RELOJES") || (cid === "RELOJES" && norm === "RELOJ")) return true;
      if ((cid === "BOLSO" && norm === "BOLSOS") || (cid === "BOLSOS" && norm === "BOLSO")) return true;
      if (c.incluyeSubcategoriasZapato && SUBCATEGORIAS_ZAPATOS.has(norm)) return true;
      return false;
    });
    if (match) return match;

    const tipoInf = inferirTipoTallaPorNombre(clean);
    return normalizarNodoCategoria({
      id: clean, nombre: clean,
      usaMarca: true, usaColor: true, usaTalla: tipoInf !== "ninguna", tipoTalla: tipoInf, usaFoto: true
    });
  }

  function obtenerColoresDisponiblesCatalogo() {
    const set = new Set();
    for (const c of coloresGuardados) {
      const n = normalizarNombreColor(c);
      if (n) set.add(n);
    }
    for (const p of productos) {
      const n = normalizarNombreColor(p?.colorProducto);
      if (n) set.add(n);
    }
    for (const c of COLORES_PREDEFINIDOS) {
      set.add(normalizarNombreColor(c));
    }
    return Array.from(set);
  }

  async function recordarColoresEnEmpresa(nuevosColores = []) {
    const limpios = nuevosColores.map(normalizarNombreColor).filter(Boolean);
    if (!limpios.length) return;
    const actualesSet = new Set(coloresGuardados.map(normalizarNombreColor).filter(Boolean));
    let huboNuevo = false;
    for (const c of limpios) {
      if (!actualesSet.has(c)) {
        actualesSet.add(c);
        huboNuevo = true;
      }
    }
    if (!huboNuevo) return;
    const listaFinal = Array.from(actualesSet).slice(0, 120);
    coloresGuardados = listaFinal;
    if (state.empresa) state.empresa.coloresCatalogo = listaFinal;
    try {
      await setDoc(refs.empresaRef, { coloresCatalogo: listaFinal, actualizadoEn: serverTimestamp() }, { merge: true });
    } catch {}
  }

  fileFotoModeloEl.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    fileFotoModeloEl.value = "";
    if (!file || !modeloFotoTarget) return;
    const { ids, nombreModelo } = modeloFotoTarget;
    modeloFotoTarget = null;

    try {
      const fotoDataUrl = await comprimirFotoModelo(file);
      const colRef = refs.catalogo();
      for (let i = 0; i < ids.length; i += 400) {
        const batch = writeBatch(db);
        for (const pid of ids.slice(i, i + 400)) {
          batch.set(doc(colRef, pid), {
            fotoBase64: fotoDataUrl,
            fotoUrl: fotoDataUrl,
            actualizadoEn: serverTimestamp()
          }, { merge: true });
        }
        await batch.commit();
      }
      const idSet = new Set(ids);
      for (const p of productos) {
        if (idSet.has(p.id)) {
          p.fotoBase64 = fotoDataUrl;
          p.fotoUrl = fotoDataUrl;
        }
      }
      render();
      if (modeloModalClave) renderModalDetalleModelo();
    } catch (err) {
      alert(`No se pudo guardar la foto para ${nombreModelo}: ${err.message}`);
    }
  });

  function productoPerteneceACategoriaNodo(p, catNodo) {
    if (!catNodo) return true;
    const catProd = normalizarTexto(p?.categoria).toUpperCase();
    const idNodo = normalizarTexto(catNodo?.id).toUpperCase();
    if (catProd === idNodo) return true;
    if (idNodo === "RELOJES" && catProd === "RELOJ") return true;
    if (idNodo === "RELOJ" && catProd === "RELOJES") return true;
    if (idNodo === "BOLSOS" && catProd === "BOLSO") return true;
    if (idNodo === "BOLSO" && catProd === "BOLSOS") return true;
    if (catNodo.incluyeSubcategoriasZapato && (SUBCATEGORIAS_ZAPATOS.has(catProd) || inferirTipoTallaPorNombre(catProd) === "calzado")) return true;
    return false;
  }

  function obtenerProductosBasePorOrigenYProv() {
    const prov = usaDobleInventario ? provFilterEl.value : "";
    const soloConStock = soloStockEl.checked;
    return productos.filter((p) => {
      if (!p) return false;
      if (prov && textoSeguro(p.proveedor) !== prov) return false;
      if (soloConStock) {
        const disponible = (!usaDobleInventario || origen === "almacen")
          ? Number(p.stockAlmacen || 0) > 0
          : (Boolean(p.plantaSinStock) || Number(p.stockPlanta || 0) > 0);
        if (!disponible) return false;
      }
      return true;
    });
  }

  function limpiarSeleccionSubniveles() {
    selSubcategorias.clear();
    selTallas.clear();
    selColores.clear();
    selMarcas.clear();
  }

  function renderArbolFiltros() {
    if (!usaCategoriasDinamicas) return;
    const nivelCatEl = root.querySelector("#nivelCategoriasTree");
    const subnivelesEl = root.querySelector("#subnivelesArbolTree");
    const btnLimpiar = root.querySelector("#btnLimpiarArbolFiltros");

    const hayAlgunFiltro = Boolean(
      catArbolActiva || selSubcategorias.size || selTallas.size || selColores.size || selMarcas.size
    );
    btnLimpiar.classList.toggle("hidden", !hayAlgunFiltro);

    const baseProds = obtenerProductosBasePorOrigenYProv();
    const categoriasLista = obtenerCategoriasCombinadas();

    const chipCatCls = (act) =>
      act
        ? "px-3 py-1 rounded-xl text-xs font-extrabold cursor-pointer bg-slate-950 text-white shadow-xs"
        : "px-3 py-1 rounded-xl text-xs font-bold cursor-pointer bg-white border border-slate-300 text-slate-700 hover:border-slate-950";

    if (!categoriasLista.length) {
      nivelCatEl.innerHTML = `<span class="text-[11px] font-bold text-slate-400">Sin categorías aún — pulsa <strong>⚙ Categorías</strong> o <strong>+ Nuevo</strong> para crear las tuyas.</span>`;
      subnivelesEl.innerHTML = "";
      return;
    }

    nivelCatEl.innerHTML =
      `<button type="button" data-tree-cat="" class="${chipCatCls(catArbolActiva === "")}">Todas (${baseProds.length})</button>` +
      categoriasLista.map((c) => {
        const cnt = baseProds.filter((p) => productoPerteneceACategoriaNodo(p, c)).length;
        return `<button type="button" data-tree-cat="${encodeURIComponent(c.id)}" class="${chipCatCls(catArbolActiva === c.id)}">${escaparHtml(c.nombre)} (${cnt})</button>`;
      }).join("");

    if (!catArbolActiva) {
      subnivelesEl.innerHTML = "";
      return;
    }

    const nodoActivo = categoriasLista.find((c) => c.id === catArbolActiva);
    if (!nodoActivo) {
      catArbolActiva = "";
      subnivelesEl.innerHTML = "";
      return;
    }

    let poolCascada = baseProds.filter((p) => productoPerteneceACategoriaNodo(p, nodoActivo));
    const bloquesHtml = [];
    const ETIQUETAS_NIVEL = { subcategoria: "Tipo / Subcategoría", talla: "Talla / Medida", color: "Color disponible", marca: "Marca / Modelo" };

    for (const nivel of nodoActivo.niveles) {
      if (nivel === "subcategoria") {
        const opcionesMap = new Map();
        for (const p of poolCascada) {
          const val = textoSeguro(p.categoria).trim().toUpperCase();
          if (!val || val === "SIN CATEGORÍA" || val === nodoActivo.id) continue;
          opcionesMap.set(val, (opcionesMap.get(val) || 0) + 1);
        }
        if (opcionesMap.size > 0) {
          const ordenadas = Array.from(opcionesMap.entries()).sort((a, b) => ordenarNatural(a[0], b[0]));
          bloquesHtml.push(`
            <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
              <div class="flex items-center justify-between">
                <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">${ETIQUETAS_NIVEL.subcategoria}</span>
                ${selSubcategorias.size ? `<button type="button" data-clear-nivel="subcategoria" class="text-[10px] font-extrabold text-rose-600 cursor-pointer">Todas</button>` : ""}
              </div>
              <div class="flex flex-wrap gap-1.5">
                <button type="button" data-clear-nivel="subcategoria" class="px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer ${selSubcategorias.size === 0 ? "bg-slate-900 text-white" : "bg-white border border-slate-200 text-slate-700"}">Todos</button>
                ${ordenadas.map(([val, cnt]) => {
                  const act = selSubcategorias.has(val);
                  return `<button type="button" data-nivel="subcategoria" data-val="${encodeURIComponent(val)}" class="btn-chip-nivel px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer ${act ? "bg-slate-900 text-white" : "bg-white border border-slate-200 hover:bg-slate-100 text-slate-800"}">${escaparHtml(val)} (${cnt})</button>`;
                }).join("")}
              </div>
            </div>
          `);
          if (selSubcategorias.size > 0) poolCascada = poolCascada.filter((p) => selSubcategorias.has(textoSeguro(p.categoria).trim().toUpperCase()));
        }
      } else if (nivel === "talla" && nodoActivo.usaTalla !== false) {
        const opcionesMap = new Map();
        for (const p of poolCascada) {
          const val = textoSeguro(p.talla).trim().toUpperCase();
          if (!val) continue;
          opcionesMap.set(val, (opcionesMap.get(val) || 0) + 1);
        }
        if (opcionesMap.size > 0) {
          const ordenadas = Array.from(opcionesMap.entries()).sort((a, b) => ordenarNatural(a[0], b[0]));
          const hayNumericas = ordenadas.some(([t]) => Number.isFinite(parseFloat(t)));
          const rangosHtml = hayNumericas
            ? configFiltros.rangosTalla.map((r) => {
                const tallasEnRango = ordenadas.map(([t]) => t).filter((t) => {
                  const n = parseFloat(t);
                  return Number.isFinite(n) && n >= r.min && n <= r.max;
                });
                const todosMarcados = tallasEnRango.length > 0 && tallasEnRango.every((t) => selTallas.has(t));
                return `<button type="button" data-rango-min="${r.min}" data-rango-max="${r.max}" class="btn-rango-talla px-2.5 py-1 rounded-lg text-[11px] font-extrabold border cursor-pointer ${todosMarcados ? "bg-violet-700 border-violet-700 text-white" : "bg-violet-50 border-violet-200 text-violet-900 hover:bg-violet-100"}">${escaparHtml(r.nombre)}</button>`;
              }).join("")
            : "";

          bloquesHtml.push(`
            <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
              <div class="flex flex-wrap items-center justify-between gap-1.5">
                <span class="text-[10px] font-extrabold uppercase tracking-wider text-violet-800">${ETIQUETAS_NIVEL.talla}</span>
                <div class="flex items-center gap-1.5 flex-wrap">${rangosHtml}</div>
              </div>
              <div class="flex flex-wrap gap-1.5">
                <button type="button" data-clear-nivel="talla" class="px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer ${selTallas.size === 0 ? "bg-violet-700 text-white" : "bg-white border border-slate-200 text-slate-700"}">Todas</button>
                ${ordenadas.map(([val, cnt]) => {
                  const act = selTallas.has(val);
                  return `<button type="button" data-nivel="talla" data-val="${encodeURIComponent(val)}" class="btn-chip-nivel px-2.5 py-1 rounded-lg font-mono-ve text-[11px] font-extrabold cursor-pointer ${act ? "bg-violet-700 text-white" : "bg-white border border-slate-200 hover:bg-slate-100 text-slate-800"}">${escaparHtml(val)} <span class="opacity-75 font-sans">(${cnt})</span></button>`;
                }).join("")}
              </div>
            </div>
          `);
          if (selTallas.size > 0) poolCascada = poolCascada.filter((p) => selTallas.has(textoSeguro(p.talla).trim().toUpperCase()));
        }
      } else if (nivel === "color" && nodoActivo.usaColor !== false) {
        const opcionesMap = new Map();
        for (const p of poolCascada) {
          const val = normalizarNombreColor(p.colorProducto);
          if (!val) continue;
          opcionesMap.set(val, (opcionesMap.get(val) || 0) + 1);
        }
        if (opcionesMap.size > 0) {
          const ordenadas = Array.from(opcionesMap.entries()).sort((a, b) => ordenarNatural(a[0], b[0]));
          const subTallasTxt = selTallas.size ? ` en talla(s) ${Array.from(selTallas).sort(ordenarNatural).join(", ")}` : "";
          bloquesHtml.push(`
            <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
              <div class="flex items-center justify-between">
                <span class="text-[10px] font-extrabold uppercase tracking-wider text-pink-800">${ETIQUETAS_NIVEL.color}${escaparHtml(subTallasTxt)}</span>
                ${selColores.size ? `<button type="button" data-clear-nivel="color" class="text-[10px] font-extrabold text-rose-600 cursor-pointer">Todos</button>` : ""}
              </div>
              <div class="flex flex-wrap gap-1.5">
                <button type="button" data-clear-nivel="color" class="px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer ${selColores.size === 0 ? "bg-pink-700 text-white" : "bg-white border border-slate-200 text-slate-700"}">Todos</button>
                ${ordenadas.map(([val, cnt]) => {
                  const act = selColores.has(val);
                  return `<button type="button" data-nivel="color" data-val="${encodeURIComponent(val)}" class="btn-chip-nivel px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer ${act ? "bg-pink-700 text-white" : "bg-white border border-slate-200 hover:bg-slate-100 text-slate-800"}">${escaparHtml(val)} (${cnt})</button>`;
                }).join("")}
              </div>
            </div>
          `);
          if (selColores.size > 0) poolCascada = poolCascada.filter((p) => selColores.has(normalizarNombreColor(p.colorProducto)));
        }
      } else if (nivel === "marca" && nodoActivo.usaMarca !== false) {
        const opcionesMap = new Map();
        for (const p of poolCascada) {
          const val = textoSeguro(p.marca).trim().toUpperCase();
          if (!val || val === "GENÉRICO") continue;
          opcionesMap.set(val, (opcionesMap.get(val) || 0) + 1);
        }
        if (opcionesMap.size > 0) {
          const ordenadas = Array.from(opcionesMap.entries()).sort((a, b) => ordenarNatural(a[0], b[0]));
          bloquesHtml.push(`
            <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
              <div class="flex items-center justify-between">
                <span class="text-[10px] font-extrabold uppercase tracking-wider text-sky-900">${ETIQUETAS_NIVEL.marca}</span>
                ${selMarcas.size ? `<button type="button" data-clear-nivel="marca" class="text-[10px] font-extrabold text-rose-600 cursor-pointer">Todas</button>` : ""}
              </div>
              <div class="flex flex-wrap gap-1.5">
                <button type="button" data-clear-nivel="marca" class="px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer ${selMarcas.size === 0 ? "bg-sky-800 text-white" : "bg-white border border-slate-200 text-slate-700"}">Todas</button>
                ${ordenadas.map(([val, cnt]) => {
                  const act = selMarcas.has(val);
                  return `<button type="button" data-nivel="marca" data-val="${encodeURIComponent(val)}" class="btn-chip-nivel px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer ${act ? "bg-sky-800 text-white" : "bg-white border border-slate-200 hover:bg-slate-100 text-slate-800"}">${escaparHtml(val)} (${cnt})</button>`;
                }).join("")}
              </div>
            </div>
          `);
          if (selMarcas.size > 0) poolCascada = poolCascada.filter((p) => selMarcas.has(textoSeguro(p.marca).trim().toUpperCase()));
        }
      }
    }

    subnivelesEl.innerHTML = bloquesHtml.join("");
  }

  if (usaCategoriasDinamicas) {
    root.querySelector("#nivelCategoriasTree").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-tree-cat]");
      if (!btn) return;
      const nuevaCat = decodeURIComponent(btn.dataset.treeCat || "");
      if (catArbolActiva !== nuevaCat) {
        catArbolActiva = nuevaCat;
        limpiarSeleccionSubniveles();
      }
      render();
    });

    root.querySelector("#subnivelesArbolTree").addEventListener("click", (e) => {
      const btnClear = e.target.closest("[data-clear-nivel]");
      if (btnClear) {
        const niv = btnClear.dataset.clearNivel;
        if (niv === "subcategoria") selSubcategorias.clear();
        else if (niv === "talla") { selTallas.clear(); selColores.clear(); }
        else if (niv === "color") selColores.clear();
        else if (niv === "marca") selMarcas.clear();
        render();
        return;
      }

      const btnRango = e.target.closest(".btn-rango-talla");
      if (btnRango) {
        const min = Number(btnRango.dataset.rangoMin);
        const max = Number(btnRango.dataset.rangoMax);
        const baseProds = obtenerProductosBasePorOrigenYProv();
        const nodoActivo = obtenerCategoriasCombinadas().find((c) => c.id === catArbolActiva);
        const tallasRango = Array.from(new Set(
          baseProds
            .filter((p) => productoPerteneceACategoriaNodo(p, nodoActivo))
            .map((p) => textoSeguro(p.talla).trim().toUpperCase())
            .filter((t) => { const n = parseFloat(t); return Number.isFinite(n) && n >= min && n <= max; })
        ));
        const yaEstanTodas = tallasRango.length > 0 && tallasRango.every((t) => selTallas.has(t));
        selTallas.clear();
        selColores.clear();
        if (!yaEstanTodas) tallasRango.forEach((t) => selTallas.add(t));
        render();
        return;
      }

      const btnChip = e.target.closest(".btn-chip-nivel");
      if (btnChip) {
        const niv = btnChip.dataset.nivel;
        const val = decodeURIComponent(btnChip.dataset.val || "");
        const setTarget = niv === "subcategoria" ? selSubcategorias : (niv === "talla" ? selTallas : (niv === "color" ? selColores : selMarcas));
        if (setTarget.has(val)) setTarget.delete(val);
        else setTarget.add(val);
        if (niv === "talla") selColores.clear();
        render();
      }
    });

    root.querySelector("#btnLimpiarArbolFiltros").addEventListener("click", () => {
      catArbolActiva = "";
      limpiarSeleccionSubniveles();
      render();
    });
  }

  /* ===== MODAL ORDEN DE FÁBRICA ===== */
  function actualizarResumenOrdenFabricaUI() {
    if (!ordenFabricaDraft) return;
    const { modelos } = ordenFabricaDraft;
    const totalPares = modelos.reduce((acc, m) => acc + m.tallas.reduce((s, t) => s + Number(t.pares || 0), 0), 0);
    const totalDescuadres = modelos.filter((m) => m.descuadre).length;
    root.querySelector("#resumenOrdenFabrica").innerHTML = `
      <span>Total pares a cargar: <strong class="font-mono-ve text-emerald-700">${totalPares} pares</strong></span>
      ${totalDescuadres > 0 ? `<span class="ml-2 px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px]">⚠️ ${totalDescuadres} descuadre(s) vs QTY</span>` : ""}
    `;
  }

  function renderModalOrdenFabrica() {
    if (!ordenFabricaDraft) return;
    const { file, modelos } = ordenFabricaDraft;
    root.querySelector("#titOrdenFabrica").textContent = `${textoSeguro(file?.name)} • ${modelos.length} modelo(s)`;
    actualizarResumenOrdenFabricaUI();
    const cont = root.querySelector("#listaOrdenFabrica");
    cont.innerHTML = modelos.map((m, mIdx) => {
      const paresMod = m.tallas.reduce((s, t) => s + Number(t.pares || 0), 0);
      return `
        <div class="p-3 rounded-xl border ${m.descuadre ? "bg-amber-50/60 border-amber-300" : "bg-slate-50 border-slate-200"} space-y-2.5" data-omidx="${mIdx}">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve text-xs font-extrabold px-2 py-0.5 rounded-lg bg-slate-950 text-white">${escaparHtml(m.codigoModelo)}</span>
              <span class="lbl-pares-mod text-[11px] font-extrabold text-emerald-800">${paresMod} pares</span>
              ${m.yaExiste ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900">✓ Registrado</span>` : `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-100 text-sky-900">Nuevo</span>`}
              ${m.descuadre ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-200 text-amber-950">⚠️ ${m.sumaPares} pares en tallas vs ${m.qtyReportado} en QTY</span>` : ""}
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
            <input type="text" value="${escaparHtml(m.marca)}" placeholder="Marca (ej. Nike, Adidas)" class="inp-om-marca bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-bold uppercase" />
            <input type="text" value="${escaparHtml(m.descripcion)}" placeholder="Modelo / Nombre *" class="inp-om-desc bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-bold" />
            <input type="text" value="${escaparHtml(m.colorProducto)}" placeholder="Color (ej. Blanco, Negro)" class="inp-om-color bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-bold uppercase" />
          </div>
          <div class="flex flex-wrap gap-1.5">
            ${m.tallas.map((t, tIdx) => `
              <div class="flex items-center gap-1 bg-white border border-violet-200 rounded-lg px-2 py-1 text-[11px]" data-otidx="${tIdx}">
                <span class="font-mono-ve font-extrabold text-violet-900">${escaparHtml(t.talla)}:</span>
                <input type="number" min="0" value="${t.pares}" class="inp-om-pares w-12 text-center font-mono-ve font-extrabold text-slate-900 bg-slate-50 border border-slate-200 rounded px-1 py-0.5" />
                <span class="text-[10px] text-slate-500">und</span>
              </div>
            `).join("")}
          </div>
        </div>
      `;
    }).join("");
  }

  root.querySelector("#listaOrdenFabrica").addEventListener("input", (e) => {
    if (!ordenFabricaDraft) return;
    const card = e.target.closest("[data-omidx]");
    if (!card) return;
    const m = ordenFabricaDraft.modelos[Number(card.dataset.omidx)];
    if (!m) return;
    if (e.target.classList.contains("inp-om-marca")) m.marca = e.target.value.trim().toUpperCase();
    else if (e.target.classList.contains("inp-om-desc")) {
      m.descripcion = e.target.value;
      const inf = inferirMarcaYColorDesdeNombre(m.descripcion);
      if (!m.marca && inf.marca && inf.marca !== "GENÉRICO") { m.marca = inf.marca; const inpM = card.querySelector(".inp-om-marca"); if (inpM && !inpM.value.trim()) inpM.value = m.marca; }
      if (!m.colorProducto && inf.color) { m.colorProducto = inf.color; const inpC = card.querySelector(".inp-om-color"); if (inpC && !inpC.value.trim()) inpC.value = m.colorProducto; }
    } else if (e.target.classList.contains("inp-om-color")) m.colorProducto = normalizarNombreColor(e.target.value);
    else if (e.target.classList.contains("inp-om-pares")) {
      const tWrap = e.target.closest("[data-otidx]");
      if (tWrap) {
        m.tallas[Number(tWrap.dataset.otidx)].pares = Math.max(0, parseInt(e.target.value, 10) || 0);
        const paresMod = m.tallas.reduce((s, t) => s + Number(t.pares || 0), 0);
        const lblMod = card.querySelector(".lbl-pares-mod");
        if (lblMod) lblMod.textContent = `${paresMod} pares`;
        actualizarResumenOrdenFabricaUI();
      }
    }
  });

  root.querySelector("#btnConfirmarOrdenFabrica").addEventListener("click", async () => {
    if (!ordenFabricaDraft || guardandoExcel) return;
    const { provNombre, provId, modelos, destinoStockExcel } = ordenFabricaDraft;
    const nuevosSinNombre = modelos.filter((m) => !m.yaExiste && !textoSeguro(m.descripcion).trim());
    if (nuevosSinNombre.length > 0 && !confirm(`Hay ${nuevosSinNombre.length} modelo(s) nuevo(s) sin nombre escrito. ¿Deseas guardarlos con su código como nombre?`)) return;

    const modoStock = root.querySelector("#selModoStockOrden").value;
    const esDestinoAlmacen = !usaDobleInventario || destinoStockExcel === "almacen";
    const campoStock = esDestinoAlmacen ? "stockAlmacen" : "stockPlanta";
    const totalParesPorCargar = modelos.reduce((acc, m) => acc + m.tallas.reduce((s, t) => s + Number(t.pares || 0), 0), 0);

    const auth = await solicitarAutorizacionPin(state, {
      modulo: "catalogo",
      accion: `Cargar Orden de Fábrica (${totalParesPorCargar} pares)`,
      detalle: `Proveedor: ${provNombre} • Destino: ${esDestinoAlmacen ? lblAlmTitulo : lblPlaTitulo}`,
      permitirLote: true
    });
    if (!auth.autorizado) return;

    guardandoExcel = true;
    const btn = root.querySelector("#btnConfirmarOrdenFabrica");
    btn.disabled = true; btn.textContent = "Guardando pares...";

    try {
      const operaciones = [], cambiosAud = [], coloresUsados = [];
      const colRef = refs.catalogo();
      for (const m of modelos) {
        const descFinal = textoSeguro(m.descripcion).trim() || `MODELO ${m.codigoModelo}`;
        const marcaFinal = textoSeguro(m.marca).trim().toUpperCase() || "GENÉRICO";
        const colorFinal = normalizarNombreColor(m.colorProducto || "");
        if (colorFinal) coloresUsados.push(colorFinal);

        for (const t of m.tallas) {
          const pares = Math.max(0, Number(t.pares || 0));
          if (pares <= 0) continue;
          const codigoVariante = `${m.codigoModelo}-T${t.talla}`;
          const targetId = limpiarDocId(`${provId}__${limpiarDocId(m.codigoModelo)}__T_${t.talla}`);
          const prev = productos.find((p) => p.id === targetId || textoSeguro(p.codigo).toUpperCase() === codigoVariante);
          const stockPrev = Number(prev?.[campoStock] || 0);
          const nuevoStock = modoStock === "sumar" ? stockPrev + pares : pares;
          if (stockPrev !== nuevoStock && cambiosAud.length < 30) {
            cambiosAud.push({ campo: `${codigoVariante} (${descFinal}${colorFinal ? ` • ${colorFinal}` : ""})`, antes: `${stockPrev} und`, despues: `${nuevoStock} und (+${pares})` });
          }
          const payload = {
            codigo: prev?.codigo || codigoVariante, descripcion: descFinal, categoria: prev?.categoria || m.categoria || "ZAPATOS",
            marca: marcaFinal, talla: t.talla, colorProducto: colorFinal, proveedor: provNombre, proveedorId: provId,
            [campoStock]: nuevoStock, activoParaFactura: true, actualizadoEn: serverTimestamp()
          };
          if (esDestinoAlmacen) payload.stockInicialCiclo = nuevoStock > stockPrev ? nuevoStock : Math.max(Number(prev?.stockInicialCiclo || 0), nuevoStock);
          if (!prev) { payload.costoUsd = 0; payload.precioVentaFijoUsd = 0; payload.precioVentaUsdt = 0; payload.precioVentaBcvUsd = 0; payload.precioVentaEurBcv = 0; payload.stockPlanta = esDestinoAlmacen ? 0 : nuevoStock; payload.stockAlmacen = esDestinoAlmacen ? nuevoStock : 0; payload.plantaSinStock = false; payload.contado = false; payload.ubicacion = ""; }
          operaciones.push({ id: prev?.id || targetId, payload });
        }
      }
      if (!operaciones.length) return alert("No hay tallas con pares mayores a 0 para cargar.");
      await setDoc(doc(refs.proveedores(), provId), { id: provId, nombre: provNombre, ultimaActualizacionIso: obtenerFechaLocalIso(), actualizadoEn: serverTimestamp() }, { merge: true });
      for (let i = 0; i < operaciones.length; i += 400) {
        const batch = writeBatch(db);
        for (const op of operaciones.slice(i, i + 400)) batch.set(doc(colRef, op.id), op.payload, { merge: true });
        await batch.commit();
      }
      await recordarColoresEnEmpresa(coloresUsados);
      await registrarEventoAuditoria(state, {
        modulo: "catalogo", categoria: "inventario", accion: `Orden de Fábrica cargada (${totalParesPorCargar} pares)`,
        resumen: `Proveedor: ${provNombre} • ${operaciones.length} variante(s) actualizadas.`,
        entidadId: provId, entidadCodigo: provNombre, entidadNombre: `${totalParesPorCargar} pares`,
        cambios: cambiosAud, loteId: `LOTE-FAB-${Date.now()}`, loteTotal: operaciones.length, firmante: auth.firmante
      });
      cerrarTodosModales(); panelProv.classList.add("hidden");
      alert(`✓ Pedido cargado: ${operaciones.length} variante(s) (${totalParesPorCargar} pares).`);
    } catch (err) { alert("Error guardando orden: " + err.message); }
    finally { guardandoExcel = false; if (root.isConnected) { btn.disabled = false; btn.textContent = "✓ Confirmar y Cargar Pares al Inventario"; } }
  });

  /* ===== MODAL CONSTRUCTOR DE CATEGORÍAS (CON CASILLAS PREGUNTONAS) ===== */
  function renderModalEditorFiltros() {
    if (!draftConfigFiltros) return;
    const contCats = root.querySelector("#listaEditorCategorias");
    const contRangos = root.querySelector("#listaEditorRangos");

    if (!draftConfigFiltros.categorias.length) {
      contCats.innerHTML = `<div class="p-4 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-center text-xs font-bold text-slate-500">Tu esqueleto está limpio. Pulsa <strong>+ Nueva Categoría</strong> arriba para crear la primera (ej. Zapatos, Relojes, Carteras, Perfumes).</div>`;
    } else {
      contCats.innerHTML = draftConfigFiltros.categorias.map((cat, cIdx) => {
        return `
          <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5 overflow-hidden" data-ecat-idx="${cIdx}">
            <div class="flex items-center gap-2 min-w-0">
              <input type="text" value="${escaparHtml(cat.nombre)}" placeholder="Nombre de categoría (ej: Zapatos, Relojes...)" class="inp-ecat-nombre flex-1 min-w-0 w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-extrabold text-slate-900" />
              <button type="button" class="btn-rm-ecat px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-extrabold cursor-pointer shrink-0">✕</button>
            </div>

            <div class="flex flex-wrap items-center gap-3 text-[11px] font-bold text-slate-800 pt-0.5">
              <label class="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" data-campo="usaMarca" class="chk-ecat-campo" ${cat.usaMarca ? "checked" : ""} /> Marca</label>
              <label class="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" data-campo="usaColor" class="chk-ecat-campo" ${cat.usaColor ? "checked" : ""} /> Color</label>
              <label class="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" data-campo="usaTalla" class="chk-ecat-campo" ${cat.usaTalla ? "checked" : ""} /> Talla / Medida</label>
              <label class="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" data-campo="usaFoto" class="chk-ecat-campo" ${cat.usaFoto ? "checked" : ""} /> Foto</label>
            </div>

            ${cat.usaTalla ? `
              <div class="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-200/80">
                <span class="text-[10px] font-extrabold uppercase text-violet-800">Tipo de talla:</span>
                <select class="sel-ecat-tipotalla bg-white border border-violet-300 rounded-lg px-2 py-1 text-[11px] font-extrabold text-slate-900">
                  <option value="calzado" ${cat.tipoTalla === "calzado" ? "selected" : ""}>Calzado (35–45)</option>
                  <option value="ropa" ${cat.tipoTalla === "ropa" ? "selected" : ""}>Ropa (XS–XXL)</option>
                  <option value="libre" ${cat.tipoTalla === "libre" ? "selected" : ""}>Medida libre (ej: 40mm, 100ml)</option>
                </select>
              </div>
            ` : ""}
          </div>
        `;
      }).join("");
    }

    contRangos.innerHTML = draftConfigFiltros.rangosTalla.length
      ? draftConfigFiltros.rangosTalla.map((r, rIdx) => `
          <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2 sm:space-y-0 sm:flex sm:items-center sm:gap-2" data-erango-idx="${rIdx}">
            <div class="flex items-center gap-2 flex-1 min-w-0">
              <input type="text" value="${escaparHtml(r.nombre)}" placeholder="Etiqueta (ej. 35 – 40)" class="inp-erango-nom flex-1 min-w-0 w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-bold" />
              <button type="button" class="btn-rm-erango sm:hidden px-2 py-1 rounded-lg bg-rose-50 text-rose-700 text-xs font-extrabold cursor-pointer shrink-0">✕</button>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <span class="text-[10px] font-bold text-slate-500">De</span>
              <input type="number" step="0.5" value="${r.min}" class="inp-erango-min w-16 bg-white border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-mono-ve font-bold text-center" />
              <span class="text-[10px] font-bold text-slate-500">a</span>
              <input type="number" step="0.5" value="${r.max}" class="inp-erango-max w-16 bg-white border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-mono-ve font-bold text-center" />
              <button type="button" class="btn-rm-erango hidden sm:inline-flex px-2 py-1 rounded-lg bg-rose-50 text-rose-700 text-xs font-extrabold cursor-pointer shrink-0">✕</button>
            </div>
          </div>
        `).join("")
      : `<div class="text-[11px] text-slate-400 font-bold text-center py-2">Sin rangos configurados.</div>`;
  }

  root.querySelector("#btnEditarFiltros")?.addEventListener("click", () => {
    draftConfigFiltros = {
      categorias: obtenerCategoriasCombinadas().map((c) => ({ ...c })),
      rangosTalla: configFiltros.rangosTalla.map((r) => ({ ...r }))
    };
    renderModalEditorFiltros();
    modalEditorFiltros.classList.remove("hidden");
  });

  root.querySelector("#btnAddCategoriaEditor").addEventListener("click", () => {
    if (!draftConfigFiltros) return;
    draftConfigFiltros.categorias.push(normalizarNodoCategoria({
      id: `CAT_${Date.now()}`,
      nombre: "",
      usaMarca: true,
      usaColor: true,
      usaTalla: false,
      tipoTalla: "ninguna",
      usaFoto: true
    }));
    renderModalEditorFiltros();
    const inputs = root.querySelectorAll(".inp-ecat-nombre");
    inputs[inputs.length - 1]?.focus();
  });

  root.querySelector("#btnAddRangoEditor").addEventListener("click", () => {
    if (!draftConfigFiltros) return;
    draftConfigFiltros.rangosTalla.push({ id: `r_${Date.now()}`, nombre: "36 – 41", min: 36, max: 41 });
    renderModalEditorFiltros();
  });

  root.querySelector("#listaEditorCategorias").addEventListener("input", (e) => {
    const card = e.target.closest("[data-ecat-idx]");
    if (!card || !draftConfigFiltros) return;
    const idx = Number(card.dataset.ecatIdx);
    if (e.target.classList.contains("inp-ecat-nombre")) {
      draftConfigFiltros.categorias[idx].nombre = e.target.value;
      const cleanId = textoSeguro(e.target.value).trim().toUpperCase();
      if (cleanId) draftConfigFiltros.categorias[idx].id = cleanId;
    }
  });

  root.querySelector("#listaEditorCategorias").addEventListener("change", (e) => {
    const card = e.target.closest("[data-ecat-idx]");
    if (!card || !draftConfigFiltros) return;
    const cat = draftConfigFiltros.categorias[Number(card.dataset.ecatIdx)];
    if (!cat) return;

    if (e.target.classList.contains("chk-ecat-campo")) {
      const campo = e.target.dataset.campo;
      cat[campo] = e.target.checked;
      if (campo === "usaTalla") {
        cat.tipoTalla = cat.usaTalla ? (inferirTipoTallaPorNombre(cat.nombre) !== "ninguna" ? inferirTipoTallaPorNombre(cat.nombre) : "calzado") : "ninguna";
        cat.incluyeSubcategoriasZapato = cat.tipoTalla === "calzado";
      }
      cat.niveles = construirNivelesDesdeCasillas(cat);
      renderModalEditorFiltros();
    } else if (e.target.classList.contains("sel-ecat-tipotalla")) {
      cat.tipoTalla = e.target.value;
      cat.incluyeSubcategoriasZapato = cat.tipoTalla === "calzado";
    }
  });

  root.querySelector("#listaEditorCategorias").addEventListener("click", (e) => {
    const card = e.target.closest("[data-ecat-idx]");
    if (!card || !draftConfigFiltros) return;
    if (e.target.closest(".btn-rm-ecat")) {
      draftConfigFiltros.categorias.splice(Number(card.dataset.ecatIdx), 1);
      renderModalEditorFiltros();
    }
  });

  root.querySelector("#listaEditorRangos").addEventListener("input", (e) => {
    const row = e.target.closest("[data-erango-idx]");
    if (!row || !draftConfigFiltros) return;
    const r = draftConfigFiltros.rangosTalla[Number(row.dataset.erangoIdx)];
    if (e.target.classList.contains("inp-erango-nom")) r.nombre = e.target.value;
    else if (e.target.classList.contains("inp-erango-min")) r.min = parseFloat(e.target.value) || 0;
    else if (e.target.classList.contains("inp-erango-max")) r.max = parseFloat(e.target.value) || 0;
  });

  root.querySelector("#listaEditorRangos").addEventListener("click", (e) => {
    const row = e.target.closest("[data-erango-idx]");
    if (row && draftConfigFiltros && e.target.closest(".btn-rm-erango")) {
      draftConfigFiltros.rangosTalla.splice(Number(row.dataset.erangoIdx), 1);
      renderModalEditorFiltros();
    }
  });

  root.querySelector("#btnGuardarConfigFiltros").addEventListener("click", async () => {
    if (!draftConfigFiltros) return;
    const btn = root.querySelector("#btnGuardarConfigFiltros");
    const limpias = draftConfigFiltros.categorias
      .filter((c) => textoSeguro(c.nombre).trim().length > 0)
      .map((c) => normalizarNodoCategoria({
        ...c,
        id: textoSeguro(c.nombre).trim().toUpperCase(),
        niveles: construirNivelesDesdeCasillas(c)
      }));

    const configFinal = {
      categorias: limpias,
      rangosTalla: draftConfigFiltros.rangosTalla
    };

    btn.disabled = true; btn.textContent = "Guardando...";
    try {
      await setDoc(refs.empresaRef, { configFiltrosCatalogo: configFinal, actualizadoEn: serverTimestamp() }, { merge: true });
      configFiltros = clonarConfigFiltros(configFinal);
      if (state.empresa) state.empresa.configFiltrosCatalogo = configFiltros;
      catArbolActiva = ""; limpiarSeleccionSubniveles(); cerrarTodosModales(); render();
    } catch (err) {
      alert("Error guardando categorías: " + err.message);
    } finally {
      btn.disabled = false; btn.textContent = "✓ Guardar Categorías";
    }
  });

  function renderSelectorModoExcel() {
    selectorModoExcelEl.querySelectorAll(".btn-modo-excel").forEach((btn) => {
      const activo = btn.dataset.modo === modoCargaExcel;
      btn.className = activo ? "btn-modo-excel p-2 rounded-xl border-2 text-left cursor-pointer transition bg-slate-950 text-white border-slate-950" : "btn-modo-excel p-2 rounded-xl border text-left cursor-pointer transition bg-white text-slate-700 border-slate-300 hover:border-slate-500";
    });
  }

  selectorModoExcelEl.addEventListener("click", (e) => { const btn = e.target.closest(".btn-modo-excel"); if (btn) { modoCargaExcel = btn.dataset.modo || "normal"; modoCargaEditadoManual = true; renderSelectorModoExcel(); } });

  function obtenerUbicacionesUnicas() {
    const set = new Set();
    for (const u of ubicacionesGuardadas) { const n = normalizarUbicacion(u); if (n) set.add(n); }
    for (const p of productos) { const n = normalizarUbicacion(p?.ubicacion); if (n) set.add(n); }
    return Array.from(set).sort(ordenarNatural);
  }

  function contarProductosPorUbicacion() {
    const conteo = new Map();
    let sinUbic = 0;
    const provSel = usaDobleInventario ? provFilterEl.value : "";
    for (const p of productos) {
      if (!p || (provSel && textoSeguro(p.proveedor) !== provSel)) continue;
      const u = normalizarUbicacion(p.ubicacion);
      if (!u) sinUbic++; else conteo.set(u, (conteo.get(u) || 0) + 1);
    }
    return { conteo, sinUbic };
  }

  async function guardarListaUbicacionesEmpresa(nuevaLista) {
    const limpia = Array.from(new Set(nuevaLista.map(normalizarUbicacion).filter(Boolean))).sort(ordenarNatural);
    await setDoc(refs.empresaRef, { ubicacionesAlmacen: limpia, actualizadoEn: serverTimestamp() }, { merge: true });
    ubicacionesGuardadas = limpia;
    if (state.empresa) state.empresa.ubicacionesAlmacen = limpia;
  }

  async function crearUbicacionSiNoExiste(nombreRaw) {
    const nombre = normalizarUbicacion(nombreRaw);
    if (!nombre || nombre.length < 2) throw new Error("Escribe un nombre de ubicación válido.");
    const actuales = obtenerUbicacionesUnicas();
    if (!actuales.includes(nombre)) await guardarListaUbicacionesEmpresa([...actuales, nombre]);
    return nombre;
  }

  async function moverProductosAUbicacion(idsArray, destinoRaw) {
    if (guardandoUbic) return false;
    const ids = Array.from(new Set(idsArray.filter(Boolean)));
    if (!ids.length) return false;
    const destino = normalizarUbicacion(destinoRaw);
    guardandoUbic = true;
    try {
      if (destino) { const actuales = obtenerUbicacionesUnicas(); if (!actuales.includes(destino)) await guardarListaUbicacionesEmpresa([...actuales, destino]); }
      const colRef = refs.catalogo();
      for (let i = 0; i < ids.length; i += 400) {
        const batch = writeBatch(db);
        for (const pid of ids.slice(i, i + 400)) batch.set(doc(colRef, pid), { ubicacion: destino, actualizadoEn: serverTimestamp() }, { merge: true });
        await batch.commit();
      }
      const idSet = new Set(ids);
      for (const p of productos) if (idSet.has(p.id)) p.ubicacion = destino;
      seleccionados.clear(); modoSeleccion = false; poblarFiltros(); render();
      return true;
    } catch (err) { alert("No se pudo mover la ubicación: " + err.message); return false; }
    finally { guardandoUbic = false; }
  }

  function cerrarTodosModales() {
    [modalDetalleModelo, modalCrearUbic, modalMoverUbic, modalAnadirProds, modalColoresExcel, modalProdManual, modalEditorFiltros, modalOrdenFabrica].forEach((m) => m?.classList.add("hidden"));
    modeloModalClave = "";
    cargaColoresPendiente = null;
    ordenFabricaDraft = null;
    productoEditandoId = null;
    modeloEditandoCorrida = null;
    draftConfigFiltros = null;
    root.querySelector("#panelNuevaCatRapida")?.classList.add("hidden");
    root.querySelector("#progExcelWrap")?.classList.add("hidden");
  }

  root.querySelectorAll(".btn-cerrar-modal").forEach((b) => b.addEventListener("click", cerrarTodosModales));
  [modalDetalleModelo, modalCrearUbic, modalMoverUbic, modalAnadirProds, modalColoresExcel, modalProdManual, modalEditorFiltros, modalOrdenFabrica].forEach((m) => {
    m?.addEventListener("click", (e) => { if (e.target === m) cerrarTodosModales(); });
  });

  /* ===== CREADOR RÁPIDO DE CATEGORÍA PREGUNTONA DENTRO DEL MODAL "+ NUEVO" ===== */
  const panelQuickCat = root.querySelector("#panelNuevaCatRapida");
  const chkQuickTalla = root.querySelector("#chkQuickCatTalla");
  const wrapQuickTipoTalla = root.querySelector("#wrapQuickTipoTalla");

  root.querySelector("#btnToggleNuevaCatRapida")?.addEventListener("click", () => {
    const abrir = panelQuickCat.classList.contains("hidden");
    panelQuickCat.classList.toggle("hidden", !abrir);
    if (abrir) {
      root.querySelector("#inpQuickCatNombre").value = "";
      root.querySelector("#chkQuickCatMarca").checked = true;
      root.querySelector("#chkQuickCatColor").checked = true;
      chkQuickTalla.checked = false;
      root.querySelector("#chkQuickCatFoto").checked = true;
      wrapQuickTipoTalla.classList.add("hidden");
      root.querySelector("#inpQuickCatNombre").focus();
    }
  });

  chkQuickTalla?.addEventListener("change", () => {
    wrapQuickTipoTalla.classList.toggle("hidden", !chkQuickTalla.checked);
  });

  root.querySelector("#btnCancelarQuickCat")?.addEventListener("click", () => {
    panelQuickCat.classList.add("hidden");
  });

  root.querySelector("#btnGuardarQuickCat")?.addEventListener("click", async () => {
    const nombre = textoSeguro(root.querySelector("#inpQuickCatNombre").value).trim();
    if (!nombre) return alert("Escribe el nombre de la categoría.");
    const id = nombre.toUpperCase();
    const usaMarca = Boolean(root.querySelector("#chkQuickCatMarca").checked);
    const usaColor = Boolean(root.querySelector("#chkQuickCatColor").checked);
    const usaTalla = Boolean(chkQuickTalla.checked);
    const tipoTalla = usaTalla ? (root.querySelector("#selQuickTipoTalla").value || "calzado") : "ninguna";
    const usaFoto = Boolean(root.querySelector("#chkQuickCatFoto").checked);

    const nuevoNodo = normalizarNodoCategoria({
      id,
      nombre: nombre.charAt(0).toUpperCase() + nombre.slice(1).toLowerCase(),
      usaMarca, usaColor, usaTalla, tipoTalla, usaFoto,
      niveles: construirNivelesDesdeCasillas({ usaTalla, usaColor, usaMarca })
    });

    const actuales = obtenerCategoriasCombinadas().filter((c) => normalizarTexto(c.id) !== normalizarTexto(id));
    const configNueva = {
      categorias: [...actuales, nuevoNodo],
      rangosTalla: configFiltros.rangosTalla
    };

    try {
      await setDoc(refs.empresaRef, { configFiltrosCatalogo: configNueva, actualizadoEn: serverTimestamp() }, { merge: true });
      configFiltros = clonarConfigFiltros(configNueva);
      if (state.empresa) state.empresa.configFiltrosCatalogo = configFiltros;
      root.querySelector("#pmCategoria").value = nuevoNodo.id;
      panelQuickCat.classList.add("hidden");
      renderChipsCategoriaModal();
      renderArbolFiltros();
    } catch (err) {
      alert("No se pudo crear la categoría: " + err.message);
    }
  });

  /* ===== MODAL DE PRODUCTO (SE ADAPTA A CATEGORÍAS DINÁMICAS VS. CLÁSICO REPUESTOS) ===== */
  function actualizarPreviewPreciosManual() {
    const costo = Math.max(0, parseFloat(root.querySelector("#pmCostoUsd").value || "0") || 0);
    const fijo = Math.max(0, parseFloat(root.querySelector("#pmPrecioVentaFijo").value || "0") || 0);
    const lblDetal = root.querySelector("#pmLblPreviewDetal");
    if (usaPrecioDirecto) {
      const bcvPreview = fijo > 0 ? fijo + recargoBcv : 0;
      const eurPreview = fijo > 0 ? fijo + recargoEur : 0;
      const bajoCosto = fijo > 0 && costo > 0 && fijo < costo;
      lblDetal.innerHTML = fijo > 0
        ? `BCV (+$${recargoBcv}): <strong class="font-mono-ve text-sky-900">$${bcvPreview.toFixed(2)}</strong> • EUR (+€${recargoEur}): <strong class="font-mono-ve text-violet-900">€${eurPreview.toFixed(2)}</strong>${bajoCosto ? ` • <span class="text-rose-700 font-extrabold">⚠️ Venta &lt; Costo</span>` : ""}`
        : `Ingresa el precio Venta USDT ($)`;
      return;
    }
    lblDetal.innerHTML = fijo > 0
      ? `Detal (Fijo): <strong id="pmPreviewDetal" class="font-mono-ve text-indigo-900">$${fijo.toFixed(2)}</strong>`
      : `Detal (×${fDetal}): <strong id="pmPreviewDetal" class="font-mono-ve text-slate-950">$${(costo * fDetal).toFixed(2)}</strong>`;
    root.querySelector("#pmPreviewMayor").textContent = `$${(costo * fMayor).toFixed(2)}`;
  }

  root.querySelector("#pmCostoUsd").addEventListener("input", actualizarPreviewPreciosManual);
  root.querySelector("#pmPrecioVentaFijo").addEventListener("input", actualizarPreviewPreciosManual);

  function renderChipsCategoriaModal() {
    if (!usaCategoriasDinamicas) return;

    const catActual = textoSeguro(root.querySelector("#pmCategoria").value).trim().toUpperCase();
    const cfgCat = resolverConfigCategoria(catActual);

    // Mostrar/ocultar campo Marca según la casilla de la categoría
    const wrapMarca = root.querySelector("#wrapPmMarca");
    const wrapDesc = root.querySelector("#wrapPmDescripcion");
    if (wrapMarca && wrapDesc) {
      wrapMarca.classList.toggle("hidden", !cfgCat.usaMarca);
      wrapDesc.className = cfgCat.usaMarca ? "sm:col-span-7" : "sm:col-span-12";
    }

    const lblBadge = root.querySelector("#lblTipoTallaCat");
    if (lblBadge) {
      const partes = [];
      if (cfgCat.usaMarca) partes.push("Marca");
      if (cfgCat.usaColor) partes.push("Color");
      if (cfgCat.usaTalla) {
        partes.push(cfgCat.tipoTalla === "calzado" ? "Tallas 35–45" : (cfgCat.tipoTalla === "ropa" ? "Tallas XS–XXL" : "Medida libre"));
      }
      lblBadge.textContent = partes.length ? partes.join(" · ") : "Artículo simple";
      lblBadge.className = cfgCat.usaTalla
        ? "text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-100 text-violet-900"
        : "text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-200 text-slate-700";
    }

    const cont = root.querySelector("#chipsCatModalProd");
    const catsDisponibles = obtenerCategoriasCombinadas();
    if (cont) {
      cont.innerHTML = catsDisponibles.length
        ? catsDisponibles.map((c) => {
            const act = normalizarTexto(catActual) === normalizarTexto(c.id);
            return `
              <button type="button" data-pmcat="${escaparHtml(c.id)}" class="btn-pick-pmcat px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold cursor-pointer transition ${
                act ? "bg-slate-950 text-white shadow-xs" : "bg-slate-100 hover:bg-slate-200 text-slate-700"
              }">
                ${escaparHtml(c.nombre)}
              </button>
            `;
          }).join("")
        : `<span class="text-[11px] text-slate-500 font-semibold">Pulsa <strong>+ Nueva Categoría</strong> arriba para crear tu primera categoría con sus casillas.</span>`;
    }

    if (modoModalProd === "editar_unico") {
      root.querySelector("#wrapPmTallaUnico")?.classList.toggle("hidden", !cfgCat.usaTalla && !root.querySelector("#pmTalla").value.trim());
      root.querySelector("#wrapPmColorUnico")?.classList.toggle("hidden", !cfgCat.usaColor && !root.querySelector("#pmColor").value.trim());
    } else {
      const btnAddCol = root.querySelector("#btnAddBloqueColor");
      const wrapLote = root.querySelector("#wrapModoLote");
      if (!cfgCat.usaColor && !cfgCat.usaTalla) {
        wrapLote.classList.add("hidden");
      } else {
        wrapLote.classList.remove("hidden");
        btnAddCol.classList.toggle("hidden", !cfgCat.usaColor);
        root.querySelector("#titBloquesColor").textContent = cfgCat.usaColor
          ? (cfgCat.usaTalla ? "2. Colores y Tallas que manejas" : "2. Colores del producto")
          : "2. Tallas / Medidas del producto";
        root.querySelector("#subBloquesColor").textContent = cfgCat.usaColor
          ? (cfgCat.usaTalla ? "Marca las tallas para cada color. Puedes agregar varios colores." : "Elige o escribe los colores disponibles.")
          : "Marca o escribe las tallas/medidas disponibles para este modelo.";
        renderBloquesColorLote();
      }
    }
  }

  function obtenerTallasDeBloque(b, cfgCat) {
    if (!cfgCat.usaTalla) return [];
    if (cfgCat.tipoTalla === "libre") {
      return Array.from(new Set(
        textoSeguro(b.tallasLibresTxt)
          .split(/[,;\n]+/)
          .map((x) => x.trim().toUpperCase())
          .filter(Boolean)
      ));
    }
    return Array.from(b.tallas).sort(ordenarNatural);
  }

  function actualizarResumenVariantesLote() {
    const resEl = root.querySelector("#resumenVariantesLote");
    if (!resEl || !usaCategoriasDinamicas) return;
    const cfgCat = resolverConfigCategoria(root.querySelector("#pmCategoria").value);

    if (modoModalProd === "editar_corrida") {
      let activarCnt = 0, desactivarCnt = 0, nuevasCnt = 0;
      for (const b of bloquesColorLote) {
        const existentes = b.existentesPorTalla || new Map();
        const tallasB = obtenerTallasDeBloque(b, cfgCat);
        if (!cfgCat.usaTalla) {
          if (existentes.size === 0) nuevasCnt++; else activarCnt++;
        } else {
          const setB = new Set(tallasB);
          for (const t of tallasB) { if (!existentes.has(t)) nuevasCnt++; else activarCnt++; }
          for (const [tOld] of existentes.entries()) { if (tOld !== "__UNICA__" && !setB.has(tOld)) desactivarCnt++; }
        }
      }
      const partes = [];
      if (nuevasCnt > 0) partes.push(`+${nuevasCnt} nueva(s) en 0`);
      if (activarCnt > 0) partes.push(`${activarCnt} activa(s)`);
      if (desactivarCnt > 0) partes.push(`${desactivarCnt} pausada(s) en futuras facturas (conserva stock previo)`);
      resEl.textContent = partes.length ? `Resumen de corrida: ${partes.join(" • ")}.` : "Selecciona las tallas activas.";
      return;
    }

    let totalVar = 0;
    for (const b of bloquesColorLote) {
      totalVar += cfgCat.usaTalla ? obtenerTallasDeBloque(b, cfgCat).length : 1;
    }

    if (cfgCat.usaTalla && totalVar === 0) {
      resEl.className = "p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-[11px] font-bold text-amber-950";
      resEl.textContent = cfgCat.tipoTalla === "libre"
        ? "⚠️ Escribe al menos una medida separada por coma (ej: 40mm, 42mm)."
        : "⚠️ Selecciona al menos una talla para crear el producto.";
    } else {
      resEl.className = "p-2.5 rounded-xl bg-emerald-50/70 border border-emerald-200 text-[11px] font-bold text-emerald-950";
      resEl.textContent = `✓ Se crearán ${totalVar} variante(s) exacta(s).`;
    }
  }

  function renderBloquesColorLote() {
    const cont = root.querySelector("#listaBloquesColorLote");
    if (!cont || !usaCategoriasDinamicas) return;
    const cfgCat = resolverConfigCategoria(root.querySelector("#pmCategoria").value);
    const tallasLista = obtenerTallasPorTipo(cfgCat.tipoTalla);
    const todosColores = obtenerColoresDisponiblesCatalogo();

    if (!cfgCat.usaColor && bloquesColorLote.length > 1) {
      bloquesColorLote = [bloquesColorLote[0]];
    }

    cont.innerHTML = bloquesColorLote.map((b, bIdx) => {
      const colorNorm = normalizarNombreColor(b.color);
      const existentes = b.existentesPorTalla || new Map();

      let atajosHtml = "";
      if (cfgCat.usaTalla && cfgCat.tipoTalla === "calzado") {
        atajosHtml = `
          <div class="flex flex-wrap items-center gap-1">
            <button type="button" data-bidx="${bIdx}" data-preset-t="35-40" class="btn-preset-talla px-2 py-0.5 rounded-lg bg-violet-50 border border-violet-200 hover:bg-violet-100 text-violet-900 text-[10px] font-extrabold cursor-pointer">35–40</button>
            <button type="button" data-bidx="${bIdx}" data-preset-t="40-45" class="btn-preset-talla px-2 py-0.5 rounded-lg bg-violet-50 border border-violet-200 hover:bg-violet-100 text-violet-900 text-[10px] font-extrabold cursor-pointer">40–45</button>
            <button type="button" data-bidx="${bIdx}" data-preset-t="todas" class="btn-preset-talla px-2 py-0.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[10px] font-extrabold cursor-pointer">35–45</button>
            <button type="button" data-bidx="${bIdx}" data-preset-t="ninguna" class="btn-preset-talla px-2 py-0.5 rounded-lg bg-white border border-slate-200 text-rose-600 text-[10px] font-bold cursor-pointer">Limpiar</button>
          </div>
        `;
      } else if (cfgCat.usaTalla && cfgCat.tipoTalla === "ropa") {
        atajosHtml = `
          <div class="flex flex-wrap items-center gap-1">
            <button type="button" data-bidx="${bIdx}" data-preset-t="todas" class="btn-preset-talla px-2 py-0.5 rounded-lg bg-sky-50 border border-sky-200 hover:bg-sky-100 text-sky-900 text-[10px] font-extrabold cursor-pointer">Todas (XS–XXL)</button>
            <button type="button" data-bidx="${bIdx}" data-preset-t="ninguna" class="btn-preset-talla px-2 py-0.5 rounded-lg bg-white border border-slate-200 text-rose-600 text-[10px] font-bold cursor-pointer">Limpiar</button>
          </div>
        `;
      }

      let bloqueTallasHtml = "";
      if (cfgCat.usaTalla && cfgCat.tipoTalla === "libre") {
        bloqueTallasHtml = `
          <div class="space-y-1 pt-1">
            <label class="text-[10px] font-extrabold uppercase text-slate-500 block">Medidas / Tallas (separadas por coma)</label>
            <input type="text" data-bidx="${bIdx}" value="${escaparHtml(b.tallasLibresTxt || "")}" placeholder="Ej: 40MM, 42MM o 50ML, 100ML" class="inp-tallas-libres w-full bg-white border border-slate-300 focus:border-slate-950 rounded-xl px-3 py-2 text-xs font-mono-ve font-extrabold uppercase outline-none" />
          </div>
        `;
      } else if (cfgCat.usaTalla && tallasLista.length) {
        bloqueTallasHtml = `
          <div class="space-y-1.5 pt-1">
            <div class="flex flex-wrap items-center justify-between gap-1.5">
              <span class="text-[10px] font-extrabold uppercase text-slate-500">Tallas (${b.tallas.size}):</span>
              ${atajosHtml}
            </div>
            <div class="flex flex-wrap gap-1.5">
              ${tallasLista.map((t) => {
                const sel = b.tallas.has(t);
                const exObj = existentes.get(t);
                const stPrev = exObj ? Math.max(0, Number(exObj.stockAlmacen || 0)) : 0;
                return `
                  <button type="button" data-bidx="${bIdx}" data-talla="${t}" class="btn-toggle-talla-lote min-w-[42px] px-2.5 py-1.5 rounded-xl border font-mono-ve text-xs font-extrabold cursor-pointer transition ${
                    sel
                      ? "bg-slate-950 border-slate-950 text-white shadow-xs"
                      : (stPrev > 0 ? "bg-amber-50 border-amber-300 text-amber-900" : "bg-white border-slate-300 hover:border-slate-900 text-slate-700")
                  }">
                    ${t}${stPrev > 0 ? `<span class="text-[9px] font-sans ml-0.5 ${sel ? "text-emerald-300" : "text-amber-700"}">(${stPrev})</span>` : ""}
                  </button>
                `;
              }).join("")}
            </div>
          </div>
        `;
      }

      const dropdownColoresHtml = cfgCat.usaColor && b.menuAbierto
        ? `
          <div class="p-2 rounded-xl bg-white border border-slate-300 shadow-lg max-h-40 overflow-y-auto flex flex-wrap gap-1.5">
            ${todosColores.map((c) => {
              const act = colorNorm === c;
              return `
                <button type="button" data-bidx="${bIdx}" data-col="${encodeURIComponent(c)}" class="btn-pick-color-drop px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer transition ${
                  act ? "bg-slate-950 text-white" : "bg-slate-100 hover:bg-slate-200 text-slate-800"
                }">
                  ${escaparHtml(c)}
                </button>
              `;
            }).join("")}
          </div>
        `
        : "";

      const campoColorHtml = cfgCat.usaColor
        ? `
          <div class="flex items-center justify-between gap-2">
            <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-600">Color #${bIdx + 1}${b.esExistente ? " (Registrado)" : ""}</span>
            ${bloquesColorLote.length > 1 && !b.esExistente ? `<button type="button" data-bidx="${bIdx}" class="btn-rm-bloque-color text-[11px] font-extrabold text-rose-600 hover:underline cursor-pointer">Quitar</button>` : ""}
          </div>
          <div class="flex items-center gap-1.5">
            <input
              type="text"
              data-bidx="${bIdx}"
              value="${escaparHtml(b.color)}"
              placeholder="Escribe color o despliega la lista..."
              ${b.esExistente ? "readonly" : ""}
              class="inp-color-bloque flex-1 min-w-0 ${b.esExistente ? "bg-slate-100 text-slate-700" : "bg-white"} border border-slate-300 focus:border-slate-950 rounded-xl px-3 py-2 text-xs font-extrabold uppercase outline-none"
            />
            ${!b.esExistente ? `
              <button type="button" data-bidx="${bIdx}" class="btn-toggle-drop-color px-3 py-2 rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-xs font-extrabold text-slate-800 cursor-pointer shrink-0">
                Colores ${b.menuAbierto ? "▴" : "▾"}
              </button>
            ` : ""}
          </div>
          ${dropdownColoresHtml}
        `
        : "";

      return `
        <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2" data-bidx="${bIdx}">
          ${campoColorHtml}
          ${bloqueTallasHtml}
        </div>
      `;
    }).join("");

    actualizarResumenVariantesLote();
  }

  root.querySelector("#chipsCatModalProd")?.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-pick-pmcat");
    if (!btn) return;
    root.querySelector("#pmCategoria").value = btn.dataset.pmcat || "";
    const cfgNueva = resolverConfigCategoria(root.querySelector("#pmCategoria").value);
    const permitidas = new Set(obtenerTallasPorTipo(cfgNueva.tipoTalla));
    for (const b of bloquesColorLote) {
      if (cfgNueva.tipoTalla !== "libre") {
        b.tallas = new Set(Array.from(b.tallas).filter((t) => permitidas.has(t)));
      }
    }
    renderChipsCategoriaModal();
  });

  root.querySelector("#pmCategoria")?.addEventListener("input", () => {
    renderChipsCategoriaModal();
  });

  root.querySelector("#btnAddBloqueColor")?.addEventListener("click", () => {
    bloquesColorLote.push({ color: "", tallas: new Set(), tallasLibresTxt: "", menuAbierto: true, esExistente: false, existentesPorTalla: new Map() });
    renderBloquesColorLote();
  });

  root.querySelector("#listaBloquesColorLote")?.addEventListener("input", (e) => {
    const idx = Number(e.target.dataset.bidx);
    if (!bloquesColorLote[idx]) return;
    if (e.target.classList.contains("inp-color-bloque")) {
      bloquesColorLote[idx].color = e.target.value;
      actualizarResumenVariantesLote();
    } else if (e.target.classList.contains("inp-tallas-libres")) {
      bloquesColorLote[idx].tallasLibresTxt = e.target.value;
      actualizarResumenVariantesLote();
    }
  });

  root.querySelector("#listaBloquesColorLote")?.addEventListener("click", (e) => {
    const btnRm = e.target.closest(".btn-rm-bloque-color");
    if (btnRm) { bloquesColorLote.splice(Number(btnRm.dataset.bidx), 1); renderBloquesColorLote(); return; }

    const btnDrop = e.target.closest(".btn-toggle-drop-color");
    if (btnDrop) {
      const idx = Number(btnDrop.dataset.bidx);
      const estaba = bloquesColorLote[idx]?.menuAbierto;
      bloquesColorLote.forEach((b) => { b.menuAbierto = false; });
      if (bloquesColorLote[idx]) bloquesColorLote[idx].menuAbierto = !estaba;
      renderBloquesColorLote();
      return;
    }

    const btnCol = e.target.closest(".btn-pick-color-drop");
    if (btnCol) {
      const idx = Number(btnCol.dataset.bidx);
      if (bloquesColorLote[idx]) {
        bloquesColorLote[idx].color = decodeURIComponent(btnCol.dataset.col || "");
        bloquesColorLote[idx].menuAbierto = false;
        renderBloquesColorLote();
      }
      return;
    }

    const btnPreset = e.target.closest(".btn-preset-talla");
    if (btnPreset) {
      const idx = Number(btnPreset.dataset.bidx);
      const preset = btnPreset.dataset.presetT;
      const b = bloquesColorLote[idx];
      if (!b) return;
      const cfgCat = resolverConfigCategoria(root.querySelector("#pmCategoria").value);
      const tallasPosibles = obtenerTallasPorTipo(cfgCat.tipoTalla);
      if (preset === "ninguna") b.tallas.clear();
      else if (preset === "todas") b.tallas = new Set(tallasPosibles);
      else if (preset === "35-40") b.tallas = new Set(["35", "36", "37", "38", "39", "40"]);
      else if (preset === "40-45") b.tallas = new Set(["40", "41", "42", "43", "44", "45"]);
      renderBloquesColorLote();
      return;
    }

    const btnTalla = e.target.closest(".btn-toggle-talla-lote");
    if (btnTalla) {
      const idx = Number(btnTalla.dataset.bidx);
      const t = btnTalla.dataset.talla;
      const b = bloquesColorLote[idx];
      if (!b || !t) return;
      if (b.tallas.has(t)) b.tallas.delete(t);
      else b.tallas.add(t);
      renderBloquesColorLote();
    }
  });

  function poblarDatalistsModalProd() {
    const sugCats = obtenerCategoriasCombinadas().map((c) => c.id);
    root.querySelector("#listaCategoriasSug").innerHTML = sugCats.map((c) => `<option value="${escaparHtml(c)}"></option>`).join("");

    const marcas = Array.from(new Set([...productos.map((p) => textoSeguro(p?.marca).trim().toUpperCase()).filter((m) => m && m !== "GENÉRICO"), ...(usaCategoriasDinamicas ? MARCAS_CONOCIDAS : [])])).sort(ordenarNatural);
    root.querySelector("#listaMarcasSug").innerHTML = marcas.map((m) => `<option value="${escaparHtml(m)}"></option>`).join("");

    const colores = obtenerColoresDisponiblesCatalogo();
    root.querySelector("#listaColoresSugGlobal").innerHTML = colores.map((c) => `<option value="${escaparHtml(c)}"></option>`).join("");

    const provs = Array.from(new Set([...proveedores.map((pr) => pr.nombre), ...productos.map((p) => p?.proveedor).filter(Boolean)])).sort(ordenarNatural);
    root.querySelector("#listaProvsManual").innerHTML = provs.map((pr) => `<option value="${escaparHtml(pr)}"></option>`).join("");
    root.querySelector("#listaUbicsManual").innerHTML = obtenerUbicacionesUnicas().map((u) => `<option value="${escaparHtml(u)}"></option>`).join("");
  }

  function abrirModalProductoManual(prodEditar = null, { prefillModelo = null, modoCorridaModelo = null } = {}) {
    poblarDatalistsModalProd();
    root.querySelector("#panelNuevaCatRapida")?.classList.add("hidden");

    // ===== MODO CLÁSICO (REPUESTOS / RTC: usaCategoriasDinamicas === false) =====
    if (!usaCategoriasDinamicas) {
      modoModalProd = "editar_unico";
      productoEditandoId = prodEditar ? prodEditar.id : null;
      modeloEditandoCorrida = null;

      root.querySelector("#subModalProdManual").textContent = prodEditar ? "Edición de Artículo" : "Nuevo Artículo en Inventario";
      root.querySelector("#titModalProdManual").textContent = prodEditar ? `Editar: ${prodEditar.codigo || prodEditar.id}` : "Nuevo Artículo";
      root.querySelector("#btnEliminarProdManual").classList.toggle("hidden", !prodEditar);
      root.querySelector("#btnGuardarProdManual").textContent = prodEditar ? "✓ Guardar Cambios" : "✓ Guardar Artículo";

      root.querySelector("#pmCodigoClasico").value = prodEditar?.codigo || "";
      root.querySelector("#pmCategoriaClasica").value = prodEditar?.categoria && prodEditar.categoria !== "SIN CATEGORÍA" ? prodEditar.categoria : "";
      root.querySelector("#pmMarca").value = prodEditar?.marca && prodEditar.marca !== "GENÉRICO" ? prodEditar.marca : "";
      root.querySelector("#pmDescripcion").value = prodEditar?.descripcion || "";
      root.querySelector("#pmProveedor").value = usaDobleInventario ? (prodEditar?.proveedor || provFilterEl.value || "GENERAL") : "GENERAL";
      root.querySelector("#pmUbicacion").value = usaDobleInventario ? (prodEditar?.ubicacion || (ubicFilterEl.value && ubicFilterEl.value !== "__SIN_UBIC__" ? ubicFilterEl.value : "")) : "";
      root.querySelector("#pmCostoUsd").value = Number(prodEditar?.costoUsd || 0).toFixed(2);
      const fijoVal = Number(prodEditar?.precioVentaUsdt || prodEditar?.precioVentaFijoUsd || 0);
      root.querySelector("#pmPrecioVentaFijo").value = fijoVal > 0 ? fijoVal.toFixed(2) : "";
      root.querySelector("#pmStockAlm").value = Number(prodEditar?.stockAlmacen || 0);
      root.querySelector("#pmStockPla").value = usaDobleInventario ? Number(prodEditar?.stockPlanta || 0) : 0;
      root.querySelector("#pmActivoFactura").checked = prodEditar ? prodEditar.activoParaFactura !== false : true;

      actualizarPreviewPreciosManual();
      modalProdManual.classList.remove("hidden");
      setTimeout(() => root.querySelector("#pmCodigoClasico").focus(), 40);
      return;
    }

    // ===== MODO CATEGORÍAS DINÁMICAS: EDITAR CORRIDA =====
    if (modoCorridaModelo) {
      modoModalProd = "editar_corrida";
      productoEditandoId = null;
      modeloEditandoCorrida = modoCorridaModelo;

      root.querySelector("#subModalProdManual").textContent = "Editar Corrida de Tallas y Colores Activos";
      root.querySelector("#titModalProdManual").textContent = `Corrida: ${modoCorridaModelo.nombre}`;
      root.querySelector("#btnEliminarProdManual").classList.add("hidden");
      root.querySelector("#wrapModoLote").classList.remove("hidden");
      root.querySelector("#wrapModoUnico").classList.add("hidden");
      root.querySelector("#wrapPmStockInicialLote").classList.add("hidden");
      root.querySelector("#lblPmCodigo").textContent = "Código / SKU Base (para variantes nuevas)";
      root.querySelector("#btnGuardarProdManual").textContent = "✓ Guardar Corrida y Precios";

      const primero = modoCorridaModelo.items[0] || {};
      const codBase = textoSeguro(primero.codigo).replace(/-T[A-Z0-9.]+$/i, "").replace(/-[A-Z]{2,6}$/i, "");
      root.querySelector("#pmCategoria").value = primero.categoria && primero.categoria !== "SIN CATEGORÍA" ? primero.categoria : "";
      root.querySelector("#pmMarca").value = primero.marca && primero.marca !== "GENÉRICO" ? primero.marca : "";
      root.querySelector("#pmDescripcion").value = modoCorridaModelo.nombre || "";
      root.querySelector("#pmCodigo").value = codBase;
      root.querySelector("#pmProveedor").value = usaDobleInventario ? (primero.proveedor || "GENERAL") : "GENERAL";
      root.querySelector("#pmUbicacion").value = usaDobleInventario ? (primero.ubicacion || "") : "";
      root.querySelector("#pmCostoUsd").value = Number(modoCorridaModelo.costoUsd || 0).toFixed(2);
      const fijoVal = Number(modoCorridaModelo.precioUsdt || 0);
      root.querySelector("#pmPrecioVentaFijo").value = fijoVal > 0 ? fijoVal.toFixed(2) : "";

      const porColor = new Map();
      for (const it of modoCorridaModelo.items) {
        const colKey = normalizarNombreColor(it.colorProducto) || "ESTÁNDAR";
        if (!porColor.has(colKey)) {
          porColor.set(colKey, { color: colKey, tallas: new Set(), tallasLibresTxt: "", menuAbierto: false, esExistente: true, existentesPorTalla: new Map() });
        }
        const blk = porColor.get(colKey);
        const t = textoSeguro(it.talla).trim().toUpperCase();
        if (t) {
          blk.existentesPorTalla.set(t, it);
          if (it.activoParaFactura !== false) blk.tallas.add(t);
        } else {
          blk.existentesPorTalla.set("__UNICA__", it);
        }
      }
      bloquesColorLote = Array.from(porColor.values()).map((b) => ({
        ...b,
        tallasLibresTxt: Array.from(b.tallas).sort(ordenarNatural).join(", ")
      }));
      if (!bloquesColorLote.length) {
        bloquesColorLote = [{ color: "", tallas: new Set(), tallasLibresTxt: "", menuAbierto: false, esExistente: false, existentesPorTalla: new Map() }];
      }

      renderChipsCategoriaModal();
      actualizarPreviewPreciosManual();
      modalProdManual.classList.remove("hidden");
      return;
    }

    // ===== MODO CATEGORÍAS DINÁMICAS: EDITAR VARIANTE INDIVIDUAL =====
    if (prodEditar) {
      modoModalProd = "editar_unico";
      productoEditandoId = prodEditar.id;
      modeloEditandoCorrida = null;

      root.querySelector("#subModalProdManual").textContent = "Ajuste Individual de Variante";
      root.querySelector("#titModalProdManual").textContent = `Editar: ${prodEditar.codigo || prodEditar.id}`;
      root.querySelector("#btnEliminarProdManual").classList.remove("hidden");
      root.querySelector("#wrapModoLote").classList.add("hidden");
      root.querySelector("#wrapModoUnico").classList.remove("hidden");
      root.querySelector("#wrapPmStockInicialLote").classList.add("hidden");
      root.querySelector("#lblPmCodigo").textContent = "Código / SKU";
      root.querySelector("#btnGuardarProdManual").textContent = "✓ Guardar Cambios";

      root.querySelector("#pmCodigo").value = prodEditar.codigo || "";
      root.querySelector("#pmDescripcion").value = prodEditar.descripcion || "";
      root.querySelector("#pmCategoria").value = prodEditar.categoria && prodEditar.categoria !== "SIN CATEGORÍA" ? prodEditar.categoria : "";
      root.querySelector("#pmMarca").value = prodEditar.marca && prodEditar.marca !== "GENÉRICO" ? prodEditar.marca : "";
      root.querySelector("#pmTalla").value = prodEditar.talla || "";
      root.querySelector("#pmColor").value = prodEditar.colorProducto || "";
      root.querySelector("#pmActivoFactura").checked = prodEditar.activoParaFactura !== false;
      root.querySelector("#pmProveedor").value = usaDobleInventario ? (prodEditar.proveedor || provFilterEl.value || "GENERAL") : "GENERAL";
      root.querySelector("#pmUbicacion").value = usaDobleInventario ? (prodEditar.ubicacion || "") : "";
      root.querySelector("#pmCostoUsd").value = Number(prodEditar.costoUsd || 0).toFixed(2);
      const fijoVal = Number(prodEditar.precioVentaUsdt || prodEditar.precioVentaFijoUsd || 0);
      root.querySelector("#pmPrecioVentaFijo").value = fijoVal > 0 ? fijoVal.toFixed(2) : "";
      root.querySelector("#pmStockAlm").value = Number(prodEditar.stockAlmacen || 0);
      root.querySelector("#pmStockPla").value = usaDobleInventario ? Number(prodEditar.stockPlanta || 0) : 0;

      renderChipsCategoriaModal();
      actualizarPreviewPreciosManual();
      modalProdManual.classList.remove("hidden");
      return;
    }

    // ===== MODO CATEGORÍAS DINÁMICAS: NUEVO PRODUCTO EN LOTE =====
    modoModalProd = "nuevo_lote";
    productoEditandoId = null;
    modeloEditandoCorrida = null;

    root.querySelector("#subModalProdManual").textContent = prefillModelo ? "Agregar Nuevo Color / Variantes al Modelo" : "Registro Inteligente por Categoría";
    root.querySelector("#titModalProdManual").textContent = prefillModelo ? `+ Variante para ${prefillModelo.nombre}` : "Nuevo Producto";
    root.querySelector("#btnEliminarProdManual").classList.add("hidden");
    root.querySelector("#wrapModoLote").classList.remove("hidden");
    root.querySelector("#wrapModoUnico").classList.add("hidden");
    root.querySelector("#wrapPmStockInicialLote").classList.remove("hidden");
    root.querySelector("#lblPmCodigo").textContent = "Código / SKU Base (opcional)";
    root.querySelector("#btnGuardarProdManual").textContent = "✓ Guardar Producto";

    const baseItem = prefillModelo?.items?.[0] || null;
    const primeraCat = obtenerCategoriasCombinadas()[0]?.id || "";
    const catDefault = baseItem?.categoria && baseItem.categoria !== "SIN CATEGORÍA"
      ? baseItem.categoria
      : (catArbolActiva || primeraCat);

    root.querySelector("#pmCategoria").value = catDefault;
    root.querySelector("#pmMarca").value = baseItem?.marca && baseItem.marca !== "GENÉRICO" ? baseItem.marca : "";
    root.querySelector("#pmDescripcion").value = prefillModelo?.nombre || "";
    root.querySelector("#pmCodigo").value = baseItem?.codigo ? textoSeguro(baseItem.codigo).replace(/-T[A-Z0-9.]+$/i, "").replace(/-[A-Z]{2,6}$/i, "") : "";
    root.querySelector("#pmStockInicialLote").value = "0";
    root.querySelector("#pmProveedor").value = usaDobleInventario ? (baseItem?.proveedor || provFilterEl.value || "GENERAL") : "GENERAL";
    root.querySelector("#pmUbicacion").value = usaDobleInventario ? (baseItem?.ubicacion || (ubicFilterEl.value && ubicFilterEl.value !== "__SIN_UBIC__" ? ubicFilterEl.value : "")) : "";
    root.querySelector("#pmCostoUsd").value = Number(prefillModelo?.costoUsd || 0).toFixed(2);
    const pFijoPre = Number(prefillModelo?.precioUsdt || 0);
    root.querySelector("#pmPrecioVentaFijo").value = pFijoPre > 0 ? pFijoPre.toFixed(2) : "";

    bloquesColorLote = [{ color: "", tallas: new Set(), tallasLibresTxt: "", menuAbierto: Boolean(prefillModelo), esExistente: false, existentesPorTalla: new Map() }];

    renderChipsCategoriaModal();
    actualizarPreviewPreciosManual();
    modalProdManual.classList.remove("hidden");
    setTimeout(() => {
      if (!prefillModelo) root.querySelector("#pmDescripcion").focus();
    }, 40);
  }

  btnNuevoProdManual.addEventListener("click", () => abrirModalProductoManual(null));

  root.querySelector("#btnEliminarProdManual").addEventListener("click", async () => {
    if (!productoEditandoId || guardandoManual) return;
    const prod = productos.find((x) => x.id === productoEditandoId);
    if (!prod) return;
    const stAlm = Math.max(0, Number(prod.stockAlmacen || 0));
    const stPla = Math.max(0, Number(prod.stockPlanta || 0));

    if (stAlm > 0 || stPla > 0) {
      if (!confirm(`⚠️ Esta variante todavía tiene stock registrado (${stAlm} en ${lblAlmTitulo}${usaDobleInventario ? `, ${stPla} en ${lblPlaTitulo}` : ""}).\n\n¿Seguro que deseas eliminar "${prod.codigo || prod.descripcion}" de forma permanente?`)) return;
    } else if (!confirm(`¿Eliminar "${prod.codigo || prod.descripcion}" del catálogo?`)) {
      return;
    }

    const auth = await solicitarAutorizacionPin(state, {
      modulo: "catalogo",
      accion: `Eliminar producto ${prod.codigo || prod.id}`,
      detalle: `${prod.descripcion || ""} • Stock: ${stAlm} und`,
      permitirLote: true
    });
    if (!auth.autorizado) return;

    guardandoManual = true;
    try {
      await deleteDoc(doc(refs.catalogo(), prod.id));
      await registrarEventoAuditoria(state, {
        modulo: "catalogo",
        categoria: "inventario",
        accion: "Producto eliminado del catálogo",
        resumen: `Se eliminó ${prod.codigo || prod.id} — ${prod.descripcion || ""}.`,
        entidadId: prod.id,
        entidadCodigo: prod.codigo || prod.id,
        entidadNombre: prod.descripcion || "",
        cambios: [
          { campo: "Estado", antes: `Activo (${stAlm} und)`, despues: "Eliminado" },
          { campo: "Costo / Precio", antes: `$${Number(prod.costoUsd || 0).toFixed(2)} / $${Number(prod.precioVentaUsdt || prod.precioVentaFijoUsd || 0).toFixed(2)}`, despues: "—" }
        ],
        firmante: auth.firmante
      });

      modalProdManual.classList.add("hidden");
      productoEditandoId = null;
      if (modeloModalClave) renderModalDetalleModelo();
    } catch (err) {
      alert("No se pudo eliminar: " + err.message);
    } finally {
      guardandoManual = false;
    }
  });

  root.querySelector("#formProdManual").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (guardandoManual) return;
    const btn = root.querySelector("#btnGuardarProdManual");
    const descripcion = root.querySelector("#pmDescripcion").value.trim();
    if (!descripcion) return alert("Escribe el modelo o descripción del producto.");

    const categoriaRaw = usaCategoriasDinamicas
      ? root.querySelector("#pmCategoria").value.trim()
      : root.querySelector("#pmCategoriaClasica").value.trim();
    const categoria = (categoriaRaw || "GENERAL").toUpperCase();
    const cfgCat = usaCategoriasDinamicas ? resolverConfigCategoria(categoria) : { usaMarca: true, usaColor: false, usaTalla: false, tipoTalla: "ninguna" };
    const inferido = usaCategoriasDinamicas ? inferirMarcaYColorDesdeNombre(descripcion) : { marca: "", color: "" };
    const marca = cfgCat.usaMarca ? ((root.querySelector("#pmMarca").value.trim() || inferido.marca || "GENÉRICO").toUpperCase()) : "GENÉRICO";
    const provNombre = usaDobleInventario ? ((root.querySelector("#pmProveedor").value.trim() || "GENERAL").toUpperCase()) : "GENERAL";
    const provId = normalizarIdProveedor(provNombre) || "GENERAL";
    const ubicacion = usaDobleInventario ? normalizarUbicacion(root.querySelector("#pmUbicacion").value) : "";
    const costoUsd = Number(Math.max(0, parseFloat(root.querySelector("#pmCostoUsd").value || "0") || 0).toFixed(2));
    const precioVentaFijoUsd = Number(Math.max(0, parseFloat(root.querySelector("#pmPrecioVentaFijo").value || "0") || 0).toFixed(2));
    const precioVentaUsdt = precioVentaFijoUsd > 0 ? precioVentaFijoUsd : costoUsd;
    const precioVentaBcvUsd = precioVentaUsdt > 0 ? Number((precioVentaUsdt + recargoBcv).toFixed(2)) : 0;
    const precioVentaEurBcv = precioVentaUsdt > 0 ? Number((precioVentaUsdt + recargoEur).toFixed(2)) : 0;

    const ventaReferencia = precioVentaFijoUsd > 0 ? precioVentaFijoUsd : (usaPrecioDirecto ? 0 : costoUsd * fDetal);
    if (costoUsd > 0 && ventaReferencia > 0 && ventaReferencia < costoUsd - 0.009) {
      if (!confirm(`⚠️ El precio de venta ($${ventaReferencia.toFixed(2)}) es menor que el costo ($${costoUsd.toFixed(2)}).\n\n¿Deseas guardarlo así de todas formas?`)) return;
    }

    /* ===== RAMA 1: CREACIÓN EN LOTE O EDICIÓN DE CORRIDA (CATEGORÍAS DINÁMICAS) ===== */
    if (usaCategoriasDinamicas && (modoModalProd === "nuevo_lote" || modoModalProd === "editar_corrida")) {
      const esCorrida = modoModalProd === "editar_corrida";
      const stockInicialLote = esCorrida ? 0 : Math.max(0, parseInt(root.querySelector("#pmStockInicialLote").value || "0", 10) || 0);
      const skuBaseRaw = root.querySelector("#pmCodigo").value.trim().toUpperCase();
      const skuBase = skuBaseRaw || limpiarDocId(descripcion).slice(0, 12);

      const bloquesUsar = (!cfgCat.usaColor && !cfgCat.usaTalla)
        ? [{ color: "", tallas: new Set(), tallasLibresTxt: "", existentesPorTalla: new Map() }]
        : bloquesColorLote;

      const operaciones = [];
      const coloresUsados = [];
      const cambiosAud = [];
      let totalNuevas = 0;
      let totalPausadas = 0;

      for (const b of bloquesUsar) {
        const colNom = cfgCat.usaColor ? normalizarNombreColor(b.color) : "";
        const colMostrar = colNom && colNom !== "ESTÁNDAR" ? colNom : "";
        if (colMostrar) coloresUsados.push(colMostrar);
        const colAbrev = abreviarColorSku(colMostrar);
        const existentesMap = b.existentesPorTalla || new Map();

        if (!cfgCat.usaTalla) {
          const prev = existentesMap.get("__UNICA__") || productos.find((p) =>
            normalizarTexto(p.descripcion) === normalizarTexto(descripcion) &&
            normalizarNombreColor(p.colorProducto) === colMostrar &&
            !textoSeguro(p.talla).trim()
          );

          const codFin = prev?.codigo || (colAbrev ? `${skuBase}-${colAbrev}` : `${skuBase}-${String(Date.now()).slice(-3)}`);
          const targetId = prev?.id || limpiarDocId(`${provId}__${limpiarDocId(descripcion)}${colMostrar ? `__C_${limpiarDocId(colMostrar)}` : ""}`);
          if (!prev) totalNuevas++;

          const payload = {
            codigo: codFin, descripcion, categoria, marca, talla: "", colorProducto: colMostrar,
            proveedor: provNombre, proveedorId: provId, ubicacion: prev?.ubicacion || ubicacion,
            costoUsd, precioVentaFijoUsd, precioVentaUsdt, precioVentaBcvUsd, precioVentaEurBcv,
            activoParaFactura: true, actualizadoEn: serverTimestamp()
          };
          if (!prev) {
            payload.stockAlmacen = stockInicialLote;
            payload.stockPlanta = 0;
            payload.stockInicialCiclo = stockInicialLote;
            payload.plantaSinStock = false;
            payload.contado = false;
          }
          operaciones.push({ id: targetId, payload });
          if (cambiosAud.length < 25) {
            cambiosAud.push({
              campo: `${codFin}${colMostrar ? ` (${colMostrar})` : ""}`,
              antes: prev ? `Existente (${Number(prev.stockAlmacen || 0)} und)` : "Nuevo producto",
              despues: prev ? `Actualizado • Venta $${precioVentaUsdt.toFixed(2)}` : `Creado (${stockInicialLote} und • Venta $${precioVentaUsdt.toFixed(2)})`
            });
          }
          continue;
        }

        const tallasElegidas = obtenerTallasDeBloque(b, cfgCat);
        if (!esCorrida && !tallasElegidas.length) {
          return alert(`Indica al menos una talla/medida para ${colMostrar || `el bloque #${bloquesUsar.indexOf(b) + 1}`}.`);
        }

        for (const talla of tallasElegidas) {
          const prev = existentesMap.get(talla) || productos.find((p) =>
            normalizarTexto(p.descripcion) === normalizarTexto(descripcion) &&
            normalizarNombreColor(p.colorProducto) === colMostrar &&
            textoSeguro(p.talla).trim().toUpperCase() === talla
          );

          const codFin = prev?.codigo || `${skuBase}${colAbrev ? `-${colAbrev}` : ""}-T${talla}`;
          const targetId = prev?.id || limpiarDocId(`${provId}__${limpiarDocId(descripcion)}${colMostrar ? `__C_${limpiarDocId(colMostrar)}` : ""}__T_${talla}`);
          if (!prev) totalNuevas++;

          const payload = {
            codigo: codFin, descripcion, categoria, marca, talla, colorProducto: colMostrar,
            proveedor: provNombre, proveedorId: provId, ubicacion: prev?.ubicacion || ubicacion,
            costoUsd, precioVentaFijoUsd, precioVentaUsdt, precioVentaBcvUsd, precioVentaEurBcv,
            activoParaFactura: true, actualizadoEn: serverTimestamp()
          };
          if (!prev) {
            payload.stockAlmacen = stockInicialLote;
            payload.stockPlanta = 0;
            payload.stockInicialCiclo = stockInicialLote;
            payload.plantaSinStock = false;
            payload.contado = false;
          }
          operaciones.push({ id: targetId, payload });
          if (cambiosAud.length < 25 && (!prev || prev.activoParaFactura === false)) {
            cambiosAud.push({
              campo: `${codFin} (${colMostrar || "Estándar"} • ${talla})`,
              antes: prev ? "Pausada para factura" : "Nueva variante",
              despues: prev ? "Reactivada en factura" : `Creada (${stockInicialLote} und)`
            });
          }
        }

        if (esCorrida) {
          const setElegidas = new Set(tallasElegidas);
          for (const [tOld, prevOld] of existentesMap.entries()) {
            if (tOld === "__UNICA__" || setElegidas.has(tOld)) continue;
            totalPausadas++;
            operaciones.push({
              id: prevOld.id,
              payload: {
                descripcion, categoria, marca, costoUsd, precioVentaFijoUsd,
                precioVentaUsdt, precioVentaBcvUsd, precioVentaEurBcv,
                activoParaFactura: false, actualizadoEn: serverTimestamp()
              }
            });
            if (cambiosAud.length < 25) {
              cambiosAud.push({
                campo: `${prevOld.codigo || prevOld.id} (${tOld})`,
                antes: `Activa (${Number(prevOld.stockAlmacen || 0)} und)`,
                despues: "Pausada en nuevas facturas (conserva stock)"
              });
            }
          }
        }
      }

      if (!operaciones.length) return alert("No hay variantes seleccionadas para guardar.");

      const auth = await solicitarAutorizacionPin(state, {
        modulo: "catalogo",
        accion: esCorrida ? `Editar corrida: ${descripcion}` : `Crear ${operaciones.length} variante(s): ${descripcion}`,
        detalle: `${categoria} • ${marca} • Venta $${precioVentaUsdt.toFixed(2)} • Nuevas: ${totalNuevas}${totalPausadas ? ` • Pausadas: ${totalPausadas}` : ""}`,
        permitirLote: true
      });
      if (!auth.autorizado) return;

      guardandoManual = true;
      btn.disabled = true;
      btn.textContent = "Guardando...";

      try {
        await setDoc(doc(refs.proveedores(), provId), { id: provId, nombre: provNombre, actualizadoEn: serverTimestamp() }, { merge: true });
        if (ubicacion) {
          const actuales = obtenerUbicacionesUnicas();
          if (!actuales.includes(ubicacion)) await guardarListaUbicacionesEmpresa([...actuales, ubicacion]);
        }

        const colRef = refs.catalogo();
        for (let i = 0; i < operaciones.length; i += 400) {
          const batch = writeBatch(db);
          for (const op of operaciones.slice(i, i + 400)) batch.set(doc(colRef, op.id), op.payload, { merge: true });
          await batch.commit();
        }

        await recordarColoresEnEmpresa(coloresUsados);

        await registrarEventoAuditoria(state, {
          modulo: "catalogo",
          categoria: "inventario",
          accion: esCorrida
            ? `Corrida actualizada: ${descripcion}`
            : `Producto creado (${operaciones.length} variante${operaciones.length === 1 ? "" : "s"})`,
          resumen: `${descripcion} • ${categoria} • ${marca} • Costo $${costoUsd.toFixed(2)} / Venta $${precioVentaUsdt.toFixed(2)}${totalPausadas ? ` • ${totalPausadas} talla(s) pausadas` : ""}.`,
          entidadId: operaciones[0].id,
          entidadCodigo: skuBase,
          entidadNombre: descripcion,
          cambios: cambiosAud,
          firmante: auth.firmante
        });

        modalProdManual.classList.add("hidden");
        modeloEditandoCorrida = null;
        if (modeloModalClave) {
          modeloModalClave = textoSeguro(descripcion).trim().toUpperCase();
          renderModalDetalleModelo();
        }
      } catch (err) {
        alert("Error guardando producto: " + err.message);
      } finally {
        guardandoManual = false;
        if (root.isConnected) {
          btn.disabled = false;
          btn.textContent = esCorrida ? "✓ Guardar Corrida y Precios" : "✓ Guardar Producto";
        }
      }
      return;
    }

    /* ===== RAMA 2: MODO CLÁSICO (RTC / REPUESTOS) O EDICIÓN INDIVIDUAL ===== */
    const codigoInp = usaCategoriasDinamicas
      ? root.querySelector("#pmCodigo").value.trim().toUpperCase()
      : root.querySelector("#pmCodigoClasico").value.trim().toUpperCase();
    const talla = usaCategoriasDinamicas ? root.querySelector("#pmTalla").value.trim().toUpperCase() : "";
    const codigoFinal = codigoInp || `${limpiarDocId(descripcion).slice(0, 14)}${talla ? `-T${talla}` : `-${String(Date.now()).slice(-4)}`}`;
    const colorProducto = usaCategoriasDinamicas ? (normalizarNombreColor(root.querySelector("#pmColor").value) || inferido.color || "") : "";
    const activoParaFactura = usaCargarFactura ? Boolean(root.querySelector("#pmActivoFactura").checked) : true;
    const stockAlmacen = Math.max(0, parseInt(root.querySelector("#pmStockAlm").value || "0", 10) || 0);
    const stockPlanta = usaDobleInventario ? Math.max(0, parseInt(root.querySelector("#pmStockPla").value || "0", 10) || 0) : 0;
    const targetId = productoEditandoId || limpiarDocId(`${provId}__${limpiarDocId(codigoFinal)}`);

    const prevProd = productos.find((x) => x.id === targetId);
    const stockAnterior = Number(prevProd?.stockAlmacen || 0);
    const stockPlaAnterior = Number(prevProd?.stockPlanta || 0);
    const costoAnterior = Number(prevProd?.costoUsd || 0);
    const precioAnterior = Number(prevProd?.precioVentaUsdt || prevProd?.precioVentaFijoUsd || 0);

    const cambioPrecio = Boolean(prevProd) && (
      Math.abs(costoAnterior - costoUsd) > 0.005 ||
      Math.abs(precioAnterior - precioVentaUsdt) > 0.005
    );

    const auth = await solicitarAutorizacionPin(state, {
      modulo: "catalogo",
      accion: !prevProd ? `Crear artículo: ${codigoFinal}` : (cambioPrecio ? `Ajustar precio/stock: ${codigoFinal}` : `Ajustar stock: ${codigoFinal}`),
      detalle: `${descripcion}${talla ? ` • ${talla}` : ""} • Stock ${stockAnterior} → ${stockAlmacen}${cambioPrecio ? ` • Costo $${costoAnterior.toFixed(2)} → $${costoUsd.toFixed(2)}` : ""}`,
      permitirLote: true
    });
    if (!auth.autorizado) return;

    const baseCiclo = stockAlmacen > stockAnterior ? stockAlmacen : Math.max(Number(prevProd?.stockInicialCiclo || 0), stockAlmacen);

    guardandoManual = true;
    btn.disabled = true;
    btn.textContent = "Guardando...";
    try {
      await setDoc(doc(refs.proveedores(), provId), { id: provId, nombre: provNombre, actualizadoEn: serverTimestamp() }, { merge: true });
      if (ubicacion) {
        const actuales = obtenerUbicacionesUnicas();
        if (!actuales.includes(ubicacion)) await guardarListaUbicacionesEmpresa([...actuales, ubicacion]);
      }

      const payload = {
        codigo: codigoFinal, descripcion, categoria, marca, talla, colorProducto,
        proveedor: provNombre, proveedorId: provId, ubicacion, costoUsd, precioVentaFijoUsd,
        precioVentaUsdt, precioVentaBcvUsd, precioVentaEurBcv,
        stockAlmacen, stockPlanta, stockInicialCiclo: baseCiclo,
        activoParaFactura, actualizadoEn: serverTimestamp()
      };
      if (!prevProd) {
        payload.plantaSinStock = false;
        payload.contado = false;
      }

      await setDoc(doc(refs.catalogo(), targetId), payload, { merge: true });
      if (colorProducto) await recordarColoresEnEmpresa([colorProducto]);

      const cambiosAud = [];
      if (!prevProd) {
        cambiosAud.push({ campo: "Nuevo artículo", antes: "—", despues: `${stockAlmacen} und • Costo $${costoUsd.toFixed(2)}` });
      } else {
        if (Math.abs(precioAnterior - precioVentaUsdt) > 0.005) cambiosAud.push({ campo: "Precio Venta", antes: `$${precioAnterior.toFixed(2)}`, despues: `$${precioVentaUsdt.toFixed(2)}` });
        if (Math.abs(costoAnterior - costoUsd) > 0.005) cambiosAud.push({ campo: "Costo Unitario", antes: `$${costoAnterior.toFixed(2)}`, despues: `$${costoUsd.toFixed(2)}` });
        if (stockAnterior !== stockAlmacen) cambiosAud.push({ campo: `Stock ${lblAlmTitulo}`, antes: `${stockAnterior} und`, despues: `${stockAlmacen} und` });
        if (usaDobleInventario && stockPlaAnterior !== stockPlanta) cambiosAud.push({ campo: `Stock ${lblPlaTitulo}`, antes: `${stockPlaAnterior} und`, despues: `${stockPlanta} und` });
      }

      const varTxt = [talla || "", colorProducto || ""].filter(Boolean).join(" • ");
      await registrarEventoAuditoria(state, {
        modulo: "catalogo",
        categoria: cambioPrecio ? "precios" : "inventario",
        accion: !prevProd ? `Artículo creado: ${codigoFinal}` : (cambioPrecio ? `Precio actualizado: ${codigoFinal}` : `Stock ajustado: ${codigoFinal}`),
        resumen: `${descripcion}${varTxt ? ` (${varTxt})` : ""} • ${marca}`,
        entidadId: targetId,
        entidadCodigo: codigoFinal,
        entidadNombre: descripcion,
        cambios: cambiosAud,
        firmante: auth.firmante
      });

      modalProdManual.classList.add("hidden");
      productoEditandoId = null;
      if (modeloModalClave) renderModalDetalleModelo();
    } catch (err) {
      alert("Error guardando producto: " + err.message);
    } finally {
      guardandoManual = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = prevProd ? "✓ Guardar Cambios" : "✓ Guardar Artículo";
      }
    }
  });

  function abrirModalCrearUbicacion() {
    if (!usaDobleInventario) return;
    inpNombreNuevaUbic.value = "";
    modalCrearUbic.classList.remove("hidden");
    setTimeout(() => inpNombreNuevaUbic.focus(), 40);
  }

  function abrirModalMover(idsArray, descripcionTitulo = "") {
    if (!usaDobleInventario) return;
    moverObjetivosIds = Array.from(new Set(idsArray.filter(Boolean)));
    if (!moverObjetivosIds.length) return;
    const subEl = root.querySelector("#subModalMover");
    if (moverObjetivosIds.length === 1) {
      const prod = productos.find((p) => p.id === moverObjetivosIds[0]);
      const ubicActual = normalizarUbicacion(prod?.ubicacion);
      subEl.textContent = descripcionTitulo || `${prod?.codigo || prod?.id || ""} — ${prod?.descripcion || ""}${ubicActual ? ` (Actual: ${ubicActual})` : ""}`;
    } else subEl.textContent = `${moverObjetivosIds.length} producto(s) seleccionado(s)`;

    inpNuevaUbicMover.value = "";
    const ubicaciones = obtenerUbicacionesUnicas();
    const { conteo } = contarProductosPorUbicacion();
    const ubicActualUnico = moverObjetivosIds.length === 1 ? normalizarUbicacion(productos.find((p) => p.id === moverObjetivosIds[0])?.ubicacion) : "";

    listaDestinosMover.innerHTML = !ubicaciones.length
      ? `<div class="text-xs text-slate-400 font-bold text-center py-4">Aún no tienes ubicaciones creadas. Crea la primera arriba.</div>`
      : ubicaciones.map((u) => {
          const esActual = Boolean(ubicActualUnico && ubicActualUnico === u);
          return `<button type="button" data-destino-ubic="${encodeURIComponent(u)}" class="btn-elegir-destino w-full p-2.5 rounded-xl border text-left flex items-center justify-between gap-2 cursor-pointer transition ${esActual ? "bg-emerald-50 border-emerald-300 text-emerald-950" : "bg-white border-slate-200 hover:border-slate-950 hover:bg-slate-50 text-slate-900"}"><span class="text-xs font-extrabold truncate">📍 ${escaparHtml(u)}</span><span class="text-[10px] font-bold shrink-0 ${esActual ? "text-emerald-700" : "text-slate-500"}">${esActual ? "Ubicación actual" : `${conteo.get(u) || 0} ítems ➜`}</span></button>`;
        }).join("");

    if (moverObjetivosIds.some((id) => Boolean(normalizarUbicacion(productos.find((x) => x.id === id)?.ubicacion)))) {
      listaDestinosMover.innerHTML += `<button type="button" data-destino-ubic="" class="btn-elegir-destino w-full p-2.5 rounded-xl border border-rose-200 bg-rose-50/70 hover:bg-rose-100 text-rose-800 text-xs font-extrabold text-center cursor-pointer mt-2">Quitar ubicación (dejar Sin ubicación)</button>`;
    }
    modalMoverUbic.classList.remove("hidden");
  }

  function actualizarFooterModalAnadir() {
    const cnt = seleccionadosModalAnadir.size;
    root.querySelector("#cntModalAnadirSel").textContent = String(cnt);
    const btn = root.querySelector("#btnConfirmarMoverModalAnadir");
    btn.disabled = cnt === 0;
    btn.textContent = cnt > 0 ? `Mover (${cnt}) a ${ubicDestinoAnadir} ➜` : `Mover seleccionados ➜`;
  }

  function renderListaModalAnadir() {
    const q = busqModalAnadir.value.trim().toLowerCase();
    const provSel = usaDobleInventario ? provModalAnadir.value : "";
    const soloStock = chkModalSoloStock.checked;
    const soloSinUbic = chkModalSoloSinUbic.checked;

    const filtrados = productos.filter((p) => {
      const u = normalizarUbicacion(p.ubicacion);
      if (u === ubicDestinoAnadir) return false;
      if (provSel && textoSeguro(p.proveedor) !== provSel) return false;
      if (soloStock && Number(p.stockAlmacen || 0) <= 0) return false;
      if (soloSinUbic && u) return false;
      if (q && !`${p.codigo || ""} ${p.descripcion || ""} ${p.marca || ""} ${p.talla || ""} ${p.colorProducto || ""} ${p.proveedor || ""} ${u}`.toLowerCase().includes(q)) return false;
      return true;
    }).sort((a, b) => Number(b.stockAlmacen || 0) - Number(a.stockAlmacen || 0) || ordenarNatural(a.descripcion, b.descripcion));

    if (!filtrados.length) { listaModalAnadir.innerHTML = `<div class="text-xs text-slate-400 font-bold text-center py-8">No hay productos para mostrar con estos filtros.</div>`; return; }

    listaModalAnadir.innerHTML = filtrados.slice(0, 100).map((p) => {
      const checked = seleccionadosModalAnadir.has(p.id), ubicActual = normalizarUbicacion(p.ubicacion), stockAlm = Number(p.stockAlmacen || 0);
      return `<label data-mpid="${encodeURIComponent(p.id)}" class="fila-modal-anadir flex items-center gap-2.5 p-2.5 rounded-xl border cursor-pointer select-none transition ${checked ? "bg-emerald-50 border-emerald-400" : "bg-slate-50 border-slate-200 hover:bg-slate-100"}"><input type="checkbox" class="chk-modal-prod w-4 h-4 cursor-pointer shrink-0" ${checked ? "checked" : ""} /><div class="min-w-0 flex-1"><div class="flex items-center gap-1.5 flex-wrap"><span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(p.codigo || p.id)}</span>${p.talla ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-violet-50 border border-violet-200 text-violet-900">${escaparHtml(p.talla)}</span>` : ""}${p.colorProducto ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-pink-50 border border-pink-200 text-pink-900">${escaparHtml(p.colorProducto)}</span>` : ""}${p.proveedor ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-sky-50 border border-sky-200 text-sky-900">${escaparHtml(p.proveedor)}</span>` : ""}${ubicActual ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-900">Actual: ${escaparHtml(ubicActual)}</span>` : ""}</div><div class="text-[11px] font-semibold text-slate-700 truncate mt-0.5">${escaparHtml(p.descripcion || "")}</div></div><div class="text-right shrink-0"><div class="text-[9px] font-extrabold uppercase text-slate-400">Stock</div><div class="font-mono-ve text-xs font-extrabold ${stockAlm > 0 ? "text-emerald-700" : "text-slate-400"}">${stockAlm}</div></div></label>`;
    }).join("") + (filtrados.length > 100 ? `<div class="text-[11px] text-center text-slate-400 font-bold py-2">Mostrando 100 de ${filtrados.length}. Usa el buscador.</div>` : "");
  }

  function abrirModalAnadirProductos(nombreUbic) {
    if (!usaDobleInventario) return;
    ubicDestinoAnadir = normalizarUbicacion(nombreUbic);
    if (!ubicDestinoAnadir) return;
    seleccionadosModalAnadir.clear();
    root.querySelector("#titModalAnadirUbic").textContent = `📍 ${ubicDestinoAnadir}`;
    busqModalAnadir.value = ""; chkModalSoloStock.checked = false; chkModalSoloSinUbic.checked = false;
    const provs = Array.from(new Set([...proveedores.map((pr) => pr.nombre), ...productos.map((p) => p?.proveedor).filter(Boolean)])).sort(ordenarNatural);
    provModalAnadir.innerHTML = `<option value="">Todos los Proveedores (${provs.length})</option>` + provs.map((pr) => `<option value="${escaparHtml(pr)}" ${pr === provFilterEl.value ? "selected" : ""}>${escaparHtml(pr)}</option>`).join("");
    actualizarFooterModalAnadir(); renderListaModalAnadir(); modalAnadirProds.classList.remove("hidden");
    setTimeout(() => busqModalAnadir.focus(), 40);
  }

  function actualizarResumenModalColores() {
    if (!cargaColoresPendiente) return;
    const { resumenColores, itemsExcel } = cargaColoresPendiente;
    let dispCount = 0, ocultosCount = 0;
    for (const c of resumenColores) { if (coloresElegidosModal.has(c.grupo)) dispCount += c.cantidad; else ocultosCount += c.cantidad; }
    root.querySelector("#resumenModalColores").innerHTML = `<span class="text-emerald-800">Disponibles: ${dispCount}</span><span class="text-slate-500">Ocultos (0): ${ocultosCount}</span><span class="text-slate-900">Total: ${itemsExcel.length}</span>`;
  }

  function renderModalColoresExcel() {
    if (!cargaColoresPendiente) return;
    listaColoresExcel.innerHTML = cargaColoresPendiente.resumenColores.map((c) => {
      const checked = coloresElegidosModal.has(c.grupo), etiquetaVal = coloresEtiquetasModal.get(c.grupo) ?? c.nombre;
      return `<div data-color-grupo="${c.grupo}" class="fila-color-excel p-3 rounded-xl border-2 space-y-2 transition ${checked ? "bg-emerald-50/70 border-emerald-500" : "bg-slate-50 border-slate-200"}"><div class="flex items-center justify-between gap-2"><label class="flex items-center gap-2.5 cursor-pointer select-none min-w-0 flex-1"><input type="checkbox" class="chk-color-excel w-4 h-4 cursor-pointer shrink-0" ${checked ? "checked" : ""} /><span class="w-5 h-5 rounded-md border border-slate-300 shrink-0 shadow-xs" style="background:${c.hex}"></span><span class="text-xs font-extrabold text-slate-900 truncate">${escaparHtml(c.nombre)}</span></label><span class="font-mono-ve text-[11px] font-extrabold px-2 py-0.5 rounded-full shrink-0 ${checked ? "bg-emerald-100 text-emerald-900" : "bg-slate-200 text-slate-600"}">${c.cantidad} ítems</span></div><div class="flex items-center gap-2"><span class="text-[10px] font-extrabold uppercase text-slate-500 shrink-0">Significa:</span><input type="text" maxlength="36" value="${escaparHtml(etiquetaVal)}" class="inp-etiqueta-color flex-1 min-w-0 bg-white border border-slate-300 focus:border-slate-950 rounded-lg px-2.5 py-1.5 text-xs font-extrabold text-slate-900 outline-none" /></div><div class="flex items-center justify-between gap-2 text-[10px]"><span class="font-bold ${checked ? "text-emerald-800" : "text-slate-500"}">${checked ? "✓ Disponible en Caja y Cotizaciones" : "✕ Quedará en 0 (oculto en Caja)"}</span><span class="text-slate-400 truncate max-w-[50%]">Ej: ${escaparHtml(c.ejemplo)}</span></div></div>`;
    }).join("");
    actualizarResumenModalColores();
  }

  function abrirModalColoresExcel(contexto) {
    cargaColoresPendiente = contexto;
    const provReg = proveedores.find((p) => normalizarIdProveedor(p.nombre || p.id) === contexto.provId);
    const guardadosDisp = Array.isArray(provReg?.coloresDisponibles) ? provReg.coloresDisponibles : null;
    const guardadosEtiq = provReg?.coloresEtiquetas && typeof provReg.coloresEtiquetas === "object" ? provReg.coloresEtiquetas : {};
    coloresElegidosModal = new Set(); coloresEtiquetasModal = new Map();
    for (const c of contexto.resumenColores) {
      const def = LEYENDA_DEFAULT_COLORES[c.grupo] || { etiqueta: c.nombre, disponible: c.grupo !== "SIN_COLOR" };
      if (guardadosDisp ? guardadosDisp.includes(c.grupo) : def.disponible) coloresElegidosModal.add(c.grupo);
      coloresEtiquetasModal.set(c.grupo, textoSeguro(guardadosEtiq[c.grupo]).trim() || def.etiqueta || c.nombre);
    }
    root.querySelector("#titModalColores").textContent = `${contexto.provNombre} • ${textoSeguro(contexto.file?.name)}`;
    renderModalColoresExcel(); modalColoresExcel.classList.remove("hidden");
  }

  listaColoresExcel.addEventListener("change", (e) => { if (!e.target.classList.contains("chk-color-excel")) return; const grp = e.target.closest(".fila-color-excel")?.dataset.colorGrupo; if (grp) { if (e.target.checked) coloresElegidosModal.add(grp); else coloresElegidosModal.delete(grp); actualizarResumenModalColores(); } });
  listaColoresExcel.addEventListener("input", (e) => { if (e.target.classList.contains("inp-etiqueta-color")) { const grp = e.target.closest(".fila-color-excel")?.dataset.colorGrupo; if (grp) coloresEtiquetasModal.set(grp, e.target.value); } });
  root.querySelector("#btnConfirmarColoresExcel").addEventListener("click", async () => {
    if (!cargaColoresPendiente) return;
    const ctx = cargaColoresPendiente, elegidos = new Set(coloresElegidosModal), etiquetasFinales = {};
    for (const c of ctx.resumenColores) etiquetasFinales[c.grupo] = textoSeguro(coloresEtiquetasModal.get(c.grupo)).trim() || c.nombre;
    cargaColoresPendiente = null; modalColoresExcel.classList.add("hidden");
    await ejecutarGuardadoExcel({ ...ctx, modoLista: "colores", noIncluyeStock: true, usaColores: true, coloresDisponiblesSet: elegidos, coloresEtiquetasObj: etiquetasFinales });
  });

  btnNuevaUbic.addEventListener("click", abrirModalCrearUbicacion);
  root.querySelector("#btnGuardarSoloUbic").addEventListener("click", async () => { try { const nombre = await crearUbicacionSiNoExiste(inpNombreNuevaUbic.value); cerrarTodosModales(); poblarFiltros(); ubicFilterEl.value = nombre; render(); } catch (err) { alert(err.message); } });
  root.querySelector("#btnGuardarUbicYAnadir").addEventListener("click", async () => { try { const nombre = await crearUbicacionSiNoExiste(inpNombreNuevaUbic.value); cerrarTodosModales(); poblarFiltros(); ubicFilterEl.value = nombre; render(); abrirModalAnadirProductos(nombre); } catch (err) { alert(err.message); } });
  inpNombreNuevaUbic.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); root.querySelector("#btnGuardarUbicYAnadir").click(); } });
  listaDestinosMover.addEventListener("click", async (e) => { const btn = e.target.closest(".btn-elegir-destino"); if (btn && await moverProductosAUbicacion(moverObjetivosIds, decodeURIComponent(btn.dataset.destinoUbic || ""))) cerrarTodosModales(); });
  root.querySelector("#btnCrearYMoverModal").addEventListener("click", async () => { const nombre = normalizarUbicacion(inpNuevaUbicMover.value); if (!nombre || nombre.length < 2) return alert("Escribe el nombre de la nueva ubicación."); if (await moverProductosAUbicacion(moverObjetivosIds, nombre)) cerrarTodosModales(); });
  inpNuevaUbicMover.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); root.querySelector("#btnCrearYMoverModal").click(); } });
  busqModalAnadir.addEventListener("input", renderListaModalAnadir);
  provModalAnadir.addEventListener("change", renderListaModalAnadir);
  chkModalSoloStock.addEventListener("change", renderListaModalAnadir);
  chkModalSoloSinUbic.addEventListener("change", renderListaModalAnadir);
  listaModalAnadir.addEventListener("change", (e) => {
    if (!e.target.classList.contains("chk-modal-prod")) return;
    const row = e.target.closest(".fila-modal-anadir");
    if (!row) return;
    const pid = decodeURIComponent(row.dataset.mpid || "");
    if (e.target.checked) { seleccionadosModalAnadir.add(pid); row.className = "fila-modal-anadir flex items-center gap-2.5 p-2.5 rounded-xl border cursor-pointer select-none transition bg-emerald-50 border-emerald-400"; }
    else { seleccionadosModalAnadir.delete(pid); row.className = "fila-modal-anadir flex items-center gap-2.5 p-2.5 rounded-xl border cursor-pointer select-none transition bg-slate-50 border-slate-200 hover:bg-slate-100"; }
    actualizarFooterModalAnadir();
  });
  root.querySelector("#btnConfirmarMoverModalAnadir").addEventListener("click", async () => {
    const ids = Array.from(seleccionadosModalAnadir);
    if (!ids.length) return;
    const btn = root.querySelector("#btnConfirmarMoverModalAnadir");
    btn.disabled = true; btn.textContent = "Moviendo...";
    if (await moverProductosAUbicacion(ids, ubicDestinoAnadir)) { ubicFilterEl.value = ubicDestinoAnadir; cerrarTodosModales(); render(); }
    else actualizarFooterModalAnadir();
  });

  function actualizarBarraSeleccion() {
    if (!usaDobleInventario || origen !== "almacen" || !modoSeleccion) {
      barraSelMasiva.classList.add("hidden");
      btnModoSel.className = `${usaDobleInventario ? "" : "hidden "}px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer`;
      btnModoSel.textContent = "☑ Seleccionar";
      return;
    }
    btnModoSel.className = "px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-extrabold cursor-pointer";
    btnModoSel.textContent = `☑ Seleccionando (${seleccionados.size})`;
    root.querySelector("#cntSeleccionados").textContent = String(seleccionados.size);
    barraSelMasiva.classList.toggle("hidden", seleccionados.size === 0);
  }

  btnModoSel.addEventListener("click", () => { if (!usaDobleInventario) return; modoSeleccion = !modoSeleccion; if (!modoSeleccion) seleccionados.clear(); render(); });
  root.querySelector("#btnLimpiarSeleccion").addEventListener("click", () => { seleccionados.clear(); modoSeleccion = false; render(); });
  root.querySelector("#btnMoverSeleccionados").addEventListener("click", () => { if (seleccionados.size) abrirModalMover(Array.from(seleccionados)); });
  root.querySelector("#btnAnadirProdsUbicActiva").addEventListener("click", () => { const u = ubicFilterEl.value; if (u && u !== "__SIN_UBIC__") abrirModalAnadirProductos(u); });
  root.querySelector("#btnEliminarUbicActiva").addEventListener("click", async () => {
    const u = ubicFilterEl.value;
    if (!u || u === "__SIN_UBIC__") return;
    const afectados = productos.filter((p) => normalizarUbicacion(p?.ubicacion) === u);
    if (!confirm(afectados.length ? `¿Eliminar la ubicación "${u}"? Los ${afectados.length} producto(s) quedarán sin ubicación.` : `¿Eliminar la ubicación "${u}"?`)) return;
    try { if (afectados.length) await moverProductosAUbicacion(afectados.map((p) => p.id), ""); await guardarListaUbicacionesEmpresa(obtenerUbicacionesUnicas().filter((x) => x !== u)); ubicFilterEl.value = ""; poblarFiltros(); render(); }
    catch (err) { alert("No se pudo eliminar la ubicación: " + err.message); }
  });
  chipsUbicEl.addEventListener("click", (e) => { const chip = e.target.closest("[data-chip-ubic]"); if (chip) { ubicFilterEl.value = decodeURIComponent(chip.dataset.chipUbic || ""); render(); } });
  chipsColoresPlantaEl.addEventListener("click", (e) => { const chip = e.target.closest("[data-chip-color]"); if (chip) { colorFiltroPlanta = decodeURIComponent(chip.dataset.chipColor || ""); render(); } });

  /* ===== MODAL DETALLE DE MODELO ===== */
  function renderModalDetalleModelo() {
    if (!modeloModalClave) return;
    const esAlm = !usaDobleInventario || origen === "almacen";
    const filtrados = obtenerFiltrados();
    const modelos = agruparModelosDinamicos(filtrados, esAlm);
    const m = modelos.find((x) => x.clave === modeloModalClave);

    if (!m) { modalDetalleModelo.classList.add("hidden"); modeloModalClave = ""; return; }

    const cfgCat = resolverConfigCategoria(m.categoria);
    const undLbl = cfgCat.tipoTalla === "calzado" ? "pares" : "und";
    const tallasOrdenadas = Array.from(m.tallasMap.values()).sort((a, b) => ordenarNatural(a.talla, b.talla));
    let tallaActiva = tallaSeleccionadaPorModelo.get(m.clave);
    if (!tallaActiva || !m.tallasMap.has(tallaActiva)) {
      const primeraConStock = tallasOrdenadas.find((t) => t.stockTalla > 0);
      tallaActiva = primeraConStock ? primeraConStock.talla : (tallasOrdenadas[0]?.talla || "");
      tallaSeleccionadaPorModelo.set(m.clave, tallaActiva);
    }
    const tallaObjActiva = tallasOrdenadas.find((t) => t.talla === tallaActiva) || tallasOrdenadas[0] || null;
    const pUsdt = m.precioUsdt > 0 ? m.precioUsdt : m.costoUsd;
    const pBcv = m.precioBcv > 0 ? m.precioBcv : (pUsdt > 0 ? pUsdt + recargoBcv : 0);
    const pEur = m.precioEur > 0 ? m.precioEur : (pUsdt > 0 ? pUsdt + recargoEur : 0);
    const pDetalMult = m.precioUsdt > 0 && !usaPrecioDirecto ? m.precioUsdt : (m.costoUsd * fDetal);
    const pMayorMult = m.costoUsd * fMayor;
    const idsStr = m.items.map((x) => x.id).join(",");

    const fotoHtml = cfgCat.usaFoto
      ? (m.foto
          ? `<button type="button" data-mids="${encodeURIComponent(idsStr)}" data-mnom="${encodeURIComponent(m.nombre)}" title="Cambiar foto" class="btn-foto-modelo w-16 h-16 rounded-2xl overflow-hidden border border-slate-200 hover:border-slate-950 shrink-0 relative group cursor-pointer bg-white"><img src="${escaparHtml(m.foto)}" alt="${escaparHtml(m.nombre)}" class="w-full h-full object-cover" /><span class="absolute inset-0 bg-slate-950/55 text-white text-[10px] font-extrabold opacity-0 group-hover:opacity-100 flex items-center justify-center transition">📷</span></button>`
          : `<button type="button" data-mids="${encodeURIComponent(idsStr)}" data-mnom="${encodeURIComponent(m.nombre)}" title="Subir foto" class="btn-foto-modelo w-16 h-16 rounded-2xl border-2 border-dashed border-slate-300 hover:border-slate-950 hover:bg-slate-50 text-slate-400 hover:text-slate-900 flex flex-col items-center justify-center shrink-0 cursor-pointer transition"><span class="text-base leading-none">📷</span><span class="text-[8px] font-extrabold uppercase mt-0.5">Foto</span></button>`)
      : "";

    const botonesTallas = (cfgCat.usaTalla || tallasOrdenadas.length > 1)
      ? tallasOrdenadas.map((t) => {
          const sel = t.talla === tallaObjActiva?.talla;
          const sinStock = t.stockTalla <= 0;
          const todaPausada = t.variantes.every((v) => v.activoParaFactura === false);
          return `
            <button type="button" data-mkey="${encodeURIComponent(m.clave)}" data-talla="${encodeURIComponent(t.talla)}" class="btn-pick-talla-modelo px-3 py-1.5 rounded-xl border text-xs font-mono-ve font-extrabold cursor-pointer transition flex items-center gap-1.5 ${
              sel ? "bg-slate-950 border-slate-950 text-white shadow-xs" : (sinStock ? "bg-slate-50 border-slate-200 text-slate-400" : "bg-white border-slate-300 hover:border-slate-950 text-slate-800")
            }">
              <span>${escaparHtml(t.talla)}</span>
              <span class="text-[10px] font-sans ${sel ? "text-emerald-300" : (sinStock ? "text-slate-400" : "text-emerald-700")}">(${t.stockTalla})</span>
              ${todaPausada ? `<span class="text-[9px] font-sans opacity-75">⏸</span>` : ""}
            </button>
          `;
        }).join("")
      : "";

    const listaColoresTalla = tallaObjActiva
      ? tallaObjActiva.variantes.map((v) => {
          const stVar = Math.max(0, Number(esAlm ? (v.stockAlmacen || 0) : (v.stockPlanta || 0)));
          const colorTxt = normalizarNombreColor(v.colorProducto) || "ESTÁNDAR / ÚNICO";
          const ubicVar = normalizarUbicacion(v.ubicacion);
          const pausada = v.activoParaFactura === false;
          const vPrecio = usaPrecioDirecto
            ? Number(v.precioVentaUsdt || v.precioVentaFijoUsd || pUsdt)
            : Number(v.precioVentaFijoUsd || (Number(v.costoUsd || 0) * fDetal));
          return `
            <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-2 ${pausada ? "opacity-75" : ""}">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="text-xs font-extrabold text-slate-900">${escaparHtml(colorTxt)}</span>
                  <span class="font-mono-ve text-[10px] text-slate-400">${escaparHtml(v.codigo || "")}</span>
                  ${pausada ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-900">Pausada en facturas</span>` : ""}
                  ${usaDobleInventario && esAlm && ubicVar ? `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800">📍 ${escaparHtml(ubicVar)}</span>` : ""}
                </div>
                <div class="text-[11px] text-slate-500 font-semibold mt-0.5">Costo: $${Number(v.costoUsd || 0).toFixed(2)} • Venta: $${vPrecio.toFixed(2)}</div>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <span class="font-mono-ve text-xs font-extrabold px-2.5 py-1 rounded-lg ${stVar > 0 ? "bg-emerald-100 text-emerald-900" : "bg-slate-200 text-slate-600"}">${stVar} ${undLbl}</span>
                <button type="button" data-pid="${encodeURIComponent(v.id)}" class="btn-edit-prod px-2.5 py-1.5 rounded-lg bg-white hover:bg-slate-950 hover:text-white border border-slate-300 text-slate-800 text-[11px] font-extrabold cursor-pointer transition">✎ Ajustar</button>
              </div>
            </div>
          `;
        }).join("")
      : "";

    const preciosHtml = usaPrecioDirecto
      ? `
        <div class="grid grid-cols-3 gap-2 text-center">
          <div class="p-2 rounded-xl bg-emerald-50/70 border border-emerald-200/80"><div class="text-[9px] font-extrabold uppercase text-emerald-700">USDT</div><div class="font-mono-ve text-xs font-extrabold text-emerald-950">$${pUsdt.toFixed(2)}</div></div>
          <div class="p-2 rounded-xl bg-sky-50/70 border border-sky-200/80"><div class="text-[9px] font-extrabold uppercase text-sky-700">BCV (+${recargoBcv})</div><div class="font-mono-ve text-xs font-extrabold text-sky-950">$${pBcv.toFixed(2)}</div></div>
          <div class="p-2 rounded-xl bg-violet-50/70 border border-violet-200/80"><div class="text-[9px] font-extrabold uppercase text-violet-700">EUR (+${recargoEur})</div><div class="font-mono-ve text-xs font-extrabold text-violet-950">€${pEur.toFixed(2)}</div></div>
        </div>
      `
      : `
        <div class="grid grid-cols-3 gap-2 text-center">
          <div class="p-2 rounded-xl bg-slate-50 border border-slate-200"><div class="text-[9px] font-extrabold uppercase text-slate-500">Costo</div><div class="font-mono-ve text-xs font-extrabold text-slate-900">$${m.costoUsd.toFixed(2)}</div></div>
          <div class="p-2 rounded-xl bg-emerald-50/70 border border-emerald-200/80"><div class="text-[9px] font-extrabold uppercase text-emerald-700">Detal (×${fDetal})</div><div class="font-mono-ve text-xs font-extrabold text-emerald-950">$${pDetalMult.toFixed(2)}</div></div>
          <div class="p-2 rounded-xl bg-sky-50/70 border border-sky-200/80"><div class="text-[9px] font-extrabold uppercase text-sky-700">Mayor (×${fMayor})</div><div class="font-mono-ve text-xs font-extrabold text-sky-950">$${pMayorMult.toFixed(2)}</div></div>
        </div>
      `;

    bodyModalDetalleModelo.innerHTML = `
      <div class="flex items-start justify-between gap-3">
        <div class="flex items-start gap-3 min-w-0 flex-1">
          ${fotoHtml}
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              ${m.marca && m.marca !== "GENÉRICO" ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">${escaparHtml(m.marca)}</span>` : ""}
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">${escaparHtml(m.categoria)}</span>
              <span class="font-mono-ve text-[10px] font-extrabold px-2 py-0.5 rounded-full ${m.stockTotal > 0 ? "bg-emerald-50 text-emerald-800 border border-emerald-200" : "bg-slate-100 text-slate-500"}">${m.stockTotal} ${undLbl}</span>
            </div>
            <h3 class="text-base font-extrabold text-slate-950 leading-snug mt-1">${escaparHtml(m.nombre)}</h3>
          </div>
        </div>
        <button type="button" id="btnCerrarModalDetalleMod" class="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-xs font-extrabold text-slate-600 flex items-center justify-center cursor-pointer shrink-0">✕</button>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button type="button" data-mkey="${encodeURIComponent(m.clave)}" class="btn-editar-corrida-modelo flex-1 px-3 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
          ✎ Editar Corrida / Precios
        </button>
        ${cfgCat.usaColor ? `<button type="button" data-mkey="${encodeURIComponent(m.clave)}" class="btn-add-color-modelo px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">+ Nuevo Color</button>` : ""}
      </div>

      ${preciosHtml}
      ${botonesTallas ? `<div class="space-y-2"><div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">1. Selecciona una talla / medida:</div><div class="flex flex-wrap gap-1.5">${botonesTallas}</div></div>` : ""}
      ${tallaObjActiva ? `<div class="space-y-2"><div class="flex items-center justify-between text-[10px] font-extrabold uppercase tracking-wider text-slate-500"><span>${botonesTallas ? `2. Variantes en ${escaparHtml(tallaObjActiva.talla)}` : "Variantes"}</span><span class="text-slate-900">${tallaObjActiva.stockTalla} ${undLbl}</span></div><div class="space-y-1.5">${listaColoresTalla}</div></div>` : ""}
    `;

    modalDetalleModelo.classList.remove("hidden");
  }

  bodyModalDetalleModelo.addEventListener("click", (e) => {
    if (e.target.closest("#btnCerrarModalDetalleMod")) { modalDetalleModelo.classList.add("hidden"); modeloModalClave = ""; return; }
    const btnFoto = e.target.closest(".btn-foto-modelo");
    if (btnFoto) {
      e.preventDefault(); e.stopPropagation();
      const ids = decodeURIComponent(btnFoto.dataset.mids || "").split(",").filter(Boolean);
      if (ids.length) { modeloFotoTarget = { ids, nombreModelo: decodeURIComponent(btnFoto.dataset.mnom || "Modelo") }; fileFotoModeloEl.click(); }
      return;
    }
    const btnCorrida = e.target.closest(".btn-editar-corrida-modelo");
    if (btnCorrida) {
      const mkey = decodeURIComponent(btnCorrida.dataset.mkey || "");
      const modelos = agruparModelosDinamicos(obtenerFiltrados(), !usaDobleInventario || origen === "almacen");
      const m = modelos.find((x) => x.clave === mkey);
      if (m) abrirModalProductoManual(null, { modoCorridaModelo: m });
      return;
    }
    const btnAddCol = e.target.closest(".btn-add-color-modelo");
    if (btnAddCol) {
      const mkey = decodeURIComponent(btnAddCol.dataset.mkey || "");
      const modelos = agruparModelosDinamicos(obtenerFiltrados(), !usaDobleInventario || origen === "almacen");
      const m = modelos.find((x) => x.clave === mkey);
      if (m) abrirModalProductoManual(null, { prefillModelo: m });
      return;
    }
    const btnPickTalla = e.target.closest(".btn-pick-talla-modelo");
    if (btnPickTalla) {
      const mkey = decodeURIComponent(btnPickTalla.dataset.mkey || "");
      if (mkey) { tallaSeleccionadaPorModelo.set(mkey, decodeURIComponent(btnPickTalla.dataset.talla || "")); renderModalDetalleModelo(); }
      return;
    }
    const btnEdit = e.target.closest(".btn-edit-prod");
    if (btnEdit) { const prod = productos.find((p) => p.id === decodeURIComponent(btnEdit.dataset.pid || "")); if (prod) abrirModalProductoManual(prod); }
  });

  contEl.addEventListener("click", (e) => {
    const btnFoto = e.target.closest(".btn-foto-modelo");
    if (btnFoto) {
      e.preventDefault(); e.stopPropagation();
      const ids = decodeURIComponent(btnFoto.dataset.mids || "").split(",").filter(Boolean);
      if (ids.length) { modeloFotoTarget = { ids, nombreModelo: decodeURIComponent(btnFoto.dataset.mnom || "Modelo") }; fileFotoModeloEl.click(); }
      return;
    }
    const btnToggleMod = e.target.closest(".btn-toggle-modelo-card");
    if (btnToggleMod) { e.preventDefault(); e.stopPropagation(); modeloModalClave = decodeURIComponent(btnToggleMod.dataset.mkey || ""); renderModalDetalleModelo(); return; }
    const btnEditProd = e.target.closest(".btn-edit-prod");
    if (btnEditProd) { e.preventDefault(); e.stopPropagation(); const prod = productos.find((p) => p.id === decodeURIComponent(btnEditProd.dataset.pid || "")); if (prod) abrirModalProductoManual(prod); return; }
    const btnAddGrupo = e.target.closest(".btn-add-ubic-grupo");
    if (btnAddGrupo) { e.preventDefault(); e.stopPropagation(); abrirModalAnadirProductos(decodeURIComponent(btnAddGrupo.dataset.ubic || "")); return; }
    const btnMoverUno = e.target.closest(".btn-mover-prod");
    if (btnMoverUno) { e.preventDefault(); e.stopPropagation(); abrirModalMover([decodeURIComponent(btnMoverUno.dataset.pid || "")]); }
  });

  contEl.addEventListener("change", (e) => {
    if (!e.target.classList.contains("chk-sel-prod")) return;
    const pid = decodeURIComponent(e.target.dataset.pid || "");
    const card = e.target.closest(".fila-prod-cat");
    if (e.target.checked) { seleccionados.add(pid); card?.classList.add("ring-2", "ring-emerald-500", "bg-emerald-50/50"); }
    else { seleccionados.delete(pid); card?.classList.remove("ring-2", "ring-emerald-500", "bg-emerald-50/50"); }
    actualizarBarraSeleccion();
  });

  function renderSugerenciasProveedor() {
    if (!usaDobleInventario) { sugProv.classList.add("hidden"); return; }
    const raw = inpProv.value.trim(), norm = normalizarTexto(raw);
    const exacto = proveedores.find((p) => normalizarTexto(p?.nombre) === norm);
    const coincidencias = norm ? proveedores.filter((p) => normalizarTexto(p?.nombre).includes(norm)) : proveedores;
    if (!modoCargaEditadoManual) { modoCargaExcel = inferirModoProveedor(raw, exacto || null); renderSelectorModoExcel(); }
    if (!raw) { estadoProv.textContent = proveedores.length ? `Tienes ${proveedores.length} proveedor(es) registrado(s).` : "Escribe el nombre (ej. GENERAL) para crear el primero."; estadoProv.className = "text-[11px] font-bold text-slate-500"; }
    else if (exacto) { estadoProv.textContent = `✓ Proveedor registrado: ${exacto.nombre}.`; estadoProv.className = "text-[11px] font-extrabold text-emerald-700"; }
    else { estadoProv.textContent = `✦ Nuevo proveedor: "${raw.toUpperCase()}".`; estadoProv.className = "text-[11px] font-extrabold text-sky-700"; }
    if (!coincidencias.length) { sugProv.classList.add("hidden"); return; }
    sugProv.innerHTML = coincidencias.slice(0, 12).map((p) => `<button type="button" class="btn-pick-prov w-full text-left px-3 py-2 text-xs font-extrabold text-slate-800 hover:bg-slate-100 flex items-center justify-between cursor-pointer" data-nombre="${encodeURIComponent(p.nombre)}"><span>${escaparHtml(p.nombre)}</span></button>`).join("");
    sugProv.classList.remove("hidden");
  }

  btnAbrirExcel.addEventListener("click", () => {
    if (!usaDobleInventario) { proveedorActivoSubida = "GENERAL"; modoCargaExcel = "normal"; fileInput.click(); return; }
    panelProv.classList.toggle("hidden");
    if (!panelProv.classList.contains("hidden")) {
      root.querySelector("#titPanelExcelProv").textContent = usaCategoriasDinamicas && origen === "almacen" ? `1. Selecciona o crea el Proveedor para cargar en ${lblAlmTitulo}` : `1. Selecciona o crea el Proveedor de la lista de ${lblPlaTitulo}`;
      proveedorActivoSubida = "";
      if (usaCategoriasDinamicas && !inpProv.value.trim()) inpProv.value = "GENERAL";
      modoCargaEditadoManual = false; inpProv.focus(); renderSugerenciasProveedor();
    }
  });
  root.querySelector("#btnCerrarPanelExcel").addEventListener("click", () => panelProv.classList.add("hidden"));
  inpProv.addEventListener("input", () => { proveedorActivoSubida = ""; modoCargaEditadoManual = false; renderSugerenciasProveedor(); });
  inpProv.addEventListener("focus", renderSugerenciasProveedor);
  sugProv.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-pick-prov");
    if (!btn) return;
    const nomSel = decodeURIComponent(btn.dataset.nombre || "");
    inpProv.value = nomSel; proveedorActivoSubida = nomSel; modoCargaEditadoManual = false;
    modoCargaExcel = inferirModoProveedor(nomSel, proveedores.find((p) => p.nombre === nomSel) || null);
    renderSelectorModoExcel(); renderSugerenciasProveedor(); sugProv.classList.add("hidden");
  });
  root.querySelector("#btnConfirmarSubirExcel").addEventListener("click", () => {
    const nombreLimpio = (inpProv.value.trim() || (!usaDobleInventario ? "GENERAL" : "")).toUpperCase();
    if (!nombreLimpio || nombreLimpio.length < 2) return alert("Escribe o selecciona el nombre del proveedor antes de cargar el Excel.");
    proveedorActivoSubida = usaDobleInventario ? nombreLimpio : "GENERAL";
    fileInput.click();
  });

  function actualizarTabsUI() {
    if (!usaDobleInventario) {
      origen = "almacen"; tituloInv.textContent = "Inventario General";
      btnAbrirExcel.classList.remove("hidden"); btnNuevaUbic.classList.add("hidden"); btnModoSel.classList.add("hidden");
      ubicFilterEl.classList.add("hidden"); bloqueUbicAlmacen.classList.add("hidden"); bloqueColoresPlanta.classList.add("hidden");
      actualizarBarraSeleccion(); return;
    }
    const esAlm = origen === "almacen";
    tabAlm.className = esAlm ? "p-3 rounded-2xl border-2 text-left transition cursor-pointer bg-slate-950 text-white border-slate-950" : "p-3 rounded-2xl border-2 text-left transition cursor-pointer bg-white text-slate-800 border-slate-200 hover:border-slate-400";
    tabPla.className = !esAlm ? "p-3 rounded-2xl border-2 text-left transition cursor-pointer bg-sky-900 text-white border-sky-900" : "p-3 rounded-2xl border-2 text-left transition cursor-pointer bg-white text-slate-800 border-slate-200 hover:border-slate-400";
    tituloInv.textContent = esAlm ? `Inventario ${lblAlmTitulo}` : `Inventario ${lblPlaTitulo} (Por Proveedor)`;
    btnAbrirExcel.classList.toggle("hidden", !usaCategoriasDinamicas && esAlm);
    btnNuevaUbic.classList.toggle("hidden", !esAlm); btnModoSel.classList.toggle("hidden", !esAlm);
    ubicFilterEl.classList.toggle("hidden", !esAlm); bloqueUbicAlmacen.classList.toggle("hidden", !esAlm);
    if (esAlm) { if (!usaCategoriasDinamicas) panelProv.classList.add("hidden"); bloqueColoresPlanta.classList.add("hidden"); }
    else { modoSeleccion = false; seleccionados.clear(); }
    actualizarBarraSeleccion();
  }

  function renderBarraUbicaciones() {
    if (!usaDobleInventario || origen !== "almacen") { bloqueUbicAlmacen.classList.add("hidden"); return; }
    const ubicaciones = obtenerUbicacionesUnicas(), { conteo, sinUbic } = contarProductosPorUbicacion(), sel = ubicFilterEl.value;
    const btnCls = (act) => act ? "px-2.5 py-1 rounded-full text-[11px] font-extrabold cursor-pointer bg-slate-950 text-white border border-slate-950" : "px-2.5 py-1 rounded-full text-[11px] font-bold cursor-pointer bg-white text-slate-700 border border-slate-300 hover:border-slate-950";
    chipsUbicEl.innerHTML = [`<button type="button" data-chip-ubic="" class="${btnCls(sel === "")}">Todas</button>`, `<button type="button" data-chip-ubic="${encodeURIComponent("__SIN_UBIC__")}" class="${btnCls(sel === "__SIN_UBIC__")}">Sin ubicación (${sinUbic})</button>`, ...ubicaciones.map((u) => `<button type="button" data-chip-ubic="${encodeURIComponent(u)}" class="${btnCls(sel === u)}">📍 ${escaparHtml(u)} (${conteo.get(u) || 0})</button>`)].join("");
    if (sel && sel !== "__SIN_UBIC__") { root.querySelector("#txtBannerUbicNombre").textContent = sel; root.querySelector("#txtBannerUbicCount").textContent = `• ${conteo.get(sel) || 0} ítem(s)`; bannerUbicEl.classList.remove("hidden"); }
    else bannerUbicEl.classList.add("hidden");
  }

  function renderBarraColoresPlanta() {
    if (!usaDobleInventario || origen !== "planta") { bloqueColoresPlanta.classList.add("hidden"); return; }
    const provSel = provFilterEl.value, mapa = new Map();
    let totalConColor = 0;
    for (const p of productos) {
      if (provSel && textoSeguro(p?.proveedor) !== provSel) continue;
      const grp = textoSeguro(p?.colorPlantaGrupo).trim();
      if (!grp) continue;
      totalConColor++;
      if (!mapa.has(grp)) mapa.set(grp, { grupo: grp, nombre: p.colorPlantaNombre || LEYENDA_DEFAULT_COLORES[grp]?.etiqueta || grp, hex: p.colorPlantaHex || "#FFFFFF", cantidad: 0 });
      mapa.get(grp).cantidad += 1;
    }
    if (!mapa.size) { colorFiltroPlanta = ""; bloqueColoresPlanta.classList.add("hidden"); return; }
    if (colorFiltroPlanta && !mapa.has(colorFiltroPlanta)) colorFiltroPlanta = "";
    const lista = Array.from(mapa.values()).sort((a, b) => (a.grupo === "SIN_COLOR" ? 1 : b.grupo === "SIN_COLOR" ? -1 : b.cantidad - a.cantidad));
    const btnCls = (act) => act ? "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-extrabold cursor-pointer bg-slate-950 text-white border border-slate-950" : "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold cursor-pointer bg-white text-slate-700 border border-slate-300 hover:border-slate-950";
    chipsColoresPlantaEl.innerHTML = `<button type="button" data-chip-color="" class="${btnCls(colorFiltroPlanta === "")}">Todos (${totalConColor})</button>` + lista.map((c) => `<button type="button" data-chip-color="${encodeURIComponent(c.grupo)}" class="${btnCls(colorFiltroPlanta === c.grupo)}"><span class="w-2.5 h-2.5 rounded-full border border-slate-400 inline-block shrink-0" style="background:${escaparHtml(c.hex)}"></span><span>${escaparHtml(c.nombre)} (${c.cantidad})</span></button>`).join("");
    bloqueColoresPlanta.classList.remove("hidden");
  }

  function renderPanelCambios() {
    const listaReportes = Array.from(reportesPorProv.values()).sort((a, b) => Number(b.actualizadoTs || 0) - Number(a.actualizadoTs || 0));
    if (!listaReportes.length) { panelCambios.classList.add("hidden"); return; }
    if (!provReporteActivo || !reportesPorProv.has(provReporteActivo)) { provReporteActivo = listaReportes[0].proveedorId; seccionReporteActiva = null; }
    panelCambios.classList.remove("hidden");

    root.querySelector("#tabsReportesProv").innerHTML = usaDobleInventario && listaReportes.length > 1
      ? listaReportes.map((rep) => `<button type="button" class="btn-tab-rep px-3 py-1 rounded-full text-[11px] font-extrabold cursor-pointer ${rep.proveedorId === provReporteActivo ? "bg-slate-950 text-white" : "bg-white border border-slate-300 text-slate-700 hover:bg-slate-100"}" data-provid="${rep.proveedorId}">${escaparHtml(rep.proveedor || rep.proveedorId)}</button>`).join("")
      : "";

    const r = reportesPorProv.get(provReporteActivo);
    const boxInicial = root.querySelector("#boxCargaInicial"), boxDetalle = root.querySelector("#boxCambiosDetalle"), hintEl = root.querySelector("#hintReporteBotones"), botonesEl = root.querySelector("#botonesReporteCambios"), detalleEl = root.querySelector("#detalleReporteActivo");
    root.querySelector("#metaUltimaAct").textContent = usaDobleInventario ? `${r.proveedor || "GENERAL"} • ${r.archivo || "Excel"} • ${r.fechaIso || "---"}` : `${r.archivo || "Excel"} • ${r.fechaIso || "---"}`;

    if (r.esCargaInicial) {
      boxInicial.classList.remove("hidden"); boxDetalle.classList.add("hidden");
      boxInicial.innerHTML = `<div class="font-extrabold text-emerald-800 mb-1">✓ Carga Inicial completada (${escaparHtml(r.archivo || "Excel")})</div><div>Se registraron <strong>${r.totalCargados || 0} variantes</strong>.</div>`;
      return;
    }

    boxInicial.classList.add("hidden"); boxDetalle.classList.remove("hidden");
    const secciones = [
      { key: "nuevos", count: r.totalNuevos ?? (r.nuevos || []).length, items: r.nuevos || [], label: "Productos Nuevos", titulo: "✦ Productos Nuevos", icono: "✦", clsInactivo: "bg-emerald-50 border-emerald-300 text-emerald-900", clsActivo: "bg-emerald-700 border-emerald-700 text-white", hdrCls: "bg-emerald-50 border-emerald-200 text-emerald-950" },
      { key: "precios", count: r.totalSubieronPrecio ?? (r.subieronPrecio || []).length, items: r.subieronPrecio || [], label: "Cambio de Precio", titulo: "📈 Cambio de Precio Costo", icono: "📈", clsInactivo: "bg-amber-50 border-amber-300 text-amber-900", clsActivo: "bg-amber-600 border-amber-600 text-white", hdrCls: "bg-amber-50 border-amber-200 text-amber-950" },
      { key: "llegaron", count: r.totalLlegaron ?? (r.llegaron || []).length, items: r.llegaron || [], label: "Agotados ya Disponibles", titulo: "↑ Disponibles de Nuevo", icono: "↑", clsInactivo: "bg-sky-50 border-sky-300 text-sky-900", clsActivo: "bg-sky-700 border-sky-700 text-white", hdrCls: "bg-sky-50 border-sky-200 text-sky-950" },
      { key: "agotados", count: r.totalAgotados ?? (r.agotados || []).length, items: r.agotados || [], label: "Disponibles ya Agotados", titulo: "↓ Agotados", icono: "↓", clsInactivo: "bg-rose-50 border-rose-300 text-rose-900", clsActivo: "bg-rose-600 border-rose-600 text-white", hdrCls: "bg-rose-50 border-rose-200 text-rose-950" }
    ].filter((s) => s.count > 0);

    if (!secciones.length) { seccionReporteActiva = null; hintEl.classList.add("hidden"); botonesEl.innerHTML = `<div class="w-full p-2.5 rounded-xl bg-white border border-emerald-200 text-xs font-bold text-emerald-800">✓ Sin cambios detectados respecto a la actualización anterior.</div>`; detalleEl.classList.add("hidden"); return; }
    if (seccionReporteActiva && !secciones.some((s) => s.key === seccionReporteActiva)) seccionReporteActiva = null;
    hintEl.classList.remove("hidden");
    botonesEl.innerHTML = secciones.map((s) => `<button type="button" data-rep-sec="${s.key}" class="btn-sec-rep inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-extrabold cursor-pointer ${seccionReporteActiva === s.key ? s.clsActivo : s.clsInactivo}"><span>${s.icono}</span><span>${s.label}</span><span class="font-mono-ve px-1.5 py-0.5 rounded-full text-[10px] ${seccionReporteActiva === s.key ? "bg-white/20 text-white" : "bg-white/80 text-slate-900"}">${s.count}</span><span>${seccionReporteActiva === s.key ? "▲" : "▼"}</span></button>`).join("");

    if (!seccionReporteActiva) { detalleEl.classList.add("hidden"); return; }
    const secActiva = secciones.find((s) => s.key === seccionReporteActiva);
    const filasHtml = secActiva.key === "precios"
      ? secActiva.items.slice(0, 150).map((x) => `<div class="py-2 px-3 border-b border-slate-100 last:border-0 flex items-center justify-between gap-2 text-[11px]"><div class="min-w-0"><strong class="font-mono-ve text-slate-900">${escaparHtml(x.codigo)}</strong> — ${escaparHtml(x.descripcion)}</div><div class="font-mono-ve text-right shrink-0 text-amber-900 font-extrabold">$${Number(x.costoAnterior || 0).toFixed(2)} → $${Number(x.costoNuevo || 0).toFixed(2)}</div></div>`).join("")
      : secActiva.items.slice(0, 150).map((x) => `<div class="py-2 px-3 border-b border-slate-100 last:border-0 flex items-center justify-between gap-2 text-[11px]"><div class="min-w-0"><strong class="font-mono-ve text-slate-900">${escaparHtml(x.codigo)}</strong> — ${escaparHtml(x.descripcion)}</div>${secActiva.key !== "agotados" && x.costoUsd !== undefined ? `<span class="font-mono-ve font-extrabold text-slate-800 shrink-0">$${Number(x.costoUsd || 0).toFixed(2)}</span>` : ""}</div>`).join("");

    detalleEl.innerHTML = `<div class="px-3 py-2 border-b flex items-center justify-between gap-2 ${secActiva.hdrCls}"><span class="text-xs font-extrabold">${secActiva.titulo} (${secActiva.count})</span><button type="button" id="btnCerrarDetalleRep" class="text-[11px] font-extrabold cursor-pointer">Ocultar ✕</button></div><div class="max-h-64 overflow-y-auto">${filasHtml}</div>`;
    detalleEl.classList.remove("hidden");
  }

  root.querySelector("#tabsReportesProv").addEventListener("click", (e) => { const btn = e.target.closest(".btn-tab-rep"); if (btn) { provReporteActivo = btn.dataset.provid; seccionReporteActiva = null; renderPanelCambios(); } });
  root.querySelector("#botonesReporteCambios").addEventListener("click", (e) => { const btn = e.target.closest(".btn-sec-rep"); if (btn) { seccionReporteActiva = seccionReporteActiva === btn.dataset.repSec ? null : btn.dataset.repSec; renderPanelCambios(); } });
  root.querySelector("#detalleReporteActivo").addEventListener("click", (e) => { if (e.target.closest("#btnCerrarDetalleRep")) { seccionReporteActiva = null; renderPanelCambios(); } });

  function poblarFiltros() {
    const provActual = provFilterEl.value, ubicActual = ubicFilterEl.value;
    const provs = Array.from(new Set([...proveedores.map((pr) => pr?.nombre).filter(Boolean), ...productos.map((p) => p?.proveedor).filter(Boolean)])).sort(ordenarNatural);
    provFilterEl.innerHTML = `<option value="">Proveedores (${provs.length})</option>` + provs.map((pr) => `<option value="${escaparHtml(pr)}" ${pr === provActual ? "selected" : ""}>${escaparHtml(pr)}</option>`).join("");
    const ubics = obtenerUbicacionesUnicas();
    ubicFilterEl.innerHTML = `<option value="">Ubicaciones (${ubics.length})</option><option value="__SIN_UBIC__" ${ubicActual === "__SIN_UBIC__" ? "selected" : ""}>Sin ubicación</option>` + ubics.map((u) => `<option value="${escaparHtml(u)}" ${u === ubicActual ? "selected" : ""}>📍 ${escaparHtml(u)}</option>`).join("");
  }

  function obtenerFiltrados() {
    const q = normalizarTexto(busqEl.value);
    const terminos = q ? q.split(/\s+/).filter(Boolean) : [];
    const prov = usaDobleInventario ? provFilterEl.value : "";
    const ubicSel = (usaDobleInventario && origen === "almacen") ? ubicFilterEl.value : "";
    const colorSel = (usaDobleInventario && origen === "planta") ? colorFiltroPlanta : "";
    const soloConStock = soloStockEl.checked;
    const nodoCatActivo = usaCategoriasDinamicas && catArbolActiva
      ? obtenerCategoriasCombinadas().find((c) => c.id === catArbolActiva) || { id: catArbolActiva, incluyeSubcategoriasZapato: false }
      : null;

    return productos.filter((p) => {
      if (!p) return false;
      if (prov && textoSeguro(p.proveedor) !== prov) return false;
      if (ubicSel) {
        const u = normalizarUbicacion(p.ubicacion);
        if (ubicSel === "__SIN_UBIC__" && u) return false;
        if (ubicSel !== "__SIN_UBIC__" && u !== ubicSel) return false;
      }
      if (colorSel && textoSeguro(p.colorPlantaGrupo) !== colorSel) return false;
      if (soloConStock) {
        const disp = (!usaDobleInventario || origen === "almacen") ? Number(p.stockAlmacen || 0) > 0 : (Boolean(p.plantaSinStock) || Number(p.stockPlanta || 0) > 0);
        if (!disp) return false;
      }
      if (nodoCatActivo && !productoPerteneceACategoriaNodo(p, nodoCatActivo)) return false;
      if (selSubcategorias.size > 0 && !selSubcategorias.has(textoSeguro(p.categoria).trim().toUpperCase())) return false;
      if (selTallas.size > 0 && !selTallas.has(textoSeguro(p.talla).trim().toUpperCase())) return false;
      if (selColores.size > 0 && !selColores.has(normalizarNombreColor(p.colorProducto))) return false;
      if (selMarcas.size > 0 && !selMarcas.has(textoSeguro(p.marca).trim().toUpperCase())) return false;
      if (terminos.length) {
        const txt = normalizarTexto(`${p.codigo || ""} ${p.descripcion || ""} ${p.categoria || ""} ${p.marca || ""} ${p.talla || ""} ${p.colorProducto || ""} ${p.proveedor || ""} ${p.ubicacion || ""}`);
        if (!terminos.every((t) => txt.includes(t))) return false;
      }
      return true;
    }).sort((a, b) => ordenarNatural(a.descripcion, b.descripcion) || ordenarNatural(a.talla, b.talla));
  }

  function agruparModelosDinamicos(filtrados, esAlm) {
    const mapa = new Map();
    for (const p of filtrados) {
      const nombreMod = textoSeguro(p.descripcion || p.codigo || "SIN MODELO").trim().toUpperCase();
      if (!mapa.has(nombreMod)) {
        mapa.set(nombreMod, {
          clave: nombreMod, nombre: p.descripcion || p.codigo || "Sin Modelo", marca: p.marca || "GENÉRICO",
          categoria: p.categoria || "GENERAL", foto: p.fotoUrl || p.fotoBase64 || "",
          costoUsd: Number(p.costoUsd || 0), precioUsdt: Number(p.precioVentaUsdt || p.precioVentaFijoUsd || p.costoUsd || 0),
          precioBcv: Number(p.precioVentaBcvUsd || 0), precioEur: Number(p.precioVentaEurBcv || 0),
          items: [], tallasMap: new Map(), coloresSet: new Set(), stockTotal: 0
        });
      }
      const mod = mapa.get(nombreMod);
      mod.items.push(p);
      if (!mod.foto && (p.fotoUrl || p.fotoBase64)) mod.foto = p.fotoUrl || p.fotoBase64;
      if (mod.marca === "GENÉRICO" && p.marca && p.marca !== "GENÉRICO") mod.marca = p.marca;
      const colN = normalizarNombreColor(p.colorProducto);
      if (colN) mod.coloresSet.add(colN);
      const st = Math.max(0, Number(esAlm ? (p.stockAlmacen || 0) : (p.stockPlanta || 0)));
      mod.stockTotal += st;

      const tallaKey = textoSeguro(p.talla || "ÚNICA").trim().toUpperCase();
      if (!mod.tallasMap.has(tallaKey)) mod.tallasMap.set(tallaKey, { talla: tallaKey, variantes: [], stockTalla: 0 });
      const tObj = mod.tallasMap.get(tallaKey);
      tObj.variantes.push(p);
      tObj.stockTalla += st;
    }
    return Array.from(mapa.values()).sort((a, b) => ordenarNatural(a.nombre, b.nombre));
  }

  function renderCuadriculaDinamica(filtrados, esAlm) {
    const modelos = agruparModelosDinamicos(filtrados, esAlm);
    return `
      <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3.5">
        ${modelos.map((m) => {
          const cfgCat = resolverConfigCategoria(m.categoria);
          const undLbl = cfgCat.tipoTalla === "calzado" ? "pares" : "und";
          const tallasOrdenadas = Array.from(m.tallasMap.values()).sort((a, b) => ordenarNatural(a.talla, b.talla));
          const subMeta = !cfgCat.usaTalla
            ? (cfgCat.usaColor ? `${m.coloresSet.size || m.items.length} color(es)` : `${m.items.length} var.`)
            : `${tallasOrdenadas.length} talla(s)${m.coloresSet.size > 1 ? ` • ${m.coloresSet.size} col.` : ""}`;
          const pUsdt = m.precioUsdt > 0 ? m.precioUsdt : m.costoUsd;
          const pBcv = m.precioBcv > 0 ? m.precioBcv : (pUsdt > 0 ? pUsdt + recargoBcv : 0);
          const pEur = m.precioEur > 0 ? m.precioEur : (pUsdt > 0 ? pUsdt + recargoEur : 0);
          const pDetalMult = m.precioUsdt > 0 && !usaPrecioDirecto ? m.precioUsdt : (m.costoUsd * fDetal);
          const pMayorMult = m.costoUsd * fMayor;
          const idsStr = m.items.map((x) => x.id).join(",");

          const cuadritoFotoHtml = cfgCat.usaFoto
            ? (m.foto
                ? `<button type="button" data-mids="${encodeURIComponent(idsStr)}" data-mnom="${encodeURIComponent(m.nombre)}" title="Cambiar foto" class="btn-foto-modelo w-14 h-14 rounded-2xl overflow-hidden border border-slate-200 hover:border-slate-950 shrink-0 relative group cursor-pointer bg-white"><img src="${escaparHtml(m.foto)}" alt="${escaparHtml(m.nombre)}" class="w-full h-full object-cover" /><span class="absolute inset-0 bg-slate-950/55 text-white text-[9px] font-extrabold opacity-0 group-hover:opacity-100 flex items-center justify-center transition">📷</span></button>`
                : `<button type="button" data-mids="${encodeURIComponent(idsStr)}" data-mnom="${encodeURIComponent(m.nombre)}" title="Agregar foto opcional" class="btn-foto-modelo w-14 h-14 rounded-2xl border-2 border-dashed border-slate-300 hover:border-slate-950 hover:bg-slate-50 text-slate-400 hover:text-slate-900 flex flex-col items-center justify-center shrink-0 cursor-pointer transition"><span class="text-sm leading-none">📷</span><span class="text-[8px] font-extrabold uppercase mt-0.5">Foto</span></button>`)
            : "";

          const bloquesPrecioCard = usaPrecioDirecto
            ? `
              <div class="grid grid-cols-3 gap-1.5 text-center">
                <div class="py-1.5 px-1 rounded-xl bg-emerald-50/70 border border-emerald-200/70"><div class="text-[9px] font-extrabold uppercase text-emerald-700 leading-none">USDT</div><div class="font-mono-ve text-xs font-extrabold text-emerald-950 mt-0.5">$${pUsdt.toFixed(2)}</div></div>
                <div class="py-1.5 px-1 rounded-xl bg-sky-50/70 border border-sky-200/70"><div class="text-[9px] font-extrabold uppercase text-sky-700 leading-none">BCV</div><div class="font-mono-ve text-xs font-extrabold text-sky-950 mt-0.5">$${pBcv.toFixed(2)}</div></div>
                <div class="py-1.5 px-1 rounded-xl bg-violet-50/70 border border-violet-200/70"><div class="text-[9px] font-extrabold uppercase text-violet-700 leading-none">EUR</div><div class="font-mono-ve text-xs font-extrabold text-violet-950 mt-0.5">€${pEur.toFixed(2)}</div></div>
              </div>
            `
            : `
              <div class="grid grid-cols-2 gap-1.5 text-center">
                <div class="py-1.5 px-1 rounded-xl bg-emerald-50/70 border border-emerald-200/70"><div class="text-[9px] font-extrabold uppercase text-emerald-700 leading-none">Detal</div><div class="font-mono-ve text-xs font-extrabold text-emerald-950 mt-0.5">$${pDetalMult.toFixed(2)}</div></div>
                <div class="py-1.5 px-1 rounded-xl bg-sky-50/70 border border-sky-200/70"><div class="text-[9px] font-extrabold uppercase text-sky-700 leading-none">Mayor</div><div class="font-mono-ve text-xs font-extrabold text-sky-950 mt-0.5">$${pMayorMult.toFixed(2)}</div></div>
              </div>
            `;

          return `
            <div class="ve-card p-3.5 bg-white border border-slate-200/90 hover:border-slate-400 hover:shadow-md rounded-2xl transition flex flex-col justify-between gap-3">
              <div class="flex items-start gap-3">
                ${cuadritoFotoHtml}
                <button type="button" data-mkey="${encodeURIComponent(m.clave)}" class="btn-toggle-modelo-card flex-1 min-w-0 text-left cursor-pointer">
                  <div class="flex items-center justify-between gap-2">
                    <div class="flex items-center gap-1.5 min-w-0">
                      ${m.marca && m.marca !== "GENÉRICO" ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 truncate">${escaparHtml(m.marca)}</span>` : ""}
                      <span class="text-[10px] font-bold text-slate-400 shrink-0">${subMeta}</span>
                    </div>
                    <span class="font-mono-ve text-[11px] font-extrabold px-2.5 py-0.5 rounded-full shrink-0 ${m.stockTotal > 0 ? "bg-emerald-50 text-emerald-800 border border-emerald-200" : "bg-slate-100 text-slate-500"}">${m.stockTotal} ${undLbl}</span>
                  </div>
                  <div class="text-sm font-extrabold text-slate-950 leading-snug mt-1.5 line-clamp-2">${escaparHtml(m.nombre)}</div>
                </button>
              </div>
              <button type="button" data-mkey="${encodeURIComponent(m.clave)}" class="btn-toggle-modelo-card w-full text-left cursor-pointer space-y-2">
                ${bloquesPrecioCard}
                <div class="flex items-center justify-between text-[11px] font-extrabold text-slate-600 pt-0.5">
                  <span class="text-slate-400 font-semibold">${!cfgCat.usaTalla ? "Ver detalles / editar" : "Ver stock por talla / editar"}</span>
                  <span class="text-slate-900">Abrir →</span>
                </div>
              </button>
            </div>
          `;
        }).join("")}
      </div>
    `;
  }

  function filaProductoHTML(p) {
    const costo = Number(p.costoUsd || 0), precioFijo = Number(p.precioVentaFijoUsd || 0);
    const pMayor = (costo * fMayor).toFixed(2), pVentaDirecto = (precioFijo > 0 ? precioFijo : costo).toFixed(2), pDetal = (precioFijo > 0 ? precioFijo : costo * fDetal).toFixed(2);
    const esAlm = !usaDobleInventario || origen === "almacen", mostrarUbic = usaDobleInventario && esAlm;
    const stock = esAlm ? (p.stockAlmacen ?? 0) : (p.stockPlanta ?? 0), ubic = normalizarUbicacion(p.ubicacion), estaSel = mostrarUbic && modoSeleccion && seleccionados.has(p.id);
    const pausada = usaCargarFactura && p.activoParaFactura === false;
    return `
      <div class="fila-prod-cat p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2 ${estaSel ? "ring-2 ring-emerald-500 bg-emerald-50/50" : ""}">
        <div class="flex items-start gap-2.5 min-w-0 flex-1">
          ${mostrarUbic && modoSeleccion ? `<input type="checkbox" data-pid="${encodeURIComponent(p.id)}" class="chk-sel-prod mt-1 w-4 h-4 cursor-pointer shrink-0" ${estaSel ? "checked" : ""} />` : ""}
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="font-mono-ve text-xs font-extrabold text-slate-900">${escaparHtml(p.codigo || p.id)}</span>
              ${usaCategoriasDinamicas && p.categoria && p.categoria !== "SIN CATEGORÍA" ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-900 text-white">${escaparHtml(p.categoria)}</span>` : ""}
              <span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-white border border-slate-200 text-slate-600">${escaparHtml(p.marca || "GENÉRICO")}</span>
              ${p.talla ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-50 border border-violet-200 text-violet-900">${escaparHtml(p.talla)}</span>` : ""}
              ${p.colorProducto ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-pink-50 border border-pink-200 text-pink-900">${escaparHtml(p.colorProducto)}</span>` : ""}
              ${pausada ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">Pausada</span>` : ""}
              ${usaDobleInventario && p.proveedor ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-50 border border-sky-200 text-sky-900">${escaparHtml(p.proveedor)}</span>` : ""}
              ${mostrarUbic && ubic ? `<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-900">📍 ${escaparHtml(ubic)}</span>` : ""}
            </div>
            <div class="text-xs font-semibold text-slate-800 mt-0.5">${escaparHtml(p.descripcion || "")}</div>
          </div>
        </div>
        <div class="flex items-center gap-2.5 text-right">
          <div><div class="text-[9px] font-extrabold uppercase text-slate-400">Stock</div><div class="font-mono-ve text-sm font-extrabold ${stock > 0 ? "text-emerald-700" : "text-slate-400"}">${stock}</div></div>
          <div class="pl-2 border-l border-slate-200">${usaPrecioDirecto ? `<div class="text-[10px] font-bold text-indigo-800">Venta: <span class="font-mono-ve text-indigo-950 font-extrabold">$${pVentaDirecto}</span></div><div class="text-[10px] font-bold text-slate-400">Costo: <span class="font-mono-ve text-slate-700">$${costo.toFixed(2)}</span></div>` : `<div class="text-[10px] font-bold text-slate-500">Detal: <span class="font-mono-ve text-slate-900 font-extrabold">$${pDetal}</span></div><div class="text-[10px] font-bold text-slate-400">Mayor: <span class="font-mono-ve text-slate-700">$${pMayor}</span></div>`}</div>
          <button type="button" data-pid="${encodeURIComponent(p.id)}" title="Editar producto y stock" class="btn-edit-prod w-8 h-8 rounded-xl bg-white hover:bg-sky-900 hover:text-white border border-slate-300 text-slate-700 flex items-center justify-center text-xs font-extrabold cursor-pointer transition shrink-0">✎</button>
          ${mostrarUbic ? `<button type="button" data-pid="${encodeURIComponent(p.id)}" title="Mover a ubicación" class="btn-mover-prod w-8 h-8 rounded-xl bg-white hover:bg-slate-950 hover:text-white border border-slate-300 text-slate-800 flex items-center justify-center text-sm font-extrabold cursor-pointer transition shrink-0">➜</button>` : ""}
        </div>
      </div>
    `;
  }

  function render() {
    if (!root.isConnected) return;
    actualizarTabsUI();
    renderArbolFiltros();
    renderBarraUbicaciones();
    renderBarraColoresPlanta();
    renderPanelCambios();

    const filtrados = obtenerFiltrados();
    const totalUnidadesFilt = filtrados.reduce((acc, p) => acc + Math.max(0, Number((!usaDobleInventario || origen === "almacen") ? (p.stockAlmacen || 0) : (p.stockPlanta || 0))), 0);
    root.querySelector("#subResumenCat").textContent = !usaDobleInventario
      ? `${filtrados.length} variantes • ${totalUnidadesFilt} und en stock`
      : (origen === "almacen" ? `${filtrados.length} artículos en ${lblAlmTitulo}` : `${filtrados.length} artículos en ${lblPlaTitulo}`);

    if (!filtrados.length) {
      contEl.innerHTML = `<div class="ve-card bg-white text-center py-10 space-y-2.5"><div class="text-xs text-slate-500 font-bold">No hay productos registrados con estos filtros.</div><div class="flex flex-wrap items-center justify-center gap-2"><button type="button" id="btnVacioNuevoProd" class="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-extrabold cursor-pointer">+ Registrar producto</button><button type="button" id="btnVacioSubirExcel" class="px-4 py-2 rounded-xl bg-sky-900 text-white text-xs font-extrabold cursor-pointer">↑ Subir Excel</button></div></div>`;
      contEl.querySelector("#btnVacioNuevoProd")?.addEventListener("click", () => abrirModalProductoManual(null));
      contEl.querySelector("#btnVacioSubirExcel")?.addEventListener("click", () => btnAbrirExcel.click());
      return;
    }

    const esAlmacen = !usaDobleInventario || origen === "almacen";
    if (usaCategoriasDinamicas && !modoSeleccion) { contEl.innerHTML = renderCuadriculaDinamica(filtrados, esAlmacen); return; }

    const grupos = new Map();
    for (const p of filtrados) {
      const clave = !usaDobleInventario ? textoSeguro(p.categoria || "GENERAL").toUpperCase() : (esAlmacen ? (normalizarUbicacion(p.ubicacion) || "SIN UBICACIÓN") : (textoSeguro(p.proveedor || "SIN PROVEEDOR").toUpperCase()));
      if (!grupos.has(clave)) grupos.set(clave, []);
      grupos.get(clave).push(p);
    }
    const clavesOrdenadas = Array.from(grupos.keys()).sort((a, b) => (a === "SIN UBICACIÓN" ? 1 : b === "SIN UBICACIÓN" ? -1 : ordenarNatural(a, b)));
    const ubicSet = new Set(obtenerUbicacionesUnicas());

    contEl.innerHTML = clavesOrdenadas.map((clave) => {
      const items = grupos.get(clave);
      const esGrupoUbicReal = usaDobleInventario && esAlmacen && ubicSet.has(clave);
      return `<details class="ve-card p-3 bg-white" open><summary class="cursor-pointer flex items-center justify-between gap-2 text-xs font-extrabold text-slate-900"><span>${esGrupoUbicReal ? `📍 ${escaparHtml(clave)}` : `📦 ${escaparHtml(clave)}`}</span><div class="flex items-center gap-2">${esGrupoUbicReal ? `<button type="button" data-ubic="${encodeURIComponent(clave)}" class="btn-add-ubic-grupo px-2.5 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] font-extrabold cursor-pointer">+ Añadir</button>` : ""}<span class="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[10px]">${items.length} ítems</span></div></summary><div class="mt-3 space-y-2">${items.slice(0, 120).map(filaProductoHTML).join("")}</div></details>`;
    }).join("");
  }

  async function ejecutarGuardadoExcel({ file, provNombre, provId, itemsExcel, modoLista = "normal", noIncluyeStock = false, usaColores = false, coloresDisponiblesSet = null, coloresEtiquetasObj = null, destinoStockExcel = "planta" }) {
    if (guardandoExcel) return;
    const esDestinoAlmacen = !usaDobleInventario || destinoStockExcel === "almacen";
    const campoStock = esDestinoAlmacen ? "stockAlmacen" : "stockPlanta";

    const auth = await solicitarAutorizacionPin(state, {
      modulo: "catalogo", accion: `Carga Excel (${itemsExcel.length} variantes)`,
      detalle: `Proveedor: ${provNombre} • Archivo: ${textoSeguro(file?.name)}`, permitirLote: true
    });
    if (!auth.autorizado) return;

    guardandoExcel = true;
    const progWrap = root.querySelector("#progExcelWrap"), progBar = root.querySelector("#progExcelBar"), progPct = root.querySelector("#progExcelPct"), progTxt = root.querySelector("#progExcelTxt");
    progWrap.classList.remove("hidden"); progBar.style.width = "0%"; progPct.textContent = "0%"; progTxt.textContent = "Preparando actualización...";

    try {
      const productosDelProveedor = usaDobleInventario ? productos.filter((p) => normalizarIdProveedor(p?.proveedor) === provId || p?.proveedorId === provId) : productos;
      const esCargaInicial = productosDelProveedor.length === 0;
      const fechaLocalHoy = obtenerFechaLocalIso();

      const provPayload = { id: provId, nombre: provNombre, modoLista, sinStock: Boolean(noIncluyeStock), usaColores: Boolean(usaColores), ultimaActualizacionIso: fechaLocalHoy, actualizadoEn: serverTimestamp() };
      if (usaColores && coloresDisponiblesSet) provPayload.coloresDisponibles = Array.from(coloresDisponiblesSet);
      if (usaColores && coloresEtiquetasObj) provPayload.coloresEtiquetas = coloresEtiquetasObj;
      await setDoc(doc(refs.proveedores(), provId), provPayload, { merge: true });

      const indice = crearIndiceExistentes(productosDelProveedor);
      const idsVistosEnExcel = new Set(), operaciones = [], nuevos = [], llegaron = [], agotados = [], subieronPrecio = [], cambiosAud = [], coloresUsados = [];
      let crucesInteligentes = 0, totalDisponiblesColor = 0, totalOcultosColor = 0;

      for (const it of itemsExcel) {
        if (it.colorProducto) coloresUsados.push(it.colorProducto);
        const match = indice.buscarCoincidencia(it, idsVistosEnExcel);
        const prev = match ? match.prod : null;
        const targetId = prev ? prev.id : it.id;
        idsVistosEnExcel.add(targetId);
        if (match && (match.metodo === "medidas_nombre" || match.metodo === "parecido_extremo")) crucesInteligentes++;

        const prevCosto = Number(prev?.costoUsd || 0), nuevoCosto = Number(it.costoUsd || 0);
        const prevPrecio = Number(prev?.precioVentaUsdt || prev?.precioVentaFijoUsd || prevCosto || 0), nuevoPrecio = Number(it.precioVentaUsdt || it.precioVentaFijoUsd || nuevoCosto || 0);
        const prevStockCampo = Number(prev?.[campoStock] || 0);
        const prevDisponible = esDestinoAlmacen ? Number(prev?.stockAlmacen || 0) > 0 : (Boolean(prev?.plantaSinStock) || Number(prev?.stockPlanta || 0) > 0);
        const etiqColor = usaColores ? (coloresEtiquetasObj?.[it.colorGrupo] || it.colorNombre || "") : "";

        let nuevoStock = 0, nuevoPlantaSinStock = false;
        if (!esDestinoAlmacen && usaColores && coloresDisponiblesSet) { nuevoPlantaSinStock = coloresDisponiblesSet.has(it.colorGrupo); if (nuevoPlantaSinStock) totalDisponiblesColor++; else totalOcultosColor++; }
        else if (!esDestinoAlmacen && noIncluyeStock) nuevoPlantaSinStock = true;
        else nuevoStock = it.stockPlanta;

        const nuevoDisponible = (!esDestinoAlmacen && nuevoPlantaSinStock) || nuevoStock > 0;
        const labelVar = it.talla ? `${it.descripcion} (${it.talla})` : it.descripcion;

        if (!esCargaInicial) {
          if (!prev) nuevos.push({ codigo: it.codigo, descripcion: labelVar, costoUsd: nuevoCosto });
          else {
            if (prevCosto > 0 && nuevoCosto > prevCosto + 0.009) subieronPrecio.push({ codigo: prev.codigo || it.codigo, descripcion: labelVar, costoAnterior: prevCosto, costoNuevo: nuevoCosto, pctSubida: Number((((nuevoCosto - prevCosto) / prevCosto) * 100).toFixed(1)) });
            if (Math.abs(prevPrecio - nuevoPrecio) > 0.009 && cambiosAud.length < 25) cambiosAud.push({ campo: `Precio ${it.codigo}`, antes: `$${prevPrecio.toFixed(2)}`, despues: `$${nuevoPrecio.toFixed(2)}` });
            else if (prevStockCampo !== nuevoStock && cambiosAud.length < 25) cambiosAud.push({ campo: `Stock ${it.codigo}`, antes: `${prevStockCampo} und`, despues: `${nuevoStock} und` });
            if (!prevDisponible && nuevoDisponible) llegaron.push({ codigo: prev.codigo || it.codigo, descripcion: labelVar, costoUsd: nuevoCosto });
            else if (prevDisponible && !nuevoDisponible) agotados.push({ codigo: prev.codigo || it.codigo, descripcion: labelVar });
          }
        }
        operaciones.push({ targetId, prev, it, nuevoStock, nuevoPlantaSinStock, etiqColor });
      }

      const faltantesEnExcel = [];
      if (!esCargaInicial) {
        for (const prev of productosDelProveedor) {
          const prevDisp = esDestinoAlmacen ? Number(prev.stockAlmacen || 0) > 0 : (Boolean(prev.plantaSinStock) || Number(prev.stockPlanta || 0) > 0);
          if (!idsVistosEnExcel.has(prev.id) && prevDisp) { faltantesEnExcel.push(prev); agotados.push({ codigo: prev.codigo || prev.id, descripcion: prev.descripcion || "" }); }
        }
      }

      const colRef = refs.catalogo(), totalOps = Math.max(1, operaciones.length + faltantesEnExcel.length);
      let hechas = 0;
      for (let i = 0; i < operaciones.length; i += 400) {
        const slice = operaciones.slice(i, i + 400), batch = writeBatch(db);
        for (const { targetId, prev, it, nuevoStock, nuevoPlantaSinStock, etiqColor } of slice) {
          const payload = {
            codigo: it.sinCodigo && prev?.codigo ? prev.codigo : it.codigo, descripcion: it.descripcion, categoria: it.categoria, marca: it.marca,
            proveedor: provNombre, proveedorId: provId, costoUsd: it.costoUsd, [campoStock]: nuevoStock, activoParaFactura: true, actualizadoEn: serverTimestamp()
          };
          if (it.talla) payload.talla = it.talla;
          if (it.colorProducto) payload.colorProducto = it.colorProducto;
          if (it.precioVentaFijoUsd > 0) payload.precioVentaFijoUsd = it.precioVentaFijoUsd;
          if (it.precioVentaUsdt > 0) payload.precioVentaUsdt = it.precioVentaUsdt;
          if (it.precioVentaBcvUsd > 0) payload.precioVentaBcvUsd = it.precioVentaBcvUsd;
          if (it.precioVentaEurBcv > 0) payload.precioVentaEurBcv = it.precioVentaEurBcv;
          if (esDestinoAlmacen && nuevoStock > 0) payload.stockInicialCiclo = nuevoStock > Number(prev?.stockAlmacen || 0) ? nuevoStock : Math.max(Number(prev?.stockInicialCiclo || 0), nuevoStock);
          if (!esDestinoAlmacen) { payload.plantaSinStock = nuevoPlantaSinStock; payload.colorPlantaGrupo = usaColores ? it.colorGrupo : ""; payload.colorPlantaNombre = etiqColor; payload.colorPlantaHex = usaColores ? it.colorHex : ""; if (!prev) { payload.stockAlmacen = 0; payload.contado = false; payload.ubicacion = ""; } }
          else if (!prev) { payload.stockPlanta = 0; payload.plantaSinStock = false; payload.contado = false; payload.ubicacion = ""; }
          batch.set(doc(colRef, targetId), payload, { merge: true });
        }
        await batch.commit();
        hechas += slice.length;
        const pct = Math.min(100, Math.round((hechas / totalOps) * 100));
        progBar.style.width = `${pct}%`; progPct.textContent = `${pct}%`; progTxt.textContent = `Guardando ${hechas} de ${totalOps}...`;
      }

      for (let i = 0; i < faltantesEnExcel.length; i += 400) {
        const batch = writeBatch(db);
        for (const p of faltantesEnExcel.slice(i, i + 400)) batch.set(doc(colRef, p.id), { [campoStock]: 0, actualizadoEn: serverTimestamp() }, { merge: true });
        await batch.commit();
      }

      await recordarColoresEnEmpresa(coloresUsados);

      const reportePayload = {
        archivo: textoSeguro(file?.name), proveedor: provNombre, proveedorId: provId, fechaIso: fechaLocalHoy, actualizadoTs: Date.now(),
        origenActualizado: esDestinoAlmacen ? "almacen" : "planta", modoLista, noIncluyeStock: Boolean(noIncluyeStock), usaColores: Boolean(usaColores),
        totalDisponiblesColor, totalOcultosColor, esCargaInicial, totalCargados: itemsExcel.length, crucesInteligentes,
        totalNuevos: nuevos.length, totalLlegaron: llegaron.length, totalAgotados: agotados.length, totalSubieronPrecio: subieronPrecio.length,
        nuevos: nuevos.slice(0, 250), llegaron: llegaron.slice(0, 250), agotados: agotados.slice(0, 250), subieronPrecio: subieronPrecio.slice(0, 250), actualizadoEn: serverTimestamp()
      };
      await setDoc(doc(refs.historialNovedades(), `prov_${provId}`), reportePayload);
      reportesPorProv.set(provId, reportePayload);
      provReporteActivo = provId; seccionReporteActiva = null; panelProv.classList.add("hidden"); progWrap.classList.add("hidden");

      await registrarEventoAuditoria(state, {
        modulo: "catalogo", categoria: subieronPrecio.length > 0 ? "precios" : "inventario",
        accion: esCargaInicial ? `Carga inicial Excel (${itemsExcel.length} variantes)` : `Actualización Excel (${provNombre})`,
        resumen: `Archivo: ${textoSeguro(file?.name)} • Nuevos: ${nuevos.length} • Cambios precio: ${subieronPrecio.length} • Agotados: ${agotados.length}.`,
        entidadId: provId, entidadCodigo: provNombre, entidadNombre: textoSeguro(file?.name),
        cambios: cambiosAud, loteId: `LOTE-XLS-${Date.now()}`, loteTotal: itemsExcel.length, firmante: auth.firmante
      });

      const destinoNombre = esDestinoAlmacen ? lblAlmTitulo : lblPlaTitulo;
      alert(esCargaInicial ? `¡Carga inicial en ${destinoNombre} lista! (${itemsExcel.length} variantes).` : `¡${destinoNombre} actualizado!\n• Nuevos: ${nuevos.length}${resumenItemsAlerta(nuevos, 5)}\n• Cambio de precio: ${subieronPrecio.length}\n• Agotados: ${agotados.length}`);
      render();
    } catch (err) { progWrap.classList.add("hidden"); alert("Error actualizando Excel: " + err.message); }
    finally { guardandoExcel = false; }
  }

  fileInput.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    fileInput.value = "";
    const provNombre = usaDobleInventario ? (proveedorActivoSubida || inpProv.value.trim() || "GENERAL").toUpperCase() : "GENERAL";
    const provId = normalizarIdProveedor(provNombre) || "GENERAL";
    const destinoStockExcel = (!usaDobleInventario || (usaCategoriasDinamicas && origen === "almacen")) ? "almacen" : "planta";

    const progWrap = root.querySelector("#progExcelWrap");
    progWrap.classList.remove("hidden");
    root.querySelector("#progExcelBar").style.width = "15%"; root.querySelector("#progExcelPct").textContent = "15%"; root.querySelector("#progExcelTxt").textContent = `Leyendo datos de ${file.name}...`;

    try {
      const XLSX = await cargarSheetJS();
      const wb = XLSX.read(await file.arrayBuffer(), { type: "array", cellStyles: true });
      const modelosFabrica = detectarYExtraerOrdenFabrica(XLSX, wb);
      if (modelosFabrica.length > 0) {
        progWrap.classList.add("hidden");
        ordenFabricaDraft = {
          file, provNombre, provId, destinoStockExcel,
          modelos: modelosFabrica.map((m) => {
            const existente = productos.find((p) => textoSeguro(p.codigo).toUpperCase().startsWith(`${m.codigoModelo}-T`));
            return { ...m, yaExiste: Boolean(existente), marca: existente?.marca && existente.marca !== "GENÉRICO" ? existente.marca : "", descripcion: existente?.descripcion || "", colorProducto: existente?.colorProducto || "", categoria: existente?.categoria || "ZAPATOS" };
          })
        };
        renderModalOrdenFabrica(); modalOrdenFabrica.classList.remove("hidden"); return;
      }

      const mapaExcel = new Map();
      for (const nombreHoja of (wb.SheetNames || [])) {
        if (/guia|instruccion|ayuda/i.test(textoSeguro(nombreHoja))) continue;
        for (const it of extraerFilasDesdeHoja(XLSX, wb.Sheets?.[nombreHoja], provNombre, wb, usaCategoriasDinamicas, recargoBcv, recargoEur)) { if (it && it.id) mapaExcel.set(it.id, it); }
      }
      const itemsExcel = Array.from(mapaExcel.values());
      if (!itemsExcel.length) { progWrap.classList.add("hidden"); return alert("No se encontraron productos válidos en el Excel."); }

      if (usaDobleInventario && modoCargaExcel === "colores" && destinoStockExcel === "planta") {
        const mapaColores = new Map();
        for (const it of itemsExcel) {
          const grp = it.colorGrupo || "SIN_COLOR";
          if (!mapaColores.has(grp)) mapaColores.set(grp, { grupo: grp, nombre: it.colorNombre || "Sin color / Blanco", hex: it.colorHex || "#FFFFFF", cantidad: 0, ejemplo: `${it.codigo} - ${it.descripcion}` });
          mapaColores.get(grp).cantidad += 1;
        }
        progWrap.classList.add("hidden");
        abrirModalColoresExcel({ file, provNombre, provId, itemsExcel, resumenColores: Array.from(mapaColores.values()) });
        return;
      }

      if (!confirm(`Se procesarán ${itemsExcel.length} variantes en ${destinoStockExcel === "almacen" ? lblAlmTitulo : lblPlaTitulo}. ¿Continuar?`)) { progWrap.classList.add("hidden"); return; }
      await ejecutarGuardadoExcel({ file, provNombre, provId, itemsExcel, modoLista: usaDobleInventario ? modoCargaExcel : "normal", noIncluyeStock: usaDobleInventario && modoCargaExcel === "sin_stock" && destinoStockExcel === "planta", usaColores: false, destinoStockExcel });
    } catch (err) { progWrap.classList.add("hidden"); alert("Error leyendo Excel: " + (err?.message || "Formato inválido")); }
  });

  async function cargarCatalogo(forzar = false) {
    if (cargando) return;
    cargando = true; btnRecargar.disabled = true; btnRecargar.textContent = "...";
    try {
      const [listaCat, snapNov, listaProv, snapEmp] = await Promise.all([
        typeof state.obtenerCatalogo === "function" ? state.obtenerCatalogo({ forzar }) : getDocs(refs.catalogo()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))),
        getDocs(refs.historialNovedades()),
        typeof state.obtenerProveedores === "function" ? state.obtenerProveedores({ forzar }) : getDocs(refs.proveedores()).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => ordenarNatural(a.nombre, b.nombre))),
        getDoc(refs.empresaRef).catch(() => null)
      ]);
      if (!root.isConnected) return;
      productos = Array.isArray(listaCat) ? listaCat : [];
      proveedores = Array.isArray(listaProv) ? listaProv : [];
      const empData = snapEmp?.data();
      if (empData) {
        if (Array.isArray(empData.ubicacionesAlmacen)) { ubicacionesGuardadas = empData.ubicacionesAlmacen.map(normalizarUbicacion).filter(Boolean); if (state.empresa) state.empresa.ubicacionesAlmacen = ubicacionesGuardadas; }
        if (Array.isArray(empData.coloresCatalogo)) { coloresGuardados = empData.coloresCatalogo.map(normalizarNombreColor).filter(Boolean); if (state.empresa) state.empresa.coloresCatalogo = coloresGuardados; }
        if (empData.configFiltrosCatalogo) { configFiltros = clonarConfigFiltros(empData.configFiltrosCatalogo); if (state.empresa) state.empresa.configFiltrosCatalogo = configFiltros; }
      }
      reportesPorProv = new Map();
      snapNov.docs.forEach((d) => { if (d.id.startsWith("prov_")) { const data = d.data(); const pid = data.proveedorId || d.id.replace(/^prov_/, ""); reportesPorProv.set(pid, { ...data, proveedorId: pid }); } });
      poblarFiltros(); render();
    } catch (err) {
      if (!root.isConnected) return;
      contEl.innerHTML = `<div class="ve-card bg-white text-center py-10 space-y-3"><div class="text-xs font-extrabold text-rose-700">No se pudo cargar el inventario.</div><div class="text-[11px] text-slate-500">${escaparHtml(err?.message || "")}</div><button type="button" id="btnReintentarCat" class="px-4 py-2 rounded-xl bg-slate-950 text-white text-xs font-extrabold cursor-pointer">↻ Reintentar</button></div>`;
      contEl.querySelector("#btnReintentarCat")?.addEventListener("click", () => cargarCatalogo(true));
    } finally { cargando = false; if (root.isConnected) { btnRecargar.disabled = false; btnRecargar.textContent = "↻"; } }
  }

  tabAlm?.addEventListener("click", () => { origen = "almacen"; render(); });
  tabPla?.addEventListener("click", () => { if (usaDobleInventario) { origen = "planta"; render(); } });
  busqEl.addEventListener("input", render);
  provFilterEl.addEventListener("change", () => { const pid = provFilterEl.value ? normalizarIdProveedor(provFilterEl.value) : ""; if (pid && reportesPorProv.has(pid)) { provReporteActivo = pid; seccionReporteActiva = null; } render(); });
  ubicFilterEl.addEventListener("change", render);
  soloStockEl.addEventListener("change", render);
  btnRecargar.addEventListener("click", () => cargarCatalogo(true));

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["catalogo", "proveedores", "empresa"], () => {
        if (!root.isConnected) return;
        productos = state.live?.catalogo || productos;
        proveedores = state.live?.proveedores || proveedores;
        if (Array.isArray(state.empresa?.ubicacionesAlmacen)) ubicacionesGuardadas = state.empresa.ubicacionesAlmacen.map(normalizarUbicacion).filter(Boolean);
        if (Array.isArray(state.empresa?.coloresCatalogo)) coloresGuardados = state.empresa.coloresCatalogo.map(normalizarNombreColor).filter(Boolean);
        if (state.empresa?.configFiltrosCatalogo && !draftConfigFiltros) configFiltros = clonarConfigFiltros(state.empresa.configFiltrosCatalogo);
        poblarFiltros(); render();
        if (modeloModalClave) renderModalDetalleModelo();
      })
    : null;

  renderSelectorModoExcel();
  await cargarCatalogo(false);

  return () => {
    if (typeof unsubLive === "function") unsubLive();
  };
}
