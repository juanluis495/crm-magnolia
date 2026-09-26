import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./tests/globalSetup.ts'],
    setupFiles: ['./tests/setupEnv.ts'],
    include: ['tests/**/*.test.ts'],
    // Las pruebas de integración comparten una base de datos: se ejecutan en serie.
    fileParallelism: false,
    // "threads": con "forks" + cobertura V8 en Windows el proceso hijo fallaba de forma
    // intermitente (0xC0000409). Un solo worker reutilizado además acelera la suite.
    pool: 'threads',
    isolate: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/server.ts', 'src/db/seed.ts', 'src/scripts/**', 'src/types/**'],
      reporter: ['text-summary', 'text', 'html'],
      // RNF9: cobertura mínima del 70% en el backend.
      thresholds: { lines: 70, statements: 70, functions: 70 },
    },
  },
});
