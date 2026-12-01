import assert from 'node:assert/strict';
import childProcess, { type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_OLLAMA_URL, OLLAMA_URL } from '../config.mjs';
import type { UpdateJob } from '../updates';

test('empty local agent list refreshes only Ollama once and explains unavailable models', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eden-local-claude-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.dirname(fileURLToPath(new URL('../updates.ts', import.meta.url)));
  const fixturePath = (file: unknown) =>
    typeof file === 'string' && path.dirname(file) === app && path.basename(file).startsWith('.eden-')
      ? path.join(root, path.basename(file)) : file;
  for (const method of ['readFileSync', 'writeFileSync', 'rmSync', 'renameSync'] as const) {
    const original = fs[method];
    t.mock.method(fs, method, (file: unknown, ...args: unknown[]) =>
      Reflect.apply(original, fs, [fixturePath(file), ...(method === 'renameSync' ? args.map(fixturePath) : args)]));
  }
  t.mock.method(os, 'homedir', () => root);
  t.mock.method(os, 'freemem', () => 4 * 1024 ** 3);
  let models: string[] = [];
  let unreachable = false;
  let listUrl = `${OLLAMA_URL}/v1/models`;
  const fetches = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, listUrl);
    assert.ok(init.signal);
    assert.ok(!init.method || init.method === 'GET');
    if (unreachable) throw new Error('Fake Ollama is closed.');
    return Response.json({ data: models.map((id) => ({ id })) });
  });
  const listing = globalThis.fetch; // "is Ollama up?" checks are answered apart from the counted list requests
  globalThis.fetch = ((url: string, init: RequestInit) => url === `${OLLAMA_URL}/api/version` ? Promise.resolve(Response.json({})) : listing(url, init)) as typeof fetch;
  t.after(() => fetches.mock.restore());
  const { discoverSpendingFallback, refreshOllamaModels } = await import('../extraAI');
  const { localAgentModel, requireLocalAgentModel } = await import('../localClaude');
  assert.equal(localAgentModel(), null);

  await assert.rejects(requireLocalAgentModel(), /Ollama has no model for code updates/);
  assert.equal(fetches.mock.callCount(), 1);
  models = ['qwen3.5:4b'];
  await assert.rejects(requireLocalAgentModel(), /Ollama has no model for code updates/);
  assert.equal(fetches.mock.callCount(), 2);
  models = ['gpt-oss:20b'];
  await assert.rejects(requireLocalAgentModel(), /need more free memory/);
  assert.equal(fetches.mock.callCount(), 3);
  unreachable = true;
  await assert.rejects(requireLocalAgentModel(), /Could not get the model list from Ollama/);
  assert.equal(fetches.mock.callCount(), 4);

  const timers = t.mock.method(AbortSignal, 'timeout');
  unreachable = false;
  models = ['gpt-oss:20b', 'qwen2.5-coder:7b'];
  assert.equal(await requireLocalAgentModel(), 'qwen2.5-coder:7b');
  assert.deepEqual(timers.mock.calls.map((call) => call.arguments[0]), [20000]);
  assert.equal(fetches.mock.callCount(), 5);
  assert.equal(localAgentModel(), 'qwen2.5-coder:7b');
  assert.equal(await requireLocalAgentModel(), 'qwen2.5-coder:7b');
  assert.equal(fetches.mock.callCount(), 5);

  listUrl = `${DEFAULT_OLLAMA_URL}/v1/models`;
  assert.equal((await discoverSpendingFallback()).length, 2);
  assert.deepEqual(timers.mock.calls.map((call) => call.arguments[0]), [20000, 20000]);
  assert.equal(fetches.mock.callCount(), 6);

  await t.test('both a new Claude limit and an already-known limit refresh an empty list', async (sub) => {
    const previousKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'fixture-key';
    sub.after(() => {
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousKey;
    });
    const called: string[] = [];
    const finalText = '{"name":"Read","arguments":{"file_path":"hello.js"}}';
    const mockProcess = sub.mock.method(childProcess, 'spawn', (command: string, options: SpawnOptions) => {
      assert.match(command, /^claude /);
      const local = options.env?.ANTHROPIC_AUTH_TOKEN === 'ollama';
      called.push(local ? String(options.env!.ANTHROPIC_MODEL) : 'Claude plan');
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
      queueMicrotask(() => {
        child.stdout.end(JSON.stringify({ type: 'result', is_error: !local, result: local ? finalText : 'Fake Claude usage limit' }) + '\n');
        child.emit('close', local ? 0 : 1);
      });
      return child;
    });
    syncBuiltinESMExports();
    sub.after(() => {
      mockProcess.mock.restore();
      syncBuiltinESMExports();
    });
    const { __codeUpdatesTest: { runAI, findCodebase } } = await import('../updates');
    const cb = findCodebase('hub')!;
    const job = (): UpdateJob => ({ id: 'fixture', codebaseId: cb.id, request: 'Change the greeting.',
      status: 'working', log: [], createdAt: '2026-12-01T00:00:00Z' });

    listUrl = `${OLLAMA_URL}/v1/models`;
    models = [];
    await refreshOllamaModels();
    let prior = fetches.mock.callCount();
    models = ['qwen2.5-coder:7b'];
    const first = job();
    const snapshot = sub.mock.fn();
    const local = await runAI(cb, first, root, '', snapshot);
    assert.deepEqual(called, ['Claude plan', models[0]]);
    assert.equal(snapshot.mock.callCount(), 1);
    assert.equal(fetches.mock.callCount(), prior + 1);
    assert.equal(local?.firstReply, finalText);
    assert.match(local?.request ?? '', /Change the greeting/);
    assert.match(first.log.join(' '), /usage limit.*taking over/);

    models = [];
    await refreshOllamaModels();
    prior = fetches.mock.callCount();
    await assert.rejects(runAI(cb, job(), root), /Claude has hit its usage limit.*Ollama has no model/);
    assert.deepEqual(called, ['Claude plan', 'qwen2.5-coder:7b']);
    assert.equal(fetches.mock.callCount(), prior + 1);

    models = ['qwen2.5-coder:7b'];
    const second = job();
    assert.equal((await runAI(cb, second, root))?.model, models[0]);
    assert.deepEqual(called, ['Claude plan', models[0], models[0]]);
    assert.match(second.log.join(' '), /usage limit.*on this PC/);
    assert.equal(fetches.mock.callCount(), prior + 2);
  });
});
