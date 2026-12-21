import { buildBookingSk, DynamoRepo, LockExpiredError, SlotConflictError } from '../services/dynamoRepo.js';
import { runSchedulingAgent } from '../services/geminiAgent.js';
import { GhlClient, parseDoctorTagConfig } from '../services/ghlClient.js';
import {
  findAvailableSlots,
  formatLocalIsoWithOffset,
  formatMinutesToTime,
  parseTimeToMinutes,
} from '../services/scheduler.js';
import type { BookingItem, ConfirmationResult, IncomingGhlMessage } from '../types/domain.js';

function normalizeForSearch(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Clientes inicializados fuera del handler para reutilizacion de contenedor Lambda
const repo = new DynamoRepo({
  tableName: process.env.DYNAMO_TABLE_NAME ?? 'HospitalQuirurgicoDev',
  region: process.env.AWS_REGION ?? 'us-east-1',
});

const ghlClient = new GhlClient({
  apiKey: process.env.GHL_API_KEY ?? '',
  locationId: process.env.GHL_LOCATION_ID ?? '',
  baseUrl: process.env.GHL_API_BASE_URL,
});

/**
 * Worker asincrono con timeout largo (600s) para ejecutar Gemini en modo Flex (50% menos costo)
 * sin que el webhook de GoHighLevel haga timeout a los 30 segundos.
 */
export const handler = async (incoming: IncomingGhlMessage): Promise<void> => {
  const requiredDoctorTag = process.env.GHL_DOCTOR_TAG ?? 'doctor';

  // 1. Verificar etiqueta "doctor" en GoHighLevel: solo respondemos a contactos autorizados
  const ghlContact = incoming.contactId ? await ghlClient.getContact(incoming.contactId) : null;
  const tagConfig = parseDoctorTagConfig(ghlContact?.tags ?? [], requiredDoctorTag);

  if (ghlContact && !tagConfig.isDoctor) {
    console.info('IGNORADO_SIN_ETIQUETA_DOCTOR', {
      contactId: incoming.contactId,
      channel: incoming.channel,
      requiredTag: requiredDoctorTag,
    });
    return;
  }

  // 2. Lookup O(1) omnicanal del medico asociado; si tiene tag "doctor" y aun no existe, auto-registrar
  let doctorId = await repo.resolveDoctorIdOmnichannel({
    contactId: incoming.contactId,
    phone: incoming.phone ?? ghlContact?.phone,
    email: incoming.email ?? ghlContact?.email,
  });

  if (!doctorId) {
    if (ghlContact && tagConfig.isDoctor) {
      doctorId = `ghl-${ghlContact.id}`;
      await repo.upsertDoctorProfileWithIndices({
        doctor_id: doctorId,
        nombre: ghlContact.name,
        turno_preferido: tagConfig.turnoPreferido,
        nivel_impuntualidad: tagConfig.nivelImpuntualidad,
        multiplicadores: {},
        telefonos_asistentes: ghlContact.phone ? [ghlContact.phone] : [],
        emails_asistentes: ghlContact.email ? [ghlContact.email] : [],
        ghl_contact_ids: [ghlContact.id],
      });
      console.info('DOCTOR_AUTO_REGISTRADO', {
        doctorId,
        nombre: ghlContact.name,
        turno: tagConfig.turnoPreferido,
        impuntualidad: tagConfig.nivelImpuntualidad,
      });
    } else {
      // Sin contacto verificado con etiqueta "doctor" -> ignorar en silencio (no contestar a pacientes)
      console.info('IGNORADO_CONTACTO_NO_AUTORIZADO', {
        contactId: incoming.contactId,
        channel: incoming.channel,
      });
      return;
    }
  }

  const geminiApiKey = process.env.GEMINI_API_KEY ?? '';
  if (!geminiApiKey) {
    throw new Error('GEMINI_API_KEY no configurada en AgentWorkerFunction');
  }

  // Comando rapido para reiniciar memoria conversacional (ideal para pruebas; 0 tokens de Gemini)
  const normalizedCommand = normalizeForSearch(incoming.text);
  const resetCommands = new Set(['reiniciar', '/nueva', 'nueva', 'nueva conversacion', 'reset']);
  if (resetCommands.has(normalizedCommand)) {
    await repo.clearChatSession(incoming.contactId);
    if (incoming.contactId) {
      await ghlClient.sendOmnichannelReply({
        contactId: incoming.contactId,
        conversationId: incoming.conversationId,
        channel: incoming.channel,
        message: 'Conversacion reiniciada. Indicame que procedimiento y fecha deseas agendar.',
        subject: incoming.subject,
      });
    }
    return;
  }

  const roundingMinutes = Number(process.env.HOSPITAL_ROUNDING_MINUTES ?? '15');
  const lockTtlSeconds = Number(process.env.LOCK_TTL_SECONDS ?? '600');
  const doctorTurnaroundMin = Number(process.env.DOCTOR_TURNAROUND_MIN ?? '30');
  const serviceTier = process.env.GEMINI_SERVICE_TIER ?? 'standard';
  const geminiTimeoutMs = Number(process.env.GEMINI_TIMEOUT_MS ?? '25000');
  const hospitalTimezone = process.env.HOSPITAL_TIMEZONE ?? 'America/Los_Angeles';
  const previousInteractionId = await repo.getChatSessionInteractionId(incoming.contactId);
  // Encadena automaticamente cirugias contiguas cuando se piden 2+ procedimientos en el mismo mensaje
  const turnChainedMinStartByDate = new Map<string, number>();

  // 3. Orquestacion con Gemini (flash-lite standard por defecto para respuestas en ~2s y minimo costo)
  let agentResult: { replyText: string; interactionId?: string };
  try {
    agentResult = await runSchedulingAgent({
      apiKey: geminiApiKey,
      model: process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
      serviceTier,
      timeoutMs: geminiTimeoutMs,
      hospitalTimezone,
      previousInteractionId,
      doctorId,
      channel: incoming.channel,
      userMessage: incoming.text,
      toolHandlers: {
      consultar_perfil_doctor: async ({ doctor_id }) => {
        const profile = await repo.getDoctorProfile(doctor_id);
        if (!profile) return { error: 'Perfil de doctor no encontrado' };
        return {
          doctor_id: profile.doctor_id,
          nombre: profile.nombre,
          turno_preferido: profile.turno_preferido,
        };
      },

      buscar_bloques_disponibles: async ({
        doctor_id,
        procedimiento,
        fecha,
        turno_opcional,
        hora_minima_inicio,
      }) => {
        const [doctor, catalogs, existingBookings] = await Promise.all([
          repo.getDoctorProfile(doctor_id),
          repo.getCatalogs(),
          repo.getDailyBookings(fecha),
        ]);

        if (!doctor) return { error: 'Doctor no encontrado' };

        const normalizedProc = normalizeForSearch(procedimiento);
        const procConfig = catalogs.procedimientos.find(
          (p) =>
            normalizeForSearch(p.slug) === normalizedProc ||
            normalizeForSearch(p.nombre) === normalizedProc ||
            normalizeForSearch(p.nombre).includes(normalizedProc) ||
            normalizedProc.includes(normalizeForSearch(p.nombre)),
        );
        if (!procConfig) {
          return {
            disponible: false,
            error: `Procedimiento no encontrado en catalogo: ${procedimiento}`,
            procedimientos_disponibles: catalogs.procedimientos.map((p) => p.nombre),
          };
        }

        const chainedMin = turnChainedMinStartByDate.get(fecha);
        const explicitMin = hora_minima_inicio ? parseTimeToMinutes(hora_minima_inicio) : undefined;
        const effectiveMin =
          explicitMin !== undefined && chainedMin !== undefined
            ? Math.max(explicitMin, chainedMin)
            : explicitMin ?? chainedMin;
        const effectiveHoraMinima =
          effectiveMin !== undefined ? formatMinutesToTime(effectiveMin) : undefined;

        const nowEpoch = Math.floor(Date.now() / 1000);
        const searchResult = findAvailableSlots({
          fecha,
          doctor,
          procedimiento: procConfig,
          quirofanos: catalogs.quirofanos,
          habitaciones: catalogs.habitaciones,
          existingBookings,
          turnoOpcional: turno_opcional,
          horaMinimaInicio: effectiveHoraMinima,
          doctorTurnaroundMin,
          roundingMultipleMin: roundingMinutes,
          nowEpochSeconds: nowEpoch,
        });

        if (!searchResult.disponible) {
          await repo.logRejection({
            doctorId: doctor_id,
            procedimiento: procConfig.slug,
            fechaSolicitada: fecha,
            canalOrigen: incoming.channel,
            motivo: searchResult.motivo_rechazo ?? 'SIN_QUIROFANO',
          });
          return searchResult;
        }

        const lockedOptions = [];
        for (const opt of searchResult.opciones) {
          const item: BookingItem = {
            PK: `DATE#${fecha}`,
            SK: buildBookingSk(opt.quirofano_id, opt.hora_publica_inicio, opt.slot_id),
            slot_id: opt.slot_id,
            fecha,
            quirofano_id: opt.quirofano_id,
            estado: 'LOCKED',
            canal_origen: incoming.channel,
            doctor_id,
            procedimiento: procConfig.slug,
            hora_publica_inicio: opt.hora_publica_inicio,
            hora_publica_fin: opt.hora_publica_fin,
            bloqueo_real_inicio: opt.bloqueo_real_inicio,
            bloqueo_real_fin: opt.bloqueo_real_fin,
            habitacion_id: opt.habitacion_id,
            hab_inicio: opt.hab_inicio,
            hab_fin: opt.hab_fin,
            ts_solicitud: incoming.receivedAtIso,
            hora_agendada_publica: `${fecha}T${opt.hora_publica_inicio}:00`,
            ttl: nowEpoch + lockTtlSeconds,
          };

          try {
            await repo.createSlotLock(item);
            lockedOptions.push({
              slot_id: opt.slot_id,
              fecha: opt.fecha,
              turno: opt.turno,
              quirofano: opt.quirofano_nombre,
              hora_publica_inicio: opt.hora_publica_inicio,
              hora_publica_fin: opt.hora_publica_fin,
              incluye_habitacion: Boolean(opt.habitacion_id),
            });
          } catch (err: unknown) {
            if (err instanceof SlotConflictError) {
              continue;
            }
            throw err;
          }
        }

        const firstLocked = lockedOptions[0];
        if (firstLocked) {
          const nextStartMin =
            parseTimeToMinutes(firstLocked.hora_publica_fin) + doctorTurnaroundMin;
          turnChainedMinStartByDate.set(fecha, nextStartMin);
        }

        return {
          disponible: lockedOptions.length > 0,
          fecha,
          turno_solicitado: searchResult.turno_solicitado,
          turno_encontrado: searchResult.turno_encontrado,
          uso_fallback_turno: searchResult.uso_fallback_turno,
          vigencia_bloqueo_minutos: Math.floor(lockTtlSeconds / 60),
          ...(effectiveHoraMinima ? { hora_minima_aplicada: effectiveHoraMinima } : {}),
          opciones: lockedOptions,
        };
      },

      reservar_quirofano_y_habitacion: async ({
        slot_id,
        fecha,
        datos_paciente,
      }): Promise<ConfirmationResult> => {
        const normalizedPatientName = normalizeForSearch(datos_paciente?.nombre ?? '');
        const invalidPatientNames = new Set([
          '',
          'paciente por definir',
          'por definir',
          'por confirmar',
          'pendiente',
          'sin nombre',
          'n a',
          'na',
          'tbd',
          'paciente',
        ]);
        if (invalidPatientNames.has(normalizedPatientName)) {
          return {
            confirmado: false,
            fecha,
            error:
              'FALTA_NOMBRE_PACIENTE: No confirmes ni inventes un nombre. Pide al doctor el nombre completo real del paciente antes de reservar.',
          };
        }

        const booking = await repo.findBookingBySlotId(fecha, slot_id);
        if (!booking) {
          return {
            confirmado: false,
            fecha,
            error: 'No se encontro el horario solicitado o el bloqueo temporal ya expiro.',
          };
        }

        if (booking.estado === 'CONFIRMED') {
          const existingFolio = `QX-${fecha.replace(/-/g, '')}-${booking.slot_id.toUpperCase()}`;
          return {
            confirmado: false,
            folio: existingFolio,
            fecha,
            error: `YA_CONFIRMADO: El horario ${booking.hora_publica_inicio}-${booking.hora_publica_fin} ya fue confirmado previamente con folio ${existingFolio} (paciente registrado: ${booking.paciente?.nombre ?? 'N/A'}). No crees una reserva duplicada.`,
          };
        }

        const [catalogs, doctorProfile] = await Promise.all([
          repo.getCatalogs(),
          repo.getDoctorProfile(booking.doctor_id),
        ]);
        const orConfig = catalogs.quirofanos.find((q) => q.id === booking.quirofano_id);
        const roomConfig = booking.habitacion_id
          ? catalogs.habitaciones.find((h) => h.id === booking.habitacion_id)
          : undefined;
        const procConfig = catalogs.procedimientos.find((p) => p.slug === booking.procedimiento);

        const folio = `QX-${fecha.replace(/-/g, '')}-${booking.slot_id.toUpperCase()}`;
        const doctorName = doctorProfile?.nombre ?? booking.doctor_id;
        const procLabel = procConfig?.nombre ?? booking.procedimiento;
        const baseNotes = [
          `Folio: ${folio}`,
          `Doctor encargado: ${doctorName} (${booking.doctor_id})`,
          `Procedimiento: ${procLabel}`,
          `Paciente: ${datos_paciente.nombre}`,
          datos_paciente.telefono ? `Tel. paciente: ${datos_paciente.telefono}` : null,
          `Quirofano: ${orConfig?.nombre ?? booking.quirofano_id}`,
          roomConfig ? `Habitacion: ${roomConfig.nombre}` : null,
          `Canal de solicitud: ${booking.canal_origen}`,
          datos_paciente.notas ? `Notas: ${datos_paciente.notas}` : null,
        ]
          .filter(Boolean)
          .join('\n');

        // Paso 1 (Fuente de Verdad): confirmar atomicamente en DynamoDB ANTES de tocar GHL.
        let confirmed: BookingItem;
        try {
          confirmed = await repo.confirmSlotLock({
            fecha,
            sk: booking.SK,
            paciente: datos_paciente,
          });
        } catch (err: unknown) {
          if (err instanceof LockExpiredError) {
            return {
              confirmado: false,
              fecha,
              error: 'El bloqueo temporal expiro. Busca nuevas opciones disponibles para este dia.',
            };
          }
          throw err;
        }

        // Paso 2 (Pre-check de jerarquia Manual > Agente): verificar si justo aparecio cita manual en GHL
        const [orManualConflict, roomManualConflict] = await Promise.all([
          orConfig?.ghl_calendar_id
            ? ghlClient.findManualConflictInCalendar({
                calendarId: orConfig.ghl_calendar_id,
                startTimeIso: formatLocalIsoWithOffset(fecha, booking.bloqueo_real_inicio, hospitalTimezone),
                endTimeIso: formatLocalIsoWithOffset(fecha, booking.bloqueo_real_fin, hospitalTimezone),
              })
            : Promise.resolve(null),
          roomConfig?.ghl_calendar_id && booking.hab_inicio && booking.hab_fin
            ? ghlClient.findManualConflictInCalendar({
                calendarId: roomConfig.ghl_calendar_id,
                startTimeIso: formatLocalIsoWithOffset(fecha, booking.hab_inicio, hospitalTimezone),
                endTimeIso: formatLocalIsoWithOffset(fecha, booking.hab_fin, hospitalTimezone),
              })
            : Promise.resolve(null),
        ]);

        if (orManualConflict || roomManualConflict) {
          await repo.cancelBooking(fecha, booking.SK, 'PRIORIDAD_MANUAL_GHL');

          if (orManualConflict && orConfig) {
            const mStart = orManualConflict.startTime.slice(11, 16) || booking.hora_publica_inicio;
            const mEnd = orManualConflict.endTime.slice(11, 16) || booking.hora_publica_fin;
            const manualSanitization = Number(process.env.MANUAL_SANITIZATION_MIN ?? '30');
            const mRealEnd = formatMinutesToTime(parseTimeToMinutes(mEnd) + manualSanitization);
            await repo.upsertManualGhlBooking({
              PK: `DATE#${fecha}`,
              SK: buildBookingSk(orConfig.id, mStart, `manual-${orManualConflict.id}`),
              slot_id: `manual-${orManualConflict.id}`,
              fecha,
              quirofano_id: orConfig.id,
              estado: 'CONFIRMED',
              canal_origen: 'MANUAL_GHL',
              doctor_id: 'INTERNAL_MANUAL',
              procedimiento: orManualConflict.title,
              hora_publica_inicio: mStart,
              hora_publica_fin: mEnd,
              bloqueo_real_inicio: mStart,
              bloqueo_real_fin: mRealEnd,
              ghl_or_appointment_id: orManualConflict.id,
              ghl_sync_status: 'MANUAL_GHL',
              ts_solicitud: new Date().toISOString(),
              hora_agendada_publica: `${fecha}T${mStart}:00`,
            });
          }

          return {
            confirmado: false,
            fecha,
            error:
              'OCUPADO_MANUALMENTE: ese horario acaba de ser asignado por coordinacion interna. Busca de inmediato nuevas opciones disponibles para el mismo dia.',
          };
        }

        // Paso 3 (Espejo Visual): sincronizar citas en GoHighLevel; si GHL falla, la cirugia NO se pierde.
        let ghlSyncFailed = false;
        try {
          const orAppt =
            orConfig?.ghl_calendar_id && incoming.contactId
              ? await ghlClient.createCalendarAppointment({
                  calendarId: orConfig.ghl_calendar_id,
                  contactId: incoming.contactId,
                  title: `[${folio}] ${procLabel} | Pac: ${datos_paciente.nombre} | ${doctorName}`,
                  startTimeIso: formatLocalIsoWithOffset(fecha, booking.hora_publica_inicio, hospitalTimezone),
                  endTimeIso: formatLocalIsoWithOffset(fecha, booking.hora_publica_fin, hospitalTimezone),
                  notes: baseNotes,
                })
              : {};

          const roomAppt =
            roomConfig?.ghl_calendar_id && booking.hab_inicio && booking.hab_fin && incoming.contactId
              ? await ghlClient.createCalendarAppointment({
                  calendarId: roomConfig.ghl_calendar_id,
                  contactId: incoming.contactId,
                  title: `[${folio}] Recuperacion | Pac: ${datos_paciente.nombre} | ${doctorName} (${booking.quirofano_id})`,
                  startTimeIso: formatLocalIsoWithOffset(fecha, booking.hab_inicio, hospitalTimezone),
                  endTimeIso: formatLocalIsoWithOffset(fecha, booking.hab_fin, hospitalTimezone),
                  notes: baseNotes,
                })
              : {};

          await repo.updateGhlSyncResult({
            fecha,
            sk: booking.SK,
            status: 'SYNCED',
            ghlOrAppointmentId: orAppt.id,
            ghlRoomAppointmentId: roomAppt.id,
          });
        } catch (syncErr: unknown) {
          ghlSyncFailed = true;
          const errMsg = syncErr instanceof Error ? syncErr.message : 'Error desconocido sincronizando GHL';
          console.error('ALERTA_SYNC_GHL_FALLIDO', { folio, fecha, sk: booking.SK, error: errMsg });
          await repo.updateGhlSyncResult({
            fecha,
            sk: booking.SK,
            status: 'FAILED',
            error: errMsg,
          });
        }

        return {
          confirmado: true,
          folio,
          fecha,
          quirofano_id: confirmed.quirofano_id,
          hora_publica_inicio: confirmed.hora_publica_inicio,
          hora_publica_fin: confirmed.hora_publica_fin,
          habitacion_id: confirmed.habitacion_id,
          hab_inicio: confirmed.hab_inicio,
          hab_fin: confirmed.hab_fin,
          ...(ghlSyncFailed ? { sync_ghl_pendiente: true } : {}),
        };
      },

      consultar_citas_agendadas: async ({ doctor_id, fecha }) => {
        const now = new Date();
        const currentDate = new Intl.DateTimeFormat('en-CA', {
          timeZone: hospitalTimezone,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(now);
        const currentTime = new Intl.DateTimeFormat('en-GB', {
          timeZone: hospitalTimezone,
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(now);

        const [bookings, catalogs] = await Promise.all([
          repo.getUpcomingDoctorBookings({
            doctorId: doctor_id,
            currentDate,
            currentTime,
            fecha,
          }),
          repo.getCatalogs(),
        ]);

        const orNames = new Map(catalogs.quirofanos.map((q) => [q.id, q.nombre]));
        const roomNames = new Map(catalogs.habitaciones.map((h) => [h.id, h.nombre]));
        const procNames = new Map(catalogs.procedimientos.map((p) => [p.slug, p.nombre]));

        return {
          total: bookings.length,
          fecha_consulta: currentDate,
          hora_consulta: currentTime,
          ...(fecha ? { fecha_filtro: fecha } : {}),
          citas: bookings.map((b) => ({
            folio: `QX-${b.fecha.replace(/-/g, '')}-${b.slot_id.toUpperCase()}`,
            fecha: b.fecha,
            hora_publica_inicio: b.hora_publica_inicio,
            hora_publica_fin: b.hora_publica_fin,
            quirofano: orNames.get(b.quirofano_id) ?? b.quirofano_id,
            procedimiento: procNames.get(b.procedimiento) ?? b.procedimiento,
            paciente: b.paciente?.nombre ?? 'Por confirmar',
            ...(b.habitacion_id
              ? {
                  habitacion: roomNames.get(b.habitacion_id) ?? b.habitacion_id,
                  hab_inicio: b.hab_inicio,
                  hab_fin: b.hab_fin,
                }
              : {}),
            estado: b.estado,
            canal_origen: b.canal_origen,
          })),
        };
      },

      reagendar_o_cancelar_reserva: async ({
        accion,
        doctor_id,
        folio,
        motivo,
        nuevo_slot_id,
        nueva_fecha,
      }) => {
        const original = await repo.findDoctorBookingByFolio(doctor_id, folio);
        if (!original) {
          return {
            exito: false,
            accion,
            error:
              'NO_ENCONTRADA: No se encontro una reserva con ese folio para este doctor. Verifica las citas vigentes con consultar_citas_agendadas.',
          };
        }

        const originalFolio = `QX-${original.fecha.replace(/-/g, '')}-${original.slot_id.toUpperCase()}`;
        if (original.estado === 'CANCELLED') {
          return {
            exito: false,
            accion,
            folio: originalFolio,
            error: 'YA_CANCELADA: Esta reserva ya se encontraba cancelada.',
          };
        }
        if (original.estado !== 'CONFIRMED') {
          return {
            exito: false,
            accion,
            folio: originalFolio,
            error: 'ESTADO_INVALIDO: Solo se pueden cancelar o reagendar reservas confirmadas.',
          };
        }

        const originalDateSk = buildBookingSk(
          original.quirofano_id,
          original.hora_publica_inicio,
          original.slot_id,
        );
        const catalogs = await repo.getCatalogs();
        const orNames = new Map(catalogs.quirofanos.map((q) => [q.id, q.nombre]));
        const roomNames = new Map(catalogs.habitaciones.map((h) => [h.id, h.nombre]));
        const procNames = new Map(catalogs.procedimientos.map((p) => [p.slug, p.nombre]));

        const cancelOriginalInGhl = async (): Promise<boolean> => {
          let failed = false;
          for (const apptId of [original.ghl_or_appointment_id, original.ghl_room_appointment_id]) {
            if (!apptId) continue;
            try {
              await ghlClient.cancelCalendarAppointment(apptId);
            } catch (err: unknown) {
              failed = true;
              console.error('ALERTA_CANCEL_GHL_FALLIDO', {
                folio: originalFolio,
                apptId,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          return failed;
        };

        if (accion === 'CANCELAR') {
          const ghlCancelFailed = await cancelOriginalInGhl();
          await repo.cancelBooking(
            original.fecha,
            originalDateSk,
            motivo ?? 'CANCELADA_POR_DOCTOR',
            ghlCancelFailed ? 'FAILED' : 'SYNCED',
          );
          return {
            exito: true,
            accion: 'CANCELAR',
            folio: originalFolio,
            fecha: original.fecha,
            hora_publica_inicio: original.hora_publica_inicio,
            hora_publica_fin: original.hora_publica_fin,
            quirofano: orNames.get(original.quirofano_id) ?? original.quirofano_id,
            procedimiento: procNames.get(original.procedimiento) ?? original.procedimiento,
            paciente: original.paciente?.nombre ?? 'Por confirmar',
            ...(ghlCancelFailed ? { sync_ghl_pendiente: true } : {}),
          };
        }

        // accion === 'REAGENDAR'
        if (!nuevo_slot_id || !nueva_fecha) {
          return {
            exito: false,
            accion: 'REAGENDAR',
            folio: originalFolio,
            error:
              'FALTAN_DATOS_NUEVO_HORARIO: Busca primero opciones con buscar_bloques_disponibles y envia nuevo_slot_id y nueva_fecha.',
          };
        }

        const newLock = await repo.findBookingBySlotId(nueva_fecha, nuevo_slot_id);
        if (!newLock || newLock.estado !== 'LOCKED') {
          return {
            exito: false,
            accion: 'REAGENDAR',
            folio: originalFolio,
            error:
              'NUEVO_SLOT_NO_DISPONIBLE: El nuevo horario ya no esta disponible o expiro. Busca nuevas opciones disponibles.',
          };
        }

        const paciente = original.paciente ?? { nombre: 'Por confirmar' };
        let confirmedNew: BookingItem;
        try {
          confirmedNew = await repo.confirmSlotLock({
            fecha: nueva_fecha,
            sk: newLock.SK,
            paciente,
          });
        } catch (err: unknown) {
          if (err instanceof LockExpiredError) {
            return {
              exito: false,
              accion: 'REAGENDAR',
              folio: originalFolio,
              error:
                'NUEVO_SLOT_EXPIRADO: El bloqueo del nuevo horario expiro antes de confirmar. Tu reserva original sigue intacta.',
            };
          }
          throw err;
        }

        const newFolio = `QX-${nueva_fecha.replace(/-/g, '')}-${confirmedNew.slot_id.toUpperCase()}`;
        const newOrConfig = catalogs.quirofanos.find((q) => q.id === confirmedNew.quirofano_id);
        const newRoomConfig = confirmedNew.habitacion_id
          ? catalogs.habitaciones.find((h) => h.id === confirmedNew.habitacion_id)
          : undefined;
        const procLabel = procNames.get(confirmedNew.procedimiento) ?? confirmedNew.procedimiento;
        const doctorProfile = await repo.getDoctorProfile(confirmedNew.doctor_id);
        const doctorName = doctorProfile?.nombre ?? confirmedNew.doctor_id;

        const newNotes = [
          `Folio: ${newFolio} (reagendado desde ${originalFolio})`,
          `Doctor encargado: ${doctorName} (${confirmedNew.doctor_id})`,
          `Procedimiento: ${procLabel}`,
          `Paciente: ${paciente.nombre}`,
          paciente.telefono ? `Tel. paciente: ${paciente.telefono}` : null,
          `Quirofano: ${newOrConfig?.nombre ?? confirmedNew.quirofano_id}`,
          newRoomConfig ? `Habitacion: ${newRoomConfig.nombre}` : null,
          motivo ? `Motivo reagendamiento: ${motivo}` : null,
          paciente.notas ? `Notas: ${paciente.notas}` : null,
        ]
          .filter(Boolean)
          .join('\n');

        let ghlSyncFailed = false;
        try {
          const orAppt =
            newOrConfig?.ghl_calendar_id && incoming.contactId
              ? await ghlClient.createCalendarAppointment({
                  calendarId: newOrConfig.ghl_calendar_id,
                  contactId: incoming.contactId,
                  title: `[${newFolio}] ${procLabel} | Pac: ${paciente.nombre} | ${doctorName}`,
                  startTimeIso: formatLocalIsoWithOffset(
                    nueva_fecha,
                    confirmedNew.hora_publica_inicio,
                    hospitalTimezone,
                  ),
                  endTimeIso: formatLocalIsoWithOffset(
                    nueva_fecha,
                    confirmedNew.hora_publica_fin,
                    hospitalTimezone,
                  ),
                  notes: newNotes,
                })
              : {};

          const roomAppt =
            newRoomConfig?.ghl_calendar_id &&
            confirmedNew.hab_inicio &&
            confirmedNew.hab_fin &&
            incoming.contactId
              ? await ghlClient.createCalendarAppointment({
                  calendarId: newRoomConfig.ghl_calendar_id,
                  contactId: incoming.contactId,
                  title: `[${newFolio}] Recuperacion | Pac: ${paciente.nombre} | ${doctorName} (${confirmedNew.quirofano_id})`,
                  startTimeIso: formatLocalIsoWithOffset(
                    nueva_fecha,
                    confirmedNew.hab_inicio,
                    hospitalTimezone,
                  ),
                  endTimeIso: formatLocalIsoWithOffset(
                    nueva_fecha,
                    confirmedNew.hab_fin,
                    hospitalTimezone,
                  ),
                  notes: newNotes,
                })
              : {};

          await repo.updateGhlSyncResult({
            fecha: nueva_fecha,
            sk: confirmedNew.SK,
            status: 'SYNCED',
            ghlOrAppointmentId: orAppt.id,
            ghlRoomAppointmentId: roomAppt.id,
          });
        } catch (syncErr: unknown) {
          ghlSyncFailed = true;
          const errMsg =
            syncErr instanceof Error ? syncErr.message : 'Error desconocido sincronizando GHL';
          console.error('ALERTA_SYNC_GHL_REAGENDA_FALLIDO', {
            folio: newFolio,
            fecha: nueva_fecha,
            error: errMsg,
          });
          await repo.updateGhlSyncResult({
            fecha: nueva_fecha,
            sk: confirmedNew.SK,
            status: 'FAILED',
            error: errMsg,
          });
        }

        const ghlCancelFailed = await cancelOriginalInGhl();
        await repo.cancelBooking(
          original.fecha,
          originalDateSk,
          `REAGENDADA_A_${newFolio}`,
          ghlCancelFailed ? 'FAILED' : 'SYNCED',
        );

        return {
          exito: true,
          accion: 'REAGENDAR',
          folio_anterior: originalFolio,
          folio_nuevo: newFolio,
          fecha: nueva_fecha,
          hora_publica_inicio: confirmedNew.hora_publica_inicio,
          hora_publica_fin: confirmedNew.hora_publica_fin,
          quirofano: orNames.get(confirmedNew.quirofano_id) ?? confirmedNew.quirofano_id,
          procedimiento: procLabel,
          paciente: paciente.nombre,
          ...(confirmedNew.habitacion_id
            ? {
                habitacion: roomNames.get(confirmedNew.habitacion_id) ?? confirmedNew.habitacion_id,
                hab_inicio: confirmedNew.hab_inicio,
                hab_fin: confirmedNew.hab_fin,
              }
            : {}),
          ...(ghlSyncFailed || ghlCancelFailed ? { sync_ghl_pendiente: true } : {}),
        };
      },
      },
    });
  } catch (err: unknown) {
    console.error('AGENT_WORKER_FATAL_ERROR', {
      contactId: incoming.contactId,
      channel: incoming.channel,
      error: err instanceof Error ? err.message : String(err),
    });
    if (incoming.contactId) {
      await ghlClient.sendOmnichannelReply({
        contactId: incoming.contactId,
        conversationId: incoming.conversationId,
        channel: incoming.channel,
        message:
          'El sistema de agenda esta experimentando una breve saturacion temporal. Por favor reenvia tu mensaje en unos segundos.',
        subject: incoming.subject,
      });
    }
    return;
  }

  // Guardar interaction_id en DynamoDB (TTL 1 hora) para mantener memoria en el siguiente turno
  if (incoming.contactId && agentResult.interactionId) {
    await repo.saveChatSessionInteractionId(incoming.contactId, agentResult.interactionId, 3600);
  }

  // 4. Responder por el mismo canal de origen en GoHighLevel
  if (incoming.contactId) {
    await ghlClient.sendOmnichannelReply({
      contactId: incoming.contactId,
      conversationId: incoming.conversationId,
      channel: incoming.channel,
      message: agentResult.replyText,
      subject: incoming.subject,
    });
  }
};
