import { defineConfig } from 'vitest/config';
import base from './vitest.config';

// Vitest contracts live outside tests/unit; Playwright must not collect them.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['tests/integration/parserNeutralizationBoundary.spec.ts'],
    passWithNoTests: false,
  },
});
