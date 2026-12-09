import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/**
 * The dev server rewrites every script it serves, which breaks Emscripten's loader.
 * Serve @ffmpeg/core files untouched, matching how the production build copies them.
 */
function ffmpegAsIs(): Plugin {
  return {
    name: 'ffmpeg-as-is',
    apply: 'serve',
    configureServer(server) {
      const home = path.join(server.config.root, 'node_modules', '@ffmpeg') + path.sep;
      server.middlewares.use((request, response, next) => {
        // A request with a query is the page importing the file's address, which stays the dev server's to answer.
        const url = decodeURIComponent(request.url ?? '');
        const at = url.includes('?') ? -1 : url.indexOf('/node_modules/@ffmpeg/');
        const file = at < 0 ? '' : path.join(server.config.root, url.slice(at));
        if (!file.startsWith(home) || !fs.existsSync(file)) {
          next();
          return;
        }
        response.writeHead(200, { 'Content-Type': file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript' });
        fs.createReadStream(file).pipe(response);
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [ffmpegAsIs()],
  worker: { format: 'es' },
  build: { target: 'es2022', assetsInlineLimit: 0 },
  optimizeDeps: { exclude: ['@ffmpeg/core'] },
});
