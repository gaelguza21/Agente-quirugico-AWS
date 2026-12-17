import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { AttributeValue, DynamoDBStreamEvent } from 'aws-lambda';

// Cliente S3 inicializado fuera del handler para reutilizacion de contenedor Lambda
const s3Client = new S3Client({
  region: process.env.AWS_REGION ?? 'us-east-1',
});

function unmarshallValue(attr: AttributeValue): unknown {
  if (attr.S !== undefined) return attr.S;
  if (attr.N !== undefined) return Number(attr.N);
  if (attr.BOOL !== undefined) return attr.BOOL;
  if (attr.NULL) return null;
  if (attr.L !== undefined) return attr.L.map(unmarshallValue);
  if (attr.M !== undefined) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(attr.M)) {
      out[k] = unmarshallValue(v);
    }
    return out;
  }
  return undefined;
}

function unmarshallImage(image?: Record<string, AttributeValue>): Record<string, unknown> | null {
  if (!image) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(image)) {
    out[k] = unmarshallValue(v);
  }
  return out;
}

export const handler = async (event: DynamoDBStreamEvent): Promise<void> => {
  const bucketName = process.env.DATALAKE_BUCKET_NAME;

  for (const record of event.Records) {
    const newItem = unmarshallImage(record.dynamodb?.NewImage);
    const oldItem = unmarshallImage(record.dynamodb?.OldImage);
    const pk = String(newItem?.PK ?? oldItem?.PK ?? '');
    const sk = String(newItem?.SK ?? oldItem?.SK ?? '');

    const isBooking = pk.startsWith('DATE#') && sk.startsWith('BOOK#');
    const isRejection = pk.startsWith('LOG_RECHAZO#');

    if (!isBooking && !isRejection) {
      continue;
    }

    // Exportar eventos relevantes a S3 en formato particionado para Amazon Athena
    if (bucketName) {
      const now = new Date();
      const year = now.getUTCFullYear();
      const month = String(now.getUTCMonth() + 1).padStart(2, '0');
      const day = String(now.getUTCDate()).padStart(2, '0');
      const prefix = isBooking ? 'bookings' : 'rejections';
      const key = `${prefix}/year=${year}/month=${month}/day=${day}/${record.eventID ?? Date.now()}.json`;

      const analyticsEvent = {
        event_id: record.eventID,
        event_name: record.eventName,
        captured_at: now.toISOString(),
        pk,
        sk,
        new_image: newItem,
        old_image: oldItem,
      };

      await s3Client.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Key: key,
          Body: JSON.stringify(analyticsEvent),
          ContentType: 'application/json',
        }),
      );
    }

    // Alerta basica de efecto domino si la cirugia excede su hora publica de fin
    if (
      isBooking &&
      newItem &&
      typeof newItem.hora_fin_cirugia === 'string' &&
      typeof newItem.hora_publica_fin === 'string' &&
      newItem.hora_fin_cirugia.slice(11, 16) > newItem.hora_publica_fin
    ) {
      console.warn('ALERTA_EFECTO_DOMINO', {
        pk,
        sk,
        quirofano_id: newItem.quirofano_id,
        doctor_id: newItem.doctor_id,
        hora_publica_fin: newItem.hora_publica_fin,
        hora_fin_cirugia: newItem.hora_fin_cirugia,
      });
    }
  }
};
