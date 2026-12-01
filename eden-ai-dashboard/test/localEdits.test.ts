import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { OLLAMA_URL } from '../config.mjs';
import { parseLocalCalls, runLocalEdits, stopLocalEdits } from '../localEdits';

const model = 'qwen2.5-coder:7b';
const encode = (name: string, args: Record<string, unknown>) => JSON.stringify({ name, arguments: args });
const read = (file_path = 'hello.js') => encode('Read', { file_path });
const edit = (old_string: string, new_string: string, file_path = 'hello.js') =>
  encode('Edit', { file_path, old_string, new_string });
const write = (file_path: string, content: string) => encode('Write', { file_path, content });

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eden-local-edits-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appDir = path.join(root, 'copy');
  fs.mkdirSync(appDir);
  const file = path.join(appDir, 'hello.js');
  fs.writeFileSync(file, 'const greeting = "Hello";\n');
  const rules = 'Follow the fixture codebase rules.';
  const request = 'The owner asks to update the greeting.';
  return {
    root, appDir, file, rules, request,
    run: (firstReply: string, overrides: Partial<Parameters<typeof runLocalEdits>[0]> = {}) => runLocalEdits({
      appDir, model, rules, request, firstReply, protect: [],
      calls: parseLocalCalls(firstReply), deadline: Date.now() + 20 * 60 * 1000,
      signal: new AbortController().signal, ...overrides,
    }),
  };
}

function fakeOllama(t: TestContext, answer: (results: string[], init: RequestInit, turn: number) => string | Promise<string>) {
  const requests: { role: string; content: string }[][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, `${OLLAMA_URL}/api/chat`);
    assert.equal(init.method, 'POST');
    const { model: name, stream, messages } = JSON.parse(String(init.body));
    assert.equal(name, model);
    assert.equal(stream, false);
    requests.push(messages);
    const results = JSON.parse(messages.at(-1).content.split('\n')[1]).map((r: { result: string }) => r.result);
    return Response.json({ message: { content: await answer(results, init, requests.length) } });
  });
  return requests;
}

test('understands bare, fenced, wrapped, array and sequential calls and rejects junk', () => {
  const call = edit('Hello', 'Welcome {to} "EDEN"');
  const expected = [
    { name: 'Edit', arguments: { file_path: 'hello.js', old_string: 'Hello', new_string: 'Welcome {to} "EDEN"' } },
  ];
  const fenced = '```json\n' + call + '\n```';
  for (const reply of [call, fenced, `<tool_call>\n${call}\n</tool_call>`, `<tool_call>${fenced}</tool_call>`, `[${call}]`]) {
    assert.deepEqual(parseLocalCalls(reply), expected);
  }
  for (const reply of [`${read()}\n${call}`, `[${read()},${call}]`, `<tool_call>${read()}</tool_call><tool_call>${call}</tool_call>`]) {
    assert.deepEqual(parseLocalCalls(reply).map(({ name }) => name), ['Read', 'Edit']);
  }
  assert.deepEqual(parseLocalCalls(`  ${fenced}\n\n**Summary:** Changed it.`.trim()), expected);
  assert.deepEqual(parseLocalCalls(`Here is how: ${fenced}`), []);
  for (const reply of [
    `An example is ${call}`, `<tool_call>${call}`, `${call} \n invalid`,
    `{"sample":${call}}`, '{"name":"Bash","arguments":{}}', '{"name":"Edit","arguments":[]}',
    call.repeat(9), ' '.repeat(65537) + call, '['.repeat(30) + call + ']'.repeat(30),
  ]) assert.deepEqual(parseLocalCalls(reply), []);
});

test('Ollama can Read then Edit using the original model, rules and request', async (t) => {
  const f = fixture(t);
  const requests = fakeOllama(t, (results, _init, turn) => {
    if (turn === 1) {
      assert.deepEqual(results, ['const greeting = "Hello";\n']);
      return `<tool_call>${edit('Hello', 'Welcome')}</tool_call>`;
    }
    assert.deepEqual(results, ['File edited.']);
    return 'Updated the greeting in hello.js.';
  });
  assert.equal(await f.run(read()), 'Updated the greeting in hello.js.');
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'const greeting = "Welcome";\n');
  assert.equal(requests.length, 2);
  assert.ok(requests[0][0].content.startsWith(f.rules));
  assert.equal(requests[0][1].content, f.request);
  assert.equal(requests[0][2].content, read());
});

test('Edit refuses both missing and non-unique matches, including overlapping occurrences', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.file, 'aaa\n');
  fakeOllama(t, (results) => {
    assert.equal(results.length, 2);
    assert.ok(results.every((r) => /must match exactly once/.test(r)));
    return 'The file needs a more specific match.';
  });
  await f.run(edit('aa', 'x') + '\n' + edit('absent', 'x'));
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'aaa\n');
});

test('Write, Glob and Grep work inside the copy and searches skip protected files', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.appDir, '.env.example'), 'Hello private value');
  const calls = [
    write(path.join(f.appDir, 'src', 'extra.js'), 'Hello from source\n'),
    encode('Glob', { pattern: '**/*.js' }),
    encode('Grep', { pattern: 'Hello' }),
  ];
  fakeOllama(t, ([wrote, glob, grep]) => {
    assert.equal(wrote, 'File written.');
    assert.deepEqual(glob.split('\n').sort(), ['hello.js', 'src/extra.js']);
    assert.match(grep, /hello\.js:1: const greeting/);
    assert.match(grep, /src\/extra\.js:1: Hello from source/);
    assert.doesNotMatch(grep, /private/);
    return 'Created the source file.';
  });
  await f.run(calls.join('\n'));
  assert.equal(fs.readFileSync(path.join(f.appDir, 'src', 'extra.js'), 'utf8'), 'Hello from source\n');
});

test('typed calls cannot traverse, target absolute paths outside or write through a junction', async (t) => {
  const f = fixture(t);
  const external = path.join(f.root, 'other');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'outside.js'), 'unchanged');
  fs.symlinkSync(external, path.join(f.appDir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  fakeOllama(t, (results) => {
    assert.equal(results.length, 6);
    assert.ok(results.every((r) => r.startsWith('Error:')));
    assert.ok(results.some((r) => /outside the working copy/.test(r)));
    return 'Paths were blocked.';
  });
  await f.run([
    write('../other/outside.js', 'changed'),
    write('sub/../hello.js', 'changed'),
    write(path.join(external, 'outside.js'), 'changed'),
    read('link/outside.js'),
    write('link/new/deep.js', 'changed'),
    edit('unchanged', 'changed', 'link/outside.js'),
  ].join('\n'));
  assert.deepEqual(fs.readdirSync(external), ['outside.js']);
  assert.equal(fs.readFileSync(path.join(external, 'outside.js'), 'utf8'), 'unchanged');
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'const greeting = "Hello";\n');
});

test('blocks built-in protected names and the paths in codebase protection rules', async (t) => {
  const f = fixture(t);
  const blocked = ['.Git/config', 'nested/node_modules/pkg.js', '.env.local', 'nested/.EDEN-temp',
    '.nexusflow-store.json', 'mobile/android/build.gradle', 'data/notes.txt', 'nested/test.forge-bak'];
  const protect = ['the mobile/android build', 'data/ (personal data and settings)', '*.nova-bak and *.forge-bak files'];
  const requests = fakeOllama(t, (results) => {
    assert.equal(results.length, blocked.length);
    assert.ok(results.every((r) => r === 'Error: The path is protected.'));
    return 'Protected paths were blocked.';
  });
  await f.run(blocked.map((file) => write(file, 'blocked')).join('\n'), { protect });
  assert.equal(requests.length, 1);
  assert.deepEqual(fs.readdirSync(f.appDir), ['hello.js']);
});

test('protects the real path behind an internal junction and matches nested protect globs', async (t) => {
  const f = fixture(t);
  const data = path.join(f.appDir, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'notes.txt'), 'private');
  fs.symlinkSync(data, path.join(f.appDir, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  fakeOllama(t, (results) => {
    assert.deepEqual(results, Array(3).fill('Error: The path is protected.'));
    return 'Protected paths were blocked.';
  });
  await f.run(read('alias/notes.txt') + write('alias/new.txt', 'blocked') + write('src/credentials1.json', 'blocked'),
    { protect: ['data/ (personal data)', '**/credentials?.json'] });
  assert.deepEqual(fs.readdirSync(data), ['notes.txt']);
  assert.equal(fs.existsSync(path.join(f.appDir, 'src')), false);
});

test('caps file reads and results', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.appDir, 'big.txt'), 'x'.repeat(128 * 1024 + 1));
  fs.writeFileSync(path.join(f.appDir, 'long.txt'), 'x'.repeat(20000));
  fakeOllama(t, ([big, long]) => {
    assert.match(big, /128 KB/);
    assert.match(long, /Result shortened/);
    assert.ok(long.length < 4100);
    return 'Read limits applied.';
  });
  await f.run(read('big.txt') + read('long.txt'));
});

test('stops at twelve turns without applying the pending thirteenth tool call', async (t) => {
  const f = fixture(t);
  const requests = fakeOllama(t, (_results, _init, turn) => turn === 12 ? write('extra.js', 'too late') : read());
  await assert.rejects(f.run(read()), /12-turn limit/);
  assert.equal(requests.length, 12);
  assert.equal(fs.existsSync(path.join(f.appDir, 'extra.js')), false);
});

test('stopping the update aborts the in-flight Ollama request and prevents follow-up tools', async (t) => {
  const f = fixture(t);
  const controller = new AbortController();
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let requestAborted = false;
  const requests = fakeOllama(t, (_results, init) => new Promise((resolve) => {
    init.signal!.addEventListener('abort', () => {
      requestAborted = true;
      resolve(write('extra.js', 'too late'));
    }, { once: true });
    markStarted();
  }));
  const work = f.run(read(), { signal: controller.signal });
  await started;
  stopLocalEdits(controller);
  await assert.rejects(work, /code update was stopped/);
  assert.equal(requestAborted, true);
  assert.equal(requests.length, 1);
  assert.equal(fs.existsSync(path.join(f.appDir, 'extra.js')), false);
});

test('does not execute the seed tools if the Claude run used up its deadline', async (t) => {
  const f = fixture(t);
  const requests = fakeOllama(t, () => assert.fail('The Ollama request should not start'));
  await assert.rejects(f.run(edit('Hello', 'Welcome'), { deadline: Date.now() - 1 }), /longer than 20 minutes/);
  assert.equal(requests.length, 0);
  assert.match(fs.readFileSync(f.file, 'utf8'), /Hello/);
});
