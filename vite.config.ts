import preact from '@preact/preset-vite';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

const root = resolve(import.meta.dirname, 'src/web');
export default defineConfig({
  root,
  plugins: [preact()],
  build: {
    outDir: resolve(import.meta.dirname, 'dist'), emptyOutDir: true, assetsInlineLimit: 0,
    rollupOptions: { input: ['index.html', '404.html', 'app/index.html'].map((f) => resolve(root, f)) },
  },
  server: { proxy: { '/api': 'http://localhost:3000' } },
});
