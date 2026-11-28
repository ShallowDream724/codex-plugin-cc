import { expandProcessReferences } from './turn-history.js';

export const HISTORY_GAP_PROBE_LIMIT = 6;

export function restartHistoryGap(previous, leftKey, leftTurn) {
  return {
    leftKey: previous?.leftKey ?? leftKey,
    leftTurn: previous?.leftTurn ?? leftTurn,
    rightFloorKey: leftKey,
    misses: previous?.misses ?? 0,
    cursor: null,
    cursors: new Set(),
    pending: [],
  };
}

export function collectHistoryGap(gap, result, { left, rightFloor, hasLiveSuffix, position }) {
  const entries = expandProcessReferences(result.entries);
  const anchor = entries.findLastIndex(entry => position(entry) <= left);
  const exhaustedLeft = anchor < 0 && result.turns?.some(turn => turn.id === gap.leftTurn && turn.history_start_loaded);
  const cursorKey = result.next_cursor && JSON.stringify(result.next_cursor);
  if (cursorKey && gap.cursors.has(cursorKey)) return { done: true };
  const done = anchor >= 0 || exhaustedLeft || !cursorKey;
  const previousSeam = gap.seam;
  let range = entries;
  if (anchor >= 0) range = entries.slice(anchor);
  else if (exhaustedLeft) {
    const lastInTurn = entries.findLastIndex(entry => entry.turn_id === gap.leftTurn);
    range = lastInTurn >= 0 ? entries.slice(lastInTurn + 1) : [];
  }
  if (!previousSeam) {
    // Native pages run backward. Before the first exact overlap, keep only
    // a small candidate range and leave the canonical timeline alone.
    const joined = range.concat(gap.pending.slice().reverse().flatMap(page => page.entries));
    const joinsSuffix = joined.some(entry => position(entry) > rightFloor);
    if (!joinsSuffix && (anchor < 0 || hasLiveSuffix)) {
      gap.misses++;
      if (anchor >= 0) {
        // New live rows can arrive ahead of native persistence.
        gap.cursor = null;
        gap.cursors.clear();
        gap.pending.length = 0;
      } else if (done) return { done: true };
      else {
        rememberGapCursor(gap, result.next_cursor, cursorKey);
        gap.pending.push({ entries, turns: result.turns ?? [] });
      }
      return;
    }
    if (!done) rememberGapCursor(gap, result.next_cursor, cursorKey);
    gap.seam = joined[0];
    gap.misses = 0;
    const turns = gap.pending.flatMap(page => page.turns).concat(result.turns ?? []);
    gap.pending.length = 0;
    return { done, entries: joined, turns };
  }
  if (!done) rememberGapCursor(gap, result.next_cursor, cursorKey);
  if (!range.length) { gap.misses++; return { done }; }
  gap.misses = 0;
  gap.seam = range[0];
  // This native page immediately precedes the already verified range. Use
  // that seam to place a wholly disjoint page after the old conversation.
  return { done, entries: range, before: previousSeam, turns: result.turns };
}

function rememberGapCursor(gap, cursor, key) {
  gap.cursor = cursor;
  gap.cursors.add(key);
  if (gap.cursors.size > HISTORY_GAP_PROBE_LIMIT) gap.cursors.delete(gap.cursors.values().next().value);
}
