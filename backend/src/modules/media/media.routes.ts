import { Router } from 'express';
import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import { can, requireAuth, requirePermission } from '../../middleware/auth.js';
import { auditReq } from '../audit/audit.service.js';
import { findMediaFile, readMedia } from './media.service.js';

/** Entrega de adjuntos descifrados, solo a usuarios con acceso al lead, siempre auditado. */
export const mediaRouter = Router();
mediaRouter.use(requireAuth(), requirePermission('inbox:read', 'leads:read_derived'));

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/amr': 'amr',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'application/pdf': 'pdf',
};

mediaRouter.get('/:id', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const file = await findMediaFile(id);
  // El odontólogo solo accede a adjuntos de leads derivados (misma regla que la ficha).
  const allowed = file && (can(req, 'inbox:read') || (can(req, 'leads:read_derived') && file.lead_status === 'cita_agendada'));
  if (!file || !allowed) throw notFound('Adjunto no encontrado');

  const data = await readMedia(file);
  await auditReq(req, 'media.view', 'lead', file.lead_id, { mediaId: file.id, contentType: file.content_type });

  const inline = file.content_type !== 'application/pdf';
  res.set({
    'Content-Type': file.content_type,
    'Content-Length': String(data.length),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="adjunto-${file.id.slice(0, 8)}.${EXT[file.content_type] ?? 'bin'}"`,
    'Cache-Control': 'private, no-store',
    // Aunque el archivo fuera malicioso, no puede ejecutar código ni cargar recursos.
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  res.end(data);
});
