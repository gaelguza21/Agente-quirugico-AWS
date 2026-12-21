import type {
  ChannelType,
  ImpuntualidadNivel,
  IncomingGhlCalendarEvent,
  IncomingGhlMessage,
  ShiftType,
} from '../types/domain.js';

const GHL_API_VERSION = '2021-04-15';

export function normalizeGhlChannel(rawChannel?: unknown): ChannelType {
  if (typeof rawChannel === 'number') {
    // Codigos numericos de message.type en GoHighLevel
    if (rawChannel === 19 || rawChannel === 32) return 'WHATSAPP';
    if (rawChannel === 3) return 'EMAIL';
    if (rawChannel === 18) return 'IG';
    if (rawChannel === 11 || rawChannel === 12) return 'FB';
    if (rawChannel === 2) return 'SMS';
    return 'WHATSAPP';
  }
  const value = String(rawChannel ?? 'WHATSAPP').trim().toUpperCase();
  if (value.includes('WHATSAPP') || value === 'WA' || value === '19') return 'WHATSAPP';
  if (value.includes('EMAIL') || value.includes('MAIL') || value === '3') return 'EMAIL';
  if (value.includes('INSTAGRAM') || value === 'IG' || value === '18') return 'IG';
  if (value.includes('FACEBOOK') || value.includes('MESSENGER') || value === 'FB' || value === '11') return 'FB';
  if (value.includes('SMS') || value.includes('TEXT') || value === '2') return 'SMS';
  return 'WHATSAPP';
}

export function mapChannelToGhlApiType(channel: ChannelType): 'WhatsApp' | 'Email' | 'IG' | 'FB' | 'SMS' {
  switch (channel) {
    case 'WHATSAPP':
      return 'WhatsApp';
    case 'EMAIL':
      return 'Email';
    case 'IG':
      return 'IG';
    case 'FB':
      return 'FB';
    case 'SMS':
      return 'SMS';
  }
}

export function stripHtml(input: string): string {
  return input
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isSystemGeneratedTitle(title?: string): boolean {
  return (title ?? '').trim().startsWith('[QX-');
}

export function isCalendarSyncPayload(payload: Record<string, unknown>): boolean {
  if (payload.eventType === 'CALENDAR_SYNC') return true;
  const hasCalendarId = typeof payload.calendarId === 'string' && payload.calendarId.length > 0;
  const hasStart = typeof payload.startTime === 'string' || typeof payload.start_time === 'string';
  return hasCalendarId && hasStart;
}

export function parseGhlCalendarEvent(payload: Record<string, unknown>): IncomingGhlCalendarEvent {
  const rawStatus = String(
    payload.appointmentStatus ?? payload.status ?? payload.eventAction ?? 'confirmed',
  ).toLowerCase();
  const isCancelled =
    rawStatus.includes('cancel') || rawStatus.includes('delete') || rawStatus.includes('noshow');

  return {
    appointmentId: String(payload.appointmentId ?? payload.id ?? `manual-${Date.now()}`),
    calendarId: String(payload.calendarId ?? ''),
    title: String(payload.title ?? payload.calendarName ?? 'Cirugia Manual Interna'),
    startTimeIso: String(payload.startTime ?? payload.start_time ?? ''),
    endTimeIso: String(payload.endTime ?? payload.end_time ?? ''),
    status: isCancelled ? 'CANCELLED' : 'CONFIRMED',
    contactId: (payload.contactId as string | undefined) ?? (payload.contact_id as string | undefined),
    notes: payload.notes as string | undefined,
  };
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim().length > 0) {
      return v;
    }
  }
  return undefined;
}

export function parseIncomingGhlWebhook(payload: Record<string, unknown>): IncomingGhlMessage {
  const customData =
    payload.customData && typeof payload.customData === 'object'
      ? (payload.customData as Record<string, unknown>)
      : {};
  const nestedMessage =
    payload.message && typeof payload.message === 'object'
      ? (payload.message as Record<string, unknown>)
      : {};

  const rawChannel =
    customData.channel ??
    customData.messageType ??
    customData.type ??
    nestedMessage.type ??
    payload.channel ??
    payload.messageType ??
    payload.type ??
    'WHATSAPP';

  const channel = normalizeGhlChannel(rawChannel);
  const rawBody =
    firstNonEmptyString(
      customData.body,
      customData.message,
      customData.text,
      customData.html,
      nestedMessage.body,
      nestedMessage.text,
      nestedMessage.html,
      payload.body,
      typeof payload.message === 'string' ? payload.message : undefined,
      payload.text,
      payload.html,
    ) ?? '';

  const text = channel === 'EMAIL' ? stripHtml(rawBody) : rawBody.trim();

  const messageId =
    firstNonEmptyString(
      customData.messageId,
      nestedMessage.id,
      payload.messageId,
      payload.id,
    ) ?? `ghl-${Date.now()}`;

  const contactId =
    firstNonEmptyString(
      customData.contactId,
      customData.contact_id,
      payload.contactId,
      payload.contact_id,
    ) ?? '';

  const conversationId =
    firstNonEmptyString(
      customData.conversationId,
      customData.conversation_id,
      nestedMessage.conversationId,
      payload.conversationId,
      payload.conversation_id,
    ) ?? '';

  return {
    messageId,
    contactId,
    conversationId,
    channel,
    text,
    subject: firstNonEmptyString(customData.subject, nestedMessage.subject, payload.subject),
    phone: firstNonEmptyString(customData.phone, payload.phone, payload.from),
    email: firstNonEmptyString(customData.email, payload.email),
    receivedAtIso: new Date().toISOString(),
  };
}

export interface GhlClientConfig {
  apiKey: string;
  locationId: string;
  baseUrl?: string;
}

export interface GhlContactInfo {
  id: string;
  name: string;
  phone?: string;
  email?: string;
  tags: string[];
}

export interface DoctorTagConfig {
  isDoctor: boolean;
  turnoPreferido: ShiftType;
  nivelImpuntualidad: ImpuntualidadNivel;
}

/**
 * Evalua las etiquetas (tags) de GoHighLevel para autorizar acceso solo a contactos
 * con la etiqueta de doctor (ej. "doctor") y leer configuracion opcional via tags
 * como "turno:tarde" o "impuntualidad:2".
 */
export function parseDoctorTagConfig(
  tags: string[],
  requiredTag: string = 'doctor',
): DoctorTagConfig {
  const normalized = tags.map((t) => t.trim().toLowerCase());
  const target = requiredTag.trim().toLowerCase();
  const isDoctor = normalized.includes(target);

  const turnoPreferido: ShiftType =
    normalized.includes('turno:tarde') || normalized.includes('turno:afternoon')
      ? 'AFTERNOON'
      : 'MORNING';

  let nivelImpuntualidad: ImpuntualidadNivel = 0;
  for (const tag of normalized) {
    if (tag.startsWith('impuntualidad:')) {
      const val = Number(tag.split(':')[1]);
      if (val === 0 || val === 1 || val === 2 || val === 3) {
        nivelImpuntualidad = val;
      }
    }
  }

  return { isDoctor, turnoPreferido, nivelImpuntualidad };
}

export class GhlClient {
  private readonly apiKey: string;
  private readonly locationId: string;
  private readonly baseUrl: string;

  constructor(config: GhlClientConfig) {
    this.apiKey = config.apiKey;
    this.locationId = config.locationId;
    this.baseUrl = (config.baseUrl ?? 'https://services.leadconnectorhq.com').replace(/\/$/, '');
  }

  private get headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      Version: GHL_API_VERSION,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  /**
   * Consulta un contacto en GHL API v2 para verificar sus etiquetas (tags) y nombre.
   */
  async getContact(contactId: string): Promise<GhlContactInfo | null> {
    if (!this.apiKey || !contactId) {
      return null;
    }

    const response = await fetch(`${this.baseUrl}/contacts/${encodeURIComponent(contactId)}`, {
      method: 'GET',
      headers: this.headers,
    });

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as {
      contact?: {
        id?: string;
        name?: string;
        firstName?: string;
        lastName?: string;
        phone?: string;
        email?: string;
        tags?: string[];
      };
    };

    const c = data.contact;
    if (!c) return null;

    const fullName =
      c.name?.trim() || [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Doctor';

    return {
      id: c.id ?? contactId,
      name: fullName,
      phone: c.phone,
      email: c.email,
      tags: Array.isArray(c.tags) ? c.tags : [],
    };
  }

  /**
   * Envia respuesta por el mismo canal de origen usando GHL Conversations API v2.
   */
  async sendOmnichannelReply(params: {
    contactId: string;
    conversationId?: string;
    channel: ChannelType;
    message: string;
    subject?: string;
  }): Promise<{ messageId?: string }> {
    if (!this.apiKey) {
      return {};
    }

    const ghlType = mapChannelToGhlApiType(params.channel);
    const body: Record<string, unknown> = {
      type: ghlType,
      contactId: params.contactId,
      ...(params.conversationId ? { conversationId: params.conversationId } : {}),
    };

    if (params.channel === 'EMAIL') {
      const cleanSubject = params.subject
        ? params.subject.startsWith('Re:')
          ? params.subject
          : `Re: ${params.subject}`
        : 'Confirmacion de Agenda Quirurgica';
      body.subject = cleanSubject;
      body.html = `<div style="font-family: Arial, sans-serif; line-height: 1.5;">${params.message.replace(/\n/g, '<br/>')}</div>`;
      body.message = params.message;
    } else {
      body.message = params.message;
    }

    const response = await fetch(`${this.baseUrl}/conversations/messages`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Error enviando mensaje GHL (${response.status}): ${errorText}`);
    }

    return (await response.json()) as { messageId?: string };
  }

  /**
   * Consulta en tiempo real si existe una cita manual (no creada por [QX-) en un calendario GHL
   * que se traslape con la ventana [startTimeIso, endTimeIso].
   */
  async findManualConflictInCalendar(params: {
    calendarId: string;
    startTimeIso: string;
    endTimeIso: string;
  }): Promise<{
    id: string;
    title: string;
    startTime: string;
    endTime: string;
  } | null> {
    if (!this.apiKey || !params.calendarId || !this.locationId) {
      return null;
    }

    const startMs = Date.parse(params.startTimeIso);
    const endMs = Date.parse(params.endTimeIso);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
      return null;
    }

    const query = new URLSearchParams({
      locationId: this.locationId,
      calendarId: params.calendarId,
      startTime: String(startMs),
      endTime: String(endMs),
    });

    const response = await fetch(`${this.baseUrl}/calendars/events?${query.toString()}`, {
      method: 'GET',
      headers: this.headers,
    });

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as {
      events?: Array<{
        id?: string;
        title?: string;
        startTime?: string;
        endTime?: string;
        appointmentStatus?: string;
      }>;
    };

    const conflict = (data.events ?? []).find((ev) => {
      const status = (ev.appointmentStatus ?? '').toLowerCase();
      if (status.includes('cancel') || status.includes('delete') || status.includes('noshow')) {
        return false;
      }
      if (isSystemGeneratedTitle(ev.title)) {
        return false;
      }
      const evStart = Date.parse(ev.startTime ?? '');
      const evEnd = Date.parse(ev.endTime ?? '');
      if (Number.isNaN(evStart) || Number.isNaN(evEnd)) {
        return false;
      }
      return evStart < endMs && startMs < evEnd;
    });

    if (!conflict) return null;

    return {
      id: conflict.id ?? `manual-${Date.now()}`,
      title: conflict.title ?? 'Cita Manual Interna',
      startTime: conflict.startTime ?? params.startTimeIso,
      endTime: conflict.endTime ?? params.endTimeIso,
    };
  }

  /**
   * Crea una cita en el calendario publico de GHL (espejo visual de quirofano o habitacion).
   */
  async createCalendarAppointment(params: {
    calendarId: string;
    contactId: string;
    title: string;
    startTimeIso: string;
    endTimeIso: string;
    notes?: string;
  }): Promise<{ id?: string }> {
    if (!this.apiKey || !params.calendarId) {
      return {};
    }

    const response = await fetch(`${this.baseUrl}/calendars/events/appointments`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({
        calendarId: params.calendarId,
        locationId: this.locationId,
        contactId: params.contactId,
        title: params.title,
        startTime: params.startTimeIso,
        endTime: params.endTimeIso,
        appointmentStatus: 'confirmed',
        ignoreDateRange: true,
        ignoreFreeSlotValidation: true,
        notes: params.notes,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Error creando cita en calendario GHL (${response.status}): ${errorText}`);
    }

    return (await response.json()) as { id?: string };
  }

  /**
   * Cancela una cita existente en el calendario de GHL API v2.
   */
  async cancelCalendarAppointment(appointmentId: string): Promise<boolean> {
    if (!this.apiKey || !appointmentId) {
      return false;
    }

    const response = await fetch(
      `${this.baseUrl}/calendars/events/appointments/${encodeURIComponent(appointmentId)}`,
      {
        method: 'PUT',
        headers: this.headers,
        body: JSON.stringify({
          appointmentStatus: 'cancelled',
        }),
      },
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Error cancelando cita en calendario GHL (${response.status}): ${errorText}`);
    }

    return true;
  }
}
