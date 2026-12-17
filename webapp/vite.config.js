import { defineConfig } from 'vite';
import https from 'https';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function ensureEnvKeyFromLocal() {
  if (process.env.TCGGO_RAPIDAPI_KEY) return;
  const envPath = path.resolve(__dirname, '..', '.env.local');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const k = trimmed.slice(0, eqIdx).trim();
    if (k === 'TCGGO_RAPIDAPI_KEY') {
      process.env.TCGGO_RAPIDAPI_KEY = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      break;
    }
  }
}

function tcgGoProxyPlugin() {
  return {
    name: 'tcggo-proxy-dev-server',
    configureServer(server) {
      server.middlewares.use('/api/tcggo', async (req, res) => {
        ensureEnvKeyFromLocal();
        const urlObj = new URL(req.url, 'http://localhost');
        req.query = Object.fromEntries(urlObj.searchParams.entries());
        res.status = (code) => {
          res.statusCode = code;
          return res;
        };
        res.json = (obj) => {
          if (!res.headersSent) {
            res.setHeader('Content-Type', 'application/json');
          }
          res.end(JSON.stringify(obj));
          return res;
        };
        try {
          const handlerPath = pathToFileURL(path.resolve(__dirname, '..', 'api', 'tcggo.js')).href;
          const mod = await import(handlerPath);
          await mod.default(req, res);
        } catch (err) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: err?.message || 'Dev proxy error' }));
        }
      });
    },
  };
}

function imageProxyPlugin() {
  return {
    name: 'image-proxy-dev-server',
    configureServer(server) {
      server.middlewares.use('/api/image-proxy', (req, res) => {
        const urlObj = new URL(req.url, 'http://localhost');
        const targetUrl = urlObj.searchParams.get('url');
        if (!targetUrl) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'Missing url parameter' }));
          return;
        }
        try {
          const decoded = decodeURIComponent(targetUrl);
          const transport = decoded.startsWith('https') ? https : http;
          const proxyReq = transport.get(decoded, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
              'Referer': 'https://www.cardmarket.com/'
            }
          }, (proxyRes) => {
            res.statusCode = proxyRes.statusCode || 200;
            res.setHeader('Content-Type', proxyRes.headers['content-type'] || 'image/jpeg');
            proxyRes.pipe(res);
          });
          proxyReq.on('error', (err) => {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: err.message }));
          });
        } catch (e) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: e.message }));
        }
      });
    }
  };
}

export default defineConfig({
  plugins: [imageProxyPlugin(), tcgGoProxyPlugin()],
  server: {
    proxy: {
      '/supabase-proxy': {
        target: 'https://api-supabase.rohdedigital.de',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/supabase-proxy/, '')
      }
    }
  }
});
