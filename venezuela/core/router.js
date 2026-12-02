// venezuela/core/router.js
let moduloActual = null;
let cleanupActual = null;

export const RUTAS_VE = {
  catalogo: { titulo: "Catálogo & Stock", archivo: "../modules/catalogo.js" },
  "caja-pos": { titulo: "Caja / Notas de Entrega", archivo: "../modules/caja-pos.js" },
  cotizaciones: { titulo: "Cotizaciones (72h)", archivo: "../modules/cotizaciones.js" },
  deudores: { titulo: "Deudores Activos", archivo: "../modules/deudores.js" },
  clientes: { titulo: "Clientes Inteligentes", archivo: "../modules/clientes.js" },
  "inventario-planta": { titulo: "Ventas Realizadas", archivo: "../modules/inventario-planta.js" },
  "conteo-bodega": { titulo: "Conteo Digital Almacén", archivo: "../modules/conteo-bodega.js" },
  "cierre-caja": { titulo: "Cierre de Caja", archivo: "../modules/cierre-caja.js" },
  analitica: { titulo: "Analítica de Negocio", archivo: "../modules/analitica.js" },
  "pedido-sugerido": { titulo: "Pedido Sugerido", archivo: "../modules/pedido-sugerido.js" },
  "configuracion-logos": { titulo: "Personalización", archivo: "../modules/configuracion-logos.js" }
};

function marcarNavegacionActiva(nombre) {
  document.querySelectorAll("[data-route]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.route === nombre);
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

  moduloActual = nombre;
  marcarNavegacionActiva(nombre);

  const tituloEl = document.getElementById("ve-modulo-titulo");
  if (tituloEl) tituloEl.textContent = ruta.titulo;

  contenedor.innerHTML = `
    <div class="flex items-center justify-center py-16 text-slate-400 text-xs font-semibold gap-2">
      <span class="w-4 h-4 border-2 border-slate-300 border-t-slate-900 rounded-full animate-spin"></span>
      Cargando ${ruta.titulo}...
    </div>
  `;

  try {
    const mod = await import(`${ruta.archivo}?v=2`);
    if (typeof mod.mount === "function") {
      cleanupActual = await mod.mount(contenedor, contexto);
    } else {
      throw new Error("El módulo no exporta la función mount()");
    }
  } catch (err) {
    contenedor.innerHTML = `
      <div class="bg-white border border-slate-200 rounded-2xl p-8 max-w-xl mx-auto text-center space-y-2">
        <div class="text-xs font-extrabold uppercase tracking-wider text-rose-600">Error cargando módulo</div>
        <h2 class="text-base font-extrabold text-slate-900">${ruta.titulo}</h2>
        <p class="text-xs text-slate-500">${err?.message || "No se pudo inicializar la vista."}</p>
      </div>
    `;
  }
}
