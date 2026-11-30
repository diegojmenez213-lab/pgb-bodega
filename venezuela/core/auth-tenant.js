// venezuela/core/auth-tenant.js
import { obtenerConfigEmpresa } from "./db.js";

const SESSION_KEY = "nexus_ve_session";

export function guardarSesionVE(payload) {
  const sesion = {
    tenantId: payload.tenantId,
    pais: "VE",
    nombreEmpresa: payload.nombreEmpresa,
    usuario: payload.usuario || "Administrador",
    rol: payload.rol || "dueno", // "dueno" | "vendedor" | "cajero"
    inicio: Date.now()
  };
  localStorage.setItem(SESSION_KEY, JSON.stringify(sesion));
  return sesion;
}

export function obtenerSesionVE() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const sesion = JSON.parse(raw);
    if (!sesion?.tenantId || sesion.pais !== "VE") return null;
    return sesion;
  } catch {
    return null;
  }
}

export function cerrarSesionVE() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {}

  try {
    window.NEXUS_VE_STATE?.invalidarCacheCatalogo?.();
    if (window.NEXUS_VE_STATE) {
      window.NEXUS_VE_STATE.sesion = null;
      window.NEXUS_VE_STATE.empresa = null;
    }
  } catch {}

  // Ocultar y limpiar la pantalla antes de salir para evitar capturas del botón Atrás (bfcache)
  try {
    document.documentElement.style.display = "none";
    if (document.body) document.body.innerHTML = "";
  } catch {}

  window.location.replace("/index.html");
}

/**
 * Ejecutar al iniciar venezuela/index.html.
 * Valida sesión + existencia activa en Firestore.
 */
export async function verificarAccesoVE() {
  const sesion = obtenerSesionVE();
  if (!sesion) {
    cerrarSesionVE();
    return null;
  }

  const empresa = await obtenerConfigEmpresa(sesion.tenantId);
  if (!empresa || empresa.activo === false) {
    cerrarSesionVE();
    return null;
  }

  return { sesion, empresa };
}
