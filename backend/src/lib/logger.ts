import pino from 'pino';
import { env } from '../config/env.js';

/**
 * Logger estructurado. Se redactan cabeceras y campos que pueden contener
 * credenciales o datos personales para que nunca lleguen a los logs.
 */
export const logger = pino({
  level: env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL,
  base: { service: 'magnolia-crm' },
  redact: {
    paths: [
      'req.headers.cookie',
      'req.headers.authorization',
      'req.headers["x-csrf-token"]',
      'req.headers["x-hub-signature-256"]',
      'res.headers["set-cookie"]',
      '*.password',
      '*.newPassword',
      '*.currentPassword',
      '*.rut',
      '*.token',
      '*.code',
      '*.secret',
      '*.access_token',
    ],
    censor: '[REDACTED]',
  },
});
