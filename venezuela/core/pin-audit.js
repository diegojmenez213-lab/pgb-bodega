// venezuela/core/pin-audit.js
import {
  getTenantRefs,
  doc,
  getDoc,
  setDoc,
  serverTimestamp,
  obtenerFechaLocalIso
} from "./db.js";

const DURACION_LOTE_MS = 10 * 60 * 1000; // 10 minutos para edición por lote en inventario/conteo
const sesionesLotePorModulo = new Map();

export const COLORES_FIRMANTE = {
  slate: {
    id: "slate",
    nombre: "Ejecutivo",
    avatar: "bg-slate-900 text-white",
    badge: "bg-slate-100 text-slate-900 border-slate-300",
    dot: "bg-slate-900"
  },
  emerald: {
    id: "emerald",
    nombre: "Esmeralda",
    avatar: "bg-emerald-700 text-white",
    badge: "bg-emerald-50 text-emerald-900 border-emerald-300",
    dot: "bg-emerald-600"
  },
  sky: {
    id: "sky",
    nombre: "Zafiro",
    avatar: "bg-sky-700 text-white",
    badge: "bg-sky-50 text-sky-900 border-sky-300",
    dot: "bg-sky-600"
  },
  violet: {
    id: "violet",
    nombre: "Amatista",
    avatar: "bg-violet-700 text-white",
    badge: "bg-violet-50 text-violet-900 border-violet-300",
    dot: "bg-violet-600"
  },
  amber: {
    id: "amber",
    nombre: "Oro",
    avatar: "bg-amber-600 text-white",
    badge: "bg-amber-50 text-amber-950 border-amber-300",
    dot: "bg-amber-500"
  },
  rose: {
    id: "rose",
    nombre: "Rubí",
    avatar: "bg-rose-700 text-white",
    badge: "bg-rose-50 text-rose-900 border-rose-300",
    dot: "bg-rose-600"
  }
};

function escaparHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatearFechaHoraVE(ts = Date.now()) {
  try {
    return new Intl.DateTimeFormat("es-VE", {
      timeZone: "America/Caracas",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true
    }).format(new Date(Number(ts)));
  } catch {
    return obtenerFechaLocalIso(ts);
  }
}

/**
 * Implementación estándar SHA-256 en JS puro como respaldo si crypto.subtle
 * no está disponible (ej. pruebas en IP local sin HTTPS). Produce el mismo hash
 * exacto que WebCrypto SHA-256.
 */
function sha256JsFallback(texto) {
  const bytes = new TextEncoder().encode(String(texto));
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  const H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ];

  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const bitLen = bytes.length * 8;
  const totalLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;

  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  return H.map((v) => v.toString(16).padStart(8, "0")).join("");
}

export async function hashPinSeguro(pinRaw, tenantId = "") {
  const pin = String(pinRaw || "").replace(/\D/g, "").slice(0, 4);
  const entrada = `nexus_ve_pin_v1:${String(tenantId || "").trim()}:${pin}`;
  if (typeof window !== "undefined" && window.crypto?.subtle) {
    try {
      const data = new TextEncoder().encode(entrada);
      const digest = await window.crypto.subtle.digest("SHA-256", data);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    } catch {}
  }
  return sha256JsFallback(entrada);
}

export function obtenerEstiloColorFirmante(colorId = "slate") {
  return COLORES_FIRMANTE[colorId] || COLORES_FIRMANTE.slate;
}

export function obtenerColAuditoria(refs) {
  if (typeof refs?.auditoria === "function") return refs.auditoria();
  return doc(refs.empresaRef, "auditoria", "_ref").parent;
}

export function obtenerColComprasUsdt(refs) {
  if (typeof refs?.comprasUsdt === "function") return refs.comprasUsdt();
  return doc(refs.empresaRef, "comprasUsdt", "_ref").parent;
}

export function obtenerFirmantesActivos(state) {
  const lista = state?.empresa?.seguridadPin?.firmantes;
  if (!Array.isArray(lista)) return [];
  return lista.filter((f) => f && f.activo !== false && f.pinHash);
}

export function estaPinActivo(state) {
  const cfg = state?.empresa?.seguridadPin;
  return Boolean(cfg && cfg.activo === true && obtenerFirmantesActivos(state).length > 0);
}

export function limpiarSesionLotePin(modulo = "") {
  if (!modulo) {
    sesionesLotePorModulo.clear();
  } else {
    sesionesLotePorModulo.delete(modulo);
  }
}

export function obtenerFirmanteLoteActivo(modulo = "") {
  if (!modulo) return null;
  const reg = sesionesLotePorModulo.get(modulo);
  if (!reg) return null;
  if (Date.now() > reg.expiraTs) {
    sesionesLotePorModulo.delete(modulo);
    return null;
  }
  return reg.firmante;
}

function inyectarEstilosPinSiFaltan() {
  if (document.getElementById("nexusPinModalStyles")) return;
  const style = document.createElement("style");
  style.id = "nexusPinModalStyles";
  style.textContent = `
    @keyframes nexusPinShake {
      0%, 100% { transform: translateX(0); }
      20% { transform: translateX(-8px); }
      40% { transform: translateX(8px); }
      60% { transform: translateX(-6px); }
      80% { transform: translateX(6px); }
    }
    .nexus-pin-shake {
      animation: nexusPinShake 0.36s ease-in-out;
    }
  `;
  document.head.appendChild(style);
}

/**
 * Solicita autorización mediante PIN de 4 dígitos.
 * Si el sistema de PIN no está activo aún (sin firmantes configurados) y no se pasa forzar:true,
 * aprueba automáticamente con el usuario de sesión para no interrumpir la operación.
 */
export async function solicitarAutorizacionPin(state, opciones = {}) {
  const {
    modulo = "general",
    accion = "Autorizar operación",
    detalle = "",
    permitirLote = false,
    forzar = false
  } = opciones;

  const tenantId = state?.sesion?.tenantId || "";
  let firmantes = obtenerFirmantesActivos(state);
  let activo = estaPinActivo(state);

  // Si localmente parece vacío, verificamos una sola vez contra empresaRef si se forzó
  if (forzar && !firmantes.length && tenantId) {
    try {
      const refs = getTenantRefs(tenantId);
      const snap = await getDoc(refs.empresaRef);
      if (snap.exists()) {
        const data = snap.data();
        if (state.empresa) state.empresa.seguridadPin = data.seguridadPin;
        firmantes = obtenerFirmantesActivos(state);
        activo = estaPinActivo(state);
      }
    } catch {}
  }

  if ((!activo && !forzar) || !firmantes.length) {
    return {
      autorizado: true,
      porLote: false,
      firmante: {
        id: "sesion",
        nombre: state?.sesion?.usuario || "Administrador",
        rol: "Administrador",
        color: "slate",
        sinPinConfigurado: true
      }
    };
  }

  if (permitirLote && !forzar) {
    const activoLote = obtenerFirmanteLoteActivo(modulo);
    if (activoLote && firmantes.some((f) => f.id === activoLote.id)) {
      sesionesLotePorModulo.set(modulo, {
        firmante: activoLote,
        expiraTs: Date.now() + DURACION_LOTE_MS
      });
      return {
        autorizado: true,
        porLote: true,
        firmante: activoLote
      };
    }
  }

  inyectarEstilosPinSiFaltan();

  // Cerrar cualquier modal PIN previo huérfano
  document.getElementById("nexusPinAuthOverlay")?.remove();

  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.id = "nexusPinAuthOverlay";
    overlay.className = "fixed inset-0 z-[95] bg-slate-950/65 backdrop-blur-xs flex items-end sm:items-center justify-center p-3";

    overlay.innerHTML = `
      <div class="bg-white w-full max-w-sm rounded-3xl border border-slate-200 shadow-2xl overflow-hidden">
        <div class="px-5 pt-5 pb-3 text-center space-y-1.5">
          <div class="w-11 h-11 rounded-2xl bg-slate-950 text-white mx-auto flex items-center justify-center text-lg shadow-sm">🔐</div>
          <div class="text-[10px] font-extrabold uppercase tracking-widest text-slate-400">Firma de Autorización</div>
          <h3 class="text-sm font-extrabold text-slate-950 leading-snug">${escaparHtml(accion)}</h3>
          ${detalle ? `<p class="text-[11px] font-semibold text-slate-500 leading-snug px-2">${escaparHtml(detalle)}</p>` : ""}
        </div>

        <div class="px-5 py-2 space-y-2 text-center">
          <div id="nexusPinDots" class="flex items-center justify-center gap-3.5 py-2">
            <span class="pin-dot w-4 h-4 rounded-full border-2 border-slate-300 bg-white transition-all"></span>
            <span class="pin-dot w-4 h-4 rounded-full border-2 border-slate-300 bg-white transition-all"></span>
            <span class="pin-dot w-4 h-4 rounded-full border-2 border-slate-300 bg-white transition-all"></span>
            <span class="pin-dot w-4 h-4 rounded-full border-2 border-slate-300 bg-white transition-all"></span>
          </div>
          <div id="nexusPinStatus" class="min-h-[18px] text-[11px] font-extrabold text-slate-400">
            Ingresa tu PIN personal de 4 dígitos
          </div>
        </div>

        ${permitirLote ? `
          <div class="px-5 pb-2">
            <label class="flex items-center justify-center gap-2 p-2 rounded-xl bg-slate-50 border border-slate-200 text-[11px] font-bold text-slate-700 cursor-pointer select-none">
              <input id="nexusPinChkLote" type="checkbox" class="w-3.5 h-3.5 accent-slate-950 cursor-pointer" />
              <span>Mantener mi firma activa 10 min aquí</span>
            </label>
          </div>
        ` : ""}

        <div class="px-5 pb-4 pt-1">
          <div class="grid grid-cols-3 gap-2">
            ${["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => `
              <button type="button" data-pin-digit="${d}" class="pin-key h-12 rounded-2xl bg-slate-100 hover:bg-slate-200 active:scale-95 text-slate-950 font-mono-ve text-lg font-extrabold cursor-pointer transition select-none">
                ${d}
              </button>
            `).join("")}
            <button type="button" data-pin-act="clear" class="pin-key h-12 rounded-2xl bg-white border border-slate-200 hover:bg-slate-100 text-slate-500 text-xs font-extrabold cursor-pointer transition select-none">
              Limpiar
            </button>
            <button type="button" data-pin-digit="0" class="pin-key h-12 rounded-2xl bg-slate-100 hover:bg-slate-200 active:scale-95 text-slate-950 font-mono-ve text-lg font-extrabold cursor-pointer transition select-none">
              0
            </button>
            <button type="button" data-pin-act="back" class="pin-key h-12 rounded-2xl bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 text-base font-extrabold cursor-pointer transition select-none">
              ⌫
            </button>
          </div>

          <button type="button" id="nexusPinCancelBtn" class="w-full mt-3 py-2.5 rounded-xl bg-white hover:bg-slate-100 text-slate-500 text-xs font-extrabold cursor-pointer transition">
            Cancelar
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    const dotsWrap = overlay.querySelector("#nexusPinDots");
    const dots = Array.from(overlay.querySelectorAll(".pin-dot"));
    const statusEl = overlay.querySelector("#nexusPinStatus");
    const chkLote = overlay.querySelector("#nexusPinChkLote");

    let codigo = "";
    let bloqueado = false;

    const pintarDots = (estado = "normal") => {
      dots.forEach((dot, i) => {
        const lleno = i < codigo.length;
        if (estado === "ok") {
          dot.className = "pin-dot w-4 h-4 rounded-full border-2 border-emerald-600 bg-emerald-600 scale-110 transition-all";
        } else if (estado === "error") {
          dot.className = "pin-dot w-4 h-4 rounded-full border-2 border-rose-600 bg-rose-600 transition-all";
        } else if (lleno) {
          dot.className = "pin-dot w-4 h-4 rounded-full border-2 border-slate-950 bg-slate-950 scale-110 transition-all";
        } else {
          dot.className = "pin-dot w-4 h-4 rounded-full border-2 border-slate-300 bg-white transition-all";
        }
      });
    };

    const cerrar = (resultado) => {
      window.removeEventListener("keydown", onKeyDown, true);
      overlay.remove();
      resolve(resultado);
    };

    const validarPinCompleto = async () => {
      bloqueado = true;
      statusEl.textContent = "Verificando...";
      statusEl.className = "min-h-[18px] text-[11px] font-extrabold text-slate-500";

      try {
        const hashIngresado = await hashPinSeguro(codigo, tenantId);
        const match = firmantes.find((f) => f.pinHash === hashIngresado);

        if (match) {
          pintarDots("ok");
          statusEl.textContent = `✓ Autorizado por ${match.nombre}`;
          statusEl.className = "min-h-[18px] text-xs font-extrabold text-emerald-700";

          const firmanteLimpio = {
            id: match.id,
            nombre: match.nombre,
            rol: match.rol || "Dueño",
            color: match.color || "slate"
          };

          if (permitirLote && chkLote?.checked) {
            sesionesLotePorModulo.set(modulo, {
              firmante: firmanteLimpio,
              expiraTs: Date.now() + DURACION_LOTE_MS
            });
          }

          setTimeout(() => {
            cerrar({ autorizado: true, porLote: false, firmante: firmanteLimpio });
          }, 380);
        } else {
          pintarDots("error");
          dotsWrap.classList.remove("nexus-pin-shake");
          void dotsWrap.offsetWidth;
          dotsWrap.classList.add("nexus-pin-shake");
          statusEl.textContent = "PIN incorrecto. Intenta de nuevo.";
          statusEl.className = "min-h-[18px] text-[11px] font-extrabold text-rose-600";

          setTimeout(() => {
            codigo = "";
            bloqueado = false;
            pintarDots("normal");
          }, 480);
        }
      } catch {
        codigo = "";
        bloqueado = false;
        pintarDots("normal");
        statusEl.textContent = "Error verificando PIN. Reintenta.";
        statusEl.className = "min-h-[18px] text-[11px] font-extrabold text-rose-600";
      }
    };

    const ingresarDigito = (d) => {
      if (bloqueado || codigo.length >= 4) return;
      codigo += String(d);
      pintarDots("normal");
      if (codigo.length === 4) {
        validarPinCompleto();
      }
    };

    const borrarDigito = () => {
      if (bloqueado || !codigo.length) return;
      codigo = codigo.slice(0, -1);
      pintarDots("normal");
      statusEl.textContent = "Ingresa tu PIN personal de 4 dígitos";
      statusEl.className = "min-h-[18px] text-[11px] font-extrabold text-slate-400";
    };

    overlay.addEventListener("click", (e) => {
      if (e.target === overlay && !bloqueado) {
        cerrar({ autorizado: false, porLote: false, firmante: null });
        return;
      }
      const btnDigit = e.target.closest("[data-pin-digit]");
      if (btnDigit) {
        ingresarDigito(btnDigit.dataset.pinDigit);
        return;
      }
      const btnAct = e.target.closest("[data-pin-act]");
      if (btnAct) {
        if (btnAct.dataset.pinAct === "clear") {
          if (!bloqueado) {
            codigo = "";
            pintarDots("normal");
          }
        } else if (btnAct.dataset.pinAct === "back") {
          borrarDigito();
        }
      }
    });

    overlay.querySelector("#nexusPinCancelBtn").addEventListener("click", () => {
      if (!bloqueado) cerrar({ autorizado: false, porLote: false, firmante: null });
    });

    const onKeyDown = (e) => {
      if (bloqueado) return;
      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        ingresarDigito(e.key);
      } else if (e.key === "Backspace") {
        e.preventDefault();
        e.stopPropagation();
        borrarDigito();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cerrar({ autorizado: false, porLote: false, firmante: null });
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
  });
}

/**
 * Construye el documento de auditoría (referencia + payload) para usarlo en
 * transacciones atómicas o guardarlo directamente con registrarEventoAuditoria.
 */
export function construirDocEventoAuditoria(state, evento = {}) {
  const tenantId = state?.sesion?.tenantId;
  if (!tenantId) return null;

  const refs = getTenantRefs(tenantId);
  const now = Number(evento.ts || Date.now());
  const rand = Math.random().toString(36).slice(2, 7).toUpperCase();
  const audId = evento.id || `LOG-${now}-${rand}`;
  const firmante = evento.firmante || null;

  const colRef = obtenerColAuditoria(refs);
  const docRef = doc(colRef, audId);

  const data = {
    id: audId,
    ts: now,
    fechaIso: obtenerFechaLocalIso(now),
    fechaHoraTxt: formatearFechaHoraVE(now),
    modulo: String(evento.modulo || "sistema"),
    categoria: String(evento.categoria || "general"),
    accion: String(evento.accion || "Movimiento registrado"),
    resumen: String(evento.resumen || ""),
    entidadId: String(evento.entidadId || ""),
    entidadCodigo: String(evento.entidadCodigo || ""),
    entidadNombre: String(evento.entidadNombre || ""),
    cambios: Array.isArray(evento.cambios)
      ? evento.cambios.slice(0, 40).map((c) => ({
          campo: String(c.campo || ""),
          antes: String(c.antes ?? ""),
          despues: String(c.despues ?? "")
        }))
      : [],
    loteId: String(evento.loteId || ""),
    loteTotal: Math.max(0, Number(evento.loteTotal || 0)),
    firmanteId: String(firmante?.id || "sesion"),
    firmanteNombre: String(firmante?.nombre || state?.sesion?.usuario || "Administrador"),
    firmanteRol: String(firmante?.rol || "Administrador"),
    firmanteColor: String(firmante?.color || "slate"),
    usuarioSesion: String(state?.sesion?.usuario || "Administrador"),
    creadoEn: serverTimestamp()
  };

  return { ref: docRef, data };
}

/**
 * Registra un evento en la bitácora gerencial `empresas/{tenantId}/auditoria`.
 * Falla de forma silenciosa (con aviso en consola) para nunca interrumpir una operación ya guardada.
 */
export async function registrarEventoAuditoria(state, evento = {}) {
  try {
    const construido = construirDocEventoAuditoria(state, evento);
    if (!construido) return false;
    await setDoc(construido.ref, construido.data);
    return true;
  } catch (err) {
    console.warn("No se pudo registrar en Bitácora:", err);
    return false;
  }
}
