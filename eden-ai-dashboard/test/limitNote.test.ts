import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limitNoteActive } from '../providers';

test('a used-up note ends when the plan says it resets', () => {
  const at = Date.parse('2026-12-01T08:41:12Z'); // 12:41 am in Los Angeles
  const u = { limitNote: "You've hit your 5-hour limit · resets 12:50am (America/Los_Angeles)", limitAt: at };
  assert.equal(limitNoteActive(u, Date.parse('2026-12-01T08:49:00Z')), true);
  assert.equal(limitNoteActive(u, Date.parse('2026-12-01T08:51:30Z')), false);
  const later = { limitNote: "You've hit your 5-hour limit · resets 5am (America/Los_Angeles)", limitAt: at };
  assert.equal(limitNoteActive(later, Date.parse('2026-12-01T10:30:00Z')), true);
  for (const limitNote of ['429 rate limit', 'usage limit, resets soon']) {
    assert.equal(limitNoteActive({ limitNote, limitAt: at }, at + 59 * 60_000), true);
    assert.equal(limitNoteActive({ limitNote, limitAt: at }, at + 61 * 60_000), false);
  }
  assert.equal(limitNoteActive({}, at), false);
});