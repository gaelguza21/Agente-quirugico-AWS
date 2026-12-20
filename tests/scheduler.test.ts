import { describe, expect, it } from 'vitest';
import { parseDoctorTagConfig, parseIncomingGhlWebhook } from '../src/services/ghlClient.js';
import {
  calculateSurgeryDurationMin,
  computeBookingWindows,
  findAvailableSlots,
  formatLocalIsoWithOffset,
  getImpuntualidadBufferMin,
} from '../src/services/scheduler.js';
import type {
  BookingItem,
  DoctorProfile,
  HabitacionConfig,
  ProcedimientoConfig,
  QuirofanoConfig,
} from '../src/types/domain.js';

const baseOrs: QuirofanoConfig[] = [
  { id: 'Q1', nombre: 'Quirofano 1', activo: true, equipamiento: ['laparoscopia'], ghl_calendar_id: 'cal-q1' },
  { id: 'Q2', nombre: 'Quirofano 2', activo: true, equipamiento: ['general'], ghl_calendar_id: 'cal-q2' },
];

const baseRooms: HabitacionConfig[] = [
  { id: 'H01', nombre: 'Habitacion 01', activo: true, tipo: 'recuperacion', ghl_calendar_id: 'cal-h01' },
];

const procAmbulatorio: ProcedimientoConfig = {
  slug: 'artroscopia',
  nombre: 'Artroscopia',
  tiempo_base_min: 60,
  sanitizacion_min: 30,
  requiere_habitacion: false,
  estancia_recuperacion_min: 0,
};

const procConHabitacion: ProcedimientoConfig = {
  slug: 'colecistectomia',
  nombre: 'Colecistectomia Laparoscopica',
  tiempo_base_min: 80,
  sanitizacion_min: 30,
  requiere_habitacion: true,
  estancia_recuperacion_min: 180,
};

const doctorBase: DoctorProfile = {
  doctor_id: 'doc-01',
  nombre: 'Dr. Perez',
  turno_preferido: 'MORNING',
  nivel_impuntualidad: 0,
  multiplicadores: { colecistectomia: 1.15, artroscopia: 1.0 },
  telefonos_asistentes: ['+5215512345678'],
};

describe('Motor determinista de agenda (scheduler)', () => {
  it('calcula duracion quirurgica variable redondeada al multiplo superior (15 y 5 min)', () => {
    // 80 * 1.15 = 92 -> multiplo de 15 superior = 105; multiplo de 5 superior = 95
    expect(calculateSurgeryDurationMin(80, 1.15, 15)).toBe(105);
    expect(calculateSurgeryDurationMin(80, 1.15, 5)).toBe(95);
    expect(calculateSurgeryDurationMin(60, 1.0, 15)).toBe(60);
  });

  it('aplica correctamente los colchones de impuntualidad Nivel 0 a 3 y doble horario', () => {
    expect(getImpuntualidadBufferMin(0)).toBe(0);
    expect(getImpuntualidadBufferMin(1)).toBe(20);
    expect(getImpuntualidadBufferMin(2)).toBe(45);
    expect(getImpuntualidadBufferMin(3)).toBe(60);

    // Nivel 2 (45 min colchon) + 90 min cirugia + 30 min sanitizacion, inicio publico 09:00 (540)
    const win = computeBookingWindows({
      publicStartMin: 9 * 60,
      surgeryDurationMin: 90,
      impuntualidadBufferMin: getImpuntualidadBufferMin(2),
      sanitizacionMin: 30,
      requiereHabitacion: true,
      estanciaRecuperacionMin: 120,
    });

    expect(win.publicStartMin).toBe(540); // 09:00
    expect(win.publicEndMin).toBe(630); // 10:30
    expect(win.realStartMin).toBe(495); // 08:15 (09:00 - 45m)
    expect(win.realEndMin).toBe(660); // 11:00 (10:30 + 30m)
    expect(win.roomStartMin).toBe(630); // 10:30
    expect(win.roomEndMin).toBe(750); // 12:30
  });

  it('respeta el colchon Nivel 3 (60 min) desplazando la primera hora publica del turno manana a las 08:00', () => {
    const doctorNivel3: DoctorProfile = { ...doctorBase, nivel_impuntualidad: 3 };
    const result = findAvailableSlots({
      fecha: '2026-12-20',
      doctor: doctorNivel3,
      procedimiento: procAmbulatorio,
      quirofanos: baseOrs,
      habitaciones: baseRooms,
      existingBookings: [],
    });

    expect(result.disponible).toBe(true);
    expect(result.uso_fallback_turno).toBe(false);
    expect(result.opciones[0]?.hora_publica_inicio).toBe('08:00');
    expect(result.opciones[0]?.bloqueo_real_inicio).toBe('07:00');
    expect(result.opciones[0]?.bloqueo_real_fin).toBe('09:30');
  });

  it('valida condicion dual AND y reporta SIN_HABITACION cuando hay quirofano libre pero no habitacion', () => {
    // Unica habitacion H01 ocupada todo el dia 07:00 - 23:59, quirofanos completamente libres
    const roomBlocker: BookingItem = {
      PK: 'DATE#2026-12-20',
      SK: 'BOOK#Q9#07:00#blk1',
      slot_id: 'blk1',
      fecha: '2026-12-20',
      quirofano_id: 'Q9',
      estado: 'CONFIRMED',
      canal_origen: 'WHATSAPP',
      doctor_id: 'doc-99',
      procedimiento: 'colecistectomia',
      hora_publica_inicio: '07:00',
      hora_publica_fin: '08:00',
      bloqueo_real_inicio: '07:00',
      bloqueo_real_fin: '08:30',
      habitacion_id: 'H01',
      hab_inicio: '07:00',
      hab_fin: '23:59',
      ts_solicitud: '2026-12-15T10:00:00Z',
      hora_agendada_publica: '2026-12-20T07:00:00',
    };

    const result = findAvailableSlots({
      fecha: '2026-12-20',
      doctor: doctorBase,
      procedimiento: procConHabitacion,
      quirofanos: baseOrs,
      habitaciones: baseRooms,
      existingBookings: [roomBlocker],
    });

    expect(result.disponible).toBe(false);
    expect(result.motivo_rechazo).toBe('SIN_HABITACION');
  });

  it('ejecuta fallback automatico de MORNING a AFTERNOON cuando el turno preferido esta lleno', () => {
    const morningFull: BookingItem[] = ['Q1', 'Q2'].map((orId) => ({
      PK: 'DATE#2026-12-20',
      SK: `BOOK#${orId}#07:00#full`,
      slot_id: `full-${orId}`,
      fecha: '2026-12-20',
      quirofano_id: orId,
      estado: 'CONFIRMED',
      canal_origen: 'EMAIL',
      doctor_id: 'doc-02',
      procedimiento: 'artroscopia',
      hora_publica_inicio: '07:00',
      hora_publica_fin: '13:30',
      bloqueo_real_inicio: '07:00',
      bloqueo_real_fin: '14:00',
      ts_solicitud: '2026-12-15T10:00:00Z',
      hora_agendada_publica: '2026-12-20T07:00:00',
    }));

    const result = findAvailableSlots({
      fecha: '2026-12-20',
      doctor: doctorBase,
      procedimiento: procAmbulatorio,
      quirofanos: baseOrs,
      habitaciones: baseRooms,
      existingBookings: morningFull,
    });

    expect(result.disponible).toBe(true);
    expect(result.turno_solicitado).toBe('MORNING');
    expect(result.turno_encontrado).toBe('AFTERNOON');
    expect(result.uso_fallback_turno).toBe(true);
    expect(result.opciones[0]?.hora_publica_inicio).toBe('14:00');
  });

  it('ignora locks con TTL expirado y reservas canceladas', () => {
    const expiredLock: BookingItem = {
      PK: 'DATE#2026-12-20',
      SK: 'BOOK#Q1#07:00#exp1',
      slot_id: 'exp1',
      fecha: '2026-12-20',
      quirofano_id: 'Q1',
      estado: 'LOCKED',
      canal_origen: 'IG',
      doctor_id: 'doc-02',
      procedimiento: 'artroscopia',
      hora_publica_inicio: '07:00',
      hora_publica_fin: '13:30',
      bloqueo_real_inicio: '07:00',
      bloqueo_real_fin: '14:00',
      ts_solicitud: '2026-12-15T10:00:00Z',
      hora_agendada_publica: '2026-12-20T07:00:00',
      ttl: 1000,
    };

    const result = findAvailableSlots({
      fecha: '2026-12-20',
      doctor: doctorBase,
      procedimiento: procAmbulatorio,
      quirofanos: [baseOrs[0]!],
      habitaciones: baseRooms,
      existingBookings: [expiredLock],
      nowEpochSeconds: 2000,
    });

    expect(result.disponible).toBe(true);
    expect(result.opciones[0]?.hora_publica_inicio).toBe('07:00');
  });

  it('normaliza payloads omnicanal de GoHighLevel (WhatsApp, Email HTML, Instagram, Messenger y SMS)', () => {
    const emailMsg = parseIncomingGhlWebhook({
      messageId: 'm-email-1',
      contactId: 'c-123',
      conversationId: 'conv-1',
      channel: 'Email',
      subject: 'Solicitud Quirofano',
      html: '<p>Hola, necesito <b>quirofano</b> manana.</p>',
      email: 'asistente@clinica.mx',
    });
    expect(emailMsg.channel).toBe('EMAIL');
    expect(emailMsg.text).toBe('Hola, necesito quirofano manana.');
    expect(emailMsg.subject).toBe('Solicitud Quirofano');

    const igMsg = parseIncomingGhlWebhook({
      messageId: 'm-ig-1',
      contactId: 'c-456',
      type: 'Instagram',
      body: 'Tienes espacio el viernes?',
    });
    expect(igMsg.channel).toBe('IG');

    const fbMsg = parseIncomingGhlWebhook({
      messageId: 'm-fb-1',
      contactId: 'c-789',
      messageType: 'FB',
      body: 'Agenda colecistectomia',
    });
    expect(fbMsg.channel).toBe('FB');

    const smsMsg = parseIncomingGhlWebhook({
      messageId: 'm-sms-1',
      contactId: 'c-000',
      channel: 'SMS',
      body: 'Confirmo horario 1',
    });
    expect(smsMsg.channel).toBe('SMS');

    // Payload real de Workflow GHL donde message es objeto y los campos vienen en customData
    const ghlNested = parseIncomingGhlWebhook({
      contact_id: 'contact-ig-99',
      message: { type: 18, body: 'Hola quiero agendar manga gastrica' },
      customData: {
        contactId: 'contact-ig-99',
        channel: 'IG',
        body: 'Hola quiero agendar manga gastrica',
      },
    });
    expect(ghlNested.channel).toBe('IG');
    expect(ghlNested.contactId).toBe('contact-ig-99');
    expect(ghlNested.text).toBe('Hola quiero agendar manga gastrica');
  });

  it('autoriza solo contactos con etiqueta doctor y lee configuracion opcional en tags de GHL', () => {
    const noDoctor = parseDoctorTagConfig(['paciente', 'instagram']);
    expect(noDoctor.isDoctor).toBe(false);

    const basicDoctor = parseDoctorTagConfig(['Doctor', 'VIP']);
    expect(basicDoctor.isDoctor).toBe(true);
    expect(basicDoctor.turnoPreferido).toBe('MORNING');
    expect(basicDoctor.nivelImpuntualidad).toBe(0);

    const customDoctor = parseDoctorTagConfig(['doctor', 'turno:tarde', 'impuntualidad:2']);
    expect(customDoctor.isDoctor).toBe(true);
    expect(customDoctor.turnoPreferido).toBe('AFTERNOON');
    expect(customDoctor.nivelImpuntualidad).toBe(2);
  });

  it('genera ISO con offset explicito de zona horaria para GHL (invierno PST -08:00 y verano PDT -07:00)', () => {
    expect(formatLocalIsoWithOffset('2026-12-17', '08:00', 'America/Los_Angeles')).toBe(
      '2026-12-17T08:00:00-08:00',
    );
    expect(formatLocalIsoWithOffset('2026-07-17', '08:00', 'America/Los_Angeles')).toBe(
      '2026-07-17T08:00:00-07:00',
    );
    // Cruce de medianoche (ej. recuperacion de 6h despues de bypass en la tarde)
    expect(formatLocalIsoWithOffset('2026-12-21', '24:30', 'America/Los_Angeles')).toBe(
      '2026-12-22T00:30:00-08:00',
    );
  });

  it('evita empalmes del mismo doctor entre quirofanos y respeta margen de 30 min entre cirugias contiguas', () => {
    const existingForSameDoctor: BookingItem = {
      PK: 'DATE#2026-12-21',
      SK: 'BOOK#Q1#07:30#surg1',
      slot_id: 'surg1',
      fecha: '2026-12-21',
      quirofano_id: 'Q1',
      estado: 'CONFIRMED',
      canal_origen: 'IG',
      doctor_id: doctorBase.doctor_id,
      procedimiento: 'manga-gastrica',
      hora_publica_inicio: '07:30',
      hora_publica_fin: '09:00',
      bloqueo_real_inicio: '07:30',
      bloqueo_real_fin: '09:30',
      ts_solicitud: '2026-12-20T10:00:00Z',
      hora_agendada_publica: '2026-12-21T07:30:00',
    };

    const result = findAvailableSlots({
      fecha: '2026-12-21',
      doctor: doctorBase,
      procedimiento: procAmbulatorio,
      quirofanos: baseOrs,
      habitaciones: baseRooms,
      existingBookings: [existingForSameDoctor],
      doctorTurnaroundMin: 30,
    });

    expect(result.disponible).toBe(true);
    // Aunque Q2 esta libre a las 07:00, el mismo doctor termina a las 09:00 + 30 min de margen => 09:30
    expect(result.opciones[0]?.hora_publica_inicio).toBe('09:30');
  });

  it('permite encadenar una segunda cirugia contigua usando horaMinimaInicio', () => {
    const result = findAvailableSlots({
      fecha: '2026-12-21',
      doctor: doctorBase,
      procedimiento: procAmbulatorio,
      quirofanos: baseOrs,
      habitaciones: baseRooms,
      existingBookings: [],
      horaMinimaInicio: '09:30',
    });

    expect(result.disponible).toBe(true);
    expect(result.opciones[0]?.hora_publica_inicio).toBe('09:30');
  });
});
