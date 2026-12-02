import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    babel({ presets: [reactCompilerPreset()] })
  ],
  server: process.env.FORTIGET_API_URL
    ? {
        proxy: {
          '/api': {
            target: process.env.FORTIGET_API_URL,
            changeOrigin: true,
          },
        },
      }
    : undefined,
  test: {
    environment: 'jsdom',
    coverage: {
      include: ['src/App.tsx', 'src/main.tsx'],
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100,
      },
    },
  },
})
