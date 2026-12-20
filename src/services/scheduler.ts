import { randomUUID } from 'node:crypto';
import type {
  BookingItem,
  CandidateSlot,
  DoctorProfile,
  HabitacionConfig,
  ImpuntualidadNivel,
  ProcedimientoConfig,
  QuirofanoConfig,
  RejectionReason,
  SearchAvailabilityResult,
  ShiftType,
} from '../types/domain.js';

export const IMPUNTUALIDAD_COLCHON_MIN: Record<ImpuntualidadNivel, number> = {
  0: 0,
  1: 20,
  2: 45,
  3: 60,
};

export const SHIFT_WINDOWS_MIN: Record<ShiftType, { startMin: number; endMin: number }> = {
  MORNING: { startMin: 7 * 60, endMin: 14 * 60 },
  AFTERNOON: { startMin: 14 * 60, endMin: 21 * 60 },
};

export function parseTimeToMinutes(hhmm: string): number {
  const parts = hhmm.split(':');
  if (parts.length !== 2) {
    throw new Error(`Formato de hora invalido (esperado HH:mm): ${hhmm}`);
  }
  const hours = Number(parts[0]);
  const minutes = Number(parts[1]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || minutes < 0 || minutes >= 60) {
    throw new Error(`Hora fuera de rango: ${hhmm}`);
  }
  return hours * 60 + minutes;
}

export function formatMinutesToTime(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/**
 * Construye un timestamp ISO 8601 con offset explicito (ej. "2026-12-17T08:00:00-08:00")
 * para la zona horaria del hospital (maneja horario de verano/invierno automaticamente)
 * de modo que GoHighLevel nunca interprete la hora como UTC.
 */
export function formatLocalIsoWithOffset(
  fecha: string,
  hhmm: string,
  timeZone: string = 'America/Los_Angeles',
): string {
  const partsTime = hhmm.split(':');
  const rawHours = Number(partsTime[0] ?? 0);
  const rawMinutes = Number(partsTime[1] ?? 0);
  const dayOverflow = Math.floor(rawHours / 24);
  const normHours = rawHours % 24;

  let effectiveFecha = fecha;
  if (dayOverflow > 0) {
    const baseDate = new Date(`${fecha}T12:00:00Z`);
    baseDate.setUTCDate(baseDate.getUTCDate() + dayOverflow);
    effectiveFecha = baseDate.toISOString().slice(0, 10);
  }
  const effectiveHhmm = `${String(normHours).padStart(2, '0')}:${String(rawMinutes).padStart(2, '0')}`;

  const probe = new Date(`${effectiveFecha}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'longOffset',
  }).formatToParts(probe);
  const tzName = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT-08:00';
  const match = tzName.match(/GMT([+-]\d{2}:\d{2})/);
  const offset = match ? match[1] : tzName === 'GMT' ? '+00:00' : '-08:00';
  return `${effectiveFecha}T${effectiveHhmm}:00${offset}`;
}

export function roundUpToMultiple(value: number, multiple: number): number {
  if (multiple <= 0) {
    throw new Error('El multiplo de redondeo debe ser mayor a 0.');
  }
  return Math.ceil(value / multiple) * multiple;
}

/**
 * Formula: Tiempo_Cirugia = ceil(Tiempo_Base_Procedimiento * Multiplicador_Doctor)
 * redondeado al multiplo de 5 o 15 minutos superior segun configuracion del hospital.
 */
export function calculateSurgeryDurationMin(
  tiempoBaseMin: number,
  multiplicadorDoctor: number,
  roundingMultipleMin: number = 15,
): number {
  const raw = Math.ceil(tiempoBaseMin * multiplicadorDoctor);
  return roundUpToMultiple(raw, roundingMultipleMin);
}

export function getImpuntualidadBufferMin(nivel: ImpuntualidadNivel): number {
  return IMPUNTUALIDAD_COLCHON_MIN[nivel];
}

export interface ComputedWindows {
  publicStartMin: number;
  publicEndMin: number;
  realStartMin: number;
  realEndMin: number;
  roomStartMin?: number;
  roomEndMin?: number;
}

/**
 * Calcula las dos ventanas temporales (publica vs bloqueo real oculto) y,
 * si requiere_habitacion === true, la ventana de recuperacion postoperatoria.
 */
export function computeBookingWindows(params: {
  publicStartMin: number;
  surgeryDurationMin: number;
  impuntualidadBufferMin: number;
  sanitizacionMin: number;
  requiereHabitacion: boolean;
  estanciaRecuperacionMin: number;
}): ComputedWindows {
  const publicEndMin = params.publicStartMin + params.surgeryDurationMin;
  const realStartMin = params.publicStartMin - params.impuntualidadBufferMin;
  const realEndMin = publicEndMin + params.sanitizacionMin;

  if (!params.requiereHabitacion) {
    return {
      publicStartMin: params.publicStartMin,
      publicEndMin,
      realStartMin,
      realEndMin,
    };
  }

  const roomStartMin = publicEndMin;
  const roomEndMin = roomStartMin + params.estanciaRecuperacionMin;

  return {
    publicStartMin: params.publicStartMin,
    publicEndMin,
    realStartMin,
    realEndMin,
    roomStartMin,
    roomEndMin,
  };
}

export function intervalsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export function isBookingActive(booking: BookingItem, nowEpochSeconds: number): boolean {
  if (booking.estado === 'CANCELLED') {
    return false;
  }
  if (booking.estado === 'LOCKED' && booking.ttl !== undefined && booking.ttl <= nowEpochSeconds) {
    return false;
  }
  return true;
}

export interface FindAvailableSlotsInput {
  fecha: string;
  doctor: DoctorProfile;
  procedimiento: ProcedimientoConfig;
  quirofanos: QuirofanoConfig[];
  habitaciones: HabitacionConfig[];
  existingBookings: BookingItem[];
  turnoOpcional?: ShiftType;
  horaMinimaInicio?: string; // HH:mm minimo de inicio publico (para encadenar cirugias contiguas)
  doctorTurnaroundMin?: number; // Margen minimo entre cirugias del mismo doctor (default 30 min)
  roundingMultipleMin?: number;
  stepMinutes?: number;
  maxOptions?: number;
  nowEpochSeconds?: number;
}

interface ShiftSearchOutcome {
  slots: CandidateSlot[];
  hadFreeOrWithoutRoom: boolean;
}

function searchInShift(params: {
  fecha: string;
  shift: ShiftType;
  doctorId: string;
  doctorTurnaroundMin: number;
  earliestPublicStartOverrideMin?: number;
  surgeryDurationMin: number;
  impuntualidadBufferMin: number;
  procedimiento: ProcedimientoConfig;
  activeOrs: QuirofanoConfig[];
  activeRooms: HabitacionConfig[];
  activeBookings: BookingItem[];
  stepMinutes: number;
  maxOptions: number;
}): ShiftSearchOutcome {
  const window = SHIFT_WINDOWS_MIN[params.shift];
  const slots: CandidateSlot[] = [];
  let hadFreeOrWithoutRoom = false;

  // El bloqueo real completo [realStart, realEnd] debe caber dentro del turno.
  const baseEarliest = window.startMin + params.impuntualidadBufferMin;
  const earliestPublicStart =
    params.earliestPublicStartOverrideMin !== undefined
      ? Math.max(baseEarliest, params.earliestPublicStartOverrideMin)
      : baseEarliest;
  const latestPublicStart = window.endMin - params.surgeryDurationMin - params.procedimiento.sanitizacion_min;

  const doctorConfirmedBookings = params.activeBookings.filter(
    (b) => b.doctor_id === params.doctorId && b.estado === 'CONFIRMED',
  );

  for (
    let publicStartMin = earliestPublicStart;
    publicStartMin <= latestPublicStart;
    publicStartMin += params.stepMinutes
  ) {
    if (slots.length >= params.maxOptions) {
      break;
    }

    const candidateWin = computeBookingWindows({
      publicStartMin,
      surgeryDurationMin: params.surgeryDurationMin,
      impuntualidadBufferMin: params.impuntualidadBufferMin,
      sanitizacionMin: params.procedimiento.sanitizacion_min,
      requiereHabitacion: params.procedimiento.requiere_habitacion,
      estanciaRecuperacionMin: params.procedimiento.estancia_recuperacion_min,
    });

    // 0. El mismo doctor no puede operar en dos quirofanos a la vez y debe respetar margen entre cirugias
    const doctorIsFree = doctorConfirmedBookings.every(
      (b) =>
        !intervalsOverlap(
          candidateWin.publicStartMin,
          candidateWin.publicEndMin + params.doctorTurnaroundMin,
          parseTimeToMinutes(b.hora_publica_inicio),
          parseTimeToMinutes(b.hora_publica_fin) + params.doctorTurnaroundMin,
        ),
    );
    if (!doctorIsFree) {
      continue;
    }

    // 1. Buscar al menos un quirofano activo libre durante todo [realStartMin, realEndMin]
    const freeOr = params.activeOrs.find((or) => {
      const orBookings = params.activeBookings.filter((b) => b.quirofano_id === or.id);
      return orBookings.every(
        (b) =>
          !intervalsOverlap(
            candidateWin.realStartMin,
            candidateWin.realEndMin,
            parseTimeToMinutes(b.bloqueo_real_inicio),
            parseTimeToMinutes(b.bloqueo_real_fin),
          ),
      );
    });

    if (!freeOr) {
      continue;
    }

    // 2. Condicion dual estricta AND cuando requiere_habitacion === true
    let freeRoom: HabitacionConfig | undefined;
    if (params.procedimiento.requiere_habitacion) {
      const roomStart = candidateWin.roomStartMin!;
      const roomEnd = candidateWin.roomEndMin!;

      freeRoom = params.activeRooms.find((room) => {
        const roomBookings = params.activeBookings.filter(
          (b) => b.habitacion_id === room.id && b.hab_inicio !== undefined && b.hab_fin !== undefined,
        );
        return roomBookings.every(
          (b) =>
            !intervalsOverlap(
              roomStart,
              roomEnd,
              parseTimeToMinutes(b.hab_inicio!),
              parseTimeToMinutes(b.hab_fin!),
            ),
        );
      });

      if (!freeRoom) {
        hadFreeOrWithoutRoom = true;
        continue;
      }
    }

    slots.push({
      slot_id: randomUUID().slice(0, 8),
      fecha: params.fecha,
      turno: params.shift,
      quirofano_id: freeOr.id,
      quirofano_nombre: freeOr.nombre,
      hora_publica_inicio: formatMinutesToTime(candidateWin.publicStartMin),
      hora_publica_fin: formatMinutesToTime(candidateWin.publicEndMin),
      bloqueo_real_inicio: formatMinutesToTime(candidateWin.realStartMin),
      bloqueo_real_fin: formatMinutesToTime(candidateWin.realEndMin),
      duracion_cirugia_min: params.surgeryDurationMin,
      ...(freeRoom
        ? {
            habitacion_id: freeRoom.id,
            habitacion_nombre: freeRoom.nombre,
            hab_inicio: formatMinutesToTime(candidateWin.roomStartMin!),
            hab_fin: formatMinutesToTime(candidateWin.roomEndMin!),
          }
        : {}),
    });
  }

  return { slots, hadFreeOrWithoutRoom };
}

/**
 * Motor determinista de disponibilidad:
 * - Calcula duracion variable por doctor y colchon de impuntualidad.
 * - Busca primero en el turno preferido (o turno_opcional) y hace fallback al alterno.
 * - Valida recurso dual (quirofano AND habitacion) cuando aplica.
 */
export function findAvailableSlots(input: FindAvailableSlotsInput): SearchAvailabilityResult {
  const roundingMultipleMin = input.roundingMultipleMin ?? 15;
  const stepMinutes = input.stepMinutes ?? 30;
  const maxOptions = input.maxOptions ?? 3;
  const doctorTurnaroundMin = input.doctorTurnaroundMin ?? 30;
  const nowEpochSeconds = input.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
  const earliestPublicStartOverrideMin = input.horaMinimaInicio
    ? parseTimeToMinutes(input.horaMinimaInicio)
    : undefined;

  const multiplier = input.doctor.multiplicadores[input.procedimiento.slug] ?? 1.0;
  const surgeryDurationMin = calculateSurgeryDurationMin(
    input.procedimiento.tiempo_base_min,
    multiplier,
    roundingMultipleMin,
  );
  const impuntualidadBufferMin = getImpuntualidadBufferMin(input.doctor.nivel_impuntualidad);

  const activeOrs = input.quirofanos.filter((q) => q.activo);
  const activeRooms = input.habitaciones.filter((h) => h.activo);
  const activeBookings = input.existingBookings.filter((b) => isBookingActive(b, nowEpochSeconds));

  const primaryShift: ShiftType = input.turnoOpcional ?? input.doctor.turno_preferido;
  const alternateShift: ShiftType = primaryShift === 'MORNING' ? 'AFTERNOON' : 'MORNING';

  const primaryOutcome = searchInShift({
    fecha: input.fecha,
    shift: primaryShift,
    doctorId: input.doctor.doctor_id,
    doctorTurnaroundMin,
    earliestPublicStartOverrideMin,
    surgeryDurationMin,
    impuntualidadBufferMin,
    procedimiento: input.procedimiento,
    activeOrs,
    activeRooms,
    activeBookings,
    stepMinutes,
    maxOptions,
  });

  if (primaryOutcome.slots.length > 0) {
    return {
      disponible: true,
      fecha: input.fecha,
      turno_solicitado: primaryShift,
      turno_encontrado: primaryShift,
      uso_fallback_turno: false,
      opciones: primaryOutcome.slots,
    };
  }

  const fallbackOutcome = searchInShift({
    fecha: input.fecha,
    shift: alternateShift,
    doctorId: input.doctor.doctor_id,
    doctorTurnaroundMin,
    earliestPublicStartOverrideMin,
    surgeryDurationMin,
    impuntualidadBufferMin,
    procedimiento: input.procedimiento,
    activeOrs,
    activeRooms,
    activeBookings,
    stepMinutes,
    maxOptions,
  });

  if (fallbackOutcome.slots.length > 0) {
    return {
      disponible: true,
      fecha: input.fecha,
      turno_solicitado: primaryShift,
      turno_encontrado: alternateShift,
      uso_fallback_turno: true,
      opciones: fallbackOutcome.slots,
    };
  }

  const motivoRechazo: RejectionReason =
    input.procedimiento.requiere_habitacion &&
    (primaryOutcome.hadFreeOrWithoutRoom || fallbackOutcome.hadFreeOrWithoutRoom)
      ? 'SIN_HABITACION'
      : 'SIN_QUIROFANO';

  return {
    disponible: false,
    fecha: input.fecha,
    turno_solicitado: primaryShift,
    uso_fallback_turno: false,
    opciones: [],
    motivo_rechazo: motivoRechazo,
  };
}
