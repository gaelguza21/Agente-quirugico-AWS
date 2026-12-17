import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import type {
  DoctorProfile,
  HabitacionConfig,
  ProcedimientoConfig,
  QuirofanoConfig,
} from '../src/types/domain.js';

/**
 * Script de carga inicial (seed) del catalogo en Amazon DynamoDB (Single-Table Design).
 * Uso (una vez desplegado el stack en AWS):
 *   $env:DYNAMO_TABLE_NAME="ia-quirurgica-dev-HospitalQuirurgico"
 *   npm.cmd run seed
 */

export const QUIROFANOS_SEED: QuirofanoConfig[] = [
  {
    id: 'Q1',
    nombre: 'Quirofano 1',
    activo: true,
    equipamiento: ['general', 'laparoscopia'],
    ghl_calendar_id: 'Fq6chBL80lDSZnXArmjV',
  },
  {
    id: 'Q2',
    nombre: 'Quirofano 2',
    activo: true,
    equipamiento: ['general', 'laparoscopia'],
    ghl_calendar_id: '8AFhkv67PQIId3TVu8pF',
  },
  {
    id: 'Q3',
    nombre: 'Quirofano 3',
    activo: true,
    equipamiento: ['general'],
    ghl_calendar_id: '2pkdvQIhhZA4LJ8h4dt2',
  },
  {
    id: 'Q4',
    nombre: 'Quirofano 4',
    activo: true,
    equipamiento: ['general'],
    ghl_calendar_id: 'doY3v9Ssh2vjIDKod7tk',
  },
];

export const HABITACIONES_SEED: HabitacionConfig[] = [
  { id: 'H01', nombre: 'Habitacion 1', activo: true, tipo: 'recuperacion', ghl_calendar_id: 'DTSt7uUIGijyfzmf3xHn' },
  { id: 'H02', nombre: 'Habitacion 2', activo: true, tipo: 'recuperacion', ghl_calendar_id: 'Ekd5cNCivDBPNbMXRQRI' },
  { id: 'H03', nombre: 'Habitacion 3', activo: true, tipo: 'recuperacion', ghl_calendar_id: 'GCVbSb1TgV90rCH9L0Za' },
  { id: 'H04', nombre: 'Habitacion 4', activo: true, tipo: 'recuperacion', ghl_calendar_id: 'A2ZQ1sFU9kaNJqnRA0yh' },
  { id: 'H05', nombre: 'Habitacion 5', activo: true, tipo: 'recuperacion', ghl_calendar_id: 'KqpvCAdkF4OtU8bukYif' },
  { id: 'H06', nombre: 'Habitacion 6', activo: true, tipo: 'recuperacion', ghl_calendar_id: 'nUFxKrA4lMpGEyFL5Fjs' },
  { id: 'H07', nombre: 'Habitacion 7', activo: true, tipo: 'recuperacion', ghl_calendar_id: 'RMABk0bJ0ON6HiGJNUeb' },
  { id: 'H08', nombre: 'Habitacion 8', activo: true, tipo: 'recuperacion', ghl_calendar_id: '3qA3I4BRJQwdki3G7uRf' },
  { id: 'H09', nombre: 'Habitacion 9', activo: true, tipo: 'recuperacion', ghl_calendar_id: 'FjVALJj1ALdlxCyzd8gV' },
  { id: 'H10', nombre: 'Habitacion 10', activo: true, tipo: 'recuperacion', ghl_calendar_id: 'yME52kG3SshfM4uEvPWJ' },
  { id: 'H11', nombre: 'Habitacion 11', activo: true, tipo: 'recuperacion', ghl_calendar_id: 'HUBQigte3QNPBo7AQEep' },
  { id: 'H12', nombre: 'Habitacion 12', activo: true, tipo: 'recuperacion', ghl_calendar_id: '1vRERgXtSxMR23L0fiG9' },
];

// Procedimientos base de ejemplo (ajustar tiempos segun catalogo real del hospital)
export const PROCEDIMIENTOS_SEED: ProcedimientoConfig[] = [
  {
    slug: 'manga-gastrica',
    nombre: 'Manga Gastrica',
    tiempo_base_min: 90,
    sanitizacion_min: 30,
    requiere_habitacion: true,
    estancia_recuperacion_min: 240,
  },
  {
    slug: 'bypass-gastrico',
    nombre: 'Bypass Gastrico',
    tiempo_base_min: 120,
    sanitizacion_min: 30,
    requiere_habitacion: true,
    estancia_recuperacion_min: 360,
  },
  {
    slug: 'colecistectomia-laparoscopica',
    nombre: 'Colecistectomia Laparoscopica',
    tiempo_base_min: 75,
    sanitizacion_min: 30,
    requiere_habitacion: true,
    estancia_recuperacion_min: 180,
  },
  {
    slug: 'procedimiento-ambulatorio',
    nombre: 'Procedimiento Ambulatorio Menor',
    tiempo_base_min: 45,
    sanitizacion_min: 20,
    requiere_habitacion: false,
    estancia_recuperacion_min: 0,
  },
];

// Doctor de prueba inicial (reemplazar telefonos/emails/ghl_contact_ids con datos reales)
export const DOCTORES_SEED: DoctorProfile[] = [
  {
    doctor_id: 'doc-demo-01',
    nombre: 'Dr. Demo Especialista',
    turno_preferido: 'MORNING',
    nivel_impuntualidad: 1,
    multiplicadores: {
      'manga-gastrica': 1.0,
      'bypass-gastrico': 1.1,
      'colecistectomia-laparoscopica': 1.0,
    },
    telefonos_asistentes: [],
    emails_asistentes: [],
    ghl_contact_ids: [],
  },
];

async function runSeed(): Promise<void> {
  const tableName = process.env.DYNAMO_TABLE_NAME;
  const region = process.env.AWS_REGION ?? 'us-east-1';

  if (!tableName) {
    throw new Error('Define la variable de entorno DYNAMO_TABLE_NAME antes de ejecutar seed.');
  }

  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }), {
    marshallOptions: { removeUndefinedValues: true },
  });

  let written = 0;

  for (const or of QUIROFANOS_SEED) {
    await client.send(
      new PutCommand({
        TableName: tableName,
        Item: { PK: 'CONFIG#QUIROFANOS', SK: `OR#${or.id}`, ...or },
      }),
    );
    written += 1;
  }

  for (const room of HABITACIONES_SEED) {
    await client.send(
      new PutCommand({
        TableName: tableName,
        Item: { PK: 'CONFIG#HABITACIONES', SK: `ROOM#${room.id}`, ...room },
      }),
    );
    written += 1;
  }

  for (const proc of PROCEDIMIENTOS_SEED) {
    await client.send(
      new PutCommand({
        TableName: tableName,
        Item: { PK: 'CONFIG#PROCEDIMIENTOS', SK: `PROC#${proc.slug}`, ...proc },
      }),
    );
    written += 1;
  }

  for (const doc of DOCTORES_SEED) {
    await client.send(
      new PutCommand({
        TableName: tableName,
        Item: { PK: `DOCTOR#${doc.doctor_id}`, SK: 'PROFILE', ...doc },
      }),
    );
    written += 1;

    for (const contactId of doc.ghl_contact_ids ?? []) {
      await client.send(
        new PutCommand({
          TableName: tableName,
          Item: { PK: `GHL_CONTACT#${contactId}`, SK: 'DOCTOR_REF', doctor_id: doc.doctor_id },
        }),
      );
      written += 1;
    }

    for (const phone of doc.telefonos_asistentes) {
      await client.send(
        new PutCommand({
          TableName: tableName,
          Item: { PK: `PHONE#${phone.trim()}`, SK: 'DOCTOR_REF', doctor_id: doc.doctor_id },
        }),
      );
      written += 1;
    }

    for (const email of doc.emails_asistentes ?? []) {
      await client.send(
        new PutCommand({
          TableName: tableName,
          Item: { PK: `EMAIL#${email.trim().toLowerCase()}`, SK: 'DOCTOR_REF', doctor_id: doc.doctor_id },
        }),
      );
      written += 1;
    }
  }

  console.log(`Seed completado en tabla "${tableName}" (${region}): ${written} items escritos.`);
}

runSeed().catch((err: unknown) => {
  console.error('Error ejecutando seed:', err);
  process.exit(1);
});
