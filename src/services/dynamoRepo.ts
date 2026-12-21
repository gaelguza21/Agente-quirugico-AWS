import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  BookingItem,
  ChannelType,
  DoctorProfile,
  GhlSyncStatus,
  HabitacionConfig,
  PacienteData,
  ProcedimientoConfig,
  QuirofanoConfig,
  RejectionReason,
} from '../types/domain.js';

export interface DynamoRepoConfig {
  tableName: string;
  region?: string;
  client?: DynamoDBDocumentClient;
}

export class SlotConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlotConflictError';
  }
}

export class LockExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LockExpiredError';
  }
}

export function buildBookingSk(quirofanoId: string, horaPublicaInicio: string, slotId: string): string {
  return `BOOK#${quirofanoId}#${horaPublicaInicio}#${slotId}`;
}

export function buildDoctorBookingSk(fecha: string, horaPublicaInicio: string, slotId: string): string {
  return `BOOK#${fecha}#${horaPublicaInicio}#${slotId}`;
}

export class DynamoRepo {
  private readonly docClient: DynamoDBDocumentClient;
  private readonly tableName: string;

  constructor(config: DynamoRepoConfig) {
    this.tableName = config.tableName;
    if (config.client) {
      this.docClient = config.client;
    } else {
      const baseClient = new DynamoDBClient({
        region: config.region ?? process.env.AWS_REGION ?? 'us-east-1',
      });
      this.docClient = DynamoDBDocumentClient.from(baseClient, {
        marshallOptions: { removeUndefinedValues: true },
      });
    }
  }

  /**
   * Garantiza idempotencia de webhooks GHL usando Put condicional.
   * Retorna true si es un mensaje nuevo; false si ya fue procesado.
   */
  async checkAndRecordIdempotency(
    messageId: string,
    canalOrigen: ChannelType,
    ttlSeconds: number = 600,
  ): Promise<boolean> {
    const nowEpoch = Math.floor(Date.now() / 1000);
    try {
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            PK: `IDEMPOTENCY#${messageId}`,
            SK: 'GHL_MSG',
            processed_at: new Date().toISOString(),
            canal_origen: canalOrigen,
            ttl: nowEpoch + ttlSeconds,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        }),
      );
      return true;
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
        return false;
      }
      throw error;
    }
  }

  /**
   * Lookup O(1) omnicanal: prioriza GHL_CONTACT#<contactId>,
   * con fallback a PHONE#<e164> y EMAIL#<lowercase>.
   */
  async resolveDoctorIdOmnichannel(identity: {
    contactId?: string;
    phone?: string;
    email?: string;
  }): Promise<string | null> {
    const candidateKeys: string[] = [];
    if (identity.contactId) {
      candidateKeys.push(`GHL_CONTACT#${identity.contactId}`);
    }
    if (identity.phone) {
      candidateKeys.push(`PHONE#${identity.phone.trim()}`);
    }
    if (identity.email) {
      candidateKeys.push(`EMAIL#${identity.email.trim().toLowerCase()}`);
    }

    for (const pk of candidateKeys) {
      const result = await this.docClient.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { PK: pk, SK: 'DOCTOR_REF' },
        }),
      );
      if (result.Item && typeof result.Item.doctor_id === 'string') {
        return result.Item.doctor_id;
      }
    }
    return null;
  }

  async getDoctorProfile(doctorId: string): Promise<DoctorProfile | null> {
    const result = await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `DOCTOR#${doctorId}`, SK: 'PROFILE' },
      }),
    );
    return (result.Item as DoctorProfile | undefined) ?? null;
  }

  /**
   * Crea o actualiza el perfil de un doctor y sus indices omnicanal (GHL_CONTACT#, PHONE#, EMAIL#).
   * Usado para auto-registro automatico cuando un contacto tiene la etiqueta "doctor" en GHL.
   */
  async upsertDoctorProfileWithIndices(profile: DoctorProfile): Promise<void> {
    const writes: Promise<unknown>[] = [
      this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: { PK: `DOCTOR#${profile.doctor_id}`, SK: 'PROFILE', ...profile },
        }),
      ),
    ];

    for (const contactId of profile.ghl_contact_ids ?? []) {
      writes.push(
        this.docClient.send(
          new PutCommand({
            TableName: this.tableName,
            Item: { PK: `GHL_CONTACT#${contactId}`, SK: 'DOCTOR_REF', doctor_id: profile.doctor_id },
          }),
        ),
      );
    }

    for (const phone of profile.telefonos_asistentes) {
      if (!phone.trim()) continue;
      writes.push(
        this.docClient.send(
          new PutCommand({
            TableName: this.tableName,
            Item: { PK: `PHONE#${phone.trim()}`, SK: 'DOCTOR_REF', doctor_id: profile.doctor_id },
          }),
        ),
      );
    }

    for (const email of profile.emails_asistentes ?? []) {
      if (!email.trim()) continue;
      writes.push(
        this.docClient.send(
          new PutCommand({
            TableName: this.tableName,
            Item: { PK: `EMAIL#${email.trim().toLowerCase()}`, SK: 'DOCTOR_REF', doctor_id: profile.doctor_id },
          }),
        ),
      );
    }

    await Promise.all(writes);
  }

  async getCatalogs(): Promise<{
    quirofanos: QuirofanoConfig[];
    habitaciones: HabitacionConfig[];
    procedimientos: ProcedimientoConfig[];
  }> {
    const [orsRes, roomsRes, procsRes] = await Promise.all([
      this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
          ExpressionAttributeValues: { ':pk': 'CONFIG#QUIROFANOS', ':prefix': 'OR#' },
        }),
      ),
      this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
          ExpressionAttributeValues: { ':pk': 'CONFIG#HABITACIONES', ':prefix': 'ROOM#' },
        }),
      ),
      this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
          ExpressionAttributeValues: { ':pk': 'CONFIG#PROCEDIMIENTOS', ':prefix': 'PROC#' },
        }),
      ),
    ]);

    return {
      quirofanos: (orsRes.Items ?? []) as QuirofanoConfig[],
      habitaciones: (roomsRes.Items ?? []) as HabitacionConfig[],
      procedimientos: (procsRes.Items ?? []) as ProcedimientoConfig[],
    };
  }

  async getDailyBookings(fecha: string): Promise<BookingItem[]> {
    const result = await this.docClient.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': `DATE#${fecha}`,
          ':prefix': 'BOOK#',
        },
      }),
    );
    return (result.Items ?? []) as BookingItem[];
  }

  /**
   * Crea un lock temporal (TTL 5 min) de forma atomica para evitar race conditions.
   */
  async createSlotLock(item: BookingItem): Promise<void> {
    try {
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
        }),
      );
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
        throw new SlotConflictError(`El bloque ${item.SK} ya fue reservado o bloqueado por otra solicitud.`);
      }
      throw error;
    }
  }

  async findBookingBySlotId(fecha: string, slotId: string): Promise<BookingItem | null> {
    const bookings = await this.getDailyBookings(fecha);
    return bookings.find((b) => b.slot_id === slotId) ?? null;
  }

  /**
   * Busca una reserva perteneciente al doctor por folio completo (QX-YYYYMMDD-SLOTID)
   * o por slot_id corto, usando unicamente el indice DOCTOR#<doctor_id>.
   */
  async findDoctorBookingByFolio(doctorId: string, folio: string): Promise<BookingItem | null> {
    const normalizedInput = folio.trim().toUpperCase();
    if (!normalizedInput) return null;

    const result = await this.docClient.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': `DOCTOR#${doctorId}`,
          ':prefix': 'BOOK#',
        },
      }),
    );

    const items = (result.Items ?? []) as BookingItem[];
    return (
      items.find((b) => {
        const fullFolio = `QX-${b.fecha.replace(/-/g, '')}-${b.slot_id.toUpperCase()}`;
        return fullFolio === normalizedInput || b.slot_id.toUpperCase() === normalizedInput;
      }) ?? null
    );
  }

  /**
   * Consulta en O(1) Query todas las reservas confirmadas y aun vigentes de un doctor
   * usando el indice invertido PK=DOCTOR#<doctor_id>, SK=BOOK#<fecha>#<HH:mm>#<slot_id>.
   * Opcionalmente filtra por una fecha especifica (YYYY-MM-DD).
   */
  async getUpcomingDoctorBookings(params: {
    doctorId: string;
    currentDate: string; // YYYY-MM-DD en zona horaria del hospital
    currentTime: string; // HH:mm en zona horaria del hospital
    fecha?: string;
  }): Promise<BookingItem[]> {
    const prefix = params.fecha ? `BOOK#${params.fecha}#` : 'BOOK#';
    const result = await this.docClient.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': `DOCTOR#${params.doctorId}`,
          ':prefix': prefix,
        },
      }),
    );

    const items = (result.Items ?? []) as BookingItem[];
    return items
      .filter((b) => {
        if (b.estado !== 'CONFIRMED') return false;
        if (params.fecha && b.fecha !== params.fecha) return false;
        if (b.fecha > params.currentDate) return true;
        if (b.fecha === params.currentDate && b.hora_publica_fin > params.currentTime) return true;
        return false;
      })
      .sort((a, b) => {
        const byDate = a.fecha.localeCompare(b.fecha);
        if (byDate !== 0) return byDate;
        return a.hora_publica_inicio.localeCompare(b.hora_publica_inicio);
      });
  }

  /**
   * Sincroniza la copia del indice por doctor (PK=DOCTOR#<id>, SK=BOOK#<fecha>#<HH:mm>#<slot_id>)
   * para permitir consultas directas de citas agendadas sin usar Scan.
   */
  async upsertDoctorBookingIndex(booking: BookingItem): Promise<void> {
    if (!booking.doctor_id || booking.doctor_id === 'INTERNAL_MANUAL') return;
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...booking,
          PK: `DOCTOR#${booking.doctor_id}`,
          SK: buildDoctorBookingSk(booking.fecha, booking.hora_publica_inicio, booking.slot_id),
        },
      }),
    );
  }

  /**
   * Promueve atomicamente un LOCKED vigente a CONFIRMED, elimina ttl, marca ghl_sync_status = PENDING
   * y actualiza el indice por doctor para consulta rapida de citas vigentes.
   * Patron Fuente de Verdad: siempre se confirma en DynamoDB ANTES de llamar a GHL.
   */
  async confirmSlotLock(params: {
    fecha: string;
    sk: string;
    paciente: PacienteData;
    nowEpochSeconds?: number;
  }): Promise<BookingItem> {
    const nowEpoch = params.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
    try {
      const result = await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `DATE#${params.fecha}`, SK: params.sk },
          UpdateExpression:
            'SET estado = :confirmed, paciente = :paciente, ghl_sync_status = :pending REMOVE #ttl',
          ConditionExpression: 'attribute_exists(PK) AND estado = :locked AND #ttl > :now',
          ExpressionAttributeNames: {
            '#ttl': 'ttl',
          },
          ExpressionAttributeValues: {
            ':confirmed': 'CONFIRMED',
            ':locked': 'LOCKED',
            ':paciente': params.paciente,
            ':pending': 'PENDING',
            ':now': nowEpoch,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      const confirmed = result.Attributes as BookingItem;
      await this.upsertDoctorBookingIndex(confirmed);
      return confirmed;
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
        throw new LockExpiredError('El bloqueo temporal del horario expiro o ya fue confirmado.');
      }
      throw error;
    }
  }

  /**
   * Registra el resultado de sincronizacion del espejo visual en GoHighLevel (SYNCED o FAILED).
   */
  async updateGhlSyncResult(params: {
    fecha: string;
    sk: string;
    status: 'SYNCED' | 'FAILED';
    ghlOrAppointmentId?: string;
    ghlRoomAppointmentId?: string;
    error?: string;
  }): Promise<BookingItem> {
    const result = await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: `DATE#${params.fecha}`, SK: params.sk },
        UpdateExpression:
          'SET ghl_sync_status = :status, ghl_or_appointment_id = :orAppt, ghl_room_appointment_id = :roomAppt, ghl_sync_error = :syncErr',
        ExpressionAttributeValues: {
          ':status': params.status,
          ':orAppt': params.ghlOrAppointmentId ?? null,
          ':roomAppt': params.ghlRoomAppointmentId ?? null,
          ':syncErr': params.error ?? null,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    const updated = result.Attributes as BookingItem;
    if (updated?.doctor_id && updated.estado === 'CONFIRMED') {
      await this.upsertDoctorBookingIndex(updated);
    }
    return updated;
  }

  /**
   * Cancela una reserva en DynamoDB (cancelacion solicitada por doctor, reagendamiento o rollback),
   * liberando el bloque inmediatamente para futuras busquedas y marcando su indice como CANCELLED.
   */
  async cancelBooking(
    fecha: string,
    sk: string,
    reason: string,
    ghlSyncStatus: GhlSyncStatus = 'FAILED',
  ): Promise<BookingItem> {
    const result = await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: `DATE#${fecha}`, SK: sk },
        UpdateExpression: 'SET estado = :cancelled, ghl_sync_status = :syncStatus, ghl_sync_error = :reason',
        ExpressionAttributeValues: {
          ':cancelled': 'CANCELLED',
          ':syncStatus': ghlSyncStatus,
          ':reason': reason,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    const cancelled = result.Attributes as BookingItem;
    if (cancelled?.doctor_id) {
      await this.upsertDoctorBookingIndex(cancelled);
    }
    return cancelled;
  }

  /**
   * Inserta o actualiza una cita manual creada en GoHighLevel por medicos internos / coordinacion.
   */
  async upsertManualGhlBooking(item: BookingItem): Promise<void> {
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: item,
      }),
    );
  }

  async cancelManualGhlBooking(fecha: string, appointmentId: string): Promise<boolean> {
    const bookings = await this.getDailyBookings(fecha);
    const target = bookings.find(
      (b) =>
        b.slot_id === `manual-${appointmentId}` ||
        b.ghl_or_appointment_id === appointmentId ||
        b.ghl_room_appointment_id === appointmentId,
    );
    if (!target) return false;

    const result = await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: target.PK, SK: target.SK },
        UpdateExpression: 'SET estado = :cancelled',
        ExpressionAttributeValues: { ':cancelled': 'CANCELLED' },
        ReturnValues: 'ALL_NEW',
      }),
    );
    const updated =
      (result.Attributes as BookingItem | undefined) ?? { ...target, estado: 'CANCELLED' as const };
    if (updated.doctor_id) {
      await this.upsertDoctorBookingIndex(updated);
    }
    return true;
  }

  async getChatSessionInteractionId(contactId: string): Promise<string | null> {
    if (!contactId) return null;
    const nowEpoch = Math.floor(Date.now() / 1000);
    const result = await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `CHAT#${contactId}`, SK: 'SESSION' },
      }),
    );
    const item = result.Item;
    if (!item || typeof item.last_interaction_id !== 'string') return null;
    if (typeof item.ttl === 'number' && item.ttl <= nowEpoch) return null;
    return item.last_interaction_id;
  }

  async saveChatSessionInteractionId(
    contactId: string,
    interactionId: string,
    ttlSeconds: number = 3600,
  ): Promise<void> {
    if (!contactId || !interactionId) return;
    const nowEpoch = Math.floor(Date.now() / 1000);
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `CHAT#${contactId}`,
          SK: 'SESSION',
          last_interaction_id: interactionId,
          updated_at: new Date().toISOString(),
          ttl: nowEpoch + ttlSeconds,
        },
      }),
    );
  }

  async clearChatSession(contactId: string): Promise<void> {
    if (!contactId) return;
    await this.docClient.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { PK: `CHAT#${contactId}`, SK: 'SESSION' },
      }),
    );
  }

  async logRejection(params: {
    doctorId: string;
    procedimiento: string;
    fechaSolicitada: string;
    canalOrigen: ChannelType;
    motivo: RejectionReason;
  }): Promise<void> {
    const nowIso = new Date().toISOString();
    const yearMonth = params.fechaSolicitada.slice(0, 7);
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `LOG_RECHAZO#${yearMonth}`,
          SK: `TS#${nowIso}#${randomUUID().slice(0, 8)}`,
          doctor_id: params.doctorId,
          procedimiento: params.procedimiento,
          fecha_solicitada: params.fechaSolicitada,
          canal_origen: params.canalOrigen,
          motivo: params.motivo,
        },
      }),
    );
  }
}
