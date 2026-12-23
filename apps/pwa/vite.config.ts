import { defineConfig } from 'vite';

const buildId = Date.now().toString(36);
const server = process.env.DECKWAND_SERVER ?? 'http://localhost:8737';

export default defineConfig({
  define: {
    __BUILD_ID__: JSON.stringify(buildId),
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        main: 'index.html',
        sw: 'src/sw.ts',
      },
      output: {
        // The service worker must keep a stable name at the site root.
        entryFileNames: (chunk) => (chunk.name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js'),
      },
    },
  },
  server: {
    // `npm run serve -w @deckwand/pwa` for UI work with hot reload; the relay server must run too.
    fs: { allow: ['../..'] },
    proxy: {
      '/ws': { target: server.replace(/^http/, 'ws'), ws: true },
      '/api': { target: server },
    },
  },
});
