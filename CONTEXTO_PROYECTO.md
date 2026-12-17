# Especificación Técnica de Proyecto: Sistema Inteligente de Agenda de Quirófanos

## 1. Contexto y Objetivo del Sistema
Sistema automatizado **omnicanal** para gestionar reservas de quirófanos y habitaciones de cuidados postoperatorios para médicos especialistas externos. Las asistentes administrativas o médicos solicitan cirugías a través de cualquiera de los canales integrados en **GoHighLevel** (**WhatsApp, Correo Electrónico, Instagram DM, Facebook Messenger y SMS**), y el sistema valida disponibilidad cruzada, tiempos dinámicos por médico y colchones de impuntualidad antes de confirmar.

### Principio Rector de Arquitectura
* **Separación estricta entre Capa Semántica y Motor Determinista:**
  * **Google AI Studio (Gemini Flash / Flash-Lite):** Únicamente interpreta lenguaje natural, extrae entidades y ejecuta *Function Calling*. **Prohibido** calcular horarios o disponibilidad dentro del LLM.
  * **AWS Serverless (Lambda + DynamoDB):** Única fuente de verdad en tiempo real. Ejecuta toda la matemática de tiempos, cruces de recursos, bloqueos temporales (*locks*) y consolidación. Es **agnóstico al canal** de mensajería.
  * **GoHighLevel (GHL):** Hub omnicanal de entrada/salida (**WhatsApp, Email, Instagram, Messenger y SMS** vía Conversations API v2), CRM de médicos/asistentes y **espejo visual** de calendarios públicos.

---

## 2. Stack Tecnológico Definido (Opción A — 100% Serverless)
* **NO usar Amazon RDS / SQL ni Amazon API Gateway.**
* **Entrada de Webhooks:** `AWS Lambda Function URL` (HTTPS directo) validada mediante header secreto `x-webhook-secret` comparado contra variable de entorno `GHL_WEBHOOK_SECRET`.
* **Cómputo:** `AWS Lambda` (Node.js / TypeScript o Python).
* **Base de Datos Principal (OLTP):** `Amazon DynamoDB` (Modo On-Demand) con **DynamoDB Streams** habilitado (`NEW_AND_OLD_IMAGES`) y **TTL** activo para bloqueos temporales.
* **Agente IA:** `Google AI Studio` (SDK oficial de Gemini, modelo `gemini-2.5-flash` o `flash-lite` con *Function Calling* y `low` thinking).
* **CRM y Mensajería Omnicanal:** `GoHighLevel (GHL)` Conversations API v2 + Workflows (soporte para `WHATSAPP`, `EMAIL`, `IG`, `FB`, `SMS`).
* **Analítica Asíncrona (OLAP):** `DynamoDB Streams` → `Lambda` → `Amazon S3` (Datalake) + `Amazon Athena` / `Google Sheets`.

---

## 3. Reglas de Negocio y Fórmulas Exactas

### A. Duración Quirúrgica Variable
Cada procedimiento tiene una duración estándar que se ajusta según el historial del especialista:
$$\text{Tiempo\_Cirugia} = \lceil \text{Tiempo\_Base\_Procedimiento} \times \text{Multiplicador\_Doctor} \rceil$$
*(Redondear siempre al múltiplo de 5 o 15 minutos superior según configuración del hospital).*

### B. Colchón de Impuntualidad ("Impuesto Invisible" / Doble Horario)
El sistema maneja dos ventanas temporales distintas para la misma reserva:
1. **Hora Pública (Confirmada al médico/asistente y visible en GHL):**
   * Inicio: `inicio_cirugia`
   * Fin: `inicio_cirugia + Tiempo_Cirugia`
2. **Bloqueo Real en Quirófano (Oculto en DynamoDB):**
   * Inicio Real: `inicio_cirugia - Colchon_Impuntualidad`
   * Fin Real: `inicio_cirugia + Tiempo_Cirugia + Tiempo_Sanitizacion`

**Tabla de Niveles de Impuntualidad:**
* `Nivel 0` (Puntual): `0 min`
* `Nivel 1` (Leve): `20 min`
* `Nivel 2` (Moderado): `45 min`
* `Nivel 3` (Severo): `60 min`

### C. Validación de Recurso Dual Condicional (`requiere_habitacion`)
* **Si `requiere_habitacion === false` (Procedimiento ambulatorio):**
  * Validar únicamente disponibilidad ininterrumpida de al menos un quirófano apto en `[Inicio_Real, Fin_Real]`.
* **Si `requiere_habitacion === true` (Requiere recuperación/hospitalización):**
  * Condición binaria estricta **AND**:
    1. Quirófano libre durante todo `[Inicio_Real, Fin_Real]`.
    2. Cama/Habitación de recuperación libre durante `[ingreso_habitacion, salida_habitacion]`, donde:
       * `ingreso_habitacion = inicio_cirugia + Tiempo_Cirugia`
       * `salida_habitacion = ingreso_habitacion + Estancia_Promedio_Recuperacion`

### D. Turnos Operativos y Fallback
El turno preferido (`MORNING` o `AFTERNOON`) está guardado en el perfil del doctor (no viene necesariamente en el mensaje entrante):
* **Turno Mañana (`MORNING`):** `07:00` a `14:00` hrs.
* **Turno Tarde (`AFTERNOON`):** `14:00` a `21:00` hrs.
* El algoritmo busca primero dentro del turno preferido del doctor (validando que el bloque real quepa completo). Si no hay espacio disponible, ejecuta un *fallback* buscando en el turno alterno y lo reporta al agente.

### E. Control de Concurrencia (*Locks* Temporales)
* Al ofrecer horarios disponibles al asistente por el canal de origen, Lambda crea un ítem de bloqueo temporal en DynamoDB con atributo `ttl = now_epoch + 300` (5 minutos).
* Si dos asistentes solicitan el mismo bloque simultáneamente, usar `ConditionExpression: "attribute_not_exists(PK)"` para garantizar atomicidad.

---

## 4. Diseño de Base de Datos en Amazon DynamoDB (Single-Table Design)

Nombre sugerido de tabla: `HospitalQuirurgicoProd`
* **Primary Key:** `PK` (Partition Key, String) y `SK` (Sort Key, String).
* **TTL Attribute:** `ttl` (Number, Epoch seconds).
* **DynamoDB Streams:** Habilitado con `StreamViewType: NEW_AND_OLD_IMAGES`.

### Entidades y Patrones de Acceso

| Entidad | `PK` | `SK` | Atributos Clave |
| :--- | :--- | :--- | :--- |
| **Catálogo Quirófanos** | `CONFIG#QUIROFANOS` | `OR#<id>` (ej. `OR#Q1`) | `nombre`, `activo` (bool), `equipamiento` (list), `ghl_calendar_id` |
| **Catálogo Habitaciones** | `CONFIG#HABITACIONES` | `ROOM#<id>` (ej. `ROOM#H01`) | `nombre`, `activo` (bool), `tipo`, `ghl_calendar_id` |
| **Catálogo Procedimientos** | `CONFIG#PROCEDIMIENTOS` | `PROC#<slug>` | `nombre`, `tiempo_base_min`, `sanitizacion_min`, `requiere_habitacion` (bool), `estancia_recuperacion_min` |
| **Perfil Médico** | `DOCTOR#<doctor_id>` | `PROFILE` | `nombre`, `turno_preferido` (`MORNING`\|`AFTERNOON`), `nivel_impuntualidad` (0-3), `multiplicadores` (map por proc), `telefonos_asistentes` (list), `emails_asistentes` (list), `ghl_contact_ids` (list) |
| **Índice Omnicanal de Identidad** | `GHL_CONTACT#<contact_id>` / `PHONE#<e164>` / `EMAIL#<lower>` | `DOCTOR_REF` | `doctor_id` (lookup O(1) al recibir webhook de GHL desde WhatsApp, Email, IG, Messenger o SMS; `GHL_CONTACT#` es la clave primaria omnicanal) |
| **Ocupación / Agenda Diaria** | `DATE#<YYYY-MM-DD>` | `BOOK#<OR_ID>#<HH:mm>#<slot_id>` | `estado` (`LOCKED`\|`CONFIRMED`\|`COMPLETED`\|`CANCELLED`), `canal_origen` (`WHATSAPP`\|`EMAIL`\|`IG`\|`FB`\|`SMS`), `doctor_id`, `procedimiento`, `hora_publica_inicio`, `hora_publica_fin`, `bloqueo_real_inicio`, `bloqueo_real_fin`, `habitacion_id` (opcional), `hab_inicio`, `hab_fin`, `paciente` (map), `ttl` (solo si `LOCKED`), **6 timestamps analíticos** |
| **Idempotencia Webhooks** | `IDEMPOTENCY#<message_id>` | `GHL_MSG` | `processed_at`, `canal_origen`, `ttl` (600s) |
| **Log de Rechazos (BI)** | `LOG_RECHAZO#<YYYY-MM>` | `TS#<ISO_TIMESTAMP>#<uuid>` | `doctor_id`, `procedimiento`, `fecha_solicitada`, `canal_origen`, `motivo` (`SIN_QUIROFANO`\|`SIN_HABITACION`) |

---

## 5. Flujo Operativo End-to-End y Contratos de Herramientas

### Secuencia de Ejecución
1. **Webhook Omnicanal GHL → Lambda Function URL:** GHL envía el payload del mensaje entrante (`WHATSAPP`, `EMAIL`, `IG`, `FB` o `SMS`). Lambda valida `x-webhook-secret`, verifica idempotencia por `message_id`, normaliza el mensaje (limpia HTML si es correo, extrae `channel`, `contactId`, `conversationId`, `subject?`) y resuelve el `doctor_id` en orden de prioridad: `GHL_CONTACT#<contact_id>` → `PHONE#<telefono>` → `EMAIL#<correo>`.
2. **Orquestación con Gemini (Google AI Studio):** Lambda envía el historial reciente de la conversación + contexto del doctor (`doctor_id` identificado) + `canal_origen` (para ajustar tono y extensión de respuesta) al agente en Gemini con las 3 declaraciones de funciones.
3. **Ejecución de Herramientas (Function Calling):**
   * `consultar_perfil_doctor(doctor_id)`: Devuelve turno preferido, nivel de impuntualidad y multiplicadores.
   * `buscar_bloques_disponibles(doctor_id, procedimiento, fecha, turno_opcional)`: Lambda hace un solo `Query` en DynamoDB (`PK = DATE#<fecha>`), calcula en memoria los huecos libres de los 4 quirófanos + habitaciones (si `requiere_habitacion == true`), crea *locks* de 5 min (`ttl`) para las mejores opciones (ej. top 3 horarios) y retorna los `slot_id`. Si no hay cupo, escribe en `LOG_RECHAZO#<YYYY-MM>`.
   * `reservar_quirofano_y_habitacion(slot_id, datos_paciente)`: Verifica que el *lock* siga vigente, actualiza atómicamente el registro a `CONFIRMED` (eliminando el atributo `ttl`), crea las citas públicas en los calendarios de GHL (quirófano y habitación si aplica) y retorna el folio de confirmación.
4. **Respuesta Omnicanal (GHL Conversations API v2):** Gemini redacta la respuesta adaptada al canal (breve/conversacional para WhatsApp, SMS, IG y Messenger; estructurada con asunto/HTML para Correo) y Lambda responde por el **mismo canal de origen** en GHL.

---

## 6. Requisitos de Captura Analítica (Obligatorio desde Fase 2)
Para alimentar el pipeline asíncrono (`DynamoDB Streams` → `Lambda` → `S3/Athena` y `Google Sheets`), el esquema de una reserva confirmada debe contemplar `canal_origen` y los **6 timestamps del ciclo de vida**:
1. `ts_solicitud` (ISO timestamp recepción del mensaje en GHL)
2. `hora_agendada_publica` (ISO timestamp inicio confirmado)
3. `hora_llegada_real_doctor` (registrado por admisión/enfermería)
4. `hora_inicio_cirugia` (primer corte / anestesia)
5. `hora_fin_cirugia` (salida de sala)
6. `hora_liberacion_quirofano` (fin de asepsia) y `hora_egreso_habitacion` (alta de recuperación)

---

## 7. Estructura de Carpetas Sugerida para el Repositorio
```text
├── infra/                  # IaC (AWS SAM / Serverless Framework / Terraform) para DynamoDB + Lambda Function URL + Streams
├── src/
│   ├── handlers/
│   │   ├── webhookGhl.ts   # Entrypoint Function URL (auth, idempotencia, routing)
│   │   └── streamWorker.ts # Procesador DynamoDB Streams (alertas efecto dominó + export S3/Sheets)
│   ├── services/
│   │   ├── geminiAgent.ts  # Cliente Google AI Studio + loop de Function Calling
│   │   ├── scheduler.ts    # Algoritmo determinista de cruce (quirófanos, habitaciones, buffers, locks)
│   │   ├── dynamoRepo.ts   # Queries y transacciones atómicas en DynamoDB
│   │   └── ghlClient.ts    # Creación de citas en calendarios GHL y actualización de Custom Objects
│   ├── tools/
│   │   └── declarations.ts # Schemas JSON de las 3 herramientas para Gemini
│   └── types/
│       └── domain.ts       # Interfaces TypeScript (Doctor, Procedimiento, Reserva, Slot)
├── tests/
│   ├── scheduler.test.ts   # Pruebas unitarias de cruce dual, impuntualidad Nivel 0-3 y fallback de turnos
│   └── concurrency.test.ts # Simulación de race conditions sobre locks TTL
└── .env.example            # GHL_WEBHOOK_SECRET, GHL_API_KEY, GEMINI_API_KEY, DYNAMO_TABLE_NAME
```
