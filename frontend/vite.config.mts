import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const isAnalyze = process.env.ANALYZE === 'true';

import crypto from 'crypto';

/**
 * Custom Vite plugin that sets Content-Security-Policy header during development.
 * It generates a unique nonce per request for inline scripts.
 * In production build, it injects a placeholder for the nonce that Nginx replaces.
 */
function cspPlugin(): Plugin {
  return {
    name: 'csp-plugin',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const nonce = crypto.randomBytes(16).toString('base64');
        (req as any).cspNonce = nonce;
        
        const scriptSrc = "'self' 'nonce-" + nonce + "' 'strict-dynamic'";
        const connectSrc = "'self' https://soroban-testnet.stellar.org ws: wss:";
        
        const directives = [
          "default-src 'none'",
          `script-src ${scriptSrc}`,
          "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
          "font-src 'self' https://fonts.gstatic.com",
          "img-src 'self' https: data:",
          `connect-src ${connectSrc}`,
          "frame-src 'none'",
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'self'",
          "report-uri /api/csp-report"
        ].join('; ');
        
        res.setHeader('Content-Security-Policy', directives);
        next();
      });
    },
    transformIndexHtml(html, ctx) {
      const nonce = (ctx.req as any)?.cspNonce || '__CSP_NONCE__';
      return html.replace(/<script(\s|>)/g, `<script nonce="${nonce}"$1`);
    },
  };
}

export default defineConfig(async () => {
  const plugins = [
    react(),
    cspPlugin(),
    VitePWA({
      registerType: 'autoUpdate',
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,webp,woff,woff2}'],
        // Raise the limit to 5 MB to avoid warnings on large bundles
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
      },
      // Emit the SW file even in dev so we can test registration
      devOptions: {
        enabled: true,
        type: 'module',
      },
      manifest: {
        name: 'Stellar Goal Vault',
        short_name: 'Goal Vault',
        description: 'Campaign management and funding dashboard for the Stellar ecosystem',
        theme_color: '#1a1a2e',
        background_color: '#16213e',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        orientation: 'any',
        lang: 'en',
        icons: [
          {
            src: '/icon-192.svg',
            sizes: '192x192',
            type: 'image/svg+xml',
            purpose: 'any',
          },
          {
            src: '/icon-512.svg',
            sizes: '512x512',
            type: 'image/svg+xml',
            purpose: 'any',
          },
          {
            src: '/icon-512.svg',
            sizes: '512x512',
            type: 'image/svg+xml',
            purpose: 'maskable',
          },
        ],
        screenshots: [
          {
            src: '/icon-512.svg',
            sizes: '512x512',
            type: 'image/svg+xml',
            form_factor: 'wide',
            label: 'Stellar Goal Vault — Campaign Dashboard',
          },
        ],
      },
    }),
  ];

  if (isAnalyze) {
    const { visualizer } = await import('rollup-plugin-visualizer');
    plugins.push(
      visualizer({
        open: true,
        filename: 'dist/bundle-analysis.html',
        gzipSize: true,
        brotliSize: true,
        template: 'treemap',
      }) as any
    );
  }

  return {
    plugins,
    build: {
      chunkSizeWarningLimit: 600, // Recommend keeping chunks under 600KB unminified/uncompressed
      rollupOptions: {
        output: {
          manualChunks: {
            'vendor-react': ['react', 'react-dom', 'react-router-dom'],
            'vendor-stellar': [
              '@stellar/stellar-sdk', 
              '@stellar/freighter-api',
              '@lobstrco/signer-extension-api',
              '@creit.tech/xbull-wallet-connect'
            ],
            'vendor-charts': ['recharts'],
            'vendor-ui': ['lucide-react'],
            // react-markdown and its remark/rehype dependency tree are only
            // needed inside CampaignDetailPanel (which is already lazy-loaded).
            // Isolating them here prevents the markdown parser from landing in
            // the main app chunk and keeps the vendor-react chunk stable.
            'vendor-markdown': ['react-markdown'],
          },
        },
      },
    },
    server: {
      port: 3000,
      proxy: {
        '/api': {
          target: 'http://localhost:3001',
          changeOrigin: true,
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyReq, req) => {
              const requestId = req.headers['x-request-id'];
              if (typeof requestId === 'string' && requestId.trim().length > 0) {
                proxyReq.setHeader('X-Request-ID', requestId);
              }
            });
          },
        },
      },
    },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: './src/test-setup.ts',
    },
  };
});

