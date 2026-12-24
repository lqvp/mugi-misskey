const JST_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hourCycle: 'h23',
});

export function jstParts(date = new Date()) {
  const parts = Object.fromEntries(
    JST_FORMATTER.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    weekday: parts.weekday,
  };
}

export function minuteKey(parts) {
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function dueCommands(date = new Date(), lastFired = {}) {
  const parts = jstParts(date);
  const key = minuteKey(parts);
  const due = [];
  if (parts.minute === '17' && lastFired.notify !== key) {
    due.push({ command: 'notify', key });
  }
  if (parts.minute === '00' && lastFired.wander !== key) {
    due.push({ command: 'wander', key });
  }
  if (
    parts.hour === '04'
    && parts.minute === '00'
    && lastFired['self-improve'] !== key
  ) {
    due.push({ command: 'self-improve', key });
  }
  if (
    parts.hour === '03'
    && parts.minute === '30'
    && lastFired['memory-organize'] !== key
  ) {
    due.push({ command: 'memory-organize', key });
  }
  if (
    parts.hour === '03'
    && parts.minute === '00'
    && lastFired.prune !== key
  ) {
    due.push({ command: 'prune', key });
  }
  return due;
}
