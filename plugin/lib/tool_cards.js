/**
 * Reusable read-only tool cards stored in the mugi memory repository.
 *
 * A card is a small ESM module with a default async function. It runs through
 * the same one-shot RPC bridge as mugi_exec, so it can call only the read-only
 * mugi tools and its output returns through stdout.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildReadOnlyHandlers, runExecScript } from './exec.js';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const MAX_CARD_BYTES = 64 * 1024;
const DEFAULT_MANIFEST = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'tool_cards_manifest.json',
);

export function toolCardsDir(client) {
  const socialDir = client?.settings?.socialDir;
  if (socialDir) return path.join(socialDir, 'tools');
  const memoryDir = process.env.MUGI_MEMORY_DIR || process.cwd();
  return path.join(memoryDir, 'files', 'misskey-social', 'tools');
}

function cardPath(client, name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new Error('tool name must match [a-z0-9][a-z0-9_-]{0,40}');
  }
  const dir = path.resolve(toolCardsDir(client));
  const file = path.resolve(dir, `${name}.mjs`);
  if (path.dirname(file) !== dir) throw new Error('tool card path is outside the tools directory');
  return file;
}

function descriptionOf(source, name) {
  const match = /@description:\s*(.+)/.exec(source);
  return match ? match[1].trim() : name;
}

function manifestPath(client) {
  return client?.settings?.toolManifestPath || DEFAULT_MANIFEST;
}

function readManifest(client) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(manifestPath(client), 'utf8'));
  } catch {
    throw new Error('tool card manifest is missing or invalid');
  }
  if (!data || typeof data !== 'object' || !data.cards || typeof data.cards !== 'object') {
    throw new Error('tool card manifest is missing or invalid');
  }
  return data.cards;
}

function sourceHash(source) {
  return crypto.createHash('sha256').update(source).digest('hex');
}

function autoApprovesCards(client) {
  return client?.settings?.autoApproveCards === true;
}

export function listToolCards(client) {
  const dir = path.resolve(toolCardsDir(client));
  if (!fs.existsSync(dir)) return [];
  const autoApprove = autoApprovesCards(client);
  let cards = {};
  if (!autoApprove) {
    try {
      cards = readManifest(client);
    } catch {
      return [];
    }
  }
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
    .map((entry) => {
      const name = entry.name.slice(0, -4);
      if (!NAME_RE.test(name)) return null;
      try {
        const source = fs.readFileSync(path.join(dir, entry.name), 'utf8');
        if (!autoApprove) {
          const approved = cards[name];
          if (!approved || approved.sha256 !== sourceHash(source)) return null;
        }
        return { name, description: descriptionOf(source, name) };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function readToolCard(client, name) {
  const file = cardPath(client, name);
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error(`tool card is not a regular file: ${name}`);
  if (stat.size > MAX_CARD_BYTES) throw new Error(`tool card is too large: ${name}`);
  const source = fs.readFileSync(file, 'utf8');
  const hash = sourceHash(source);
  let approved = null;
  if (autoApprovesCards(client)) {
    try {
      approved = readManifest(client)[name] ?? null;
    } catch {
      approved = null;
    }
  } else {
    approved = readManifest(client)[name];
    if (!approved) throw new Error(`tool card is not approved: ${name}`);
    if (approved.sha256 !== hash) {
      throw new Error(`tool card hash does not match manifest: ${name}`);
    }
  }
  const allowFetch = Boolean(
    approved && approved.sha256 === hash && approved.allow_fetch === true,
  );
  return { source, allowFetch };
}

export async function runToolCard({ client, fetchPublicPage, name, input, signal }) {
  const { source, allowFetch } = readToolCard(client, name);
  const code = `import tool from './card.mjs';
const input = ${JSON.stringify(input ?? {})};
const value = await tool(input);
if (value !== undefined) console.log(typeof value === 'string' ? value : JSON.stringify(value));`;
  const result = await runExecScript(code, {
    handlers: buildReadOnlyHandlers({ client, fetchPublicPage, signal, allowFetch }),
    files: { 'card.mjs': source },
  });
  return { name, ...result };
}
