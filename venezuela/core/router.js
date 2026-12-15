// venezuela/core/router.js
let moduloActual = null;
let cleanupActual = null;
let navSeq = 0;

export const RUTAS_VE = {
  inicio: { titulo: "Inicio", archivo: "../modules/inicio.js" },
  catalogo: { titulo: "Inventario", archivo: "../modules/catalogo.js" },
  "caja-pos": { titulo: "Caja / Nota de Entrega", archivo: "../modules/caja-pos.js" },
  cotizaciones: { titulo: "Cotizaciones (PDF)", archivo: "../modules/cotizaciones.js" },
  deudores: { titulo: "Cuentas por Cobrar", archivo: "../modules/deudores.js" },
  clientes: { titulo: "Clientes", archivo: "../modules/clientes.js" },
  archivo: { titulo: "Archivo", archivo: "../modules/archivo.js" },
  "inventario-planta": { titulo: "Archivo", archivo: "../modules/archivo.js" },
  "conteo-bodega": { titulo: "Auditoría de Stock", archivo: "../modules/conteo-bodega.js" },
  "cierre-caja": { titulo: "Cierre de Caja", archivo: "../modules/cierre-caja.js" },
  analitica: { titulo: "Analítica de Negocio", archivo: "../modules/analitica.js" },
  "pedido-sugerido": { titulo: "Pedido Sugerido", archivo: "../modules/pedido-sugerido.js" },
  "configuracion-logos": { titulo: "Configuración", archivo: "../modules/configuracion-logos.js" }
};

function escaparHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function marcarNavegacionActiva(nombre) {
  const rutaNormalizada = nombre === "inventario-planta" ? "archivo" : nombre;
  document.querySelectorAll("[data-route]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.route === rutaNormalizada);
  });
}

export function getModuloActual() {
  return moduloActual;
}

export async function cargarModulo(nombre, contenedor, contexto) {
  const ruta = RUTAS_VE[nombre];
  if (!ruta || !contenedor) return;

  if (typeof cleanupActual === "function") {
    try { cleanupActual(); } catch {}
    cleanupActual = null;
  }

  const miSeq = ++navSeq;
  const rutaNormalizada = nombre === "inventario-planta" ? "archivo" : nombre;
  moduloActual = rutaNormalizada;
  marcarNavegacionActiva(rutaNormalizada);

  const tituloEl = document.getElementById("ve-modulo-titulo");
  if (tituloEl) tituloEl.textContent = ruta.titulo;

  contenedor.innerHTML = `
    <div class="flex items-center justify-center py-16 text-slate-400 text-xs font-semibold gap-2">
      <span class="w-4 h-4 border-2 border-slate-300 border-t-slate-900 rounded-full animate-spin"></span>
      Cargando ${escaparHtml(ruta.titulo)}...
    </div>
  `;

  try {
    const mod = await import(`${ruta.archivo}?v=2`);
    if (miSeq !== navSeq) return;
    if (typeof mod.mount === "function") {
      cleanupActual = await mod.mount(contenedor, contexto);
    } else if (typeof mod.default === "function") {
      cleanupActual = await mod.default(contenedor, contexto);
    } else {
      throw new Error("El módulo no exporta la función mount()");
    }
  } catch (err) {
    if (miSeq !== navSeq) return;
    contenedor.innerHTML = `
      <div class="bg-white border border-slate-200 rounded-2xl p-8 max-w-xl mx-auto text-center space-y-2">
        <div class="text-xs font-extrabold uppercase tracking-wider text-rose-600">Error cargando módulo</div>
        <h2 class="text-base font-extrabold text-slate-900">${escaparHtml(ruta.titulo)}</h2>
        <p class="text-xs text-slate-500">${escaparHtml(err?.message || "No se pudo inicializar la vista.")}</p>
      </div>
    `;
  }
}
