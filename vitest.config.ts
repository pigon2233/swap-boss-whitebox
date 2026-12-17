// Vitest 設定：白盒骨架（T-01）。單元測試置於 tests/。
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
  },
});