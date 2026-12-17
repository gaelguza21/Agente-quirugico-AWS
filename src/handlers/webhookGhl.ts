import { timingSafeEqual } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { buildBookingSk, DynamoRepo } from '../services/dynamoRepo.js';
import {
  isCalendarSyncPayload,
  isSystemGeneratedTitle,
  parseGhlCalendarEvent,
  parseIncomingGhlWebhook,
} from '../services/ghlClient.js';
import {
  formatMinutesToTime,
  intervalsOverlap,
  isBookingActive,
  parseTimeToMinutes,
} from '../services/scheduler.js';
import type { BookingItem } from '../types/domain.js';

// Clientes inicializados fuera del handler para reutilizacion de contenedor Lambda
const repo = new DynamoRepo({
  tableName: process.env.DYNAMO_TABLE_NAME ?? 'HospitalQuirurgicoDev',
  region: process.env.AWS_REGION ?? 'us-east-1',
});

const lambdaClient = new LambdaClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
});

function isSecretValid(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function getHeaderCaseInsensitive(headers: Record<string, string | undefined>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return v;
    }
  }
  return undefined;
}

function jsonResponse(statusCode: number, body: Record<string, unknown>): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/**
 * Entrypoint rapido de Lambda Function URL (< 300 ms):
 * - Valida x-webhook-secret.
 * - Si es CALENDAR_SYNC (cita manual de GHL), sincroniza en DynamoDB y responde 200 OK.
 * - Si es mensaje omnicanal, valida idempotencia, despacha asincronamente a agentWorker
 *   (que corre Gemini Flex con timeout largo de 600s) y responde 202 Accepted inmediato a GHL.
 */
export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> => {
  const providedSecret = getHeaderCaseInsensitive(event.headers ?? {}, 'x-webhook-secret');
  if (!isSecretValid(providedSecret, process.env.GHL_WEBHOOK_SECRET)) {
    return jsonResponse(401, { error: 'Unauthorized: invalid x-webhook-secret' });
  }

  let payload: Record<string, unknown>;
  try {
    payload = event.body ? (JSON.parse(event.body) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON body' });
  }

  // Ruta A: Sincronizacion de citas manuales creadas/canceladas directo en GHL (medicos internos)
  if (isCalendarSyncPayload(payload)) {
    const calEvent = parseGhlCalendarEvent(payload);

    if (isSystemGeneratedTitle(calEvent.title)) {
      return jsonResponse(200, { ignored: true, reason: 'System-generated appointment ([QX-)' });
    }

    const fecha = calEvent.startTimeIso.slice(0, 10);
    const startHhmm = calEvent.startTimeIso.slice(11, 16);
    const endHhmm = calEvent.endTimeIso.slice(11, 16);

    if (!fecha || !startHhmm || !endHhmm) {
      return jsonResponse(400, { error: 'startTime y endTime ISO requeridos para CALENDAR_SYNC' });
    }

    if (calEvent.status === 'CANCELLED') {
      const cancelled = await repo.cancelManualGhlBooking(fecha, calEvent.appointmentId);
      return jsonResponse(200, { ok: true, action: 'manual_cancelled', cancelled });
    }

    const [catalogs, existingBookings] = await Promise.all([
      repo.getCatalogs(),
      repo.getDailyBookings(fecha),
    ]);

    const matchedOr = catalogs.quirofanos.find((q) => q.ghl_calendar_id === calEvent.calendarId);
    const matchedRoom = catalogs.habitaciones.find((h) => h.ghl_calendar_id === calEvent.calendarId);

    if (!matchedOr && !matchedRoom) {
      return jsonResponse(200, { ignored: true, reason: 'Calendar ID no pertenece al catalogo hospitalario' });
    }

    const nowEpoch = Math.floor(Date.now() / 1000);
    const activeBookings = existingBookings.filter(
      (b) => isBookingActive(b, nowEpoch) && b.slot_id !== `manual-${calEvent.appointmentId}`,
    );

    const startMin = parseTimeToMinutes(startHhmm);
    const endMin = parseTimeToMinutes(endHhmm);
    const manualSanitizationMin = Number(process.env.MANUAL_SANITIZATION_MIN ?? '30');
    const realEndMin = matchedOr ? endMin + manualSanitizationMin : endMin;

    const overlapping = activeBookings.filter((b) => {
      if (matchedOr && b.quirofano_id === matchedOr.id) {
        return intervalsOverlap(
          startMin,
          realEndMin,
          parseTimeToMinutes(b.bloqueo_real_inicio),
          parseTimeToMinutes(b.bloqueo_real_fin),
        );
      }
      if (matchedRoom && b.habitacion_id === matchedRoom.id && b.hab_inicio && b.hab_fin) {
        return intervalsOverlap(
          startMin,
          endMin,
          parseTimeToMinutes(b.hab_inicio),
          parseTimeToMinutes(b.hab_fin),
        );
      }
      return false;
    });

    const resourceId = matchedOr ? matchedOr.id : `ROOMONLY-${matchedRoom!.id}`;
    const manualSlotId = `manual-${calEvent.appointmentId}`;

    const manualItem: BookingItem = {
      PK: `DATE#${fecha}`,
      SK: buildBookingSk(resourceId, startHhmm, manualSlotId),
      slot_id: manualSlotId,
      fecha,
      quirofano_id: resourceId,
      estado: 'CONFIRMED',
      canal_origen: 'MANUAL_GHL',
      doctor_id: 'INTERNAL_MANUAL',
      procedimiento: calEvent.title,
      hora_publica_inicio: startHhmm,
      hora_publica_fin: endHhmm,
      bloqueo_real_inicio: startHhmm,
      bloqueo_real_fin: formatMinutesToTime(realEndMin),
      ...(matchedRoom
        ? {
            habitacion_id: matchedRoom.id,
            hab_inicio: startHhmm,
            hab_fin: endHhmm,
          }
        : {}),
      ghl_or_appointment_id: matchedOr ? calEvent.appointmentId : undefined,
      ghl_room_appointment_id: matchedRoom ? calEvent.appointmentId : undefined,
      ghl_sync_status: 'MANUAL_GHL',
      ts_solicitud: new Date().toISOString(),
      hora_agendada_publica: `${fecha}T${startHhmm}:00`,
    };

    await repo.upsertManualGhlBooking(manualItem);

    if (overlapping.length > 0) {
      console.warn('ALERTA_EMPALME_MANUAL', {
        fecha,
        appointmentId: calEvent.appointmentId,
        calendarId: calEvent.calendarId,
        resourceId,
        conflictingSlots: overlapping.map((o) => o.SK),
      });
    }

    return jsonResponse(200, {
      ok: true,
      action: 'manual_synced',
      resourceId,
      conflictDetected: overlapping.length > 0,
      conflictingCount: overlapping.length,
    });
  }

  // Ruta B: Mensaje omnicanal entrante -> Idempotencia + despacho asincrono a agentWorker
  const incoming = parseIncomingGhlWebhook(payload);
  console.info('WEBHOOK_RECEIVED', {
    channel: incoming.channel,
    contactId: incoming.contactId,
    messageId: incoming.messageId,
    hasText: Boolean(incoming.text),
  });
  if (!incoming.text) {
    return jsonResponse(200, { ignored: true, reason: 'Empty message body' });
  }

  const idempotencyTtl = Number(process.env.IDEMPOTENCY_TTL_SECONDS ?? '600');
  const isNewMessage = await repo.checkAndRecordIdempotency(
    incoming.messageId,
    incoming.channel,
    idempotencyTtl,
  );
  if (!isNewMessage) {
    return jsonResponse(200, { deduplicated: true, messageId: incoming.messageId });
  }

  const workerFunctionName = process.env.AGENT_WORKER_FUNCTION_NAME;
  if (!workerFunctionName) {
    return jsonResponse(500, { error: 'AGENT_WORKER_FUNCTION_NAME no configurada' });
  }

  await lambdaClient.send(
    new InvokeCommand({
      FunctionName: workerFunctionName,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify(incoming), 'utf8'),
    }),
  );

  // Respuesta 202 inmediata (< 300 ms) para evitar cualquier timeout de webhook en GoHighLevel
  return jsonResponse(202, {
    accepted: true,
    messageId: incoming.messageId,
    channel: incoming.channel,
  });
};
