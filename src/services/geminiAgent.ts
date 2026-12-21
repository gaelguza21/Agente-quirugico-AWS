import { GoogleGenAI } from '@google/genai';
import { SCHEDULER_TOOL_DECLARATIONS } from '../tools/declarations.js';
import type { ChannelType, PacienteData, ShiftType } from '../types/domain.js';

export interface ToolHandlers {
  consultar_perfil_doctor: (args: { doctor_id: string }) => Promise<unknown>;
  buscar_bloques_disponibles: (args: {
    doctor_id: string;
    procedimiento: string;
    fecha: string;
    turno_opcional?: ShiftType;
    hora_minima_inicio?: string;
  }) => Promise<unknown>;
  reservar_quirofano_y_habitacion: (args: {
    slot_id: string;
    fecha: string;
    datos_paciente: PacienteData;
  }) => Promise<unknown>;
  consultar_citas_agendadas: (args: { doctor_id: string; fecha?: string }) => Promise<unknown>;
  reagendar_o_cancelar_reserva: (args: {
    accion: 'CANCELAR' | 'REAGENDAR';
    doctor_id: string;
    folio: string;
    motivo?: string;
    nuevo_slot_id?: string;
    nueva_fecha?: string;
  }) => Promise<unknown>;
}

interface InteractionStep {
  type?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

interface InteractionResponse {
  id?: string;
  output_text?: string | null;
  steps?: InteractionStep[];
}

function formatCurrentHospitalDate(timeZone: string): string {
  const now = new Date();
  const datePart = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const weekdayPart = new Intl.DateTimeFormat('es-MX', {
    timeZone,
    weekday: 'long',
  }).format(now);
  const timePart = new Intl.DateTimeFormat('es-MX', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(now);
  return `${datePart} (${weekdayPart}, ${timePart} hrs, zona horaria ${timeZone})`;
}

function buildSystemInstruction(channel: ChannelType, doctorId: string, timeZone: string): string {
  const channelStyle =
    channel === 'EMAIL'
      ? 'El mensaje llego por CORREO ELECTRONICO: responde de forma clara, formal y estructurada con los detalles completos de opciones o confirmacion.'
      : `El mensaje llego por ${channel}: responde de forma concisa, cordial y facil de leer en movil, sin HTML.`;

  return [
    'Eres el asistente virtual de agenda de quirofanos del hospital.',
    `Fecha y hora actual del hospital: ${formatCurrentHospitalDate(timeZone)}.`,
    `El doctor identificado para esta conversacion es doctor_id="${doctorId}".`,
    'REGLAS ESTRICTAS:',
    '1. Si el usuario menciona fechas relativas como "hoy", "manana", "pasado manana" o un dia de la semana, calcula la fecha exacta YYYY-MM-DD a partir de la fecha actual del hospital y consulta de inmediato sin volver a pedir la fecha.',
    '2. PROHIBIDO calcular horarios, duraciones o disponibilidad por tu cuenta. Usa SIEMPRE las herramientas disponibles.',
    '3. NUNCA reveles ni menciones niveles de impuntualidad, colchones internos, tiempos ocultos de sanitizacion, margenes de 30 min ni codigos internos de slot (prohibido escribir "[Slot: ...]" o el slot_id al usuario). Presenta las opciones de forma limpia (ej. "Opción 1: 07:00 a 08:30 hrs (Quirófano 1)") y conserva el slot_id unicamente de forma interna para llamar a reservar_quirofano_y_habitacion.',
    '4. Cuando buscar_bloques_disponibles use fallback de turno (uso_fallback_turno=true), indicalo amablemente aclarando que no hubo espacio en su turno habitual y ofrece las alternativas encontradas.',
    '5. Antes de llamar a reservar_quirofano_y_habitacion, asegurate de tener el slot_id elegido y el nombre completo REAL del paciente proporcionado por el usuario. PROHIBIDO inventar o usar placeholders como "Paciente por definir", "Pendiente" o "N/A".',
    '6. Si reservar_quirofano_y_habitacion devuelve error que inicia con YA_CONFIRMADO o FALTA_NOMBRE_PACIENTE, NO vuelvas a llamar a buscar_bloques_disponibles; informa con claridad el estado (si ya esta confirmado da el folio, si falta el nombre pidelo). Si devuelve confirmado=false por expiracion real de lock o por horario ocupado manualmente por coordinacion, llama INMEDIATAMENTE a buscar_bloques_disponibles para la misma fecha antes de responder.',
    '7. Si el usuario pregunta por sus citas, cirugias agendadas o reservas existentes/vigentes, llama de inmediato a consultar_citas_agendadas con el doctor_id identificado (y fecha opcional solo si indico un dia especifico). Si no tiene citas vigentes, indicalo con claridad.',
    '8. El mismo doctor NO puede realizar dos cirugias al mismo tiempo ni en quirofanos distintos simultaneos. Si el usuario pide 2 o mas procedimientos el mismo dia, presentalos siempre sin empalmes (respetando internamente el margen de 30 min tras el fin de la primera), pero SIN mencionar al usuario frases como "horario consecutivo" ni "margen de 30 min"; muestra solo las horas disponibles de manera natural. Si despues elige un horario distinto para el primero, vuelve a buscar el segundo pasando hora_minima_inicio = fin_del_primero + 30 min.',
    '9. Para CANCELAR o REAGENDAR una reserva: si no conoces su folio, llama primero a consultar_citas_agendadas. Si hay ambiguedad sobre cual cita modificar, pregunta brevemente antes de ejecutar. Para CANCELAR usa reagendar_o_cancelar_reserva con accion="CANCELAR". Para REAGENDAR busca primero nuevas opciones con buscar_bloques_disponibles (sin exponer slot_id ni margenes internos), deja que el usuario elija y luego llama a reagendar_o_cancelar_reserva con accion="REAGENDAR", nuevo_slot_id y nueva_fecha.',
    `10. ${channelStyle}`,
  ].join('\n');
}

export interface AgentRunResult {
  replyText: string;
  interactionId?: string;
}

function isRetryableGeminiError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; statusCode?: number; message?: string };
  const code = e.status ?? e.statusCode;
  if (code === 429 || code === 500 || code === 502 || code === 503 || code === 504) {
    return true;
  }
  const msg = String(e.message ?? '').toLowerCase();
  return msg.includes('503') || msg.includes('high demand') || msg.includes('unavailable') || msg.includes('429');
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function createInteractionWithResilience(
  interactionsApi: { create: (req: Record<string, unknown>) => Promise<InteractionResponse> },
  req: Record<string, unknown>,
  state: { activeModel: string; activeTier: string; fellBack: boolean },
  fallbackModel: string,
): Promise<InteractionResponse> {
  const effectiveReq = {
    ...req,
    model: state.activeModel,
    service_tier: state.activeTier,
  };

  let lastError: unknown;
  const maxAttempts = state.fellBack ? 1 : 2; // 1 reintento rapido (1.5s) antes del fallback

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await interactionsApi.create(effectiveReq);
    } catch (err: unknown) {
      lastError = err;
      if (!isRetryableGeminiError(err)) {
        throw err;
      }
      if (attempt + 1 < maxAttempts) {
        console.warn('GEMINI_RETRY_BACKOFF', {
          attempt: attempt + 1,
          model: state.activeModel,
          serviceTier: state.activeTier,
          delayMs: 1500,
        });
        await sleepMs(1500);
      }
    }
  }

  if (!state.fellBack && state.activeModel !== fallbackModel) {
    console.warn('GEMINI_FALLBACK_MODEL', {
      fromModel: state.activeModel,
      toModel: fallbackModel,
      fromTier: state.activeTier,
      toTier: 'standard',
    });
    state.activeModel = fallbackModel;
    state.activeTier = 'standard';
    state.fellBack = true;

    return await interactionsApi.create({
      ...req,
      model: state.activeModel,
      service_tier: state.activeTier,
    });
  }

  throw lastError;
}

export async function runSchedulingAgent(params: {
  apiKey: string;
  model?: string;
  fallbackModel?: string;
  serviceTier?: string;
  timeoutMs?: number;
  hospitalTimezone?: string;
  previousInteractionId?: string | null;
  doctorId: string;
  channel: ChannelType;
  userMessage: string;
  toolHandlers: ToolHandlers;
  maxToolRounds?: number;
}): Promise<AgentRunResult> {
  const timeoutMs = params.timeoutMs ?? Number(process.env.GEMINI_TIMEOUT_MS ?? '25000');
  const serviceTier = params.serviceTier ?? process.env.GEMINI_SERVICE_TIER ?? 'standard';
  const timeZone = params.hospitalTimezone ?? process.env.HOSPITAL_TIMEZONE ?? 'America/Los_Angeles';
  const client = new GoogleGenAI({
    apiKey: params.apiKey,
    httpOptions: { timeout: timeoutMs },
  });
  const model = params.model ?? process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite';
  const fallbackModel =
    params.fallbackModel ??
    process.env.GEMINI_FALLBACK_MODEL ??
    (model === 'gemini-3.5-flash-lite' ? 'gemini-4-hydrogen' : 'gemini-3.5-flash-lite');
  const systemInstruction = buildSystemInstruction(params.channel, params.doctorId, timeZone);
  const maxRounds = params.maxToolRounds ?? 5;

  const interactionsApi = client.interactions as unknown as {
    create: (req: Record<string, unknown>) => Promise<InteractionResponse>;
  };

  const resilienceState = {
    activeModel: model,
    activeTier: serviceTier,
    fellBack: false,
  };

  let interaction: InteractionResponse;
  try {
    interaction = await createInteractionWithResilience(
      interactionsApi,
      {
        system_instruction: systemInstruction,
        tools: SCHEDULER_TOOL_DECLARATIONS,
        ...(params.previousInteractionId
          ? { previous_interaction_id: params.previousInteractionId }
          : {}),
        input: params.userMessage,
      },
      resilienceState,
      fallbackModel,
    );
  } catch (err: unknown) {
    // Si previous_interaction_id expiro o no es valido (error no-503), iniciar sesion nueva
    if (params.previousInteractionId && !isRetryableGeminiError(err)) {
      interaction = await createInteractionWithResilience(
        interactionsApi,
        {
          system_instruction: systemInstruction,
          tools: SCHEDULER_TOOL_DECLARATIONS,
          input: params.userMessage,
        },
        resilienceState,
        fallbackModel,
      );
    } else {
      throw err;
    }
  }

  for (let round = 0; round < maxRounds; round += 1) {
    const functionCalls = (interaction.steps ?? []).filter((step) => step.type === 'function_call');
    if (functionCalls.length === 0) {
      break;
    }

    const functionResults = [];
    for (const call of functionCalls) {
      const toolName = call.name ?? '';
      const args = call.arguments ?? {};
      let result: unknown;

      try {
        if (toolName === 'consultar_perfil_doctor') {
          result = await params.toolHandlers.consultar_perfil_doctor(
            args as { doctor_id: string },
          );
        } else if (toolName === 'buscar_bloques_disponibles') {
          result = await params.toolHandlers.buscar_bloques_disponibles(
            args as {
              doctor_id: string;
              procedimiento: string;
              fecha: string;
              turno_opcional?: ShiftType;
              hora_minima_inicio?: string;
            },
          );
        } else if (toolName === 'reservar_quirofano_y_habitacion') {
          result = await params.toolHandlers.reservar_quirofano_y_habitacion(
            args as {
              slot_id: string;
              fecha: string;
              datos_paciente: PacienteData;
            },
          );
        } else if (toolName === 'consultar_citas_agendadas') {
          result = await params.toolHandlers.consultar_citas_agendadas(
            args as {
              doctor_id: string;
              fecha?: string;
            },
          );
        } else if (toolName === 'reagendar_o_cancelar_reserva') {
          result = await params.toolHandlers.reagendar_o_cancelar_reserva(
            args as {
              accion: 'CANCELAR' | 'REAGENDAR';
              doctor_id: string;
              folio: string;
              motivo?: string;
              nuevo_slot_id?: string;
              nueva_fecha?: string;
            },
          );
        } else {
          result = { error: `Herramienta desconocida: ${toolName}` };
        }
      } catch (err: unknown) {
        result = { error: err instanceof Error ? err.message : 'Error ejecutando herramienta' };
      }

      functionResults.push({
        type: 'function_result',
        call_id: call.id,
        name: toolName,
        result,
      });
    }

    interaction = await createInteractionWithResilience(
      interactionsApi,
      {
        system_instruction: systemInstruction,
        tools: SCHEDULER_TOOL_DECLARATIONS,
        previous_interaction_id: interaction.id,
        input: functionResults,
      },
      resilienceState,
      fallbackModel,
    );
  }

  return {
    replyText:
      interaction.output_text?.trim() ||
      'Recibimos tu solicitud. Un coordinador del hospital confirmara tu horario en breve.',
    interactionId: interaction.id,
  };
}
