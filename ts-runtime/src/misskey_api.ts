import * as config from './config.ts';

export class MisskeyApiError extends Error {}

const RETRY_STATUS = new Set([429, 502, 503, 504]);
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

export async function api(endpoint: string, params: Record<string, unknown>, timeout = 5): Promise<any> {
  const token = process.env.MISSKEY_MUGI_TOKEN || process.env.MISSKEY_TOKEN;
  if (!token) throw new MisskeyApiError('missing Misskey token');
  const url = `${config.MISSKEY_HOST}/api/${endpoint}`;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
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
      if (RETRY_STATUS.has(response.status) && attempt < MAX_ATTEMPTS - 1) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay(response.headers, attempt) * 1000));
        continue;
      }
      if (!response.ok) throw new MisskeyApiError(`${endpoint} failed: HTTP ${response.status}`);
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    } catch (error: any) {
      if (error instanceof MisskeyApiError) throw error;
      if (attempt < MAX_ATTEMPTS - 1) {
        await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 1000));
        continue;
      }
      throw new MisskeyApiError(`${endpoint} failed: ${error?.name || 'Error'}`);
    }
  }
  throw new MisskeyApiError(`${endpoint} failed: retries exhausted`);
}
