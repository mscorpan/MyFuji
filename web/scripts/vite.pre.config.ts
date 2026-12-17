import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
export default defineConfig({ root: 'scripts', base: './', plugins: [viteSingleFile()], build: { outDir: '/tmp/pre-dist', emptyOutDir: true, rollupOptions: { input: 'scripts/pre.html' } } })
