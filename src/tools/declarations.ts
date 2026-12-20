export interface GeminiFunctionTool {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const SCHEDULER_TOOL_DECLARATIONS: GeminiFunctionTool[] = [
  {
    type: 'function',
    name: 'consultar_perfil_doctor',
    description:
      'Consulta el perfil del medico en DynamoDB (turno preferido MORNING o AFTERNOON, procedimientos configurados y datos generales). No expongas al usuario el nivel de impuntualidad ni el colchon interno.',
    parameters: {
      type: 'object',
      properties: {
        doctor_id: {
          type: 'string',
          description: 'Identificador unico del doctor en el sistema.',
        },
      },
      required: ['doctor_id'],
    },
  },
  {
    type: 'function',
    name: 'buscar_bloques_disponibles',
    description:
      'Consulta la disponibilidad real en tiempo real en AWS DynamoDB para un procedimiento y fecha dados. Calcula en backend quirofanos, habitaciones postoperatorias, duraciones y crea bloqueos temporales (locks de 5 minutos).',
    parameters: {
      type: 'object',
      properties: {
        doctor_id: {
          type: 'string',
          description: 'Identificador unico del doctor.',
        },
        procedimiento: {
          type: 'string',
          description: 'Slug o nombre del procedimiento quirurgico solicitado.',
        },
        fecha: {
          type: 'string',
          description: 'Fecha deseada en formato YYYY-MM-DD.',
        },
        turno_opcional: {
          type: 'string',
          enum: ['MORNING', 'AFTERNOON'],
          description: 'Turno solicitado explicitamente si el usuario pide manana o tarde; omitir para usar el turno preferido del doctor.',
        },
        hora_minima_inicio: {
          type: 'string',
          description: 'Hora minima opcional de inicio publico en formato HH:mm (ej. "09:30"). Usar para encadenar una segunda cirugia contigua despues de que termina la primera + 30 min de margen.',
        },
      },
      required: ['doctor_id', 'procedimiento', 'fecha'],
    },
  },
  {
    type: 'function',
    name: 'reservar_quirofano_y_habitacion',
    description:
      'Confirma de forma atomica un slot_id previamente bloqueado, elimina su TTL temporal y sincroniza las citas publicas en los calendarios de GoHighLevel.',
    parameters: {
      type: 'object',
      properties: {
        slot_id: {
          type: 'string',
          description: 'Identificador del bloque devuelto por buscar_bloques_disponibles.',
        },
        fecha: {
          type: 'string',
          description: 'Fecha de la cirugia en formato YYYY-MM-DD.',
        },
        datos_paciente: {
          type: 'object',
          properties: {
            nombre: {
              type: 'string',
              description: 'Nombre completo del paciente.',
            },
            telefono: {
              type: 'string',
              description: 'Telefono de contacto del paciente (opcional).',
            },
            email: {
              type: 'string',
              description: 'Correo electronico del paciente (opcional).',
            },
            notas: {
              type: 'string',
              description: 'Notas administrativas adicionales (opcional).',
            },
          },
          required: ['nombre'],
        },
      },
      required: ['slot_id', 'fecha', 'datos_paciente'],
    },
  },
  {
    type: 'function',
    name: 'consultar_citas_agendadas',
    description:
      'Consulta todas las reservas confirmadas y aun vigentes del doctor en DynamoDB. Usar cuando el usuario pregunte por sus citas, cirugias agendadas o reservas existentes. No expone colchones internos ni tiempos ocultos de sanitizacion.',
    parameters: {
      type: 'object',
      properties: {
        doctor_id: {
          type: 'string',
          description: 'Identificador unico del doctor.',
        },
        fecha: {
          type: 'string',
          description: 'Fecha opcional en formato YYYY-MM-DD para filtrar citas de un dia especifico; omitir para listar todas las citas vigentes futuras.',
        },
      },
      required: ['doctor_id'],
    },
  },
];
