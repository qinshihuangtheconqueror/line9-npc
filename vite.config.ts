import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(rootDir, 'web'),
  build: {
    outDir: path.resolve(rootDir, 'dist/public'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: path.resolve(rootDir, 'web/index.html'),
      },
    },
  },
  server: {
    port: 5174,
    proxy: {
      '/api': 'http://127.0.0.1:3200',
      '/sfx': 'http://127.0.0.1:3200',
      '/health': 'http://127.0.0.1:3200',
      '/ws': {
        target: 'ws://127.0.0.1:3200',
        ws: true,
      },
    },
  },
});
