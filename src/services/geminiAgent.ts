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
  }) => Promise<unknown>;
  reservar_quirofano_y_habitacion: (args: {
    slot_id: string;
    fecha: string;
    datos_paciente: PacienteData;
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
    '3. NUNCA reveles ni menciones niveles de impuntualidad, colchones internos ni tiempos ocultos de sanitizacion. Muestra unicamente las horas publicas (hora_publica_inicio y hora_publica_fin).',
    '4. Cuando buscar_bloques_disponibles use fallback de turno (uso_fallback_turno=true), indicalo amablemente aclarando que no hubo espacio en su turno habitual y ofrece las alternativas encontradas.',
    '5. Antes de llamar a reservar_quirofano_y_habitacion, asegurate de tener el slot_id elegido y al menos el nombre completo del paciente.',
    '6. Si reservar_quirofano_y_habitacion devuelve confirmado=false (por expiracion de lock o porque el horario fue ocupado manualmente por coordinacion), llama INMEDIATAMENTE a buscar_bloques_disponibles para la misma fecha antes de responder, y en UN SOLO mensaje explica brevemente que ese horario ya no estuvo disponible junto con las nuevas opciones apartadas.',
    `7. ${channelStyle}`,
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

    const functionResults = await Promise.all(
      functionCalls.map(async (call) => {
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
          } else {
            result = { error: `Herramienta desconocida: ${toolName}` };
          }
        } catch (err: unknown) {
          result = { error: err instanceof Error ? err.message : 'Error ejecutando herramienta' };
        }

        return {
          type: 'function_result',
          call_id: call.id,
          name: toolName,
          result,
        };
      }),
    );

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
