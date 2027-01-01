/**
 * Public web page fetch that follows redirects, including cross-origin ones.
 *
 * DSH's built-in HTTP provider follows only same-origin redirects. Short links
 * such as amzn.asia or t.co usually redirect to another origin, so the bot
 * needs a small resolver that can follow the chain and return the final page.
 */

import dns from 'node:dns/promises';
import net from 'node:net';

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;
const MAX_BYTES = 2_000_000;
const USER_AGENT = 'Mozilla/5.0 (compatible; mugi-fetch/1.0; +https://github.com/lqvp/mugi-misskey)';

function isPrivateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(address)) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true;
    if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice(7));
    return false;
  }
  return false;
}

async function assertAllowed(url, allowPrivate) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`unsupported URL scheme: ${url.protocol}`);
  }
  if (allowPrivate) return;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error(`refusing local address: ${host}`);
  }
  if (net.isIP(host) && isPrivateAddress(host)) {
    throw new Error(`refusing private address: ${host}`);
  }
  if (!net.isIP(host)) {
    let addresses;
    try {
      addresses = await dns.lookup(host, { all: true, verbatim: true });
    } catch (error) {
      throw new Error(`could not resolve ${host}: ${error.message}`);
    }
    for (const entry of addresses) {
      if (isPrivateAddress(entry.address)) throw new Error(`refusing private address for ${host}: ${entry.address}`);
    }
  }
}

function decodeEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)));
}

function stripTags(html) {
  return decodeEntities(
    String(html)
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

function extractPage(html) {
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const descriptionMatch = html.match(/<meta\b[^>]*(?:name|property)=["'](?:description|og:description)["'][^>]*content=["']([^"']*)["']/i)
    ?? html.match(/<meta\b[^>]*content=["']([^"']*)["'][^>]*(?:name|property)=["'](?:description|og:description)["']/i);
  return {
    title: titleMatch ? stripTags(titleMatch[1]) : '',
    description: descriptionMatch ? decodeEntities(descriptionMatch[1]).trim() : '',
    text: stripTags(html),
  };
}

function sniffCharset(buffer) {
  // Many older Japanese sites declare Shift_JIS / EUC-JP only in a meta tag.
  const head = buffer.subarray(0, 4096).toString('latin1');
  const match = /<meta\b[^>]*charset\s*=\s*["']?\s*([^"'\s/>;]+)/i.exec(head);
  return match ? match[1] : null;
}

async function readTextCapped(response, signal) {
  const contentType = response.headers.get('content-type') || '';
  if (!/text\/|json|xml|javascript/i.test(contentType)) return '';
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      chunks.push(value.subarray(0, MAX_BYTES - (total - value.byteLength)));
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  const buffer = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  const charset = /charset=["']?([^;"'\s]+)/i.exec(contentType)?.[1] || sniffCharset(buffer);
  try {
    return new TextDecoder(charset || 'utf-8').decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

/**
 * Fetch a public page with a bounded redirect chain.
 *
 * @param {string} input - initial http(s) URL
 * @param {{maxChars?: number, timeoutMs?: number, signal?: AbortSignal, allowPrivate?: boolean}} options
 */
export async function fetchPublicPage(input, options = {}) {
  const maxChars = Math.min(30_000, Math.max(500, Number(options.maxChars) || 8_000));
  const timeoutMs = Math.min(30_000, Math.max(1_000, Number(options.timeoutMs) || 15_000));
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const allowPrivate = Boolean(options.allowPrivate);
  let current = new URL(input);
  const redirects = [];

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertAllowed(current, allowPrivate);
    const response = await fetch(current, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'user-agent': USER_AGENT,
        'accept': 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8',
      },
      signal,
    });
    if (REDIRECT_STATUS.has(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error(`redirect response (HTTP ${response.status}) without Location`);
      if (hop === MAX_REDIRECTS) throw new Error(`exceeded the maximum of ${MAX_REDIRECTS} redirects`);
      current = new URL(location, current);
      redirects.push(current.toString());
      continue;
    }
    const contentType = response.headers.get('content-type') || '';
    const body = await readTextCapped(response, signal);
    const isHtml = /html/i.test(contentType) || /^\s*<!doctype html/i.test(body);
    const page = isHtml ? extractPage(body) : { title: '', description: '', text: body.replace(/\s+/g, ' ').trim() };
    return {
      ok: response.status >= 200 && response.status < 400,
      url: input,
      final_url: current.toString(),
      status: response.status,
      content_type: contentType,
      redirects,
      title: page.title,
      description: page.description,
      text: page.text.slice(0, maxChars),
    };
  }
  throw new Error('redirect loop');
}
