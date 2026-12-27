import { defineConfig } from 'vite'

// Tauri expects a fixed port; fail if that port is not available. The built assets go to ../dist
// (frontendDist in tauri.conf.json).
const host = process.env.TAURI_DEV_HOST
export default defineConfig(async () => ({
  clearScreen: false,
  server: { port: 5017, strictPort: true, host: host || false, hmr: host ? { protocol: 'ws', host, port: 5018 } : undefined },
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: process.env.TAURI_ENV_PLATFORM === 'windows' ? 'chrome105' : 'safari13',
    minify: !process.env.TAURI_ENV_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
}))
