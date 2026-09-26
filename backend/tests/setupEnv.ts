import { applyTestEnv } from './testEnv.js';

// Se ejecuta en cada worker ANTES de importar el código (config/env.ts lee process.env al cargar).
applyTestEnv();
