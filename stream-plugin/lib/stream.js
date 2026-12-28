import fs from 'node:fs';
import path from 'node:path';

export const CHANNEL_ID = 'mugi-main';

const NOTIFICATION_TYPES = {
  mention: 'mention',
  reply: 'reply',
  quote: 'quote',
  renote: 'renote',
  follow: 'followed',
  reaction: 'reaction',
};

export function streamUrl(host, token) {
  const base = String(host ?? '').replace(/\/+$/, '');
  if (!base) throw new Error('MISSKEY_HOST is required');
  if (!token) throw new Error('MISSKEY_TOKEN is required');
  const url = new URL(base);
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  else throw new Error('MISSKEY_HOST must use http or https');
  url.pathname = '/streaming';
  url.search = '';
  url.searchParams.set('i', token);
  return url.toString();
}

export function toWebhookPayload(notification, host) {
  if (!notification || typeof notification !== 'object' || Array.isArray(notification)) {
    return null;
  }
  const mapped = NOTIFICATION_TYPES[notification.type];
  if (!mapped) return null;
  const body = { ...notification };
  delete body.type;
  return {
    server: String(host ?? '').replace(/\/+$/, ''),
    type: mapped,
    eventId: notification.id,
    body,
  };
}

export function createStatusWriter(options = {}) {
  const file = options.path;
  const intervalMs = options.intervalMs ?? 30000;
  const setIntervalFn = options.setIntervalFn ?? setInterval;
  const clearIntervalFn = options.clearIntervalFn ?? clearInterval;
  const now = options.now ?? (() => Date.now() / 1000);
  const state = {
    connected: false,
    connected_at: null,
    last_event_at: null,
    last_error_at: null,
  };
  let timer = null;

  function write() {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        `${JSON.stringify({ ...state, updated_at: now() })}\n`,
        'utf8',
      );
    } catch {
      // Status is advisory and must not stop event intake.
    }
  }

  function start() {
    if (timer) return;
    write();
    timer = setIntervalFn(write, intervalMs);
    timer?.unref?.();
  }

  function stop() {
    if (timer) clearIntervalFn(timer);
    timer = null;
    state.connected = false;
    write();
  }

  function onStatus(update = {}) {
    if (update.connected === true) {
      state.connected = true;
      state.connected_at = now();
    } else if (update.connected === false) {
      state.connected = false;
    }
    if (update.eventAt !== undefined) state.last_event_at = update.eventAt;
    if (update.errorAt !== undefined) state.last_error_at = update.errorAt;
    write();
  }

  return { start, stop, onStatus, state, write };
}

export function createStream(options = {}) {
  const WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
  const host = options.host;
  const token = options.token;
  const enqueue = options.enqueue;
  const logger = options.logger ?? console;
  const onStatus = options.onStatus ?? (() => {});
  const onOpen = options.onOpen ?? (() => {});
  const reconnectBaseMs = options.reconnectBaseMs ?? 1000;
  const reconnectMaxMs = options.reconnectMaxMs ?? 60000;
  const setTimeoutFn = options.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
  const now = options.now ?? (() => Date.now() / 1000);

  let socket = null;
  let started = false;
  let stopped = false;
  let state = 'stopped';
  let delay = reconnectBaseMs;
  let timer = null;

  function scheduleReconnect() {
    if (stopped || timer) return;
    const wait = delay;
    delay = Math.min(delay * 2, reconnectMaxMs);
    logger.warn?.(`mugi-stream: reconnecting in ${wait}ms`);
    timer = setTimeoutFn(() => {
      timer = null;
      connect();
    }, wait);
    timer?.unref?.();
  }

  function handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'connected') {
      logger.info?.('mugi-stream: main channel connected');
      return;
    }
    if (message.type !== 'channel') return;
    const body = message.body;
    if (!body || body.id !== CHANNEL_ID || body.type !== 'notification') return;
    const payload = toWebhookPayload(body.body, host);
    if (!payload) return;
    onStatus({ eventAt: now() });
    Promise.resolve()
      .then(() => enqueue(payload))
      .then((result) => {
        const queued = result && typeof result === 'object' ? result.queued : undefined;
        const duplicate = result && typeof result === 'object' ? result.duplicate : undefined;
        logger.info?.(
          `mugi-stream: event type=${payload.type} queued=${queued} duplicate=${duplicate}`,
        );
      })
      .catch((error) => {
        logger.error?.(`mugi-stream: enqueue failed: ${error?.message ?? error}`);
      });
  }

  function connect() {
    if (stopped) return;
    if (typeof WebSocketImpl !== 'function') {
      logger.error?.('mugi-stream: WebSocket is unavailable');
      state = 'unavailable';
      stopped = true;
      return;
    }
    let url;
    try {
      url = streamUrl(host, token);
    } catch (error) {
      logger.error?.(`mugi-stream: ${error.message}`);
      state = 'unavailable';
      stopped = true;
      return;
    }
    let ws;
    try {
      ws = new WebSocketImpl(url);
    } catch (error) {
      logger.error?.(`mugi-stream: connect failed: ${error.message}`);
      state = 'disconnected';
      onStatus({ connected: false, errorAt: now() });
      scheduleReconnect();
      return;
    }
    socket = ws;
    state = 'connecting';
    ws.onopen = () => {
      if (socket !== ws) return;
      state = 'connected';
      delay = reconnectBaseMs;
      try {
        ws.send(JSON.stringify({
          type: 'connect',
          body: { channel: 'main', id: CHANNEL_ID, pong: true },
        }));
      } catch {
        logger.error?.('mugi-stream: channel connect failed');
        try {
          ws.close();
        } catch {
          // The close handler schedules the reconnect.
        }
        return;
      }
      onStatus({ connected: true });
      logger.info?.('mugi-stream: connected');
      try {
        onOpen({ connected: true });
      } catch (error) {
        logger.warn?.(`mugi-stream: open callback failed: ${error?.message ?? error}`);
      }
    };
    ws.onmessage = (event) => {
      if (socket !== ws) return;
      handleMessage(event?.data);
    };
    ws.onerror = () => {
      if (socket !== ws) return;
      logger.warn?.('mugi-stream: socket error');
      try {
        ws.close();
      } catch {
        // The close handler schedules the reconnect.
      }
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      state = 'disconnected';
      onStatus({ connected: false, errorAt: now() });
      scheduleReconnect();
    };
  }

  function start() {
    if (started) return;
    started = true;
    stopped = false;
    connect();
  }

  function stop() {
    if (!started && !socket && !timer) return;
    started = false;
    stopped = true;
    if (timer) {
      clearTimeoutFn(timer);
      timer = null;
    }
    const ws = socket;
    socket = null;
    state = 'stopped';
    onStatus({ connected: false });
    if (ws) {
      try {
        ws.close();
      } catch {
        // The stream is already stopped.
      }
    }
  }

  function getState() {
    return { state, connected: state === 'connected', socket: Boolean(socket) };
  }

  return { start, stop, getState, handleMessage, connect };
}
