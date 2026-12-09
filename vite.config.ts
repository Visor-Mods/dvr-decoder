import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

// Multi-threaded WebAssembly needs SharedArrayBuffer, which requires cross-origin isolation headers.
// Deployed hosts must send them too (public/_headers configures Cloudflare Pages and Netlify);
// without them, the app still works in single-threaded mode.
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

/**
 * The dev server rewrites every script it serves, which breaks Emscripten's classic thread workers.
 * Serve @ffmpeg files untouched, matching how the production build copies them.
 */
function ffmpegAsIs(): Plugin {
  return {
    name: 'ffmpeg-as-is',
    apply: 'serve',
    configureServer(server) {
      const home = path.join(server.config.root, 'node_modules', '@ffmpeg') + path.sep;
      server.middlewares.use((request, response, next) => {
        // A request with a query is Vite's ?url import, which stays Vite's to answer.
        const url = decodeURIComponent(request.url ?? '');
        const at = url.includes('?') ? -1 : url.indexOf('/node_modules/@ffmpeg/');
        const file = at < 0 ? '' : path.join(server.config.root, url.slice(at));
        if (!file.startsWith(home) || !fs.existsSync(file)) {
          next();
          return;
        }
        const contentType = file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript';
        response.writeHead(200, { 'Content-Type': contentType, ...isolation });
        fs.createReadStream(file).pipe(response);
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [ffmpegAsIs()],
  server: { headers: isolation },
  preview: { headers: isolation },
  worker: { format: 'es' },
  build: { target: 'es2022', assetsInlineLimit: 0 },
  optimizeDeps: { exclude: ['@ffmpeg/core', '@ffmpeg/core-mt'] },
});
