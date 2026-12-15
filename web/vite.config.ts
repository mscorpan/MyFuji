import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
export default defineConfig({ base: './', plugins: [viteSingleFile()], build: { target: 'es2022' }, define: { __APP_VERSION__: '"0.1.0"' } })
