import test from 'node:test';
import assert from 'node:assert/strict';
import { limitTakeover } from '../codebaseSettings';

test('Codex takes over first, then an AI on this PC, else nobody', () => {
  assert.equal(limitTakeover({ codex: true, local: 'qwen2.5-coder:7b' }), 'codex');
  assert.equal(limitTakeover({ codex: true, local: null }), 'codex');
  assert.equal(limitTakeover({ codex: false, local: 'qwen2.5-coder:7b' }), 'local');
  assert.equal(limitTakeover({ codex: false, local: null }), null);
});
