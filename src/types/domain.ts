export type ChannelType = 'WHATSAPP' | 'EMAIL' | 'IG' | 'FB' | 'SMS';

export type BookingOrigin = ChannelType | 'MANUAL_GHL';

export type GhlSyncStatus = 'PENDING' | 'SYNCED' | 'FAILED' | 'MANUAL_GHL';

export type ShiftType = 'MORNING' | 'AFTERNOON';

export type ImpuntualidadNivel = 0 | 1 | 2 | 3;

export type BookingStatus = 'LOCKED' | 'CONFIRMED' | 'COMPLETED' | 'CANCELLED';

export type RejectionReason = 'SIN_QUIROFANO' | 'SIN_HABITACION';

export interface QuirofanoConfig {
  id: string; // ej. "Q1"
  nombre: string;
  activo: boolean;
  equipamiento: string[];
  ghl_calendar_id: string;
}

export interface HabitacionConfig {
  id: string; // ej. "H01"
  nombre: string;
  activo: boolean;
  tipo: string;
  ghl_calendar_id: string;
}

export interface ProcedimientoConfig {
  slug: string; // ej. "colecistectomia-laparoscopica"
  nombre: string;
  tiempo_base_min: number;
  sanitizacion_min: number;
  requiere_habitacion: boolean;
  estancia_recuperacion_min: number;
}

export interface DoctorProfile {
  doctor_id: string;
  nombre: string;
  turno_preferido: ShiftType;
  nivel_impuntualidad: ImpuntualidadNivel;
  multiplicadores: Record<string, number>;
  telefonos_asistentes: string[];
  emails_asistentes?: string[];
  ghl_contact_ids?: string[];
}

export interface PacienteData {
  nombre: string;
  telefono?: string;
  email?: string;
  notas?: string;
}

export interface AnalyticalTimestamps {
  ts_solicitud: string;
  hora_agendada_publica: string;
  hora_llegada_real_doctor?: string;
  hora_inicio_cirugia?: string;
  hora_fin_cirugia?: string;
  hora_liberacion_quirofano?: string;
  hora_egreso_habitacion?: string;
}

export interface BookingItem extends AnalyticalTimestamps {
  PK: string; // DATE#YYYY-MM-DD
  SK: string; // BOOK#<OR_ID>#<HH:mm>#<slot_id>
  slot_id: string;
  fecha: string; // YYYY-MM-DD
  quirofano_id: string;
  estado: BookingStatus;
  canal_origen: BookingOrigin;
  doctor_id: string;
  procedimiento: string;
  hora_publica_inicio: string; // HH:mm
  hora_publica_fin: string; // HH:mm
  bloqueo_real_inicio: string; // HH:mm
  bloqueo_real_fin: string; // HH:mm
  habitacion_id?: string;
  hab_inicio?: string; // HH:mm
  hab_fin?: string; // HH:mm
  paciente?: PacienteData;
  ghl_or_appointment_id?: string;
  ghl_room_appointment_id?: string;
  ghl_sync_status?: GhlSyncStatus;
  ghl_sync_error?: string;
  ttl?: number; // Epoch seconds; presente solo mientras estado === 'LOCKED'
}

export interface CandidateSlot {
  slot_id: string;
  fecha: string;
  turno: ShiftType;
  quirofano_id: string;
  quirofano_nombre: string;
  hora_publica_inicio: string;
  hora_publica_fin: string;
  bloqueo_real_inicio: string;
  bloqueo_real_fin: string;
  duracion_cirugia_min: number;
  habitacion_id?: string;
  habitacion_nombre?: string;
  hab_inicio?: string;
  hab_fin?: string;
}

export interface SearchAvailabilityResult {
  disponible: boolean;
  fecha: string;
  turno_solicitado: ShiftType;
  turno_encontrado?: ShiftType;
  uso_fallback_turno: boolean;
  opciones: CandidateSlot[];
  motivo_rechazo?: RejectionReason;
}

export interface IncomingGhlMessage {
  messageId: string;
  contactId: string;
  conversationId: string;
  channel: ChannelType;
  text: string;
  subject?: string;
  phone?: string;
  email?: string;
  receivedAtIso: string;
}

export interface IncomingGhlCalendarEvent {
  appointmentId: string;
  calendarId: string;
  title: string;
  startTimeIso: string;
  endTimeIso: string;
  status: 'CONFIRMED' | 'CANCELLED';
  contactId?: string;
  notes?: string;
}

export interface ConfirmationResult {
  confirmado: boolean;
  folio?: string;
  fecha?: string;
  quirofano_id?: string;
  hora_publica_inicio?: string;
  hora_publica_fin?: string;
  habitacion_id?: string;
  hab_inicio?: string;
  hab_fin?: string;
  sync_ghl_pendiente?: boolean;
  error?: string;
}
