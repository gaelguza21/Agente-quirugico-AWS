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
          ...(vals[':failed'] !== undefined ? { ghl_sync_status: vals[':failed'] } : {}),
          ...(vals[':reason'] !== undefined ? { ghl_sync_error: vals[':reason'] } : {}),
        };
        store.set(key, updated);
        return { Attributes: updated };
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
});
