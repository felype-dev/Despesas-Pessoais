import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  base: '/Despesas-Pessoais/',
  plugins: [
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'icons/*.png'],
      manifest: {
        name: 'Despesas Pessoais',
        short_name: 'Despesas',
        description: 'Controle de despesas pessoais e familiares com parcelados unificados e comprovantes.',
        lang: 'pt-BR',
        start_url: '/Despesas-Pessoais/',
        scope: '/Despesas-Pessoais/',
        display: 'standalone',
        orientation: 'portrait',
        theme_color: '#2563eb',
        background_color: '#0d0e11',
        icons: [
          {
            src: '/Despesas-Pessoais/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: '/Despesas-Pessoais/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: '/Despesas-Pessoais/icons/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable'
          }
        ]
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico}'],
        navigateFallback: '/Despesas-Pessoais/index.html',
        navigateFallbackDenylist: [/^\/api\//]
      }
    })
  ]
});
