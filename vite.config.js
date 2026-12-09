import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const API_PORT = process.env.PORT || 3002

export default defineConfig({
  plugins: [react()],
  base: '/mission-command-center/',
  server: {
    port: 5173,
    // This computer only: the proxy below would make network visitors look local to the API
    host: 'localhost',
    // The API trusts this exact port, so fail clearly instead of moving to the next one
    strictPort: true,
    proxy: {
      '/api': {
        target: `http://localhost:${API_PORT}`,
        changeOrigin: true,
      },
      '/terminal': {
        target: `ws://localhost:${API_PORT}`,
        changeOrigin: true,
        ws: true,
        timeout: 0,
        proxyTimeout: 0,
      },
    },
  },
})
