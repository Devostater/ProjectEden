import { jsonObject, jsonStore } from './jsonStore';
// Code updates: the AI changes code safely, in the hub itself or in another codebase (such as LYRA).
//
//   1. You describe the change. The hub makes a separate copy of that codebase (a git worktree outside
//      it, including your uncommitted work), so the running app is never touched while the AI works.
//   2. Claude Code edits that copy. It may only read and edit files: no commands, no internet.
//   3. The hub runs that codebase's checks on the copy and shows you every changed line.
//   4. Only when you press Apply is the change copied into the real folder. Undo reverses it.
//   One update runs at a time; any others asked for meanwhile wait in a queue and start by themselves.
// Every request here must come from the hub's own page, on this computer or on a paired device the owner
// switched "Code updates" on for (see pairing.ts).
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Express } from 'express';
import { logActivity, recentActivity, fileProblem } from './activity';
import { dashboardMode, liveDashboardDirs } from './dashboardSite';
import { git } from './gitRun';
import { stopProcessTree } from './processTree';
import { changedSince, realFolderChangedMessage, unsavedWork, type UnsavedWork } from './realFolder';
import { aboutNewCodebase, updateRules } from './updatePrompt';
import { filesInDiff, recheckWaiting } from './updateOverlap';
import { packageSourceFiles, packageState, proofFilesTouched, runProof, type ProofResult } from './proof';
import { runReleaseGate, type UpdateCheck } from './updateReleaseGate';
import { cliSignedIn, providerUnavailable, recordFailure } from './providers';
import { pcBusy, onBusyChange } from './busy';
import { isOffline, onOfflineChange } from './offline';
import { LOCAL_CLAUDE_ARGS, localAgentModel, localClaudeEnv, planClaudeEnv, requireLocalAgentModel } from './localClaude';
import { ensureOllama } from './extraAI';
import { parseLocalCalls, runLocalEdits, stopLocalEdits } from './localEdits';
import { registerUpdateRoutes as mountUpdateRoutes } from './server/routes/updates';
import { codexExecArgs, unrealAnswerStatus, unrealUpdate, type UnrealToolsStatus } from './unrealUpdate';
import { codebaseAI, DEFAULT_PROOF_MINUTES, followCodebaseAI, limitTakeover, notSignedIn, readSettings, restoreHubSettings, savedHubSettings, type CodebaseSettings } from './codebaseSettings';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const STORE = path.join(APP_DIR, '.eden-updates.json');
const CODEBASES_FILE = path.join(APP_DIR, '.eden-codebases.json');
const WORK_ROOT = path.join(os.homedir(), '.eden-hub', 'updates');
const TIMEOUT_MS = 20 * 60 * 1000;
const MAX_COPY_BYTES = 5 * 1024 * 1024; // untracked files bigger than this aren't copied into the work copy

// ---- Codebases ----------------------------------------------------------------------------------

type CheckKind = 'tsc' | 'node'; // tsc: TypeScript check; node: syntax check of changed .js files + npm test

export interface Codebase extends CodebaseSettings {
  id: string;
  name: string;
  dir: string; // folder of the app inside its git repository
  check: CheckKind;
  liveDirs: string[]; // changes only here take effect without restarting the app
  restartHint: string;
  about: string; // what the AI is told about the codebase
  protect: string[]; // paths the AI must not touch
}

const HUB: Codebase = {
  id: 'hub',
  name: 'Eden AI Hub',
  dir: APP_DIR,
  check: 'tsc',
  liveDirs: liveDashboardDirs(dashboardMode(process.argv.slice(2)).dev),
  restartHint: 'close and reopen Start Eden',
  about: '"Eden AI Hub", a local web app (React + Vite front end in src/, Express server in the *.ts files at the top of this folder) that a small game studio uses to run its AI team.',
  protect: ['.env files', '.eden-* files', '.nexusflow-store.json', 'node_modules', 'the mobile/android build'],
};

// LYRA is added automatically when its folder is found; more codebases can be added from the page.
// LYRA moved to C:\AZI\Forge; the old OneDrive folder is still checked for older setups.
const LYRA_DIR =
  [path.join('C:', path.sep, 'AZI', 'Forge'), path.join(os.homedir(), 'OneDrive', 'Documents', 'Forge')].find((d) => fs.existsSync(path.join(d, 'server.js'))) ||
  path.join('C:', path.sep, 'AZI', 'Forge');
const lyraPreset = (): Codebase => ({
  id: 'lyra',
  name: 'LYRA',
  dir: LYRA_DIR,
  check: 'node',
  liveDirs: ['public/'],
  restartHint: 'close the LYRA window and open Lyra again',
  about:
    '"LYRA", the owner\'s local AI co-pilot for their game studio: a Node.js (CommonJS) app. server.js is the main server with routes/ and lib/; the browser app is in public/; tests are in test/ (node --test).',
  protect: ['data/ (personal data and settings)', 'tools/', 'node_modules', 'tablet-pin.txt', 'tablet-session.txt', '*.nova-bak and *.forge-bak files'],
});

const codebaseFile = jsonStore<(Codebase | ReturnType<typeof savedHubSettings>)[]>(CODEBASES_FILE, (value) =>
  Array.isArray(value) && value.every((c) => jsonObject(c) && typeof c.id === 'string' && typeof c.dir === 'string'), 2);
function loadCodebases(): Codebase[] {
  const extra = codebaseFile.read() ?? [];
  const list = [restoreHubSettings(HUB, extra.find((c) => c.id === 'hub')), ...extra.filter((c): c is Codebase => c.id !== 'hub')];
  if (!list.some((c) => c.id === 'lyra') && fs.existsSync(path.join(LYRA_DIR, 'server.js'))) list.push(lyraPreset());
  return list;
}
let codebases = loadCodebases();
// The hub itself is built in: only its settings are saved, and only when one differs from the default.
const saveCodebases = (list = codebases) => {
  codebaseFile.write(list.flatMap((c): (Codebase | ReturnType<typeof savedHubSettings>)[] => {
    if (c.id !== 'hub') return [c];
    const hub = savedHubSettings(c);
    return Object.keys(hub).length > 2 ? [hub] : [];
  }));
};
export const findCodebase = (id?: string) => codebases.find((c) => c.id === (id || 'hub'));

export function setCodebaseSettings(id: string, input: unknown): Codebase {
  const cb = codebases.find((c) => c.id === id);
  if (!cb) throw new Error('That codebase is not set up in the hub.');
  const settings = readSettings(input, id);
  const next = { ...cb, ...settings };
  if (settings.unreal === false) delete next.unreal;
  try {
    saveCodebases(codebases.map((c) => c === cb ? next : c));
  } catch (err: any) {
    fileProblem('save your codebases', err);
    throw new Error('Could not save the codebase settings.');
  }
  codebases[codebases.indexOf(cb)] = next;
  return next;
}

// Adds a codebase (a folder inside a git repository) and returns its id. Throws a message a person can act on.
export function addCodebase(rawName: string, rawDir: string, starter?: {
  codebase: Pick<Codebase, 'about' | 'protect' | 'restartHint' | 'liveDirs'>;
  settings: unknown;
}): string {
  const name = rawName.trim().slice(0, 40);
  const dir = rawDir ? path.resolve(rawDir.trim()) : '';
  if (!name || !dir) throw new Error('Give it a name and a folder.');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error("That folder doesn't exist.");
  try {
    git(['rev-parse', '--show-toplevel'], dir);
  } catch {
    throw new Error('That folder is not in a git repository. Code updates need git so every change can be reviewed and undone.');
  }
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `code-${Date.now().toString(36)}`;
  const same = codebases.find((c) => c.id === id);
  if (same) {
    if (path.resolve(same.dir) === dir) return id; // already registered
    throw new Error('A codebase with that name already exists.');
  }
  const isTs = fs.existsSync(path.join(dir, 'tsconfig.json'));
  const entry: Codebase = {
    id,
    name,
    dir,
    check: isTs ? 'tsc' : 'node',
    liveDirs: ['public/', 'src/'],
    restartHint: `restart ${name}`,
    about: aboutNewCodebase(name),
    protect: ['.env files', 'node_modules', 'data and settings files'],
    ...starter?.codebase,
    ...readSettings(starter?.settings, id),
  };
  if (starter) {
    saveCodebases([...codebases, entry]);
    codebases.push(entry);
    return id;
  }
  codebases.push(entry);
  try {
    saveCodebases();
  } catch (err: any) {
    fileProblem('save your codebases', err);
  }
  return id;
}

// ---- Jobs ---------------------------------------------------------------------------------------

type Status = 'queued' | 'working' | 'checking' | 'ready' | 'answered' | 'applied' | 'undone' | 'discarded' | 'failed';

export interface UpdateJob {
  id: string;
  codebaseId: string;
  request: string;
  cardId?: string; // when it was asked for from a project card
  local?: boolean; // run Claude Code on a model on this PC (Ollama) instead of your Claude plan
  localModel?: string; // the model it ran on
  codex?: boolean;
  codexTakeover?: boolean; // Codex took over because Claude's usage limit ran out
  allowUnrealChanges?: boolean;
  unrealTools?: UnrealToolsStatus;
  status: Status;
  createdAt: string;
  startedAt?: string; // when the AI began working on it (not when it was asked for), to show elapsed time
  finishedAt?: string;
  log: string[];
  summary?: string;
  lastAiMessage?: string; // the last thing the AI said in words (about 400 characters), to explain a run that changed nothing
  diff?: string; // the change, as a patch against the codebase's git repository
  files?: { path: string; added: number; removed: number }[];
  check?: UpdateCheck;
  proof?: ProofResult;
  proofRunning?: boolean;
  proofStartedAt?: string;
  needsRestart?: boolean;
  error?: string;
  interruptions?: number; // how many times the hub closed while this was running
  olderBase?: string; // id of an update applied/undone after this one was checked: it still fits, but its checks ran on older code
  baseApplied?: string[]; // this codebase's applied updates when the copy was made (see updateOverlap.ts)
  olderBaseSameFiles?: boolean; // that update changed a file this one changes too
  interrupted?: boolean; // stopped for that reason (after starting again once by itself)
  uncommitted?: number; // files in the codebase not yet saved to git (GitHub) when the update was asked for / started
  stale?: boolean; // Apply found the code had changed since this update was made, so it no longer fits
  retryOf?: string; // set on an update that was started by "Try again": the id of the earlier one
  retriedAs?: string; // set on the earlier one: the id of the fresh update started from it
  autoRetry?: boolean; // the hub started this one by itself (Apply found the earlier one no longer fits). It is never retried by itself again.
  // Saved just before Apply, so Undo can put the files back exactly as they were.
  restore?: { ref: string; commit: string; files: string[]; backup?: string; at: string };
}

const jobFile = jsonStore<UpdateJob[]>(STORE, (value) =>
  Array.isArray(value) && value.every((job) => jsonObject(job) && typeof job.id === 'string'), 2);
let jobs = jobFile.read() ?? [];

const save = () => {
  try {
    jobFile.write(jobs.slice(-50));
  } catch (err: any) {
    fileProblem('save your code updates', err);
  }
};
const now = () => new Date().toISOString();
const failedProof = (command: string, output: string, startedAt = now()): ProofResult =>
  ({ command, ok: false, output, exitCode: null, startedAt, finishedAt: now() });

// Updates that were running when the hub closed. Nothing is running yet at this point, so they can't still be
// alive. The first time, an update goes back into the queue and starts again by itself (it keeps its place, so
// it runs before anything asked for later). Cut short a second time, it is marked failed with "Try again", so
// an update that keeps stopping the hub can't go round in circles.
const interrupted: UpdateJob[] = [];
let interruptedProof = false;
for (const j of jobs) {
  j.codebaseId = j.codebaseId || 'hub';
  if (j.proofRunning) {
    interruptedProof = true;
    delete j.proofRunning;
    if (j.status === 'ready' || j.status === 'undone') {
      j.proof = failedProof(findCodebase(j.codebaseId)?.proof || '', 'The hub restarted while the proof was running. Press "Run proof again".', j.proofStartedAt);
    } else delete j.proof;
    delete j.proofStartedAt;
  }
  if (j.status !== 'working' && j.status !== 'checking') continue;
  interrupted.push(j);
  j.interruptions = (j.interruptions || 0) + 1;
  j.log = [...(j.log || []), 'The hub restarted while this was running'];
  if (j.unrealTools === 'change') {
    Object.assign(j, { status: 'failed', interrupted: true, finishedAt: now(), error: 'The hub restarted during an editor-enabled job. Check the open Unreal project for changes before retrying.' });
  } else if (j.interruptions === 1) {
    j.status = 'queued';
    delete j.error;
    j.log.push('Back in the queue: it starts again from the beginning by itself');
    logActivity('info', `A code update was cut short when the hub restarted. It is back in the queue and starts again by itself: ${j.request.slice(0, 80)}`);
  } else {
    Object.assign(j, { status: 'failed', interrupted: true, finishedAt: now(), error: 'The hub restarted while this was running (twice now). Press "Try again" once the hub is staying up.' });
    logActivity('error', `Code update stopped: the hub restarted twice while it was running. ${j.request.slice(0, 80)}`, { retry: { kind: 'update', id: j.id } });
  }
}
if (interrupted.length || interruptedProof) save();

const repoRoot = (cb: Codebase) => git(['rev-parse', '--show-toplevel'], cb.dir).trim();
// The codebase's folder relative to its repository root ('' when the codebase is the whole repository).
const relOf = (cb: Codebase) => path.relative(repoRoot(cb), cb.dir).split(path.sep).join('/');
const pathspec = (rel: string) => (rel ? ['--', rel] : ['--', '.']);

// ---- The copy of the code -----------------------------------------------------------------------

// How many files in this codebase have changes that are not saved (committed) to git yet: changed, new or deleted.
// Only a note for the owner, so a failure here gives undefined and never stops an update.
function countUncommitted(cb: Codebase): number | undefined {
  try {
    const out = git(['status', '--porcelain', '--untracked-files=all', ...pathspec(relOf(cb))], repoRoot(cb));
    return out.split('\n').filter((l) => l.trim()).length;
  } catch {
    return undefined;
  }
}

// The page refreshes every few seconds, so its banner uses a count that is at most 20 seconds old.
const uncommittedCache = new Map<string, { at: number; n: number | undefined }>();
function uncommittedNow(cb: Codebase): number | undefined {
  const hit = uncommittedCache.get(cb.id);
  if (hit && Date.now() - hit.at < 20_000) return hit.n;
  const n = countUncommitted(cb);
  uncommittedCache.set(cb.id, { at: Date.now(), n });
  return n;
}

function currentHead(cb: Codebase): string | undefined {
  try {
    return git(['rev-parse', 'HEAD'], cb.dir).trim() || undefined;
  } catch {
    return undefined;
  }
}

function cachedReading<T>(read: (cb: Codebase) => T, key: (cb: Codebase) => string) {
  const cache = new Map<string, { at: number; value: T; key: string }>();
  const reading = (cb: Codebase) => {
    const hit = cache.get(cb.id);
    if (hit && hit.at > Date.now() - 20_000 && hit.key === key(cb)) return hit.value;
    const value = read(cb);
    cache.set(cb.id, { at: Date.now(), value, key: key(cb) });
    return value;
  };
  // Read again next time: the hub itself just changed what this reading is compared with.
  reading.forget = (id: string) => void cache.delete(id);
  return reading;
}

const headNow = cachedReading(currentHead, (cb) => cb.dir);
const packageNow = cachedReading((cb) => {
  if (!cb.packageFiles) return;
  try {
    return packageState({ dir: cb.dir, pattern: cb.packageFiles, sourceFiles: packageSourceFiles(cb.dir, cb.packageFrom) });
  } catch {
    return undefined;
  }
}, (cb) => JSON.stringify([cb.dir, cb.packageFiles, cb.packageFrom]));

function makeCopy(cb: Codebase, id: string): { dir: string; appDir: string; skippedLarge: number; uncommitted?: number; real: UnsavedWork; head: string } {
  const root = repoRoot(cb);
  const rel = relOf(cb);
  const uncommitted = countUncommitted(cb);
  const dir = path.join(WORK_ROOT, id);
  fs.mkdirSync(WORK_ROOT, { recursive: true });
  // A copy left half-made by a restart (the update is retried under the same id, and the startup sweep skips copies
  // of updates still marked as working) would stop git with "already exists". Clear it first, the safe way
  // (removeCopy never deletes while the shared-packages link is inside), and forget git's stale entry.
  if (fs.existsSync(dir)) removeCopy(cb, id);
  try {
    git(['worktree', 'prune'], root);
  } catch {}
  if (fs.existsSync(dir)) throw new Error(`An old working copy of this update is still at ${dir} and could not be removed. Close anything using that folder (an editor, a terminal), then press Try again.`);
  const head = git(['rev-parse', 'HEAD'], root).trim();
  git(['worktree', 'add', '--detach', dir, head], root);
  // Bring over uncommitted work, so the AI starts from what you actually have. The same reading is kept, to
  // tell afterwards whether the real folder changed while the AI ran (see realFolder.ts).
  const real = unsavedWork(root, rel);
  if (real.diff.trim()) git(['apply', '--whitespace=nowarn', '-'], dir, real.diff);
  let skippedLarge = 0;
  for (const file of real.untracked) {
    const from = path.join(root, file);
    try {
      if (fs.statSync(from).size > MAX_COPY_BYTES) {
        skippedLarge++; // big media and data files aren't needed to change code
        continue;
      }
    } catch {
      continue;
    }
    const to = path.join(dir, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  // Mark this as the starting point, so the AI's change can be read off exactly afterwards.
  git(['add', '-A', ...pathspec(rel)], dir);
  git(['-c', 'user.name=Eden Hub', '-c', 'user.email=eden-hub@localhost', 'commit', '--no-verify', '-q', '--allow-empty', '-m', 'Starting point'], dir);
  // Share the installed packages so the checks can run in the copy.
  const appDir = rel ? path.join(dir, rel) : dir;
  const modules = path.join(cb.dir, 'node_modules');
  if (fs.existsSync(modules) && !fs.existsSync(path.join(appDir, 'node_modules'))) fs.symlinkSync(modules, path.join(appDir, 'node_modules'), 'junction');
  return { dir, appDir, skippedLarge, uncommitted, real, head };
}

function removeCopy(cb: Codebase, id: string) {
  const dir = path.join(WORK_ROOT, id);
  const prune = () => {
    try {
      git(['worktree', 'prune'], repoRoot(cb));
    } catch {}
  };
  // The folder is already gone (for example after a crash): just forget git's leftover entry for it.
  if (!fs.existsSync(dir)) return prune();
  // Remove the shared-packages link first, so nothing can follow it into the real folder. It sits in the copy's
  // top folder or one folder down, depending on where the codebase is inside its repository.
  const isLink = (p: string) => {
    try {
      return fs.lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  };
  let places = [dir];
  try {
    places = [dir, ...fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules').map((e) => path.join(dir, e.name))];
  } catch {}
  const links = places.map((p) => path.join(p, 'node_modules'));
  for (const link of links) {
    try {
      if (isLink(link)) fs.rmdirSync(link);
    } catch {}
  }
  try {
    git(['worktree', 'remove', '--force', dir], repoRoot(cb));
  } catch {
    // Git no longer knows this copy (the hub stopped half-way through making it): delete the folder itself,
    // but never while a shared-packages link is still inside it.
    try {
      if (!links.some(isLink)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
    prune();
  }
}

// Working copies left behind by updates that were cut short in the past are cleared away when the hub starts.
function sweepCopies() {
  let names: string[] = [];
  try {
    names = fs.readdirSync(WORK_ROOT);
  } catch {
    return;
  }
  for (const name of names) {
    const job = jobs.find((j) => j.id === name);
    if (job && (job.status === 'working' || job.status === 'checking')) continue; // in use right now
    removeCopy(findCodebase(job?.codebaseId) || HUB, name);
  }
}

// ---- Running the AI -----------------------------------------------------------------------------

// The codebase's own house rules (HOUSE_RULES.md in its folder), given to the AI before every update so changes reuse
// what exists, keep saved data safe and flag risky parts. Read fresh each time, so editing the file takes effect at once.
function houseRules(appDir: string): string {
  try {
    const text = fs.readFileSync(path.join(appDir, 'HOUSE_RULES.md'), 'utf8').trim();
    return text ? `\n\nHouse rules for this codebase (follow them; your summary must use their format):\n${text.slice(0, 8000)}` : '';
  } catch {
    return '';
  }
}

function describeTool(name: string, input: any): string {
  const file = input?.file_path || input?.path || input?.pattern || '';
  const short = String(file).replace(/\\/g, '/').split('/').slice(-2).join('/');
  if (name === 'Read') return `Reading ${short}`;
  if (name === 'Edit' || name === 'MultiEdit') return `Editing ${short}`;
  if (name === 'Write') return `Writing ${short}`;
  if (name === 'Glob' || name === 'Grep') return `Searching for ${String(file).slice(0, 60)}`;
  return name;
}

// The AI said its plan's usage limit is used up (for example Claude's 5-hour limit).
const USAGE_LIMIT_ERROR = /hit your .*limit|usage limit|rate.?limit|too many requests|\b429\b|quota|credit balance/i;

// The line added to the request when the AI answered with a plan or an "Understood" instead of editing files.
const MAKE_CHANGE_NOW = 'Make the change now by editing files. Do not reply with a plan or acknowledgement.';
const NO_CHANGE_MESSAGE = 'The AI did not make any change. Try rewording the request with the name of the screen you mean.';

// True when what the AI said last is just an acknowledgement ("Understood, I will…") and not a real explanation of
// why nothing needed changing: it starts like one, or it names no file and gives no reason.
function looksLikeAcknowledgement(said?: string): boolean {
  const text = (said || '').trim();
  if (!text) return true;
  if (/^[\s"'*_>#-]*(understood|i will|i'll|i shall|i am going to|i'm going to|sure|okay|ok|got it|will do|certainly|of course|absolutely|alright|noted)\b/i.test(text)) return true;
  const namesFile = /[\w.-]+\.(tsx?|jsx?|css|json|html|md|mjs|cjs)\b|[\w-]+[\\/][\w.-]+/i.test(text);
  const givesReason = /\b(because|already|since|so that|not needed|no need|nothing to|doesn'?t need|does not need|there is no|there's no|cannot|can't|unable)\b/i.test(text);
  return !namesFile && !givesReason;
}

async function runAI(cb: Codebase, job: UpdateJob, appDir: string, extra = '', beforeLocalFallback?: () => void) {
  if (job.codex && !job.codexTakeover) return runAIOnce(cb, job, appDir, null, extra);
  // On this PC when asked for, or when offline (the AI companies' servers can't be reached then). Never Codex.
  if (job.local || isOffline()) return runAIOnce(cb, job, appDir, await requireLocalAgentModel(), extra);

  const carryOn = [extra, 'Another AI started this and ran out of usage. Check the files for its unfinished edits and finish the request.'].filter(Boolean).join('\n\n');
  const takeOver = async (why: string, note: string, codexAllowed: boolean): ReturnType<typeof runAIOnce> => {
    const codex = limitTakeover({ codex: codexAllowed && cliSignedIn('openai') && !providerUnavailable('openai'), local: null }) === 'codex';
    const localModel = codex ? null : await requireLocalAgentModel().catch((error: Error) => {
      throw new Error(`${why}. ${error.message}`);
    });
    const name = codex ? 'Codex' : `a different AI on this PC (${localModel})`;
    job.log.push(`${why}, so ${name} is taking over`);
    logActivity('info', `${why} during a code update, so ${name} is finishing it.`);
    if (codex) {
      job.codex = true;
      job.codexTakeover = true;
    } else {
      delete job.codex;
      delete job.codexTakeover;
    }
    save();
    if (localModel) {
      beforeLocalFallback?.();
      return runAIOnce(cb, job, appDir, localModel, note);
    }
    try {
      return await runAIOnce(cb, job, appDir, null, note);
    } catch (err: any) {
      const message = String(err?.message || '');
      if (!USAGE_LIMIT_ERROR.test(message)) throw err;
      recordFailure('openai', message);
      return takeOver('Claude has hit its usage limit and Codex hit its usage limit too', carryOn, false);
    }
  };

  // Claude already reported its limit is used up: don't wait for it to fail again.
  if (job.codexTakeover || providerUnavailable('anthropic')) return takeOver('Claude has hit its usage limit', extra, true);
  try {
    return await runAIOnce(cb, job, appDir, null, extra);
  } catch (err: any) {
    const message = String(err?.message || '');
    if (!USAGE_LIMIT_ERROR.test(message)) throw err;
    recordFailure('anthropic', message); // remember it, so nothing else asks Claude until it resets
    return takeOver('Claude has hit its usage limit', carryOn, true);
  }
}
async function runAIOnce(cb: Codebase, job: UpdateJob, appDir: string, local: string | null, extra = '') {
  if (local) {
    await ensureOllama();
    job.localModel = local;
    job.log.push(`Running on this PC (${local})`);
  }
  job.summary = undefined;
  job.lastAiMessage = undefined; // a fresh run (for example "Try again") starts without the old message
  // A takeover never gets the Unreal editor: the codebase was set to Claude, so the owner did not choose that.
  const unreal = job.codex && !job.codexTakeover ? await unrealUpdate(cb.unreal, job.allowUnrealChanges) : undefined;
  job.unrealTools = unreal?.status;
  if (unreal?.status) {
    save();
  }
  const claudeArgs = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--tools', 'Read,Edit,Write,Glob,Grep', '--model', local ? 'sonnet' : 'claude-sonnet-5-5', ...(local ? LOCAL_CLAUDE_ARGS : [])];
  const codexArgs = codexExecArgs(unreal?.args);
  const rules = `${updateRules(cb)}${houseRules(appDir)}${unreal?.prompt ? `\n\n${unreal.prompt}` : ''}`;
  const request = `The owner's request:\n${job.request}${extra ? `\n\n${extra}` : ''}`;
  const deadline = Date.now() + TIMEOUT_MS;
  let lastText = '';
  await new Promise<void>((resolve, reject) => {
    const child = job.codex
      ? process.platform === 'win32'
        ? spawn(['codex', ...codexArgs.map((arg) => `"${arg}"`)].join(' '), { cwd: appDir, shell: true, windowsHide: true })
        : spawn('codex', codexArgs, { cwd: appDir })
      : spawn(['claude', ...claudeArgs].join(' '), { cwd: appDir, shell: true, windowsHide: true, env: local ? localClaudeEnv(local) : planClaudeEnv() });
    let buffer = '';
    let errText = '';
    const timer = setTimeout(() => {
      stopProcessTree(child); // the AI is a child of the shell: ending only the shell would leave it working
      reject(new Error('The AI took longer than 20 minutes and was stopped.'));
    }, TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', (d) => {
      buffer += d.toString();
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          if (job.codex && ev.type === 'item.completed' && ev.item?.type === 'agent_message') {
            const said = String(ev.item.text || '').trim();
            if (said) {
              job.summary = said;
              job.lastAiMessage = said.slice(0, 400);
              save();
            }
          } else if (ev.type === 'assistant') {
            for (const part of ev.message?.content || []) if (part.type === 'tool_use') job.log.push(describeTool(part.name, part.input));
            const said = (ev.message?.content || [])
              .filter((part: any) => part.type === 'text' && typeof part.text === 'string')
              .map((part: any) => part.text)
              .join('\n')
              .trim();
            if (said) {
              if (local) lastText = said;
              job.lastAiMessage = said.length > 400 ? `${said.slice(0, 400).trim()}…` : said;
            }
            if (job.log.length > 300) job.log.splice(0, job.log.length - 300);
            save();
          } else if (ev.type === 'result') {
            if (ev.is_error) errText = ev.result || 'The AI stopped with an error.';
            else job.summary = String(ev.result || '').trim();
          }
        } catch {}
      }
    });
    // Warnings (the model-name note, the connectors note) are not failures: only keep real error lines.
    child.stderr.on('data', (d) => (errText += d.toString().split(/\r?\n/).filter((l: string) => l.trim() && !/^\s*⚠|unrecognized_model|doesn't recognize the model|connectors are disabled/i.test(l)).map((l: string) => l + '\n').join('')));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && (job.codex || !errText)) resolve();
      else reject(new Error(errText.trim().split('\n').slice(-2).join(' ') || `${job.codex ? 'Codex' : 'Claude Code'} exited with ${code}`));
    });
    child.stdin.on('error', () => {}); // The process may exit before it reads the prompt.
    child.stdin.end(`${rules}\n\n${request}`);
  });
  if (local) return { model: local, rules, request, deadline, firstReply: job.summary || lastText };
}

function readChange(cb: Codebase, job: UpdateJob, dir: string) {
  const rel = relOf(cb);
  git(['add', '-A', ...pathspec(rel)], dir);
  job.diff = git(['diff', '--cached', '--binary', 'HEAD', ...pathspec(rel)], dir);
  const stat = git(['diff', '--cached', '--numstat', 'HEAD', ...pathspec(rel)], dir);
  job.files = stat
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [a, r, p] = l.split('\t');
      return { path: rel && p.startsWith(`${rel}/`) ? p.slice(rel.length + 1) : p, added: Number(a) || 0, removed: Number(r) || 0 };
    });
  job.needsRestart = job.files.some((f) => !cb.liveDirs.some((d) => f.path === d || f.path.startsWith(d)));
}

function hasTests(appDir: string) {
  try {
    // Some editors save package.json with an invisible byte-order mark; strip it before reading.
    return !!JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf-8').replace(/^\uFEFF/, '')).scripts?.test;
  } catch {
    return false;
  }
}

// Runs a command in the background and gives back its exit code and output. The hub keeps answering while it
// runs: tests and type checks take a minute or more, and waiting for them the old way froze the whole hub (pages
// stopped loading, and the watchdog restarted the hub, which killed the update that was running).
function runCommand(cmd: string, args: string[], opts: { cwd: string; timeout: number; shell?: boolean; env?: NodeJS.ProcessEnv }): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    // Through a shell the command goes as one line (the words here are fixed, never typed in by anyone).
    const child = opts.shell
      ? spawn([cmd, ...args].join(' '), { cwd: opts.cwd, shell: true, windowsHide: true, env: opts.env })
      : spawn(cmd, args, { cwd: opts.cwd, windowsHide: true, env: opts.env });
    const finish = (status: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status, out });
    };
    const timer = setTimeout(() => {
      out += `\n(Stopped: it was still running after ${Math.round(opts.timeout / 60000)} minutes.)`;
      // Through a shell the real work is a child of the shell, so stop the whole family.
      stopProcessTree(child);
      finish(null);
    }, opts.timeout);
    const add = (d: Buffer) => {
      out += d.toString();
      if (out.length > 4_000_000) out = out.slice(-2_000_000);
    };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    child.on('error', (err) => {
      out += String(err?.message || err);
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

// Runs the codebase's tests and returns the names of the ones that failed.
async function runTests(appDir: string): Promise<{ ok: boolean; failed: string[]; out: string }> {
  const r = await runCommand('npm', ['test'], { cwd: appDir, shell: true, timeout: 8 * 60 * 1000, env: { ...process.env, CI: '1' } });
  const out = r.out;
  // The test reporter marks a failed test with ✖ in front of its name.
  const failed = [...new Set([...out.matchAll(/^\s*✖\s+(.+?)(?:\s+\(\d[\d.]*m?s\))?\s*$/gm)].map((m) => m[1].trim()))].filter((n) => !/^failing tests:?$/i.test(n));
  return { ok: r.status === 0, failed, out };
}

// The type problems tsc reports, without line numbers (so a problem that only moved down a few lines still counts as the same one).
function typeProblems(out: string): string[] {
  const found = [...out.matchAll(/^(.+?)\(\d+,\d+\):\s*error\s+(TS\d+):\s*(.+)$/gm)].map((m) => `${m[1].trim().replace(/\\/g, '/')}: ${m[2]}: ${m[3].trim()}`);
  return [...new Set(found)];
}

// Runs the type check and gives back the problems it found (used before the AI starts, to know what was already wrong).
async function runTypeCheck(appDir: string) {
  const r = await runCommand('npx', ['tsc', '--noEmit', '--pretty', 'false'], { cwd: appDir, shell: true, timeout: 5 * 60 * 1000 });
  return { ok: r.status === 0, out: r.out, problems: typeProblems(r.out) };
}

async function runCheck(cb: Codebase, appDir: string, files: string[], baselineFailed: string[] = [], baselineTypeProblems: string[] = []): Promise<UpdateCheck> {
  const clean = (s: string) => s.replace(new RegExp(appDir.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'g'), '').trim().slice(-6000);
  if (cb.id === 'hub') {
    const check = await runReleaseGate((script) =>
      runCommand('npm', script === 'test' ? ['test'] : ['run', script], {
        cwd: appDir, shell: true, timeout: 8 * 60 * 1000, env: { ...process.env, CI: '1' },
      }),
    );
    return { ...check, output: clean(check.output) };
  }
  if (cb.check === 'tsc') {
    const t = await runTypeCheck(appDir);
    if (t.ok) return { ok: true, output: 'The type check found no problems.' };
    const newProblems = t.problems.filter((p) => !baselineTypeProblems.includes(p));
    const old = t.problems.length - newProblems.length;
    // Judge the change only on problems it caused; ones that were already there before the AI started are listed but don't count.
    if (newProblems.length || !t.problems.length) {
      return { ok: false, output: clean(`Type problems that this change caused:\n${newProblems.map((p) => `- ${p}`).join('\n') || '(could not tell which)'}\n\n${t.out.slice(-3500)}`) };
    }
    return { ok: true, output: `Type check: nothing new broke. ${old} problem${old === 1 ? ' was' : 's were'} already there before this change.` };
  }
  // Node: every changed .js file must parse, then the codebase's own tests must pass.
  const outputs: string[] = [];
  for (const f of files.filter((f) => /\.(c|m)?js$/.test(f) && fs.existsSync(path.join(appDir, f)))) {
    const r = await runCommand(process.execPath, ['--check', f], { cwd: appDir, timeout: 60_000 });
    if (r.status !== 0) return { ok: false, output: clean(`Syntax error in ${f}:\n${r.out}`) };
  }
  outputs.push(`${files.length} file(s) parse cleanly.`);
  if (hasTests(appDir)) {
    const t = await runTests(appDir);
    const newFailures = t.failed.filter((n) => !baselineFailed.includes(n));
    const stillFailing = t.failed.filter((n) => baselineFailed.includes(n));
    // Judge the change only on tests it broke; tests that were already failing are listed but don't count.
    if (!t.ok && (newFailures.length || !t.failed.length)) {
      return { ok: false, output: clean(`Tests that broke with this change:\n${newFailures.map((n) => `- ${n}`).join('\n') || '(could not tell which)'}\n\n${t.out.slice(-3500)}`) };
    }
    outputs.push(stillFailing.length ? `Tests: nothing new broke. Already failing before this change: ${stillFailing.join('; ')}` : 'All tests passed.');
  }
  return { ok: true, output: outputs.join('\n') };
}

let busy = false;
// A hub update that needs a restart was applied or undone since this copy of the hub started: it only
// takes effect after a restart (which also clears this). In the normal launch that is every hub update,
// because the pages are a build that the keeper makes again when the hub starts (see liveDashboardDirs).
let restartPending = false;
let onApplied: (job: UpdateJob, cb: Codebase) => void = () => {};

const proofChildren = new Map<string, ChildProcess>();
const proofStops = new Set<string>();
const typedEditRuns = new Map<string, AbortController>();
// A proof can be a long build. When the hub closes (restart, stop) it ends the proof too: left alone it would
// keep building in a copy that the next start clears away. The update then says the hub restarted.
process.once('exit', () => {
  for (const child of proofChildren.values()) stopProcessTree(child, { wait: true });
  for (const controller of typedEditRuns.values()) stopLocalEdits(controller);
});

function stopTypedEdits(job: UpdateJob) {
  const controller = typedEditRuns.get(job.id);
  if (!controller) return false;
  stopLocalEdits(controller);
  return true;
}

function markProofRunning(job: UpdateJob) {
  job.proofRunning = true;
  job.proofStartedAt = now();
  save();
}

function finishProof(job: UpdateJob) {
  proofChildren.delete(job.id);
  proofStops.delete(job.id);
  delete job.proofRunning;
  delete job.proofStartedAt;
  // The list compares this proof with the codebase's current commit: read that again, not from 20 seconds ago.
  headNow.forget(job.codebaseId);
  save();
}

function stopProof(job: UpdateJob) {
  if (!job.proofRunning) return false;
  if (!proofStops.has(job.id)) {
    proofStops.add(job.id);
    const child = proofChildren.get(job.id);
    if (child) stopProcessTree(child);
  }
  return true;
}

const appliedIds = (cb: Codebase) => jobs.filter((x) => x.codebaseId === cb.id && x.status === 'applied').map((x) => x.id);
function changedAppliedId(cb: Codebase, before: string[]) {
  const after = appliedIds(cb);
  return after.find((id) => !before.includes(id)) || before.find((id) => !after.includes(id));
}

async function proveCopy(job: UpdateJob, cb: Codebase, command: string, copy: ReturnType<typeof makeCopy>) {
  const minutes = cb.proofMinutes ?? DEFAULT_PROOF_MINUTES;
  job.log.push(`Running the proof: ${command} (time limit ${minutes} minutes)`);
  save();
  const rel = path.relative(copy.dir, copy.appDir).split(path.sep).join('/');
  const files = filesInDiff(job.diff || '').map((file) => rel && file.startsWith(`${rel}/`) ? file.slice(rel.length + 1) : file);
  const result = await runProof(command, { cwd: copy.appDir, minutes, onChild: (child) => proofChildren.set(job.id, child) });
  proofChildren.delete(job.id);
  job.proof = { ...result, head: copy.head, touches: proofFilesTouched(command, files) };
  job.log.push(result.ok ? 'Proof passed.' : result.stopped ? 'The proof was stopped.' : result.timedOut ? 'The proof ran out of time.' : 'The proof did not pass.');
  return result;
}

function startProofAgain(job: UpdateJob, cb: Codebase, command: string) {
  busy = true;
  markProofRunning(job);
  setImmediate(async () => {
    const before = appliedIds(cb);
    let attemptedCopy = false;
    try {
      if (proofStops.has(job.id)) {
        job.proof = { ...failedProof(command, 'Stopped before it finished.', job.proofStartedAt), stopped: true };
        return;
      }
      attemptedCopy = true;
      const copy = makeCopy(cb, job.id);
      try {
        git(['apply', '--whitespace=nowarn', '-'], copy.dir, job.diff);
      } catch {
        job.stale = true;
        job.proof = { ...failedProof(command, 'The change no longer fits. Press "Try again" to redo it on the current code.', job.proofStartedAt), head: copy.head };
        return;
      }
      delete job.stale;
      const result = await proveCopy(job, cb, command, copy);
      if (result.ok) {
        const changed = changedAppliedId(cb, before);
        if (changed) job.olderBase = changed;
        else {
          delete job.olderBase;
          delete job.olderBaseSameFiles;
          job.baseApplied = before;
        }
      }
    } catch (err) {
      job.proof = failedProof(command, String(err).slice(-6000), job.proofStartedAt);
    } finally {
      try {
        if (attemptedCopy) removeCopy(cb, job.id);
      } finally {
        finishProof(job);
        busy = false;
        startNext();
      }
    }
  });
}

async function process_(job: UpdateJob) {
  busy = true;
  const cb = findCodebase(job.codebaseId);
  try {
    // A queued update whose codebase has since been removed fails by itself instead of blocking the queue.
    if (!cb) throw new Error('That codebase is not set up in the hub any more.');
    // The codebase's AI setting as it is now decides who does the work, also for an update that waited in the queue.
    followCodebaseAI(job, cb);
    delete job.codexTakeover; // each start tries the codebase's own AI first
    if (job.codex && !cliSignedIn('openai')) throw new Error(notSignedIn('codex'));
    logActivity('work', `Code update started (${cb.name}): ${job.request.slice(0, 100)}`);
    job.log.push(`Making a separate copy of ${cb.name} to work on`);
    save();
    const copy = makeCopy(cb, job.id);
    job.baseApplied = appliedIds(cb);
    if (copy.uncommitted !== undefined) job.uncommitted = copy.uncommitted; // the count at the moment the copy was made
    if (copy.skippedLarge) job.log.push(`Left out ${copy.skippedLarge} large file${copy.skippedLarge === 1 ? '' : 's'} (over 5 MB) from the working copy`);
    try {
      let baselineFailed: string[] = [];
      if (cb.check === 'node' && hasTests(copy.appDir)) {
        job.log.push(`Running ${cb.name}'s tests once first, to see what already fails (about a minute or two)`);
        save();
        baselineFailed = (await runTests(copy.appDir)).failed;
        if (baselineFailed.length) job.log.push(`Already failing before any change: ${baselineFailed.join('; ')}`);
      }
      let baselineTypeProblems: string[] = [];
      if (cb.check === 'tsc' && cb.id !== 'hub') {
        job.log.push(`Running ${cb.name}'s type check once first, to see what is already wrong (about a minute)`);
        save();
        baselineTypeProblems = (await runTypeCheck(copy.appDir)).problems;
        if (baselineTypeProblems.length) job.log.push(`Already wrong before any change: ${baselineTypeProblems.length} type problem${baselineTypeProblems.length === 1 ? '' : 's'}`);
      }
      job.log.push(`${job.codex ? 'Codex' : 'Claude'} is working on the copy`);
      save();
      // The copy shows no change but the real folder changed meanwhile: the AI edited the real folder. Say so,
      // instead of "nothing was changed". Unreal jobs with the editor open are left out: there the open project
      // is expected to change.
      const mustHaveStayedInTheCopy = () => {
        if (job.files?.length || job.unrealTools === 'look' || job.unrealTools === 'change') return;
        let changed: string[] = [];
        try {
          changed = changedSince(copy.real, unsavedWork(repoRoot(cb), relOf(cb)));
        } catch {}
        if (changed.length) throw new Error(`${realFolderChangedMessage(cb.name, cb.dir, changed)}${job.lastAiMessage ? ` The AI said: "${job.lastAiMessage}"` : ''}`);
      };
      if (job.codex && !cliSignedIn('openai')) throw new Error(notSignedIn('codex'));
      let usedTypedEdits = false;
      const runInCopy = async (extra?: string) => {
        let beforeLocal = '';
        const local = await runAI(cb, job, copy.appDir, extra, () => {
          // Claude can leave part of a patch behind before hitting its limit.
          readChange(cb, job, copy.dir);
          beforeLocal = job.diff ?? '';
        });
        readChange(cb, job, copy.dir);
        mustHaveStayedInTheCopy();
        if (!local || job.diff !== beforeLocal || usedTypedEdits) return;
        const calls = parseLocalCalls(local.firstReply);
        if (!calls.length) return;
        usedTypedEdits = true;
        const controller = new AbortController();
        typedEditRuns.set(job.id, controller);
        job.log.push('The AI on this PC typed its edits, so EDEN is making them in the copy');
        save();
        try {
          job.summary = await runLocalEdits({ ...local, appDir: copy.appDir, protect: cb.protect, calls, signal: controller.signal });
          job.lastAiMessage = job.summary.slice(0, 400) || undefined;
        } finally {
          typedEditRuns.delete(job.id);
        }
        readChange(cb, job, copy.dir);
        mustHaveStayedInTheCopy();
      };
      await runInCopy();
      let answerStatus = unrealAnswerStatus(job);
      if (!answerStatus && !job.files?.length && !usedTypedEdits && !job.allowUnrealChanges && looksLikeAcknowledgement(job.lastAiMessage)) {
        // The AI only said "Understood" or made a plan: run it once more, telling it to edit the files this time.
        job.log.push('The AI replied without changing anything, so it is being asked once more to make the change');
        save();
        if (job.codex && !cliSignedIn('openai')) throw new Error(notSignedIn('codex'));
        await runInCopy(MAKE_CHANGE_NOW);
        answerStatus = unrealAnswerStatus(job);
        if (!answerStatus && !job.files?.length) throw new Error(NO_CHANGE_MESSAGE); // the raw AI text is left out on purpose
      }
      if (answerStatus) {
        job.status = answerStatus;
        logActivity('done', `Code update answered (${cb.name}).`);
        return;
      }
      if (!job.files?.length) throw new Error(`The AI finished without changing anything.${job.lastAiMessage ? ` It said: "${job.lastAiMessage}"` : ''}`);
      job.status = 'checking';
      job.log.push(cb.id === 'hub' ? 'Running the type check, tests and production build' : cb.check === 'tsc' ? 'Running the type check' : 'Checking the code and running the tests');
      save();
      job.check = await runCheck(cb, copy.appDir, job.files.map((f) => f.path), baselineFailed, baselineTypeProblems);
      delete job.proof;
      const proofCodebase = findCodebase(cb.id);
      let proofFailed = false;
      if (job.check.ok && proofCodebase?.proof) {
        markProofRunning(job);
        try {
          proofFailed = !(await proveCopy(job, proofCodebase, proofCodebase.proof, copy)).ok;
          const changed = changedAppliedId(cb, job.baseApplied);
          if (changed) job.olderBase = changed;
        } finally {
          finishProof(job);
        }
      }
      job.status = 'ready';
      const fileCount = `${job.files.length} file${job.files.length === 1 ? '' : 's'}`;
      if (proofFailed) {
        logActivity('error', `Code update ready for review (${cb.name}, ${fileCount}) but its proof failed. Open it to see the log or run the proof again.`);
      } else if (job.check.ok) {
        logActivity('done', `Code update ready for review (${cb.name}, ${fileCount}).`);
      } else {
        // Say what the check found and what to do, not only that it failed.
        const firstProblem = job.check.output.split('\n').map((l) => l.trim()).find((l) => /error|fail|broke|syntax/i.test(l)) || '';
        logActivity('error', `Code update ready for review (${cb.name}, ${fileCount}) but its checks failed${firstProblem ? ` (${firstProblem.slice(0, 160)})` : ''}. Open it and press "Ask the AI to fix it", or discard it.`, { reason: job.check.output.slice(-500), retry: { kind: 'update', id: job.id } });
      }
    } finally {
      removeCopy(cb, job.id);
    }
  } catch (err: any) {
    job.status = 'failed';
    job.error = err?.message || 'Something went wrong.';
    logActivity('error', `Code update failed (${cb?.name || job.codebaseId}): ${job.error}`, { reason: job.error, retry: { kind: 'update', id: job.id } });
  } finally {
    job.finishedAt = now();
    save();
    busy = false;
    startNext();
  }
}

// Updates asked for while another is running wait here, in the order they were asked, and start by themselves.
let waitingForRoom = false;
function startNext() {
  if (busy) return;
  const next = jobs.find((j) => j.status === 'queued');
  if (!next) return;
  // PC busy mode: queued updates wait until the PC has room (they start by themselves then).
  const needsInternet = isOffline() && !next.local && !localAgentModel();
  if (pcBusy() || needsInternet) {
    if (!waitingForRoom) logActivity('info', needsInternet ? 'Code updates are waiting for the internet (no AI on this PC can do them).' : 'Code updates are waiting: the PC is busy right now.');
    waitingForRoom = true;
    return;
  }
  waitingForRoom = false;
  next.status = 'working';
  next.startedAt = now();
  save();
  process_(next);
}

function applyPatch(cb: Codebase, diff: string, reverse = false) {
  const root = repoRoot(cb);
  const args = ['apply', '--whitespace=nowarn', ...(reverse ? ['-R'] : [])];
  git([...args, '--check', '-'], root, diff); // a patch that no longer fits changes nothing at all
  git([...args, '-'], root, diff);
}

// ---- Restore points -----------------------------------------------------------------------------
// Just before an update is applied, the hub saves the current version of every file the update touches
// as a commit under a hidden git name (refs/eden-restore/<update id>), so Undo can put them back exactly.
// It uses a temporary index, so your branch, your files and your real staging area are never touched.
const GIT_LITERAL = { GIT_LITERAL_PATHSPECS: '1' }; // file names are taken exactly as written

// The files (relative to the repository folder) that a patch adds, changes, renames or deletes.
function patchPaths(cb: Codebase, diff: string): string[] {
  const out = git(['apply', '--numstat', '-z', '-'], repoRoot(cb), diff).split('\0');
  const paths: string[] = [];
  for (let i = 0; i < out.length; i++) {
    const m = out[i].match(/^\S+\t\S+\t(.*)$/);
    if (!m) continue;
    if (m[1]) paths.push(m[1]);
    else {
      paths.push(out[i + 1], out[i + 2]); // a renamed file lists its old and new name separately
      i += 2;
    }
  }
  return [...new Set(paths.filter(Boolean))];
}

// Saves what the files look like right now (files that don't exist yet are noted as missing). Returns the commit.
function saveRestorePoint(cb: Codebase, files: string[], refName: string, label: string): string {
  const root = repoRoot(cb);
  const index = path.join(os.tmpdir(), `eden-restore-${process.pid}-${Date.now()}.index`);
  const env = { GIT_INDEX_FILE: index, ...GIT_LITERAL };
  try {
    const existing = files.filter((f) => fs.existsSync(path.join(root, f)));
    if (existing.length) git(['add', '-f', '--', ...existing], root, undefined, env);
    const tree = git(['write-tree'], root, undefined, env).trim();
    const commit = git(['-c', 'user.name=Eden Hub', '-c', 'user.email=eden-hub@localhost', 'commit-tree', tree, '-m', `${label} ${now()}`], root).trim();
    git(['update-ref', refName, commit], root);
    return commit;
  } finally {
    try {
      fs.rmSync(index, { force: true });
    } catch {}
  }
}

// Puts the files back as they were in a restore point; files that didn't exist then are removed.
function restoreFromPoint(cb: Codebase, files: string[], commit: string) {
  const root = repoRoot(cb);
  const had = new Set(git(['ls-tree', '-r', '--name-only', '-z', commit], root).split('\0').filter(Boolean));
  const back = files.filter((f) => had.has(f));
  if (back.length) git(['restore', `--source=${commit}`, '--worktree', '--', ...back], root, undefined, GIT_LITERAL);
  for (const f of files.filter((f) => !had.has(f))) {
    const full = path.join(root, f);
    try {
      fs.rmSync(full, { force: true });
      // Tidy up folders the update created that are now empty.
      for (let dir = path.dirname(full); dir.length > root.length && fs.readdirSync(dir).length === 0; dir = path.dirname(dir)) fs.rmdirSync(dir);
    } catch {}
  }
}

// ---- Backup -------------------------------------------------------------------------------------
// "Back up my work" saves a snapshot of the hub's files (everything git doesn't ignore) as a commit on a
// separate branch called eden-backups. It uses a temporary index, so your current branch, your files and
// your real staging area are never touched.
const BACKUP_FILE = path.join(APP_DIR, '.eden-backup.json');
const BACKUP_BRANCH = 'eden-backups';
const BACKUP_EVERY_MS = 24 * 60 * 60 * 1000;
// Never backed up, even if .gitignore were ever changed by mistake.
const NEVER_BACK_UP = ['**/.env*', '**/.eden-*', '**/.nexusflow-store.json', '**/node_modules', '**/node_modules/**'];

interface BackupInfo {
  at: string;
  files: number;
  changed: boolean; // false when nothing had changed since the previous backup
  auto: boolean;
}
const backupFile = jsonStore<BackupInfo>(BACKUP_FILE, (value) =>
  jsonObject(value) && typeof value.at === 'string' && typeof value.files === 'number' &&
  typeof value.changed === 'boolean' && typeof value.auto === 'boolean', 2);
let lastBackup = backupFile.read() ?? null;
let backingUp = false;

function makeBackup(): { files: number; changed: boolean } {
  const root = repoRoot(HUB);
  const rel = relOf(HUB);
  const index = path.join(os.tmpdir(), `eden-backup-${process.pid}-${Date.now()}.index`);
  const env = { GIT_INDEX_FILE: index };
  try {
    git(['add', '-A', '--', rel || '.', ...NEVER_BACK_UP.map((p) => `:(exclude,glob)${p}`)], root, undefined, env);
    const files = git(['ls-files'], root, undefined, env).split('\n').filter(Boolean).length;
    const tree = git(['write-tree'], root, undefined, env).trim();
    let parent = '';
    try {
      parent = git(['rev-parse', '--verify', '-q', `refs/heads/${BACKUP_BRANCH}`], root).trim();
    } catch {}
    if (parent && git(['rev-parse', `${parent}^{tree}`], root).trim() === tree) return { files, changed: false };
    const commit = git(
      ['-c', 'user.name=Eden Hub', '-c', 'user.email=eden-hub@localhost', 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `Eden backup ${now()}`],
      root,
    ).trim();
    // Only moves the backup branch, and only if nobody else moved it meanwhile.
    git(['update-ref', `refs/heads/${BACKUP_BRANCH}`, commit, parent || '0'.repeat(40)], root);
    return { files, changed: true };
  } finally {
    try {
      fs.rmSync(index, { force: true });
    } catch {}
  }
}

function runBackup(auto: boolean): BackupInfo {
  if (backingUp) throw new Error('A backup is already running.');
  backingUp = true;
  try {
    const { files, changed } = makeBackup();
    lastBackup = { at: now(), files, changed, auto };
    try {
      backupFile.write(lastBackup);
    } catch (err: any) {
      fileProblem('save the last backup details', err);
    }
    logActivity('done', `Code history saved (${files} file${files === 1 ? '' : 's'}${changed ? '' : ', nothing had changed since the last one'}${auto ? ', daily' : ''}).`);
    return lastBackup;
  } catch (err: any) {
    logActivity('error', `Code history didn't save: ${err.message}`);
    throw err;
  } finally {
    backingUp = false;
  }
}

// Once a day while the hub is running (checked every hour). A failed try waits a few hours before the next.
let lastAutoTry = 0;
function autoBackup() {
  if (backingUp) return;
  // Wait while the PC is busy, like the zip backup does. Not counted as a try, so the next hourly check tries again.
  if (pcBusy()) return;
  if (lastBackup && Date.now() - new Date(lastBackup.at).getTime() < BACKUP_EVERY_MS) return;
  if (Date.now() - lastAutoTry < 6 * 60 * 60 * 1000) return;
  lastAutoTry = Date.now();
  try {
    runBackup(true);
  } catch {}
}

// Starts a code update from elsewhere in the hub (a project card). Returns the job id.
// Code updates that are running or waiting their turn, named for the owner (used to warn before a restart).
export function activeUpdateNames(): { working: string[]; queued: string[] } {
  const name = (j: UpdateJob) => `"${j.request.replace(/\s+/g, ' ').slice(0, 80)}" (${findCodebase(j.codebaseId)?.name || 'a codebase'})`;
  return {
    // Checking counts too, and so does a proof that is being run again: a proof can be a long build.
    working: jobs.filter((j) => j.status === 'working' || j.status === 'checking' || j.proofRunning).map(name),
    queued: jobs.filter((j) => j.status === 'queued').map(name),
  };
}

export function requestCodeUpdate(codebaseId: string, request: string, cardId?: string, local = false, options: { allowUnrealChanges?: boolean } = {}): string {
  const cb = findCodebase(codebaseId);
  if (!cb) throw new Error('That codebase is not set up in the hub.');
  // Uses the saved sign-in check (it refreshes itself every so often) so adding to the queue is quick and never freezes the hub.
  const codex = codebaseAI(cb) === 'codex';
  if (codex && !cliSignedIn('openai')) throw new Error(notSignedIn('codex'));
  if (!codex && !local && !isOffline() && !providerUnavailable('anthropic') && !cliSignedIn('anthropic')) throw new Error(notSignedIn('claude'));
  // If another update is running, this one waits in the queue.
  const job: UpdateJob = { id: `upd-${Date.now().toString(36)}`, codebaseId: cb.id, request, cardId, local: local || undefined, status: 'queued', createdAt: now(), log: [] };
  if (codex) {
    job.codex = true;
    delete job.local;
    if (cb.unreal === true && options.allowUnrealChanges === true) job.allowUnrealChanges = true;
  }
  job.uncommitted = countUncommitted(cb); // shown right away; refreshed when the copy is actually made
  jobs.push(job);
  if (busy) logActivity('work', `Code update queued (${cb.name}): ${request.slice(0, 100)}`);
  save();
  startNext();
  return job.id;
}

// Starts a fresh update with the same request and codebase, linked to the old one (retryOf / retriedAs), then clears the
// old one away. Used by the "Try again" route and by Apply's one automatic retry (`auto`). Throws if it can't start,
// and then the old one is left as it was.
function startRetry(job: UpdateJob, opts: { note?: string; useClaude?: boolean; auto?: boolean } = {}): string {
  const note = (opts.note || '').trim().slice(0, 3000);
  // The note always fits: the request is shortened to make room for it, never the other way round.
  const header = '\n\nLast time this failed:\n';
  const base = job.request.split(header.trimEnd())[0].trimEnd();
  const request = note ? `${base.slice(0, Math.max(500, 4000 - header.length - note.length))}${header}${note}`.slice(0, 4000 + 3000) : job.request;
  const local = opts.useClaude === true ? false : job.local === true;
  const id = requestCodeUpdate(job.codebaseId, request, job.cardId, local);
  const fresh = jobs.find((j) => j.id === id);
  if (fresh) {
    fresh.retryOf = job.id;
    if (opts.auto) fresh.autoRetry = true;
  }
  job.retriedAs = id;
  job.status = 'discarded'; // only after the new one has started, so a refused retry keeps the old one
  delete job.stale;
  delete job.olderBase;
  delete job.olderBaseSameFiles;
  save();
  return id;
}

// Right after an update is applied or undone: every other finished update waiting to be applied was checked on
// code that has now changed. Ones that no longer fit are marked stale ("Try again" re-makes them now instead of
// failing later at Apply). Ones that fit (including stale ones an Undo made fit again) get olderBase: their checks
// need running again, since a change in any file (a shared type, an export) can break them. See updateOverlap.ts.
function recheckAfter(changed: UpdateJob, cb: Codebase) {
  const fits = (diff: string) => {
    try {
      git(['apply', '--whitespace=nowarn', '--check', '-'], repoRoot(cb), diff);
      return true;
    } catch {
      return false;
    }
  };
  const appliedNow = jobs.filter((x) => x.codebaseId === cb.id && x.status === 'applied').map((x) => x.id);
  const r = recheckWaiting(jobs, changed, fits, appliedNow);
  for (const id of r.current) {
    const j = jobs.find((x) => x.id === id);
    if (!j || !j.olderBase) continue;
    delete j.olderBase;
    delete j.olderBaseSameFiles;
    j.log.push(`The code is back to what this was checked on, so its checks count again`);
  }
  for (const id of r.stale) {
    const j = jobs.find((x) => x.id === id);
    if (!j) continue;
    j.stale = true;
    delete j.olderBase;
    j.log.push(`No longer fits: "${changed.request.slice(0, 60)}" changed the same code first`);
  }
  for (const id of r.refit) {
    const j = jobs.find((x) => x.id === id);
    if (!j) continue;
    delete j.stale;
    j.log.push(`Fits the code again after "${changed.request.slice(0, 60)}" was ${changed.status === 'undone' ? 'undone' : 'applied'}`);
  }
  for (const { id, sameFiles } of r.recheck) {
    const j = jobs.find((x) => x.id === id);
    if (!j) continue;
    j.olderBase = changed.id;
    j.olderBaseSameFiles = sameFiles;
    j.log.push(`Its checks ran before "${changed.request.slice(0, 60)}" was ${changed.status === 'undone' ? 'undone' : 'applied'}${sameFiles ? ', which changed the same files' : ''}`);
  }
  if (r.stale.length || r.recheck.length) {
    const parts = [r.stale.length && `${r.stale.length} no longer ${r.stale.length === 1 ? 'fits' : 'fit'}`, r.recheck.length && `${r.recheck.length} should be checked again`].filter(Boolean);
    logActivity('info', `The code changed under other finished updates for ${cb.name}: ${parts.join(', ')}. Press "Try again" on them to re-make them on the current code.`);
  }
}

export function registerUpdateRoutes(app: Express, hooks: { onApplied?: (info: { cardId?: string; request: string; codebase: string; files: number; needsRestart: boolean; restartHint: string }) => void } = {}) {
  onApplied = (job, cb) =>
    hooks.onApplied?.({ cardId: job.cardId, request: job.request, codebase: cb.name, files: job.files?.length || 0, needsRestart: !!job.needsRestart, restartHint: cb.restartHint });
  // Tidy up the working copies of updates that were cut short (now or in the past), before the next one starts.
  for (const j of interrupted) {
    const cb = findCodebase(j.codebaseId);
    if (cb) removeCopy(cb, j.id);
  }
  // Sweep right now rather than a few seconds later, so no update can start (and no half-made copy can be left
  // under the same id) before the old copies are gone. Nothing is marked as working yet, so every old copy is fair game.
  sweepCopies();
  // Updates still waiting when the hub was last closed carry on, once the hub itself is up and answering.
  setTimeout(startNext, 8000).unref?.();
  onBusyChange((isBusy) => !isBusy && startNext());
  onOfflineChange((off) => !off && startNext());

  setTimeout(autoBackup, 60 * 1000).unref(); // a minute after the hub starts, then hourly: backs up if the last one is over a day old
  setInterval(autoBackup, 60 * 60 * 1000).unref();

  mountUpdateRoutes(app, updateRouteServices());
}

// ---- Suggested updates ---------------------------------------------------------------------------
// Claude reads the codebase (read-only: it can't change anything here) together with what is happening
// in the hub right now (recent errors and activity, updates already made or turned down) and suggests a
// few specific changes. Each one can be started with one click. Refreshed on request, and by itself at
// most once a day when the page is opened, so it doesn't eat into your Claude plan.
const IDEAS_FILE = path.join(APP_DIR, '.eden-ideas.json');
interface Idea {
  title: string;
  why: string;
  request: string;
  size: 'small' | 'medium' | 'large';
}
interface IdeaSet {
  ideas: Idea[];
  at?: string;
  running?: boolean;
  error?: string;
  dismissed: string[];
}
const ideaFile = jsonStore<Record<string, IdeaSet>>(IDEAS_FILE, (value) =>
  jsonObject(value) && Object.values(value).every((set) =>
    jsonObject(set) && Array.isArray(set.ideas) && Array.isArray(set.dismissed)), 2);
const ideaSets = ideaFile.read() ?? {};
for (const s of Object.values(ideaSets)) s.running = false;
const saveIdeas = () => {
  try {
    ideaFile.write(ideaSets);
  } catch (err: any) {
    fileProblem('save your update ideas', err);
  }
};
const ideaSet = (id: string) => (ideaSets[id] ||= { ideas: [], dismissed: [] });
const IDEAS_MAX_AGE = 24 * 60 * 60 * 1000;

// Two requests count as the same idea when their first 80 letters and numbers match (ignoring capitals,
// punctuation and spacing).
const ideaKey = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 80).trim();
const SAME_IDEA_BUSY: Status[] = ['queued', 'working', 'checking', 'ready'];
// An existing update (any status) for this codebase that asks for the same thing, if there is one.
const findSameUpdate = (codebaseId: string, request: string, onlyStatuses?: Status[]) => {
  const key = ideaKey(request);
  if (!key) return undefined;
  return jobs.find((j) => j.codebaseId === codebaseId && (!onlyStatuses || onlyStatuses.includes(j.status)) && ideaKey(j.request) === key);
};

function ideasPrompt(cb: Codebase) {
  const set = ideaSet(cb.id);
  const done = jobs.filter((j) => j.codebaseId === cb.id).slice(-15).map((j) => `- [${j.status}] ${j.request.slice(0, 160)}`);
  const recent = recentActivity(60);
  return `You are reviewing ${cb.about}
You may only read files. Do not change anything.

Suggest 5 specific, useful changes to this codebase that the owner (who runs a small studio making games and digital products, and is not a programmer) would notice and value. Base them on what you actually find in the code and on what is happening right now:

Recent activity in the hub (newest last; [error] lines show what went wrong):
${recent.length ? recent.join('\n') : '(nothing yet)'}

Updates already made or tried (don't suggest these again):
${done.length ? done.join('\n') : '(none)'}

Ideas already being suggested to the owner right now (don't suggest these again, only suggest different ones):
${set.ideas.length ? set.ideas.map((i) => `- ${i.title}: ${i.request.slice(0, 160)}`).join('\n') : '(none)'}

Ideas the owner turned down (don't suggest these or close variants):
${set.dismissed.length ? set.dismissed.map((d) => `- ${d}`).join('\n') : '(none)'}

Prefer: fixing things that break or confuse, removing friction, and small features that save the owner time. Each must be doable as one change. Never suggest touching: ${cb.protect.join(', ')}.

Reply with ONLY a JSON array, no other text:
[{"title": "short name, max 8 words", "why": "one plain sentence on what the owner gains", "request": "clear instructions for a developer: what to change and where (file names)", "size": "small|medium|large"}]`;
}

// Don't look for new ideas while the owner still has this many updates waiting (ready to apply or queued),
// and not in the first minutes after the hub starts. "Find ideas anyway" skips both.
const IDEAS_MAX_WAITING = 5;
const IDEAS_QUIET_AFTER_START_MS = 10 * 60 * 1000;
const HUB_STARTED_AT = Date.now();
const lastSkipLogged: Record<string, number> = {};

// Why idea-finding should be skipped right now, or undefined when it's fine to go ahead.
function ideasSkipReason(cb: Codebase) {
  const waiting = jobs.filter((j) => j.codebaseId === cb.id && (j.status === 'ready' || j.status === 'queued')).length;
  if (waiting >= IDEAS_MAX_WAITING) {
    return `${waiting} updates for ${cb.name} are still waiting for you (ready or queued). Apply or discard some first.`;
  }
  // Claude already said its limit is used up: asking again would only fail again and add another error to the log.
  if (providerUnavailable('anthropic')) {
    return 'Claude has used up its limit for now, so idea finding waits. It starts again by itself once the limit resets.';
  }
  const sinceStart = Date.now() - HUB_STARTED_AT;
  if (sinceStart < IDEAS_QUIET_AFTER_START_MS) {
    const mins = Math.max(1, Math.ceil((IDEAS_QUIET_AFTER_START_MS - sinceStart) / 60_000));
    return `The hub just started. Idea finding waits about ${mins} more ${mins === 1 ? 'minute' : 'minutes'}.`;
  }
  return undefined;
}

// Starts looking for ideas in the background. Returns why it was skipped (nothing started), or undefined
// when it started or is already running.
function generateIdeas(cb: Codebase, force = false): string | undefined {
  if (ideaSet(cb.id).running) return undefined;
  if (!force) {
    const skip = ideasSkipReason(cb);
    if (skip) {
      // The page asks again every time it opens, so keep the log from repeating the same line.
      if (Date.now() - (lastSkipLogged[cb.id] || 0) > 10 * 60 * 1000) {
        lastSkipLogged[cb.id] = Date.now();
        logActivity('info', `Skipped looking for update ideas for ${cb.name}: ${skip}`);
      }
      return skip;
    }
  }
  runIdeas(cb);
  return undefined;
}

async function runIdeas(cb: Codebase) {
  const set = ideaSet(cb.id);
  if (set.running) return;
  set.running = true;
  set.error = undefined;
  saveIdeas();
  logActivity('work', `Looking for update ideas for ${cb.name}…`);
  try {
    const text = await new Promise<string>((resolve, reject) => {
      const args = ['-p', '--output-format', 'json', '--permission-mode', 'default', '--tools', 'Read,Glob,Grep', '--model', 'claude-sonnet-5-5'];
      const child = spawn(['claude', ...args].join(' '), { cwd: cb.dir, shell: true, windowsHide: true, env: planClaudeEnv() });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        stopProcessTree(child);
        reject(new Error('Took longer than 10 minutes.'));
      }, 10 * 60 * 1000);
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        try {
          const r = JSON.parse(out);
          if (r.is_error) return reject(new Error(String(r.result || 'Claude stopped with an error.')));
          resolve(String(r.result || ''));
        } catch {
          reject(new Error(err.trim().split('\n').slice(-2).join(' ') || `Claude Code exited with ${code}`));
        }
      });
      child.stdin.end(ideasPrompt(cb));
    });
    const json = text.slice(text.indexOf('['), text.lastIndexOf(']') + 1);
    const fresh = (JSON.parse(json) as any[])
      .filter((i) => i && i.title && i.request)
      .slice(0, 6)
      .map((i) => ({
        title: String(i.title).slice(0, 80),
        why: String(i.why || '').slice(0, 300),
        request: String(i.request).slice(0, 2000),
        size: (['small', 'medium', 'large'].includes(i.size) ? i.size : 'medium') as Idea['size'],
      }));
    if (!fresh.length) throw new Error('No ideas came back. Try again.');
    // Drop ideas that repeat an update we already have (ready, applied, discarded, failed...), that are
    // already being suggested right now, or that repeat another idea in this batch.
    const current = set.ideas.filter((i) => !!ideaKey(i.request));
    const seen = new Set<string>(current.map((i) => ideaKey(i.request)));
    const seenTitles = new Set<string>(current.map((i) => ideaKey(i.title)));
    const ideas: Idea[] = [];
    for (const idea of fresh) {
      const key = ideaKey(idea.request);
      const titleKey = ideaKey(idea.title);
      const existing = findSameUpdate(cb.id, idea.request);
      if (existing || seen.has(key) || seenTitles.has(titleKey)) {
        logActivity('work', `Skipped a repeat update idea for ${cb.name}: "${idea.title}" (${existing ? `already ${existing.status}` : 'already suggested'}).`);
        continue;
      }
      seen.add(key);
      seenTitles.add(titleKey);
      ideas.push(idea);
    }
    // Ideas already on show stay as they are; only genuinely new ones are added.
    if (!ideas.length && !current.length) throw new Error('Every idea that came back was already done or tried. Try again later.');
    set.ideas = [...current, ...ideas].slice(0, 8);
    set.at = new Date().toISOString();
    logActivity('done', ideas.length ? `${ideas.length} new update ${ideas.length === 1 ? 'idea' : 'ideas'} ready for ${cb.name} (Code updates).` : `No new update ideas for ${cb.name}: everything that came back was already suggested.`);
  } catch (err: any) {
    const raw = String(err?.message || 'Something went wrong.');
    // A used-up plan limit isn't a fault in the hub: say what to do instead of showing Claude's raw message.
    const limitHit = USAGE_LIMIT_ERROR.test(raw);
    // Remember it, so the hub stops asking Claude (and stops adding the same line to the log) until the limit resets.
    if (limitHit) recordFailure('anthropic', raw);
    const message = limitHit
      ? `Claude's usage limit is used up (${raw.replace(/\s+/g, ' ').slice(0, 120)}). Nothing is broken and there is nothing to fix: wait until it resets, then press "Find ideas" again, or connect another AI in Account → Connections.`
      : raw;
    set.error = message;
    // Not an error in the log when it's only a limit: it clears by itself.
    logActivity(limitHit ? 'info' : 'error', `Couldn't get update ideas for ${cb.name}: ${message}`);
  } finally {
    set.running = false;
    saveIdeas();
  }
}

function updateRouteServices() {
  return {
    jobs, codebases, findCodebase, uncommittedNow, runBackup, requestCodeUpdate, addCodebase, setCodebaseSettings,
    currentHead, headNow: (cb: Codebase) => headNow(cb), packageNow: (cb: Codebase) => packageNow(cb), startProofAgain, stopProof,
    canStopTypedEdits: (job: UpdateJob) => typedEditRuns.has(job.id), stopTypedEdits,
    save, startRetry, git, repoRoot, patchPaths, saveRestorePoint, applyPatch, recheckAfter, restoreFromPoint, now,
    ideaSet, generateIdeas, saveIdeas, findSameUpdate,
    get lastBackup() { return lastBackup; },
    get backingUp() { return backingUp; },
    get busy() { return busy; },
    get restartPending() { return restartPending; },
    markRestartPending: () => { restartPending = true; },
    onApplied: (job: UpdateJob, cb: Codebase) => onApplied(job, cb),
    appDir: APP_DIR,
    backupBranch: BACKUP_BRANCH,
    ideasMaxAge: IDEAS_MAX_AGE,
    sameIdeaBusy: SAME_IDEA_BUSY,
  };
}

export type UpdateRouteServices = ReturnType<typeof updateRouteServices>;

export const __codeUpdatesTest = { makeCopy, removeCopy, readChange, runAI, runCheck, runTests, findCodebase, repoRoot };
