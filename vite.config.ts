import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** While developing, the page runs on its own port and everything under /api goes to the application. */
const backend = `http://127.0.0.1:${process.env['PORT'] ?? 30253}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: { outDir: 'dist/web', emptyOutDir: true, chunkSizeWarningLimit: 700 },
  server: {
    port: Number(process.env['UH_DEV_WEB_PORT'] ?? 5173),
    strictPort: true,
    // The servers, backups and database of the dev version change all the time and are not part of the page.
    watch: { ignored: ['**/.dev/**'] },
    // The Host header has to stay, the application compares it with Origin.
    proxy: { '/api': { target: backend, changeOrigin: false, ws: true } },
  },
});
