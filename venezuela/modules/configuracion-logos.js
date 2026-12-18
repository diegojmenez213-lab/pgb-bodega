// venezuela/modules/configuracion-logos.js
import {
  getTenantRefs,
  getDocs,
  setDoc,
  serverTimestamp,
  obtenerFechaLocalIso
} from "../core/db.js";
import {
  COLORES_FIRMANTE,
  hashPinSeguro,
  obtenerEstiloColorFirmante,
  obtenerColAuditoria,
  obtenerColComprasUsdt,
  estaPinActivo,
  limpiarSesionLotePin,
  solicitarAutorizacionPin,
  registrarEventoAuditoria
} from "../core/pin-audit.js";

const TEMAS_PRO = [
  {
    id: "azul-metalico",
    grupo: "lujo",
    nombre: "Azul Metálico (Relojería)",
    descripcion: "Acero azul cepillado con brillo metálico y acento zafiro. Ideal para relojes y accesorios.",
    primario: "#142c4c",
    primarioSuave: "#1f4270",
    gradiente: "linear-gradient(135deg, #0d1e36 0%, #1b3d69 52%, #2a5a94 100%)",
    acento: "#1d4ed8",
    fondo: "#eef3f8",
    superficie: "#ffffff",
    borde: "#bccce0"
  },
  {
    id: "zafiro-oro",
    grupo: "lujo",
    nombre: "Zafiro & Oro",
    descripcion: "Azul marino profundo de alta relojería con detalles en oro cepillado.",
    primario: "#0b1d3a",
    primarioSuave: "#16325f",
    gradiente: "linear-gradient(135deg, #08152b 0%, #132d58 55%, #1e427a 100%)",
    acento: "#b48323",
    fondo: "#f4f6fa",
    superficie: "#ffffff",
    borde: "#cfd8e6"
  },
  {
    id: "titanio-cromo",
    grupo: "lujo",
    nombre: "Titanio & Cromo",
    descripcion: "Gris acero inoxidable con reflejo frío y acento turquesa sobrio.",
    primario: "#273240",
    primarioSuave: "#3b4a5e",
    gradiente: "linear-gradient(135deg, #1b242e 0%, #364557 52%, #50637a 100%)",
    acento: "#0f766e",
    fondo: "#f1f4f8",
    superficie: "#ffffff",
    borde: "#c5d0dc"
  },
  {
    id: "esmeralda-relojero",
    grupo: "lujo",
    nombre: "Esmeralda & Oro",
    descripcion: "Verde relojero clásico combinado con acento dorado elegante.",
    primario: "#0b3b2e",
    primarioSuave: "#125442",
    gradiente: "linear-gradient(135deg, #072920 0%, #0f4a3a 52%, #196852 100%)",
    acento: "#b48323",
    fondo: "#f0f7f4",
    superficie: "#ffffff",
    borde: "#b9d8cc"
  },
  {
    id: "bronce-champana",
    grupo: "lujo",
    nombre: "Bronce & Champaña",
    descripcion: "Tonos cálidos boutique inspirados en cuero, carteras y relojes en bronce.",
    primario: "#3b2a1e",
    primarioSuave: "#543c2b",
    gradiente: "linear-gradient(135deg, #2b1e15 0%, #4d3626 52%, #6e4f38 100%)",
    acento: "#b45309",
    fondo: "#faf7f3",
    superficie: "#ffffff",
    borde: "#dfd2c3"
  },
  {
    id: "obsidiana-plata",
    grupo: "lujo",
    nombre: "Obsidiana & Plata",
    descripcion: "Negro metálico minimalista con acentos plateados de alto contraste.",
    primario: "#111318",
    primarioSuave: "#242a35",
    gradiente: "linear-gradient(135deg, #0a0c10 0%, #1e242e 52%, #353e4d 100%)",
    acento: "#475569",
    fondo: "#f3f4f6",
    superficie: "#ffffff",
    borde: "#cfd4dc"
  },
  {
    id: "ejecutivo-oscuro",
    grupo: "general",
    nombre: "Ejecutivo Oscuro",
    descripcion: "Contraste sobrio en pizarra profundo con acento esmeralda.",
    primario: "#0f172a",
    primarioSuave: "#1e293b",
    acento: "#059669",
    fondo: "#f8fafc",
    superficie: "#ffffff",
    borde: "#cbd5e1"
  },
  {
    id: "azul-industrial",
    grupo: "general",
    nombre: "Azul Industrial",
    descripcion: "Tono marino corporativo limpio para operación y despacho.",
    primario: "#0c4a6e",
    primarioSuave: "#0369a1",
    acento: "#0284c7",
    fondo: "#f0f9ff",
    superficie: "#ffffff",
    borde: "#bae6fd"
  },
  {
    id: "bosque-gerencial",
    grupo: "general",
    nombre: "Bosque Gerencial",
    descripcion: "Verde oscuro profesional con acabados neutros suaves.",
    primario: "#14532d",
    primarioSuave: "#166534",
    acento: "#16a34a",
    fondo: "#f7fee7",
    superficie: "#ffffff",
    borde: "#bbf7d0"
  },
  {
    id: "carbon-ambar",
    grupo: "general",
    nombre: "Carbón & Ámbar",
    descripcion: "Estilo técnico de alto contraste con detalle cálido.",
    primario: "#18181b",
    primarioSuave: "#27272a",
    acento: "#d97706",
    fondo: "#fafafa",
    superficie: "#ffffff",
    borde: "#e4e4e7"
  },
  {
    id: "rojo-acero",
    grupo: "general",
    nombre: "Rojo Corporativo & Acero",
    descripcion: "Rojo automotriz protagonista con grises metálicos y fondo neutro.",
    primario: "#c81e1e",
    primarioSuave: "#991b1b",
    acento: "#374151",
    fondo: "#f3f4f6",
    superficie: "#ffffff",
    borde: "#d1d5db"
  },
  {
    id: "grafito-rojo",
    grupo: "general",
    nombre: "Grafito & Rojo",
    descripcion: "Gris grafito elegante con acentos en rojo corporativo.",
    primario: "#27272a",
    primarioSuave: "#18181b",
    acento: "#dc2626",
    fondo: "#f4f4f5",
    superficie: "#ffffff",
    borde: "#d4d4d8"
  }
];

function escaparHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function obtenerTemaPredeterminado(empresa = {}) {
  const esModa = Boolean(empresa?.modoCalzadoAccesorios || empresa?.modulos?.modoCalzadoAccesorios);
  return esModa ? "azul-metalico" : "ejecutivo-oscuro";
}

function claveTemaDispositivo(tenantId) {
  return `nexus_ve_tema_${tenantId || "default"}`;
}

function leerTemaActual(tenantId, empresa = {}) {
  const def = obtenerTemaPredeterminado(empresa);
  let guardado = null;
  try {
    guardado = localStorage.getItem(claveTemaDispositivo(tenantId));
  } catch {}
  const candidato = guardado || empresa?.temaVisual || def;
  return TEMAS_PRO.some((t) => t.id === candidato) ? candidato : def;
}

function guardarTemaDispositivo(tenantId, temaId) {
  try {
    localStorage.setItem(claveTemaDispositivo(tenantId), temaId);
  } catch {}
}

function aplicarTemaVisual(temaId) {
  if (typeof window.NEXUS_VE_APLICAR_TEMA === "function") {
    window.NEXUS_VE_APLICAR_TEMA(temaId);
    return;
  }

  const tema = TEMAS_PRO.find((t) => t.id === temaId) || TEMAS_PRO[0];
  const bgPrim = tema.gradiente
    ? `background-color: ${tema.primario} !important; background-image: ${tema.gradiente} !important;`
    : `background-color: ${tema.primario} !important; background-image: none !important;`;

  const rootEl = document.documentElement;
  rootEl.style.setProperty("--ve-primario", tema.primario);
  rootEl.style.setProperty("--ve-acento", tema.acento);
  rootEl.style.setProperty("--ve-fondo", tema.fondo);
  rootEl.style.setProperty("--ve-borde", tema.borde);

  let styleTag = document.getElementById("veTemaDinamico");
  if (!styleTag) {
    styleTag = document.createElement("style");
    styleTag.id = "veTemaDinamico";
    document.head.appendChild(styleTag);
  }

  styleTag.textContent = `
    body, .ve-shell, .ve-main-wrap, .ve-content {
      background-color: ${tema.fondo} !important;
    }
    .ve-topbar, .ve-sidebar, .ve-bottom-nav, .ve-card {
      background-color: ${tema.superficie} !important;
      border-color: ${tema.borde} !important;
    }
    .ve-topbar, .ve-sidebar, .ve-drawer-sheet {
      border-top-color: ${tema.primario} !important;
    }
    .ve-rate-pill.active-bcv {
      ${bgPrim}
      border-color: ${tema.primario} !important;
      color: #ffffff !important;
    }
    .ve-nav-btn.active {
      ${bgPrim}
      color: #ffffff !important;
    }
    .ve-mob-btn.active {
      color: ${tema.primario} !important;
      font-weight: 800 !important;
    }
    .bg-slate-950 {
      ${bgPrim}
    }
    .hover\\:bg-slate-800:hover {
      background-color: ${tema.primarioSuave} !important;
      background-image: none !important;
    }
    .bg-emerald-600 {
      background-color: ${tema.acento} !important;
    }
    .text-emerald-700, .text-emerald-800 {
      color: ${tema.acento} !important;
    }
  `;
}

function leerYOptimizarLogoPng(file) {
  return new Promise((resolve, reject) => {
    if (!file) return resolve("");
    const nombre = String(file.name || "").toLowerCase();
    const esCompatible =
      file.type === "image/png" ||
      file.type === "image/webp" ||
      nombre.endsWith(".png") ||
      nombre.endsWith(".webp");
    if (!esCompatible) {
      return reject(new Error("Selecciona un archivo en formato PNG (o WEBP con transparencia)."));
    }
    if (file.size > 5 * 1024 * 1024) {
      return reject(new Error("El archivo supera los 5 MB. Selecciona una imagen más ligera."));
    }

    const urlObj = URL.createObjectURL(file);
    const img = new Image();

    img.onload = () => {
      try {
        const renderizar = (maxW, maxH) => {
          const origW = img.naturalWidth || img.width || maxW;
          const origH = img.naturalHeight || img.height || maxH;
          const ratio = Math.min(1, maxW / origW, maxH / origH);
          const w = Math.max(1, Math.round(origW * ratio));
          const h = Math.max(1, Math.round(origH * ratio));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.clearRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          return canvas.toDataURL("image/png");
        };

        let dataUrl = renderizar(520, 240);
        if (dataUrl.length > 180000) dataUrl = renderizar(360, 170);
        if (dataUrl.length > 220000) dataUrl = renderizar(260, 130);
        URL.revokeObjectURL(urlObj);

        if (dataUrl.length > 260000) {
          return reject(new Error("El logo sigue siendo demasiado pesado tras optimizar. Usa un PNG más simple."));
        }
        resolve(dataUrl);
      } catch (err) {
        URL.revokeObjectURL(urlObj);
        reject(err);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(urlObj);
      reject(new Error("No se pudo procesar la imagen seleccionada."));
    };

    img.src = urlObj;
  });
}

function tarjetaTemaHtml(t) {
  const swatchPrim = t.gradiente || t.primario;
  return `
    <button
      type="button"
      data-tema="${t.id}"
      class="tema-card p-3 rounded-2xl border-2 text-left transition cursor-pointer bg-white border-slate-200 hover:border-slate-400 space-y-2 min-w-0"
    >
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5">
          <span class="w-7 h-5 rounded-full border border-black/15 shadow-xs" style="background:${swatchPrim}"></span>
          <span class="w-5 h-5 rounded-full border border-black/10" style="background:${t.acento}"></span>
          <span class="w-5 h-5 rounded-full border border-slate-300" style="background:${t.fondo}"></span>
        </div>
        ${t.gradiente ? `<span class="text-[9px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">Metálico</span>` : ""}
      </div>
      <div class="text-xs font-extrabold text-slate-900">${t.nombre}</div>
      <p class="text-[11px] text-slate-500 leading-snug">${t.descripcion}</p>
    </button>
  `;
}

function leerSeguridadPinEmpresa(empresa = {}) {
  const cfg = empresa?.seguridadPin && typeof empresa.seguridadPin === "object"
    ? empresa.seguridadPin
    : {};
  const firmantes = Array.isArray(cfg.firmantes)
    ? cfg.firmantes.map((f) => ({
        id: String(f.id || ""),
        nombre: String(f.nombre || ""),
        rol: String(f.rol || "Dueño"),
        color: String(f.color || "slate"),
        pinHash: String(f.pinHash || ""),
        activo: f.activo !== false,
        creadoTs: Number(f.creadoTs || Date.now())
      })).filter((f) => f.id && f.nombre && f.pinHash)
    : [];
  return {
    activo: Boolean(cfg.activo === true && firmantes.some((f) => f.activo)),
    firmantes
  };
}

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const tenantId = state.sesion.tenantId;
  const temaDefaultEmpresa = obtenerTemaPredeterminado(state.empresa);

  let temaGuardado = leerTemaActual(tenantId, state.empresa);
  let temaSeleccionado = temaGuardado;
  let logoPlataforma =
    state.empresa?.logoPlataformaBase64 || state.empresa?.logoBase64 || state.empresa?.logoUrl || "";
  let logoDocumento = state.empresa?.logoDocumentoBase64 || "";
  let seguridadPin = leerSeguridadPinEmpresa(state.empresa);

  let edicionLocalPendiente = false;
  let guardandoConfig = false;
  let guardandoPin = false;
  let exportandoBackup = false;

  // Estado del formulario de firmante (crear o editar)
  let editandoFirmanteId = "";
  let colorFirmanteDraft = "slate";

  aplicarTemaVisual(temaGuardado);

  const temasLujo = TEMAS_PRO.filter((t) => t.grupo === "lujo");
  const temasGenerales = TEMAS_PRO.filter((t) => t.grupo === "general");
  const coloresLista = Object.values(COLORES_FIRMANTE);

  root.innerHTML = `
    <div class="space-y-5 max-w-5xl mx-auto pb-8">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Configuración, Seguridad y Personalización</h1>
          <p class="text-xs text-slate-500">
            Administra los PINs personales de los dueños, personaliza la imagen de tu tienda y descarga respaldos completos.
          </p>
        </div>
        <button id="btnRestablecerTema" type="button" class="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer">
          ↺ Tema Recomendado
        </button>
      </div>

      <!-- BLOQUE 1: SEGURIDAD POR PIN PERSONAL Y FIRMANTES -->
      <div class="ve-card p-4 sm:p-5 space-y-4 border-slate-300">
        <div class="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-100">
          <div class="space-y-1 max-w-2xl">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="w-7 h-7 rounded-xl bg-slate-950 text-white text-xs flex items-center justify-center font-extrabold">🔐</span>
              <h2 class="text-sm font-extrabold text-slate-950">Seguridad por PIN Personal y Firmantes</h2>
              <span id="badgeEstadoSeguridadPin" class="text-[10px] font-extrabold px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-600">Desactivado</span>
            </div>
            <p class="text-[11px] text-slate-500 leading-relaxed">
              Permite compartir una sola sesión entre socios/dueños y saber con precisión quién autorizó cada cambio de precio, ajuste de stock, venta a crédito, anulación o cierre de caja mediante un <strong>PIN personal de 4 dígitos</strong>.
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-2 shrink-0">
            <button id="btnProbarTecladoPin" type="button" class="hidden px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer">
              🧪 Probar PIN
            </button>
            <button id="btnToggleSeguridadPin" type="button" class="px-3.5 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
              Activar Seguridad PIN
            </button>
          </div>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <!-- Lista de Firmantes Registrados -->
          <div class="lg:col-span-7 space-y-2.5">
            <div class="flex items-center justify-between">
              <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Dueños / Firmantes Autorizados</div>
              <span id="lblCountFirmantes" class="text-[11px] font-mono-ve font-bold text-slate-500">0 registrados</span>
            </div>
            <div id="listaFirmantesPin" class="space-y-2"></div>
          </div>

          <!-- Formulario Crear / Editar Firmante -->
          <div class="lg:col-span-5">
            <form id="formFirmantePin" class="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-3">
              <div class="flex items-center justify-between gap-2">
                <div id="titFormFirmante" class="text-xs font-extrabold text-slate-950">+ Nuevo Firmante (Dueño)</div>
                <button id="btnCancelarEditFirmante" type="button" class="hidden text-[11px] font-extrabold text-rose-600 hover:underline cursor-pointer">
                  Cancelar edición
                </button>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Nombre *</label>
                  <input id="inpFirmNombre" type="text" required maxlength="36" placeholder="Ej: Carlos" class="w-full bg-white border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold outline-none focus:border-slate-950" />
                </div>
                <div>
                  <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Cargo / Rol</label>
                  <input id="inpFirmRol" type="text" maxlength="24" placeholder="Ej: Dueño / Socia" value="Dueño" class="w-full bg-white border border-slate-300 rounded-xl px-2.5 py-2 text-xs font-bold outline-none focus:border-slate-950" />
                </div>
              </div>

              <div>
                <label class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Color identificativo en Bitácora</label>
                <div id="pickerColorFirmante" class="flex flex-wrap items-center gap-1.5">
                  ${coloresLista.map((c) => `
                    <button type="button" data-fcolor="${c.id}" class="btn-pick-fcolor px-2.5 py-1 rounded-full border text-[10px] font-extrabold flex items-center gap-1.5 cursor-pointer bg-white border-slate-200 text-slate-700">
                      <span class="w-2.5 h-2.5 rounded-full ${c.dot}"></span>
                      <span>${c.nombre}</span>
                    </button>
                  `).join("")}
                </div>
              </div>

              <div class="grid grid-cols-2 gap-2">
                <div>
                  <label id="lblPin1" class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">PIN (4 dígitos) *</label>
                  <input id="inpFirmPin1" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="new-password" placeholder="••••" class="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-sm font-mono-ve font-extrabold text-center tracking-[0.35em] outline-none focus:border-slate-950" />
                </div>
                <div>
                  <label id="lblPin2" class="text-[10px] font-extrabold uppercase text-slate-500 block mb-1">Confirmar PIN *</label>
                  <input id="inpFirmPin2" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="new-password" placeholder="••••" class="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-sm font-mono-ve font-extrabold text-center tracking-[0.35em] outline-none focus:border-slate-950" />
                </div>
              </div>
              <p id="hintPinEdit" class="hidden text-[10px] font-semibold text-slate-500">
                Si solo quieres editar el nombre o color, deja los campos de PIN vacíos para mantener la clave actual.
              </p>

              <button id="btnGuardarFirmante" type="submit" class="w-full py-2.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
                ✓ Guardar Firmante
              </button>
            </form>
          </div>
        </div>
      </div>

      <!-- BLOQUE 2: TEMAS DE COLOR -->
      <div class="ve-card space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-500">
              Temas de Color
            </h2>
            <p class="text-[11px] text-slate-500">Toca cualquier estilo para previsualizar en vivo. Pulsa Guardar al final para aplicarlo.</p>
          </div>
          <span id="badgeTemaActivo" class="text-[11px] font-extrabold px-2.5 py-1 rounded-full bg-slate-100 text-slate-800"></span>
        </div>

        <div class="space-y-2">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
            ✦ Colección Metálica, Relojería & Boutique
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            ${temasLujo.map(tarjetaTemaHtml).join("")}
          </div>
        </div>

        <div class="space-y-2 pt-2 border-t border-slate-100">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
            Colección Corporativa & General
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            ${temasGenerales.map(tarjetaTemaHtml).join("")}
          </div>
        </div>
      </div>

      <!-- BLOQUE 3: LOGOS PNG -->
      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div class="ve-card space-y-3">
          <div class="flex items-center justify-between gap-2">
            <div class="text-xs font-extrabold uppercase tracking-wider text-slate-500">
              Logo de la Plataforma (Empresa)
            </div>
            <button id="btnQuitarLogoPlat" type="button" class="text-[11px] font-extrabold text-rose-600 hover:underline cursor-pointer">
              Quitar logo
            </button>
          </div>
          <div id="boxPrevPlat" class="h-28 rounded-xl bg-slate-50 border border-dashed border-slate-300 flex items-center justify-center p-3"></div>
          <p id="pesoLogoPlat" class="text-[10px] font-mono-ve font-bold text-slate-400"></p>
          <input id="inpPngPlat" type="file" accept="image/png,image/webp,.png,.webp" class="hidden" />
          <button id="btnSubirPngPlat" type="button" class="w-full py-2.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
            ↑ Subir PNG Logo Plataforma
          </button>
        </div>

        <div class="ve-card space-y-3">
          <div class="flex items-center justify-between gap-2">
            <div class="text-xs font-extrabold uppercase tracking-wider text-slate-500">
              Logo Nota de Entrega / Cotización (PDF)
            </div>
            <button id="btnQuitarLogoDoc" type="button" class="text-[11px] font-extrabold text-rose-600 hover:underline cursor-pointer">
              Quitar logo
            </button>
          </div>
          <div id="boxPrevDoc" class="h-28 rounded-xl bg-slate-50 border border-dashed border-slate-300 flex items-center justify-center p-3"></div>
          <p id="notaRespaldoDoc" class="text-[11px] text-slate-500"></p>
          <input id="inpPngDoc" type="file" accept="image/png,image/webp,.png,.webp" class="hidden" />
          <button id="btnSubirPngDoc" type="button" class="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer">
            ↑ Subir PNG Logo Nota de Entrega / Cotización
          </button>
        </div>
      </div>

      <div class="flex justify-end">
        <button id="btnGuardarPersonalizacion" type="button" class="px-6 py-3 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer">
          Guardar Tema y Logos
        </button>
      </div>

      <!-- BLOQUE 4: RESPALDO COMPLETO OFFLINE -->
      <div class="ve-card p-4 border-sky-200 bg-sky-50/40 flex flex-wrap items-center justify-between gap-3">
        <div class="space-y-0.5 max-w-2xl">
          <div class="text-xs font-extrabold text-sky-950">🛡️ Respaldo Completo de Seguridad (Backup)</div>
          <p class="text-[11px] text-sky-900/80">
            Descarga una copia completa en archivo <span class="font-mono-ve font-bold">.json</span> con todo tu inventario, clientes, proveedores, ventas históricas, gastos, cierres, compras USDT y bitácora de auditoría.
          </p>
        </div>
        <button id="btnDescargarBackup" type="button" class="px-4 py-2.5 rounded-xl bg-sky-900 hover:bg-sky-950 text-white text-xs font-extrabold cursor-pointer shrink-0">
          ⬇ Descargar Respaldo (.json)
        </button>
      </div>
    </div>
  `;

  /* ===== GESTIÓN DE FIRMANTES Y PIN ===== */
  const inpFirmNombre = root.querySelector("#inpFirmNombre");
  const inpFirmRol = root.querySelector("#inpFirmRol");
  const inpFirmPin1 = root.querySelector("#inpFirmPin1");
  const inpFirmPin2 = root.querySelector("#inpFirmPin2");

  // Solo dígitos en campos PIN
  [inpFirmPin1, inpFirmPin2].forEach((inp) => {
    inp.addEventListener("input", () => {
      inp.value = inp.value.replace(/\D/g, "").slice(0, 4);
    });
  });

  function actualizarPickerColorFirmanteUI() {
    root.querySelectorAll(".btn-pick-fcolor").forEach((btn) => {
      const act = btn.dataset.fcolor === colorFirmanteDraft;
      btn.className = act
        ? "btn-pick-fcolor px-2.5 py-1 rounded-full border-2 text-[10px] font-extrabold flex items-center gap-1.5 cursor-pointer bg-slate-950 border-slate-950 text-white"
        : "btn-pick-fcolor px-2.5 py-1 rounded-full border text-[10px] font-extrabold flex items-center gap-1.5 cursor-pointer bg-white border-slate-200 text-slate-700 hover:border-slate-400";
    });
  }

  function resetFormFirmante() {
    editandoFirmanteId = "";
    colorFirmanteDraft = "slate";
    inpFirmNombre.value = "";
    inpFirmRol.value = "Dueño";
    inpFirmPin1.value = "";
    inpFirmPin2.value = "";
    root.querySelector("#titFormFirmante").textContent = "+ Nuevo Firmante (Dueño)";
    root.querySelector("#btnCancelarEditFirmante").classList.add("hidden");
    root.querySelector("#hintPinEdit").classList.add("hidden");
    root.querySelector("#lblPin1").textContent = "PIN (4 dígitos) *";
    root.querySelector("#lblPin2").textContent = "Confirmar PIN *";
    root.querySelector("#btnGuardarFirmante").textContent = "✓ Guardar Firmante";
    actualizarPickerColorFirmanteUI();
  }

  function cargarFirmanteEnForm(f) {
    editandoFirmanteId = f.id;
    colorFirmanteDraft = f.color || "slate";
    inpFirmNombre.value = f.nombre || "";
    inpFirmRol.value = f.rol || "Dueño";
    inpFirmPin1.value = "";
    inpFirmPin2.value = "";
    root.querySelector("#titFormFirmante").textContent = `✎ Editando a ${f.nombre}`;
    root.querySelector("#btnCancelarEditFirmante").classList.remove("hidden");
    root.querySelector("#hintPinEdit").classList.remove("hidden");
    root.querySelector("#lblPin1").textContent = "Nuevo PIN (opcional)";
    root.querySelector("#lblPin2").textContent = "Confirmar Nuevo PIN";
    root.querySelector("#btnGuardarFirmante").textContent = "✓ Actualizar Firmante";
    actualizarPickerColorFirmanteUI();
    inpFirmNombre.focus();
  }

  function renderSeccionPin() {
    if (!root.isConnected) return;
    const activos = seguridadPin.firmantes.filter((f) => f.activo);
    const encendido = Boolean(seguridadPin.activo && activos.length > 0);

    const badge = root.querySelector("#badgeEstadoSeguridadPin");
    const btnToggle = root.querySelector("#btnToggleSeguridadPin");
    const btnProbar = root.querySelector("#btnProbarTecladoPin");

    badge.textContent = encendido ? "✓ Protección Activa" : "Desactivado";
    badge.className = encendido
      ? "text-[10px] font-extrabold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-900"
      : "text-[10px] font-extrabold px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900";

    btnToggle.textContent = encendido ? "Pausar Seguridad PIN" : "Activar Seguridad PIN";
    btnToggle.className = encendido
      ? "px-3.5 py-2 rounded-xl bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-300 text-xs font-extrabold cursor-pointer"
      : "px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer";

    btnProbar.classList.toggle("hidden", activos.length === 0);
    root.querySelector("#lblCountFirmantes").textContent =
      `${activos.length} activo(s) / ${seguridadPin.firmantes.length} total`;

    const listaEl = root.querySelector("#listaFirmantesPin");
    if (!seguridadPin.firmantes.length) {
      listaEl.innerHTML = `
        <div class="p-5 rounded-2xl bg-slate-50 border border-dashed border-slate-300 text-center space-y-1">
          <div class="text-xs font-extrabold text-slate-700">Aún no hay firmantes registrados</div>
          <p class="text-[11px] text-slate-500">Agrega el nombre y PIN de 4 dígitos de cada dueño en el formulario de al lado para activar el control automático.</p>
        </div>
      `;
      return;
    }

    listaEl.innerHTML = seguridadPin.firmantes.map((f) => {
      const est = obtenerEstiloColorFirmante(f.color);
      const iniciales = String(f.nombre || "DU").trim().slice(0, 2).toUpperCase();
      return `
        <div class="p-3 rounded-2xl border ${f.activo ? "bg-white border-slate-200" : "bg-slate-50 border-slate-200 opacity-65"} flex flex-wrap items-center justify-between gap-2" data-fid="${escaparHtml(f.id)}">
          <div class="flex items-center gap-2.5 min-w-0 flex-1">
            <div class="w-9 h-9 rounded-xl ${est.avatar} font-extrabold text-xs flex items-center justify-center shrink-0">
              ${escaparHtml(iniciales)}
            </div>
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="text-xs font-extrabold text-slate-950 truncate">${escaparHtml(f.nombre)}</span>
                <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full border ${est.badge}">${escaparHtml(f.rol || "Dueño")}</span>
                ${!f.activo ? `<span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-slate-200 text-slate-600">INACTIVO</span>` : ""}
              </div>
              <div class="text-[10px] font-mono-ve text-slate-400 mt-0.5">PIN: •••• (SHA-256 protegido)</div>
            </div>
          </div>

          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" class="btn-edit-firm px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11px] font-extrabold cursor-pointer">
              ✎ Editar / PIN
            </button>
            <button type="button" class="btn-toggle-firm px-2.5 py-1.5 rounded-lg ${f.activo ? "bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200" : "bg-emerald-50 hover:bg-emerald-100 text-emerald-900 border border-emerald-200"} text-[11px] font-extrabold cursor-pointer">
              ${f.activo ? "Pausar" : "Activar"}
            </button>
            <button type="button" class="btn-del-firm px-2 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold cursor-pointer" title="Eliminar firmante">
              ✕
            </button>
          </div>
        </div>
      `;
    }).join("");
  }

  async function persistirSeguridadPin(nuevoCfg, eventoAuditoria = null) {
    await setDoc(
      refs.empresaRef,
      {
        seguridadPin: nuevoCfg,
        actualizadoEn: serverTimestamp()
      },
      { merge: true }
    );
    seguridadPin = leerSeguridadPinEmpresa({ seguridadPin: nuevoCfg });
    if (state.empresa) state.empresa.seguridadPin = seguridadPin;
    limpiarSesionLotePin();
    renderSeccionPin();

    if (eventoAuditoria) {
      await registrarEventoAuditoria(state, eventoAuditoria);
    }
  }

  root.querySelector("#pickerColorFirmante").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-pick-fcolor");
    if (!btn) return;
    colorFirmanteDraft = btn.dataset.fcolor || "slate";
    actualizarPickerColorFirmanteUI();
  });

  root.querySelector("#btnCancelarEditFirmante").addEventListener("click", resetFormFirmante);

  root.querySelector("#btnProbarTecladoPin").addEventListener("click", async () => {
    const res = await solicitarAutorizacionPin(state, {
      modulo: "configuracion",
      accion: "Prueba de PIN Personal",
      detalle: "Marca tu PIN de 4 dígitos para verificar que el sistema te reconoce correctamente.",
      forzar: true
    });
    if (res.autorizado && res.firmante) {
      alert(`✓ Reconocido correctamente:\n\n• Firmante: ${res.firmante.nombre}\n• Cargo: ${res.firmante.rol || "Dueño"}`);
    }
  });

  root.querySelector("#btnToggleSeguridadPin").addEventListener("click", async () => {
    if (guardandoPin) return;
    const activos = seguridadPin.firmantes.filter((f) => f.activo);
    const nuevoEstado = !seguridadPin.activo;

    if (nuevoEstado && !activos.length) {
      return alert("Primero registra al menos un firmante activo con su PIN de 4 dígitos.");
    }

    let firmanteAuth = null;
    if (estaPinActivo(state) || activos.length > 0) {
      const auth = await solicitarAutorizacionPin(state, {
        modulo: "configuracion",
        accion: nuevoEstado ? "Activar Seguridad por PIN" : "Pausar Seguridad por PIN",
        detalle: nuevoEstado
          ? "Se exigirá PIN en precios, stock, crédito, anulaciones y cierres."
          : "Las acciones críticas dejarán de pedir PIN temporalmente.",
        forzar: true
      });
      if (!auth.autorizado) return;
      firmanteAuth = auth.firmante;
    }

    guardandoPin = true;
    try {
      const nuevoCfg = { ...seguridadPin, activo: nuevoEstado };
      await persistirSeguridadPin(nuevoCfg, {
        modulo: "configuracion",
        categoria: "seguridad",
        accion: nuevoEstado ? "Seguridad PIN activada" : "Seguridad PIN pausada",
        resumen: nuevoEstado
          ? "Se activó la firma por PIN personal en operaciones críticas."
          : "Se pausó temporalmente la solicitud de PIN personal.",
        cambios: [{ campo: "Seguridad PIN", antes: nuevoEstado ? "Inactiva" : "Activa", despues: nuevoEstado ? "Activa" : "Inactiva" }],
        firmante: firmanteAuth
      });
    } catch (err) {
      alert("Error actualizando seguridad PIN: " + err.message);
    } finally {
      guardandoPin = false;
    }
  });

  root.querySelector("#formFirmantePin").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (guardandoPin) return;

    const nombre = inpFirmNombre.value.trim();
    const rol = inpFirmRol.value.trim() || "Dueño";
    const pin1 = inpFirmPin1.value.replace(/\D/g, "");
    const pin2 = inpFirmPin2.value.replace(/\D/g, "");

    if (!nombre) return alert("Ingresa el nombre del firmante.");

    const esEdicion = Boolean(editandoFirmanteId);
    const existente = esEdicion ? seguridadPin.firmantes.find((f) => f.id === editandoFirmanteId) : null;
    const cambiaPin = !esEdicion || Boolean(pin1 || pin2);

    if (cambiaPin) {
      if (!/^\d{4}$/.test(pin1)) {
        return alert("El PIN debe tener exactamente 4 dígitos numéricos.");
      }
      if (pin1 !== pin2) {
        return alert("Los dos campos del PIN no coinciden.");
      }
    }

    let pinHashFinal = existente?.pinHash || "";
    if (cambiaPin) {
      pinHashFinal = await hashPinSeguro(pin1, tenantId);
      const duplicado = seguridadPin.firmantes.find(
        (f) => f.id !== editandoFirmanteId && f.pinHash === pinHashFinal
      );
      if (duplicado) {
        return alert(`Ese PIN ya está siendo usado por ${duplicado.nombre}. Cada firmante debe tener un PIN personal distinto.`);
      }
    }

    // Si ya hay seguridad PIN activa, pedimos autorización de un dueño antes de modificar firmantes
    let firmanteAuth = null;
    if (estaPinActivo(state)) {
      const auth = await solicitarAutorizacionPin(state, {
        modulo: "configuracion",
        accion: esEdicion ? `Modificar firmante (${nombre})` : `Registrar nuevo firmante (${nombre})`,
        detalle: cambiaPin ? "Incluye asignación o cambio de clave PIN." : "Actualización de datos del perfil.",
        forzar: true
      });
      if (!auth.autorizado) return;
      firmanteAuth = auth.firmante;
    }

    guardandoPin = true;
    const btn = root.querySelector("#btnGuardarFirmante");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      const listaNueva = [...seguridadPin.firmantes];
      const cambiosAud = [];

      if (esEdicion && existente) {
        const idx = listaNueva.findIndex((f) => f.id === editandoFirmanteId);
        if (existente.nombre !== nombre) cambiosAud.push({ campo: "Nombre", antes: existente.nombre, despues: nombre });
        if (existente.rol !== rol) cambiosAud.push({ campo: "Cargo", antes: existente.rol, despues: rol });
        if (cambiaPin) cambiosAud.push({ campo: "Clave PIN", antes: "••••", despues: "Actualizada" });
        listaNueva[idx] = {
          ...existente,
          nombre,
          rol,
          color: colorFirmanteDraft,
          pinHash: pinHashFinal,
          actualizadoTs: Date.now()
        };
      } else {
        const nuevoId = `FIRM-${Date.now()}`;
        listaNueva.push({
          id: nuevoId,
          nombre,
          rol,
          color: colorFirmanteDraft,
          pinHash: pinHashFinal,
          activo: true,
          creadoTs: Date.now()
        });
        cambiosAud.push({ campo: "Nuevo firmante", antes: "—", despues: `${nombre} (${rol})` });
      }

      const eraVacio = seguridadPin.firmantes.length === 0;
      const nuevoCfg = {
        activo: eraVacio ? true : seguridadPin.activo,
        firmantes: listaNueva
      };

      await persistirSeguridadPin(nuevoCfg, {
        modulo: "configuracion",
        categoria: "seguridad",
        accion: esEdicion ? "Firmante actualizado" : "Firmante registrado",
        resumen: esEdicion
          ? `Se actualizó el perfil de seguridad de ${nombre}${cambiaPin ? " (con cambio de PIN)" : ""}.`
          : `Se registró a ${nombre} (${rol}) con PIN personal de 4 dígitos.`,
        entidadNombre: nombre,
        cambios: cambiosAud,
        firmante: firmanteAuth || { id: "config", nombre, rol, color: colorFirmanteDraft }
      });

      resetFormFirmante();
      alert(
        eraVacio
          ? `✓ ${nombre} registrado y Seguridad por PIN activada automáticamente.`
          : `✓ Firmante ${nombre} guardado correctamente.`
      );
    } catch (err) {
      alert("Error guardando firmante: " + err.message);
    } finally {
      guardandoPin = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = editandoFirmanteId ? "✓ Actualizar Firmante" : "✓ Guardar Firmante";
      }
    }
  });

  root.querySelector("#listaFirmantesPin").addEventListener("click", async (e) => {
    const card = e.target.closest("[data-fid]");
    if (!card || guardandoPin) return;
    const fid = card.dataset.fid;
    const firmante = seguridadPin.firmantes.find((f) => f.id === fid);
    if (!firmante) return;

    if (e.target.closest(".btn-edit-firm")) {
      cargarFirmanteEnForm(firmante);
      return;
    }

    if (e.target.closest(".btn-toggle-firm")) {
      const activosOtros = seguridadPin.firmantes.filter((f) => f.activo && f.id !== fid);
      if (firmante.activo && seguridadPin.activo && !activosOtros.length) {
        return alert("No puedes pausar al único firmante activo mientras la Seguridad PIN esté encendida. Pausa primero la Seguridad PIN o agrega otro dueño.");
      }

      let firmanteAuth = null;
      if (estaPinActivo(state)) {
        const auth = await solicitarAutorizacionPin(state, {
          modulo: "configuracion",
          accion: `${firmante.activo ? "Pausar" : "Activar"} firmante ${firmante.nombre}`,
          forzar: true
        });
        if (!auth.autorizado) return;
        firmanteAuth = auth.firmante;
      }

      guardandoPin = true;
      try {
        const listaNueva = seguridadPin.firmantes.map((f) =>
          f.id === fid ? { ...f, activo: !f.activo } : f
        );
        await persistirSeguridadPin({ ...seguridadPin, firmantes: listaNueva }, {
          modulo: "configuracion",
          categoria: "seguridad",
          accion: firmante.activo ? "Firmante pausado" : "Firmante reactivado",
          resumen: `${firmante.nombre} pasó a estado ${firmante.activo ? "Inactivo" : "Activo"}.`,
          entidadNombre: firmante.nombre,
          cambios: [{ campo: "Estado", antes: firmante.activo ? "Activo" : "Inactivo", despues: firmante.activo ? "Inactivo" : "Activo" }],
          firmante: firmanteAuth
        });
      } catch (err) {
        alert("Error actualizando firmante: " + err.message);
      } finally {
        guardandoPin = false;
      }
      return;
    }

    if (e.target.closest(".btn-del-firm")) {
      const activosOtros = seguridadPin.firmantes.filter((f) => f.activo && f.id !== fid);
      if (firmante.activo && seguridadPin.activo && !activosOtros.length) {
        return alert("No puedes eliminar al único firmante activo mientras la Seguridad PIN esté encendida.");
      }
      if (!confirm(`¿Eliminar definitivamente al firmante "${firmante.nombre}"? Sus registros previos en la Bitácora se conservarán.`)) return;

      let firmanteAuth = null;
      if (estaPinActivo(state)) {
        const auth = await solicitarAutorizacionPin(state, {
          modulo: "configuracion",
          accion: `Eliminar firmante ${firmante.nombre}`,
          forzar: true
        });
        if (!auth.autorizado) return;
        firmanteAuth = auth.firmante;
      }

      guardandoPin = true;
      try {
        const listaNueva = seguridadPin.firmantes.filter((f) => f.id !== fid);
        const hayActivos = listaNueva.some((f) => f.activo);
        await persistirSeguridadPin({ activo: hayActivos ? seguridadPin.activo : false, firmantes: listaNueva }, {
          modulo: "configuracion",
          categoria: "seguridad",
          accion: "Firmante eliminado",
          resumen: `Se eliminó el perfil firmante de ${firmante.nombre} (${firmante.rol || "Dueño"}).`,
          entidadNombre: firmante.nombre,
          firmante: firmanteAuth
        });
        if (editandoFirmanteId === fid) resetFormFirmante();
      } catch (err) {
        alert("Error eliminando firmante: " + err.message);
      } finally {
        guardandoPin = false;
      }
    }
  });

  /* ===== TEMAS Y LOGOS ===== */
  function pesoKbTexto(dataUrl = "") {
    if (!dataUrl || !dataUrl.startsWith("data:")) return "";
    const kb = Math.max(1, Math.round((dataUrl.length * 0.75) / 1024));
    return `Optimizado: ~${kb} KB (transparencia preservada)`;
  }

  function marcarTemaUI() {
    if (!root.isConnected) return;
    const actual = TEMAS_PRO.find((t) => t.id === temaSeleccionado) || TEMAS_PRO[0];
    const badge = root.querySelector("#badgeTemaActivo");
    const sinGuardar = temaSeleccionado !== temaGuardado;

    badge.textContent = sinGuardar
      ? `Vista previa: ${actual.nombre} (sin guardar)`
      : `Activo: ${actual.nombre}`;
    badge.className = sinGuardar
      ? "text-[11px] font-extrabold px-2.5 py-1 rounded-full bg-amber-100 text-amber-900"
      : "text-[11px] font-extrabold px-2.5 py-1 rounded-full bg-slate-100 text-slate-800";

    root.querySelectorAll(".tema-card").forEach((card) => {
      const esSel = card.dataset.tema === temaSeleccionado;
      card.className = esSel
        ? "tema-card p-3 rounded-2xl border-2 text-left transition cursor-pointer bg-slate-50 border-slate-950 ring-2 ring-slate-950/10 space-y-2 min-w-0"
        : "tema-card p-3 rounded-2xl border-2 text-left transition cursor-pointer bg-white border-slate-200 hover:border-slate-400 space-y-2 min-w-0";
    });
  }

  function renderVistasLogos() {
    if (!root.isConnected) return;
    const boxPlat = root.querySelector("#boxPrevPlat");
    boxPlat.innerHTML = logoPlataforma
      ? `<img id="prevLogoPlat" src="${logoPlataforma}" alt="Logo Plataforma" class="max-h-20 max-w-full object-contain" />`
      : `<span id="prevLogoPlat" class="text-xs font-bold text-slate-400">Sin PNG de plataforma</span>`;
    root.querySelector("#pesoLogoPlat").textContent = pesoKbTexto(logoPlataforma);

    const logoEfectivoDoc = logoDocumento || logoPlataforma;
    const boxDoc = root.querySelector("#boxPrevDoc");
    boxDoc.innerHTML = logoEfectivoDoc
      ? `<img id="prevLogoDoc" src="${logoEfectivoDoc}" alt="Logo Documento" class="max-h-20 max-w-full object-contain" />`
      : `<span id="prevLogoDoc" class="text-xs font-bold text-slate-400">Sin PNG configurado</span>`;

    const notaDoc = root.querySelector("#notaRespaldoDoc");
    if (logoDocumento) {
      notaDoc.textContent = `Usando PNG propio para PDF (${pesoKbTexto(logoDocumento) || "listo"}).`;
    } else if (logoPlataforma) {
      notaDoc.textContent = "Sin PNG propio de documento: se mostrará automáticamente el logo de la plataforma.";
    } else {
      notaDoc.textContent = "Si cargas el logo de la plataforma y dejas este vacío, se usará el de la plataforma automáticamente.";
    }
  }

  actualizarPickerColorFirmanteUI();
  renderSeccionPin();
  marcarTemaUI();
  renderVistasLogos();

  root.querySelectorAll(".tema-card").forEach((card) => {
    card.addEventListener("click", () => {
      temaSeleccionado = card.dataset.tema;
      edicionLocalPendiente = true;
      marcarTemaUI();
      aplicarTemaVisual(temaSeleccionado);
    });
  });

  root.querySelector("#btnRestablecerTema").addEventListener("click", () => {
    temaSeleccionado = temaDefaultEmpresa;
    edicionLocalPendiente = true;
    marcarTemaUI();
    aplicarTemaVisual(temaSeleccionado);
  });

  root.querySelector("#btnQuitarLogoPlat").addEventListener("click", () => {
    logoPlataforma = "";
    edicionLocalPendiente = true;
    renderVistasLogos();
  });

  root.querySelector("#btnQuitarLogoDoc").addEventListener("click", () => {
    logoDocumento = "";
    edicionLocalPendiente = true;
    renderVistasLogos();
  });

  const inpPlat = root.querySelector("#inpPngPlat");
  const inpDoc = root.querySelector("#inpPngDoc");

  root.querySelector("#btnSubirPngPlat").addEventListener("click", () => inpPlat.click());
  root.querySelector("#btnSubirPngDoc").addEventListener("click", () => inpDoc.click());

  inpPlat.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      logoPlataforma = await leerYOptimizarLogoPng(file);
      edicionLocalPendiente = true;
      renderVistasLogos();
    } catch (err) {
      alert(err.message);
    }
  });

  inpDoc.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      logoDocumento = await leerYOptimizarLogoPng(file);
      edicionLocalPendiente = true;
      renderVistasLogos();
    } catch (err) {
      alert(err.message);
    }
  });

  root.querySelector("#btnGuardarPersonalizacion").addEventListener("click", async () => {
    if (guardandoConfig) return;

    const tamTotalChars = String(logoPlataforma || "").length + String(logoDocumento || "").length;
    if (tamTotalChars > 460000) {
      return alert("Los dos logos juntos superan el límite seguro de almacenamiento. Quita uno o usa un PNG más liviano.");
    }

    guardandoConfig = true;
    const btn = root.querySelector("#btnGuardarPersonalizacion");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      guardarTemaDispositivo(tenantId, temaSeleccionado);
      temaGuardado = temaSeleccionado;
      edicionLocalPendiente = false;

      await setDoc(
        refs.empresaRef,
        {
          temaVisual: temaSeleccionado,
          logoPlataformaBase64: logoPlataforma,
          logoDocumentoBase64: logoDocumento,
          logoBase64: "",
          actualizadoEn: serverTimestamp()
        },
        { merge: true }
      );

      if (state.empresa) {
        state.empresa.temaVisual = temaSeleccionado;
        state.empresa.logoPlataformaBase64 = logoPlataforma;
        state.empresa.logoDocumentoBase64 = logoDocumento;
        state.empresa.logoBase64 = "";
      }

      aplicarTemaVisual(temaSeleccionado);
      window.NEXUS_VE_REFRESH_BRAND?.();
      marcarTemaUI();
      renderVistasLogos();

      alert("✓ Guardado: tema y logos actualizados correctamente.");
    } catch (err) {
      alert("Error guardando configuración: " + err.message);
    } finally {
      guardandoConfig = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "Guardar Tema y Logos";
      }
    }
  });

  root.querySelector("#btnDescargarBackup").addEventListener("click", async () => {
    if (exportandoBackup) return;
    exportandoBackup = true;
    const btn = root.querySelector("#btnDescargarBackup");
    btn.disabled = true;
    btn.textContent = "Generando respaldo...";

    try {
      const leerCol = async (colRef) => {
        try {
          const snap = await getDocs(colRef);
          return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        } catch {
          return [];
        }
      };

      const [
        catalogo,
        clientes,
        proveedores,
        cotizaciones,
        notasEntrega,
        gastosCaja,
        cierresCaja,
        comprasUsdt,
        auditoria
      ] = await Promise.all([
        leerCol(refs.catalogo()),
        leerCol(refs.clientes()),
        leerCol(refs.proveedores()),
        leerCol(refs.cotizaciones()),
        typeof state.buscarHistoricoNube === "function"
          ? state.buscarHistoricoNube("notasEntrega", { desdeTs: 0, hastaTs: 0, forzar: true })
          : leerCol(refs.notasEntrega()),
        typeof state.buscarHistoricoNube === "function"
          ? state.buscarHistoricoNube("gastosCaja", { desdeTs: 0, hastaTs: 0, forzar: true })
          : leerCol(refs.gastosCaja()),
        typeof state.buscarHistoricoNube === "function"
          ? state.buscarHistoricoNube("cierresCaja", { desdeTs: 0, hastaTs: 0, forzar: true })
          : leerCol(refs.cierresCaja()),
        leerCol(obtenerColComprasUsdt(refs)),
        leerCol(obtenerColAuditoria(refs))
      ]);

      const fechaIso = obtenerFechaLocalIso();
      const respaldo = {
        generadoEnIso: fechaIso,
        generadoTs: Date.now(),
        tenantId,
        empresa: {
          nombre: state.empresa?.nombre || state.sesion?.nombreEmpresa || "",
          rif: state.empresa?.rif || "",
          correlativos: state.empresa?.correlativos || {},
          categoriasGasto: state.empresa?.categoriasGasto || [],
          ubicacionesAlmacen: state.empresa?.ubicacionesAlmacen || [],
          configFiltrosCatalogo: state.empresa?.configFiltrosCatalogo || null
        },
        resumen: {
          productos: catalogo.length,
          clientes: clientes.length,
          proveedores: proveedores.length,
          cotizaciones: cotizaciones.length,
          notasEntrega: notasEntrega.length,
          gastosCaja: gastosCaja.length,
          cierresCaja: cierresCaja.length,
          comprasUsdt: comprasUsdt.length,
          auditoria: auditoria.length
        },
        datos: {
          catalogo,
          clientes,
          proveedores,
          cotizaciones,
          notasEntrega,
          gastosCaja,
          cierresCaja,
          comprasUsdt,
          auditoria
        }
      };

      const blob = new Blob([JSON.stringify(respaldo, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `Respaldo_NEXUS_${tenantId}_${fechaIso}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (err) {
      alert("No se pudo generar el respaldo: " + err.message);
    } finally {
      exportandoBackup = false;
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "⬇ Descargar Respaldo (.json)";
      }
    }
  });

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["empresa"], () => {
        if (!root.isConnected) return;
        seguridadPin = leerSeguridadPinEmpresa(state.empresa);
        renderSeccionPin();

        if (!edicionLocalPendiente) {
          temaGuardado = leerTemaActual(tenantId, state.empresa);
          temaSeleccionado = temaGuardado;
          logoPlataforma =
            state.empresa?.logoPlataformaBase64 || state.empresa?.logoBase64 || state.empresa?.logoUrl || "";
          logoDocumento = state.empresa?.logoDocumentoBase64 || "";
          aplicarTemaVisual(temaGuardado);
          marcarTemaUI();
          renderVistasLogos();
        }
      })
    : null;

  return () => {
    if (typeof unsubLive === "function") unsubLive();
  };
}
