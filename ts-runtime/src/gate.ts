import fs from 'node:fs';
import * as config from './config.ts';
import * as misskey_api from './misskey_api.ts';

const DAILY_LIMIT = 10;

export class GateDrop extends Error {}
export class RelationCheckUnavailable extends Error {}

function loadUsers(name: string): Record<string, string | null> {
  const raw = process.env[name] || '';
  if (!raw) return {};
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${name} must be a JSON object`);
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [String(key), value === null ? null : String(value)]));
}

const PRIVILEGED_USERS = loadUsers('MUGI_PRIVILEGED_USERS');
const RATE_LIMIT_EXEMPT_USERS = loadUsers('MUGI_RATE_LIMIT_EXEMPT_USERS');

function matches(users: Record<string, string | null>, item: any): boolean {
  const actorId = item?.actor_id;
  if (typeof actorId !== 'string' || !actorId) return false;
  return actorId in users && users[actorId] === item.actor_host;
}

export function dailyLimitEnabled(): boolean {
  return !fs.existsSync(config.DAILY_LIMIT_DISABLED_FILE);
}

export async function checkNoteHook(item: any, jobStore: any, day: string): Promise<void> {
  if (matches(PRIVILEGED_USERS, item)) return;
  const exempt = matches(RATE_LIMIT_EXEMPT_USERS, item);
  const limitEnabled = dailyLimitEnabled();
  const actorId = item?.actor_id;
  if (typeof actorId !== 'string' || !actorId) throw new GateDrop('invalid-actor');
  if (!exempt && limitEnabled && jobStore.dailyCount(day, actorId) >= DAILY_LIMIT) throw new GateDrop('rate-limited');
  let relation: any;
  try {
    relation = await misskey_api.api('users/relation', { userId: actorId });
  } catch {
    throw new RelationCheckUnavailable('relation check unavailable');
  }
  if (Array.isArray(relation)) relation = relation[0] || {};
  if (!relation || typeof relation !== 'object' || relation.isFollowing !== true || relation.isFollowed !== true) {
    throw new GateDrop('not-mutual');
  }
  if (!exempt && limitEnabled && !jobStore.takeDailySlot(day, actorId, DAILY_LIMIT)) {
    throw new GateDrop('rate-limited');
  }
}
