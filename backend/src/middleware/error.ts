import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/**
 * Manejo centralizado de errores: respuestas uniformes y sin filtrar detalles
 * internos (stack traces, SQL) al cliente (OWASP A05 / A09).
 */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) return;

  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Los datos enviados no son válidos.',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
    return;
  }

  if (err instanceof AppError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }

  const e = err as { type?: string; code?: string; status?: number };
  if (e?.type === 'entity.too.large') {
    res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'La solicitud es demasiado grande.' } });
    return;
  }
  if (e?.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'INVALID_JSON', message: 'JSON mal formado.' } });
    return;
  }
  // Errores de PostgreSQL conocidos
  if (e?.code === '22P02') {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Identificador inválido.' } });
    return;
  }
  if (e?.code === '23505') {
    res.status(409).json({ error: { code: 'DUPLICATE', message: 'El registro ya existe.' } });
    return;
  }
  if (e?.code === '23514' || e?.code === '23502') {
    res.status(400).json({ error: { code: 'CONSTRAINT', message: 'Los datos no cumplen las reglas del sistema.' } });
    return;
  }

  logger.error({ err, method: req.method, path: req.path }, 'Error no controlado');
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Ocurrió un error interno. Intenta nuevamente.' } });
}
