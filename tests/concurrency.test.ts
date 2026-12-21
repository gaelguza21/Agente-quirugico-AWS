import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import {
  buildBookingSk,
  DynamoRepo,
  LockExpiredError,
  SlotConflictError,
} from '../src/services/dynamoRepo.js';
import {
  isCalendarSyncPayload,
  isSystemGeneratedTitle,
  parseGhlCalendarEvent,
} from '../src/services/ghlClient.js';

import type { BookingItem } from '../src/types/domain.js';

/**
 * Simulador en memoria de DynamoDB DocumentClient con soporte de ConditionExpression
 * para probar race conditions de locks TTL e idempotencia sin tocar AWS.
 */
function createInMemoryDynamoMock(): DynamoDBDocumentClient {
  const store = new Map<string, Record<string, unknown>>();

  const makeKey = (pk: string, sk: string) => `${pk}||${sk}`;

  const mockClient = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = command.constructor.name;
      const input = command.input;

      if (name === 'PutCommand') {
        const item = input.Item as Record<string, unknown>;
        const key = makeKey(String(item.PK), String(item.SK));
        const cond = String(input.ConditionExpression ?? '');

        if (cond.includes('attribute_not_exists(PK)') && store.has(key)) {
          const err = new Error('The conditional request failed');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        store.set(key, { ...item });
        return {};
      }

      if (name === 'UpdateCommand') {
        const keyObj = input.Key as Record<string, string>;
        const key = makeKey(keyObj.PK!, keyObj.SK!);
        const existing = store.get(key);
        const cond = String(input.ConditionExpression ?? '');
        const vals = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;

        if (cond.includes('estado = :locked')) {
          if (
            !existing ||
            existing.estado !== vals[':locked'] ||
            typeof existing.ttl !== 'number' ||
            existing.ttl <= Number(vals[':now'])
          ) {
            const err = new Error('The conditional request failed');
            err.name = 'ConditionalCheckFailedException';
            throw err;
          }

          const updated: Record<string, unknown> = {
            ...existing,
            estado: vals[':confirmed'],
            paciente: vals[':paciente'],
            ghl_sync_status: vals[':pending'],
          };
          delete updated.ttl;
          store.set(key, updated);
          return { Attributes: updated };
        }

        if (!existing) return {};
        const updated: Record<string, unknown> = {
          ...existing,
          ...(vals[':status'] !== undefined ? { ghl_sync_status: vals[':status'] } : {}),
          ...(vals[':orAppt'] !== undefined ? { ghl_or_appointment_id: vals[':orAppt'] } : {}),
          ...(vals[':roomAppt'] !== undefined ? { ghl_room_appointment_id: vals[':roomAppt'] } : {}),
          ...(vals[':syncErr'] !== undefined ? { ghl_sync_error: vals[':syncErr'] } : {}),
          ...(vals[':cancelled'] !== undefined ? { estado: vals[':cancelled'] } : {}),
          ...(vals[':syncStatus'] !== undefined ? { ghl_sync_status: vals[':syncStatus'] } : {}),
          ...(vals[':failed'] !== undefined ? { ghl_sync_status: vals[':failed'] } : {}),
          ...(vals[':reason'] !== undefined ? { ghl_sync_error: vals[':reason'] } : {}),
        };
        store.set(key, updated);
        return { Attributes: updated };
      }

      if (name === 'QueryCommand') {
        const vals = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
        const pk = String(vals[':pk'] ?? '');
        const prefix = String(vals[':prefix'] ?? '');
        const items: Record<string, unknown>[] = [];
        for (const item of store.values()) {
          if (String(item.PK) === pk && String(item.SK).startsWith(prefix)) {
            items.push({ ...item });
          }
        }
        return { Items: items };
      }

      return {};
    },
  };

  return mockClient as unknown as DynamoDBDocumentClient;
}

describe('Control de concurrencia, locks TTL e idempotencia (DynamoRepo)', () => {
  it('garantiza atomicidad ante race condition: solo 1 de 2 asistentes obtiene el lock del mismo bloque', async () => {
    const repo = new DynamoRepo({
      tableName: 'HospitalQuirurgicoTest',
      client: createInMemoryDynamoMock(),
    });

    const booking: BookingItem = {
      PK: 'DATE#2026-12-20',
      SK: buildBookingSk('Q1', '09:00', 'slot-abc'),
      slot_id: 'slot-abc',
      fecha: '2026-12-20',
      quirofano_id: 'Q1',
      estado: 'LOCKED',
      canal_origen: 'WHATSAPP',
      doctor_id: 'doc-01',
      procedimiento: 'artroscopia',
      hora_publica_inicio: '09:00',
      hora_publica_fin: '10:00',
      bloqueo_real_inicio: '09:00',
      bloqueo_real_fin: '10:30',
      ts_solicitud: '2026-12-15T10:00:00Z',
      hora_agendada_publica: '2026-12-20T09:00:00',
      ttl: Math.floor(Date.now() / 1000) + 300,
    };

    const results = await Promise.allSettled([
      repo.createSlotLock(booking),
      repo.createSlotLock(booking),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(SlotConflictError);
  });

  it('rechaza confirmacion si el TTL de 5 minutos expiro y confirma eliminando ttl si sigue vigente', async () => {
    const repo = new DynamoRepo({
      tableName: 'HospitalQuirurgicoTest',
      client: createInMemoryDynamoMock(),
    });

    const lockExpiry = 10_000;
    const sk = buildBookingSk('Q1', '10:00', 'slot-ttl');
    await repo.createSlotLock({
      PK: 'DATE#2026-12-20',
      SK: sk,
      slot_id: 'slot-ttl',
      fecha: '2026-12-20',
      quirofano_id: 'Q1',
      estado: 'LOCKED',
      canal_origen: 'SMS',
      doctor_id: 'doc-01',
      procedimiento: 'artroscopia',
      hora_publica_inicio: '10:00',
      hora_publica_fin: '11:00',
      bloqueo_real_inicio: '10:00',
      bloqueo_real_fin: '11:30',
      ts_solicitud: '2026-12-15T10:00:00Z',
      hora_agendada_publica: '2026-12-20T10:00:00',
      ttl: lockExpiry,
    });

    // Intento despues de expirar el TTL
    await expect(
      repo.confirmSlotLock({
        fecha: '2026-12-20',
        sk,
        paciente: { nombre: 'Juan Lopez' },
        nowEpochSeconds: lockExpiry + 1,
      }),
    ).rejects.toBeInstanceOf(LockExpiredError);

    // Intento mientras el lock sigue vigente
    const confirmed = await repo.confirmSlotLock({
      fecha: '2026-12-20',
      sk,
      paciente: { nombre: 'Juan Lopez' },
      nowEpochSeconds: lockExpiry - 60,
    });

    expect(confirmed.estado).toBe('CONFIRMED');
    expect(confirmed.ttl).toBeUndefined();
    expect(confirmed.ghl_sync_status).toBe('PENDING');
    expect(confirmed.paciente?.nombre).toBe('Juan Lopez');

    // Simular fallo parcial de GHL: la reserva sigue CONFIRMED y queda marcada FAILED para reintento
    const failedSync = await repo.updateGhlSyncResult({
      fecha: '2026-12-20',
      sk,
      status: 'FAILED',
      error: 'GHL 429 Too Many Requests',
    });
    expect(failedSync.estado).toBe('CONFIRMED');
    expect(failedSync.ghl_sync_status).toBe('FAILED');
    expect(failedSync.ghl_sync_error).toBe('GHL 429 Too Many Requests');

    // Reintento exitoso pasa a SYNCED
    const synced = await repo.updateGhlSyncResult({
      fecha: '2026-12-20',
      sk,
      status: 'SYNCED',
      ghlOrAppointmentId: 'appt-or-1',
    });
    expect(synced.ghl_sync_status).toBe('SYNCED');
    expect(synced.ghl_or_appointment_id).toBe('appt-or-1');

    // Rollback por prioridad manual en GHL libera el bloque (estado = CANCELLED)
    const rolledBack = await repo.cancelBooking('2026-12-20', sk, 'PRIORIDAD_MANUAL_GHL');
    expect(rolledBack.estado).toBe('CANCELLED');
    expect(rolledBack.ghl_sync_error).toBe('PRIORIDAD_MANUAL_GHL');
  });

  it('detecta citas manuales de GHL (CALENDAR_SYNC) y filtra anti-loop para citas [QX-]', () => {
    expect(isSystemGeneratedTitle('[QX-20261220-AB12] Manga Gastrica | Pac: Ana | Dr. Perez')).toBe(true);
    expect(isSystemGeneratedTitle('Cirugia interna Dr. Ramirez')).toBe(false);

    const payload = {
      eventType: 'CALENDAR_SYNC',
      appointmentId: 'ghl-999',
      calendarId: 'Fq6chBL80lDSZnXArmjV',
      title: 'Cirugia interna Dr. Ramirez',
      startTime: '2026-12-20T09:00:00-06:00',
      endTime: '2026-12-20T10:30:00-06:00',
      appointmentStatus: 'confirmed',
    };
    expect(isCalendarSyncPayload(payload)).toBe(true);
    const parsed = parseGhlCalendarEvent(payload);
    expect(parsed.status).toBe('CONFIRMED');
    expect(parsed.appointmentId).toBe('ghl-999');

    const cancelled = parseGhlCalendarEvent({ ...payload, appointmentStatus: 'cancelled' });
    expect(cancelled.status).toBe('CANCELLED');
  });

  it('deduplica webhooks repetidos de GoHighLevel mediante idempotencia por messageId', async () => {
    const repo = new DynamoRepo({
      tableName: 'HospitalQuirurgicoTest',
      client: createInMemoryDynamoMock(),
    });

    const first = await repo.checkAndRecordIdempotency('msg-dup-1', 'WHATSAPP');
    const second = await repo.checkAndRecordIdempotency('msg-dup-1', 'WHATSAPP');

    expect(first).toBe(true);
    expect(second).toBe(false);
  });

  it('consulta solo las citas confirmadas y aun vigentes de un doctor', async () => {
    const repo = new DynamoRepo({
      tableName: 'HospitalQuirurgicoTest',
      client: createInMemoryDynamoMock(),
    });
    const nowEpoch = 1797790000;

    const makeBooking = (overrides: Partial<BookingItem> & { fecha: string; slot_id: string; hora_publica_inicio: string; hora_publica_fin: string; quirofano_id: string }): BookingItem => ({
      PK: `DATE#${overrides.fecha}`,
      SK: buildBookingSk(overrides.quirofano_id, overrides.hora_publica_inicio, overrides.slot_id),
      estado: 'LOCKED',
      canal_origen: 'IG',
      doctor_id: 'doc-01',
      procedimiento: 'manga-gastrica',
      bloqueo_real_inicio: overrides.hora_publica_inicio,
      bloqueo_real_fin: overrides.hora_publica_fin,
      ts_solicitud: '2026-12-20T10:00:00Z',
      hora_agendada_publica: `${overrides.fecha}T${overrides.hora_publica_inicio}:00`,
      ttl: nowEpoch + 600,
      ...overrides,
    });

    const past = makeBooking({
      fecha: '2026-12-19',
      slot_id: 'past-1',
      quirofano_id: 'Q1',
      hora_publica_inicio: '09:00',
      hora_publica_fin: '10:30',
    });
    await repo.createSlotLock(past);
    await repo.confirmSlotLock({ fecha: past.fecha, sk: past.SK, paciente: { nombre: 'Paciente Pasado' }, nowEpochSeconds: nowEpoch });

    const endedToday = makeBooking({
      fecha: '2026-12-20',
      slot_id: 'today-ended',
      quirofano_id: 'Q1',
      hora_publica_inicio: '08:00',
      hora_publica_fin: '09:30',
    });
    await repo.createSlotLock(endedToday);
    await repo.confirmSlotLock({ fecha: endedToday.fecha, sk: endedToday.SK, paciente: { nombre: 'Paciente Terminado' }, nowEpochSeconds: nowEpoch });

    const activeToday = makeBooking({
      fecha: '2026-12-20',
      slot_id: 'today-active',
      quirofano_id: 'Q2',
      hora_publica_inicio: '15:00',
      hora_publica_fin: '16:30',
    });
    await repo.createSlotLock(activeToday);
    await repo.confirmSlotLock({ fecha: activeToday.fecha, sk: activeToday.SK, paciente: { nombre: 'Ana Vigente' }, nowEpochSeconds: nowEpoch });

    const future = makeBooking({
      fecha: '2026-12-25',
      slot_id: 'future-1',
      quirofano_id: 'Q1',
      hora_publica_inicio: '10:00',
      hora_publica_fin: '11:30',
    });
    await repo.createSlotLock(future);
    await repo.confirmSlotLock({ fecha: future.fecha, sk: future.SK, paciente: { nombre: 'Luis Futuro' }, nowEpochSeconds: nowEpoch });

    const cancelledFuture = makeBooking({
      fecha: '2026-12-26',
      slot_id: 'future-cancel',
      quirofano_id: 'Q1',
      hora_publica_inicio: '10:00',
      hora_publica_fin: '11:30',
    });
    await repo.createSlotLock(cancelledFuture);
    await repo.confirmSlotLock({ fecha: cancelledFuture.fecha, sk: cancelledFuture.SK, paciente: { nombre: 'Cancelado' }, nowEpochSeconds: nowEpoch });
    await repo.cancelBooking(cancelledFuture.fecha, cancelledFuture.SK, 'CANCELADA_POR_DOCTOR');

    const upcoming = await repo.getUpcomingDoctorBookings({
      doctorId: 'doc-01',
      currentDate: '2026-12-20',
      currentTime: '14:00',
    });

    expect(upcoming.map((b) => b.slot_id)).toEqual(['today-active', 'future-1']);

    const onlyDec25 = await repo.getUpcomingDoctorBookings({
      doctorId: 'doc-01',
      currentDate: '2026-12-20',
      currentTime: '14:00',
      fecha: '2026-12-25',
    });
    expect(onlyDec25.map((b) => b.slot_id)).toEqual(['future-1']);
  });

  it('busca reserva por folio completo o corto solo del doctor dueno y cancela liberando el indice', async () => {
    const repo = new DynamoRepo({
      tableName: 'HospitalQuirurgicoTest',
      client: createInMemoryDynamoMock(),
    });
    const nowEpoch = 1797790000;

    const booking: BookingItem = {
      PK: 'DATE#2026-12-25',
      SK: buildBookingSk('Q1', '09:00', 'ab12cd34'),
      slot_id: 'ab12cd34',
      fecha: '2026-12-25',
      quirofano_id: 'Q1',
      estado: 'LOCKED',
      canal_origen: 'IG',
      doctor_id: 'doc-01',
      procedimiento: 'manga-gastrica',
      hora_publica_inicio: '09:00',
      hora_publica_fin: '10:30',
      bloqueo_real_inicio: '09:00',
      bloqueo_real_fin: '11:00',
      ts_solicitud: '2026-12-20T10:00:00Z',
      hora_agendada_publica: '2026-12-25T09:00:00',
      ttl: nowEpoch + 600,
    };

    await repo.createSlotLock(booking);
    await repo.confirmSlotLock({
      fecha: booking.fecha,
      sk: booking.SK,
      paciente: { nombre: 'Rosa Gonzales' },
      nowEpochSeconds: nowEpoch,
    });

    // Encuentra por folio completo y por slot corto (case-insensitive)
    const byFull = await repo.findDoctorBookingByFolio('doc-01', 'qx-20261225-ab12cd34');
    expect(byFull?.slot_id).toBe('ab12cd34');
    const byShort = await repo.findDoctorBookingByFolio('doc-01', 'AB12CD34');
    expect(byShort?.slot_id).toBe('ab12cd34');

    // No permite acceder a reservas de otro doctor
    const otherDoc = await repo.findDoctorBookingByFolio('doc-99', 'QX-20261225-AB12CD34');
    expect(otherDoc).toBeNull();

    // Cancela con estado SYNCED y verifica que desaparece de citas vigentes
    const cancelled = await repo.cancelBooking(booking.fecha, booking.SK, 'CANCELADA_POR_DOCTOR', 'SYNCED');
    expect(cancelled.estado).toBe('CANCELLED');
    expect(cancelled.ghl_sync_status).toBe('SYNCED');

    const upcomingAfter = await repo.getUpcomingDoctorBookings({
      doctorId: 'doc-01',
      currentDate: '2026-12-20',
      currentTime: '10:00',
    });
    expect(upcomingAfter).toEqual([]);
  });
});
