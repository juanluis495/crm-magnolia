import type { AuthContext } from '../modules/auth/types.js';

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
      rawBody?: Buffer;
    }
  }
}

export {};
