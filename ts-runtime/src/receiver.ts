import http from 'node:http';
import crypto from 'node:crypto';
import * as config from './config.ts';
import * as events from './events.ts';
import * as health from './health.ts';
import * as store from './store.ts';

const ACCEPTED_PATHS = new Set(['/webhook', '/mugi/webhook']);

function sendJson(res: http.ServerResponse, status: number, body: any): void {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
  });
  res.end(data);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > config.MAX_BODY_BYTES) throw Object.assign(new Error('payload too large'), { code: 'TOO_LARGE' });
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export function createServer(jobStore: store.JobStore): http.Server {
  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && (req.url === '/health' || req.url === '/mugi/health')) {
        sendJson(res, 200, health.healthPayload(jobStore));
        return;
      }
      if (req.method !== 'POST' || !ACCEPTED_PATHS.has(req.url || '')) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      const expected = process.env.MUGI_HOOK_SECRET || '';
      const provided = String(req.headers['x-misskey-hook-secret'] || req.headers['x-webhook-secret'] || '');
      if (!expected || !provided || provided.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const contentLength = req.headers['content-length'];
      if (!contentLength || !Number.isFinite(Number(contentLength))) {
        sendJson(res, 411, { error: 'content length required' });
        return;
      }
      const length = Number(contentLength);
      if (length < 0 || length > config.MAX_BODY_BYTES) {
        sendJson(res, 413, { error: 'payload too large' });
        return;
      }
      let raw: Buffer;
      try {
        raw = await readBody(req);
      } catch (error: any) {
        if (error?.code === 'TOO_LARGE') {
          sendJson(res, 413, { error: 'payload too large' });
          return;
        }
        throw error;
      }
      let payload: any;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        sendJson(res, 400, { error: 'invalid json' });
        return;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        sendJson(res, 400, { error: 'json object required' });
        return;
      }
      try {
        const result = await events.acceptEvent(jobStore, payload, 'webhook');
        sendJson(res, result.queued ? 202 : 200, result);
      } catch (error: any) {
        if (error instanceof events.EventError) {
          sendJson(res, error.status, { error: error.message });
          return;
        }
        throw error;
      }
    } catch (error: any) {
      console.error(`receiver error: ${error?.message || error}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
    }
  });
}

export function main(): void {
  config.ensureStateDirs();
  if (!process.env.MUGI_HOOK_SECRET) throw new Error('MUGI_HOOK_SECRET is not set');
  const jobStore = new store.JobStore(config.DB_PATH);
  const server = createServer(jobStore);
  server.listen(config.RECEIVER_PORT, config.RECEIVER_HOST, () => {
    console.log(`receiver listening on ${config.RECEIVER_HOST}:${config.RECEIVER_PORT}`);
  });
  const shutdown = () => {
    server.close(() => {
      jobStore.close();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
