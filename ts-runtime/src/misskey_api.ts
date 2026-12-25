import * as config from './config.ts';

export class MisskeyApiError extends Error {
  outcomeUnknown: boolean;

  constructor(message: string, outcomeUnknown = false) {
    super(message);
    this.name = 'MisskeyApiError';
    this.outcomeUnknown = outcomeUnknown;
  }
}

const RETRY_STATUS = new Set([429, 502, 503, 504]);
// The server answered with a definite client-side rejection, so no note was
// created. Other statuses (notably 5xx and 408) may hide a created note.
const DEFINITELY_NOT_POSTED_STATUS = new Set([400, 401, 403, 404, 405, 409, 410, 422, 429]);
const MAX_ATTEMPTS = 3;

function retryDelay(headers: Headers | undefined, attempt: number): number {
  const value = headers?.get('retry-after');
  if (value) {
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, Math.min(60, seconds));
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, Math.min(60, (date - Date.now()) / 1000));
  }
  return 2 ** attempt;
}

export async function api(
  endpoint: string,
  params: Record<string, unknown>,
  timeout = 5,
  retry = true,
): Promise<any> {
  const token = process.env.MISSKEY_MUGI_TOKEN || process.env.MISSKEY_TOKEN;
  if (!token) throw new MisskeyApiError('missing Misskey token');
  const url = `${config.MISSKEY_HOST}/api/${endpoint}`;
  const attempts = retry ? MAX_ATTEMPTS : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'mugi-runtime-ts/1.0',
        },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeout * 1000),
      });
      if (retry && RETRY_STATUS.has(response.status) && attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay(response.headers, attempt) * 1000));
        continue;
      }
      if (!response.ok) {
        throw new MisskeyApiError(
          `${endpoint} failed: HTTP ${response.status}`,
          !DEFINITELY_NOT_POSTED_STATUS.has(response.status),
        );
      }
      try {
        const text = await response.text();
        return text ? JSON.parse(text) : null;
      } catch (error: any) {
        // A response was received but its body could not be trusted. Retrying
        // a write here could create a duplicate note.
        throw new MisskeyApiError(`${endpoint} failed: ${error?.name || 'Error'}`, true);
      }
    } catch (error: any) {
      if (error instanceof MisskeyApiError) throw error;
      if (retry && attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 1000));
        continue;
      }
      throw new MisskeyApiError(`${endpoint} failed: ${error?.name || 'Error'}`, true);
    }
  }
  throw new MisskeyApiError(`${endpoint} failed: retries exhausted`);
}
