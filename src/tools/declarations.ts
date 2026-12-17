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
];
