import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as config from './config.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const templates = JSON.parse(fs.readFileSync(path.join(here, 'prompts.json'), 'utf8'));

function json(value: any): string {
  return JSON.stringify(value, null, 2);
}

export function build(kind: string, payload: any, now: string): string {
  if (kind === 'self-improve') {
    // The shared JSON keeps Python `str.format` escaping (`{{` / `}}`), so
    // collapse it here to show the agent a valid JSON example.
    return templates.SELF_IMPROVE
      .replaceAll('{{', '{')
      .replaceAll('}}', '}')
      .replaceAll('{bot}', config.BOT_USERNAME)
      .replaceAll('{memory_dir}', config.MEMORY_DIR)
      .replaceAll('{now}', now);
  }
  if (kind === 'memory-organize') {
    return templates.MEMORY_ORGANIZE
      .replaceAll('{{', '{')
      .replaceAll('}}', '}')
      .replaceAll('{bot}', config.BOT_USERNAME)
      .replaceAll('{now}', now);
  }
  const template = {
    webhook: templates.WEBHOOK,
    notify: templates.NOTIFY,
    'notify-thread': templates.NOTIFY_THREAD,
    wander: templates.WANDER,
  }[kind];
  if (!template) throw new Error(`unknown job kind: ${kind}`);
  const instance = config.MISSKEY_HOST.replace(/^https?:\/\//, '');
  return template
    .replaceAll('{bot}', config.BOT_USERNAME)
    .replaceAll('{instance}', instance)
    .replaceAll('{common}', templates.COMMON)
    .replaceAll('{now}', now)
    .replaceAll('{thread_root}', String(payload?.thread_root_id ?? ''))
    .replaceAll('{items}', json(payload?.items ?? []));
}
