import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Builds the phone PWA into worker/public so the relay Worker serves it (same origin, no CORS).
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [react()],
  build: { outDir: fileURLToPath(new URL('../../worker/public', import.meta.url)), emptyOutDir: true },
})
