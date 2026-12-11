import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': 'http://localhost:3000',
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.js'],
    include: ['test/**/*.test.{js,jsx}'],
    restoreMocks: true,
    // At most three test workers: each holds a jsdom, and one per CPU can exhaust the memory of a
    // small machine (README "Tests").
    maxWorkers: 3,
    // `--coverage` (CI) measures every file under src/, tested or not.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{js,jsx}'],
      reporter: ['text-summary', 'json', 'json-summary'],
    },
  },
});
