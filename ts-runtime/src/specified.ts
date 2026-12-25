import * as config from './config.ts';
import * as misskey_api from './misskey_api.ts';

export const SPECIFIED_TEXT = 'すみません、DMでは反応できません。';
const NOTE_TYPES = new Set(['mention', 'reply', 'quote']);

export class SpecifiedReplyError extends Error {}

export function isOwner(item: any): boolean {
  return typeof item?.actor_id === 'string' && Boolean(item.actor_id) && item.actor_id === config.OWNER_ID;
}

export function fixedReplyPayload(item: any): Record<string, any> | null {
  const noteId = item?.note_id;
  const actorId = item?.actor_id;
  if (typeof noteId !== 'string' || !noteId || typeof actorId !== 'string' || !actorId) return null;
  return {
    text: SPECIFIED_TEXT,
    visibility: 'specified',
    visibleUserIds: [actorId],
    replyId: noteId,
  };
}

export async function handleItem(jobStore: any, item: any, source = 'event'): Promise<boolean> {
  if (!item || typeof item !== 'object' || item.visibility !== 'specified') return false;
  if (isOwner(item)) return false;
  if (!NOTE_TYPES.has(item.type)) return true;
  const payload = fixedReplyPayload(item);
  if (!payload) return true;
  const itemId = item.id || item.note_id;
  const key = `fixed-reply:${itemId}`;
  if (!jobStore.claimFixedReply(key)) return true;
  const day = config.jstDay();
  if (!jobStore.takeFixedReplySlot(day, item.actor_id, config.FIXED_REPLY_DAILY_LIMIT)) return true;
  try {
    // A retry after an ambiguous response can create a duplicate DM.
    await misskey_api.api('notes/create', payload, 5, false);
  } catch (error) {
    const outcomeUnknown =
      !(error instanceof misskey_api.MisskeyApiError) || error.outcomeUnknown;
    if (!outcomeUnknown) {
      try {
        jobStore.releaseFixedReply(key);
        jobStore.releaseFixedReplySlot(day, item.actor_id);
      } catch (releaseError) {
        console.error('failed to release specified reply claim or slot', releaseError);
      }
    } else {
      console.error('specified reply outcome unknown; keeping claim and slot', error);
    }
    throw new SpecifiedReplyError('specified reply failed');
  }
  return true;
}
