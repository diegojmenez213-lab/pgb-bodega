// venezuela/modules/configuracion-logos.js
import { getTenantRefs, setDoc, serverTimestamp } from "../core/db.js";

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

function leerPngComoBase64(file) {
  return new Promise((resolve, reject) => {
    if (!file) return resolve("");
    if (file.type !== "image/png" && !file.name.toLowerCase().endsWith(".png")) {
      return reject(new Error("Selecciona un archivo en formato PNG."));
    }
    if (file.size > 900 * 1024) {
      return reject(new Error("El PNG supera los 900 KB; usa un PNG más liviano."));
    }
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("No se pudo leer el archivo PNG."));
    reader.readAsDataURL(file);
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

export async function mount(root, state) {
  const refs = getTenantRefs(state.sesion.tenantId);
  const temaDefaultEmpresa = obtenerTemaPredeterminado(state.empresa);

  let temaGuardado = leerTemaActual(state.sesion.tenantId, state.empresa);
  let temaSeleccionado = temaGuardado;
  let logoPlataforma =
    state.empresa?.logoPlataformaBase64 || state.empresa?.logoBase64 || state.empresa?.logoUrl || "";
  let logoDocumento = state.empresa?.logoDocumentoBase64 || "";
  let edicionLocalPendiente = false;

  aplicarTemaVisual(temaGuardado);

  const temasLujo = TEMAS_PRO.filter((t) => t.grupo === "lujo");
  const temasGenerales = TEMAS_PRO.filter((t) => t.grupo === "general");

  root.innerHTML = `
    <div class="space-y-5 max-w-5xl mx-auto">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 class="text-lg font-extrabold text-slate-900">Configuración y Personalización</h1>
          <p class="text-xs text-slate-500">
            Elige el tema visual de tu tienda y carga los logos PNG en vivo para la plataforma y los documentos PDF.
          </p>
        </div>
        <button id="btnRestablecerTema" type="button" class="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold cursor-pointer">
          ↺ Tema Recomendado
        </button>
      </div>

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
          <input id="inpPngPlat" type="file" accept="image/png,.png" class="hidden" />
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
          <input id="inpPngDoc" type="file" accept="image/png,.png" class="hidden" />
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
    </div>
  `;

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

    const logoEfectivoDoc = logoDocumento || logoPlataforma;
    const boxDoc = root.querySelector("#boxPrevDoc");
    boxDoc.innerHTML = logoEfectivoDoc
      ? `<img id="prevLogoDoc" src="${logoEfectivoDoc}" alt="Logo Documento" class="max-h-20 max-w-full object-contain" />`
      : `<span id="prevLogoDoc" class="text-xs font-bold text-slate-400">Sin PNG configurado</span>`;

    const notaDoc = root.querySelector("#notaRespaldoDoc");
    if (logoDocumento) {
      notaDoc.textContent = "Usando PNG propio para Notas de Entrega y Cotizaciones.";
    } else if (logoPlataforma) {
      notaDoc.textContent = "Sin PNG propio de documento: se mostrará automáticamente el logo de la plataforma.";
    } else {
      notaDoc.textContent = "Si cargas el logo de la plataforma y dejas este vacío, se usará el de la plataforma automáticamente.";
    }
  }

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
      logoPlataforma = await leerPngComoBase64(file);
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
      logoDocumento = await leerPngComoBase64(file);
      edicionLocalPendiente = true;
      renderVistasLogos();
    } catch (err) {
      alert(err.message);
    }
  });

  root.querySelector("#btnGuardarPersonalizacion").addEventListener("click", async () => {
    const btn = root.querySelector("#btnGuardarPersonalizacion");
    btn.disabled = true;
    btn.textContent = "Guardando...";

    try {
      guardarTemaDispositivo(state.sesion.tenantId, temaSeleccionado);
      temaGuardado = temaSeleccionado;
      edicionLocalPendiente = false;

      await setDoc(
        refs.empresaRef,
        {
          temaVisual: temaSeleccionado,
          logoPlataformaBase64: logoPlataforma,
          logoDocumentoBase64: logoDocumento,
          logoBase64: logoPlataforma,
          actualizadoEn: serverTimestamp()
        },
        { merge: true }
      );

      if (state.empresa) {
        state.empresa.temaVisual = temaSeleccionado;
        state.empresa.temaColor = temaSeleccionado;
        state.empresa.logoPlataformaBase64 = logoPlataforma;
        state.empresa.logoDocumentoBase64 = logoDocumento;
        state.empresa.logoBase64 = logoPlataforma;
      }

      aplicarTemaVisual(temaSeleccionado);
      window.NEXUS_VE_REFRESH_BRAND?.();
      marcarTemaUI();
      renderVistasLogos();

      alert("Guardado: tema y logos actualizados correctamente.");
    } catch (err) {
      alert("Error guardando configuración: " + err.message);
    } finally {
      if (root.isConnected) {
        btn.disabled = false;
        btn.textContent = "Guardar Tema y Logos";
      }
    }
  });

  const unsubLive = typeof state.suscribir === "function"
    ? state.suscribir(["empresa"], () => {
        if (!root.isConnected || edicionLocalPendiente) return;
        temaGuardado = leerTemaActual(state.sesion.tenantId, state.empresa);
        temaSeleccionado = temaGuardado;
        logoPlataforma =
          state.empresa?.logoPlataformaBase64 || state.empresa?.logoBase64 || state.empresa?.logoUrl || "";
        logoDocumento = state.empresa?.logoDocumentoBase64 || "";
        aplicarTemaVisual(temaGuardado);
        marcarTemaUI();
        renderVistasLogos();
      })
    : null;

  return () => {
    if (typeof unsubLive === "function") unsubLive();
  };
}
