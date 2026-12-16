// venezuela/core/db.js
import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore,
  doc,
  collection,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  getDocs,
  query,
  where,
  orderBy,
  limit,
  writeBatch,
  runTransaction,
  increment,
  onSnapshot,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyA49y0R5hCMLuPX-v8P2o9A_fUMnek1K1Y",
  authDomain: "pgb-bodegad.firebaseapp.com",
  projectId: "pgb-bodegad",
  storageBucket: "pgb-bodegad.firebasestorage.app",
  messagingSenderId: "497839332750",
  appId: "1:497839332750:web:bb1e6003a603d60cafd8df"
};

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);

// Asegura sesión anónima para cumplir reglas de Firestore
export async function asegurarAuthVE() {
  if (!auth.currentUser) {
    await signInAnonymously(auth).catch(() => {});
  }
}

asegurarAuthVE();

/**
 * Retorna la fecha oficial de Venezuela (America/Caracas) en formato YYYY-MM-DD.
 * Evita saltos de día si el sistema se abre desde otro país o zona horaria.
 */
export function obtenerFechaLocalIso(ts = Date.now()) {
  try {
    const partes = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Caracas",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date(ts));
    const get = (t) => partes.find((p) => p.type === t)?.value || "";
    const iso = `${get("year")}-${get("month")}-${get("day")}`;
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  } catch {}
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Suma días sobre una fecha y retorna YYYY-MM-DD en horario oficial de Venezuela.
 */
export function sumarDiasLocalIso(dias = 0, baseTs = Date.now()) {
  return obtenerFechaLocalIso(baseTs + Number(dias || 0) * 86400000);
}

/**
 * Normaliza Cédula o RIF venezolano a ID limpio para Firestore.
 * Elimina puntos, espacios, guiones duplicados y barras inválidas.
 * Ej: "17.308.428" -> "V-17308428" | "j-50343856-8" -> "J-50343856-8"
 */
export function normalizarIdVE(raw = "") {
  const limpio = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[\s./\\]+/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!limpio) return "";
  if (/^[VEJGP]-\d+/.test(limpio)) return limpio;
  if (/^[VEJGP]\d+/.test(limpio)) return `${limpio[0]}-${limpio.slice(1)}`;
  if (/^\d{6,9}$/.test(limpio)) return `V-${limpio}`;
  return limpio;
}

/**
 * Comprime imágenes JPG/PNG o valida archivos PDF para guardarlos como comprobantes de pago/gasto.
 */
export async function procesarArchivoComprobante(file) {
  if (!file) throw new Error("No se seleccionó ningún archivo.");
  const nombre = String(file.name || "comprobante");
  const esPdf = file.type === "application/pdf" || /\.pdf$/i.test(nombre);
  const esImagen = file.type.startsWith("image/") || /\.(jpe?g|png|webp)$/i.test(nombre);

  if (!esPdf && !esImagen) {
    throw new Error("Formato no compatible. Selecciona una imagen JPG, PNG o un PDF.");
  }

  if (esPdf) {
    if (file.size > 550 * 1024) {
      throw new Error("El PDF supera los 550 KB. Sube un PDF más ligero o una imagen JPG/PNG.");
    }
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("No se pudo leer el archivo PDF."));
      reader.readAsDataURL(file);
    });
    if (!dataUrl || dataUrl.length > 780000) {
      throw new Error("El PDF es demasiado pesado para guardarse. Usa una imagen JPG/PNG.");
    }
    return {
      dataUrl,
      tipo: "pdf",
      nombreArchivo: nombre,
      kb: Math.max(1, Math.round(file.size / 1024))
    };
  }

  return await new Promise((resolve, reject) => {
    const urlObj = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const comprimir = (maxSide, quality) => {
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          const ratio = Math.min(1, maxSide / Math.max(w, h));
          w = Math.max(1, Math.round(w * ratio));
          h = Math.max(1, Math.round(h * ratio));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          return canvas.toDataURL("image/jpeg", quality);
        };

        let dataUrl = comprimir(1280, 0.82);
        if (dataUrl.length > 260000) {
          dataUrl = comprimir(1024, 0.68);
        }
        URL.revokeObjectURL(urlObj);

        if (dataUrl.length > 450000) {
          return reject(new Error("La imagen sigue siendo muy pesada tras comprimir."));
        }

        resolve({
          dataUrl,
          tipo: "imagen",
          nombreArchivo: nombre,
          kb: Math.max(1, Math.round((dataUrl.length * 0.75) / 1024))
        });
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

/**
 * Retorna referencias estrictamente aisladas bajo empresas/{tenantId}/...
 */
export function getTenantRefs(tenantId) {
  const id = normalizarIdVE(tenantId);
  if (!id) throw new Error("Tenant ID inválido");

  const empresaRef = doc(db, "empresas", id);
  return {
    id,
    empresaRef,
    catalogo: () => collection(db, "empresas", id, "catalogo"),
    clientes: () => collection(db, "empresas", id, "clientes"),
    proveedores: () => collection(db, "empresas", id, "proveedores"),
    cotizaciones: () => collection(db, "empresas", id, "cotizaciones"),
    notasEntrega: () => collection(db, "empresas", id, "notas_entrega"),
    historialNovedades: () => collection(db, "empresas", id, "historial_novedades"),
    conteos: () => collection(db, "empresas", id, "conteos"),
    cierresCaja: () => collection(db, "empresas", id, "cierresCaja"),
    gastosCaja: () => collection(db, "empresas", id, "gastosCaja"),
    comprobantes: () => collection(db, "empresas", id, "comprobantes"),
    tasasGlobales: () => doc(db, "sistema_ve", "tasas_live")
  };
}

export async function obtenerConfigEmpresa(tenantId) {
  await asegurarAuthVE();
  const { empresaRef } = getTenantRefs(tenantId);
  const snap = await getDoc(empresaRef);
  if (!snap.exists()) return null;
  const data = snap.data();
  if (data.pais !== "VE") return null;
  return { id: snap.id, ...data };
}

export {
  doc,
  collection,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  getDocs,
  query,
  where,
  orderBy,
  limit,
  writeBatch,
  runTransaction,
  increment,
  onSnapshot,
  serverTimestamp
};
