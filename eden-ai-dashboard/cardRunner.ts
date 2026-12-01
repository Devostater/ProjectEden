// The card runner: when a card sits in "Ready" with a teammate assigned, that teammate's AI does the
// work, the result is added to the card as a note, and the card moves to "Review" for the owner.
import { stopProviderRetries, canTryRequestedModel, needsSpendingFallback, withSpendingNotice, canUseWeb, generate, providerFor, fallbackModels, providerLabel, defaultModel, estimateCost, type ProviderId } from './providers';
import type { Agent, Project, Card } from './src/types/index';
import { logActivity } from './activity';
import { aiPaused } from './control';
import { generateForProject, projectAiLabel } from './toolbox';
import { manualProviderFor } from './src/grok';

interface RunnerStore {
  agents: Agent[];
  projects?: Project[];
  cards?: Card[];
}

const MAX_AT_ONCE = 2; // cards worked on at the same time
const TICK_MS = 4000;
const running = new Set<string>();
const runningTitles = new Map<string, string>(); // card id -> "Card title (Project)", for telling you what a restart would stop

const now = () => new Date().toISOString();
const noteId = () => `note-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

// Auto-switch allows other connected AIs when a teammate's chosen AI is unavailable.
// Spending blocks are handled inside generate, including when auto-switch is off.
export const autoSwitch = () => !/^(0|off|no|false)$/i.test((process.env.AUTO_SWITCH_MODEL || '').trim());

// Models to try for this teammate, in order: their own AI first, then other connected ones.
function modelQueue(agent: Agent): string[] {
  const wanted = agent.model || defaultModel();
  const wantedProvider = providerFor(wanted);
  const own = canTryRequestedModel(wanted) ? [wanted] : [];
  if (!autoSwitch()) return own;
  return [...own, ...fallbackModels(wantedProvider)];
}

// Ask one teammate something directly, using their own AI first and other connected ones after.
import { isOffline, localModelFor, localModels, kindFor, fitsNow } from './offline';
import { refreshOllamaModels } from './extraAI';
import { knowledgeFor } from './knowledge';
import { graphicsModelFor } from './graphics';
import { devicesNote, showFromResult } from './teamDevices';

export async function askTeammate(
  agent: Agent,
  system: string,
  prompt: string,
  opts: { maxTokens?: number; onlyModels?: string[] } = {}
): Promise<{ text: string; provider: ProviderId; tokens: number; via?: string; notice?: string }> {
  const wanted = agent.model || defaultModel();
  const wantedProvider = providerFor(wanted);
  if (isOffline() && !localModels().length) await refreshOllamaModels().catch(() => {});
  // `onlyModels` pins the AI (free-only rooms use Gemini only, never a paid fallback).
  // Offline: the local model that suits this teammate's job first, then any other model on this PC.
  const offlineFirst = (agent.localModel && localModels().includes(agent.localModel) && fitsNow(agent.localModel) ? agent.localModel : null) || localModelFor(kindFor(wanted, agent.role));
  const requested = opts.onlyModels?.[0] || wanted;
  const queue = needsSpendingFallback(requested)
    ? [requested]
    : isOffline()
    ? [...new Set([offlineFirst, ...localModels()].filter(Boolean) as string[])]
    : opts.onlyModels
    ? opts.onlyModels
    : [...(canTryRequestedModel(wanted) ? [wanted] : []), ...fallbackModels(wantedProvider)];
  let lastError = 'No AI is available right now. Set one up in Account → Connections.';
  for (const model of queue) {
    try {
      const r = await generate({ model, system, prompt: prompt + knowledgeFor(prompt.slice(-600)), role: agent.role, localModel: agent.localModel, maxTokens: opts.maxTokens ?? 8000 });
      if (r.text.trim()) {
        agent.totalRuns += 1;
        agent.totalTokens += r.tokens || 0;
        return { text: r.text.trim(), provider: r.provider, tokens: r.tokens || 0, notice: r.notice, via: r.provider !== wantedProvider ? providerLabel(r.provider) : undefined };
      }
      lastError = 'The AI returned an empty answer.';
    } catch (err: any) {
      lastError = err?.message || 'failed';
      if (stopProviderRetries(err)) break;
    }
  }
  throw new Error(lastError);
}

function buildPrompt(project: Project, card: Card, all: Card[] = []): string {
  const parts = [`Project: ${project.name}`];
  if (project.goal) parts.push(`Project goal: ${project.goal}`);
  if (project.repo) parts.push(`GitHub repository: ${project.repo}`);
  parts.push(`\nTask: ${card.title}`);
  if (card.details) parts.push(card.details);
  const earlier = (card.dependsOn || []).map((id) => all.find((c) => c.id === id)).filter((c): c is Card => !!c);
  if (earlier.length) {
    parts.push('\nFinished work from earlier cards that this task builds on:');
    for (const dep of earlier) {
      const result = [...dep.notes].reverse().find((n) => n.kind === 'result');
      parts.push(`--- "${dep.title}"${result ? ` (by ${result.author}):\n${result.text.slice(0, 4000)}` : ': finished, no written result.'}`);
    }
  }
  if (card.notes.length) {
    parts.push('\nNotes on this card so far, oldest first (earlier results and the owner\'s feedback):');
    // Token saver: only the newest result is sent in full. Older results are cut short (each revision replaced
    // them already); the owner's feedback is always kept whole.
    const shown = card.notes.filter((n) => n.kind !== 'error');
    const lastResult = [...shown].reverse().find((n) => n.kind !== 'feedback');
    for (const n of shown) {
      const who = n.kind === 'feedback' ? `The owner's feedback` : n.revised ? `${n.author} (earlier result, marked Revised)` : n.author;
      const old = n.kind !== 'feedback' && n !== lastResult && n.text.length > 600;
      parts.push(`--- ${who}:\n${old ? `${n.text.slice(0, 600)}\n[…older result shortened]` : n.text}`);
    }
    parts.push('\nIf the owner left feedback after the last result, deliver a revised result that addresses it. Give the complete new version, not just the changes.');
  }
  // What the studio already knows about this (other cards, Nexus plans, your docs), from the local knowledge base.
  parts.push(knowledgeFor(`${card.title} ${card.details || ''} ${project.name}`, `Card: ${card.title} (`));
  return parts.join('\n');
}

const systemFor = (agent: Agent, material = '') =>
  `${agent.systemInstruction}
You are ${agent.name} (${agent.role}), working on a task card for the studio owner. Deliver the finished work for this task in full, ready to use, in clear Markdown. Start with the result itself, not an introduction. If something essential is missing, make a sensible assumption, list it in one line at the end under "Assumptions", and carry on.
You can only produce text. You cannot change files or the app, run anything, or contact anyone, so never say that you did.${devicesNote(material)}`;

async function work(cardId: string, getStore: () => RunnerStore, save: () => void) {
  const find = () => (getStore().cards || []).find((c) => c.id === cardId);
  const card = find();
  const project = (getStore().projects || []).find((p) => p.id === card?.projectId);
  const agent = getStore().agents.find((a) => a.id === card?.assigneeId);
  if (!card || !project || !agent) return;

  let result: { text: string; provider: ProviderId; usedWeb?: boolean; notice?: string } | null = null;
  let usedTokens = 0; // what this run used, added to the card's totals below
  let usedCost = 0; // estimate; a project's own connection is billed on its own keys, so it is not priced here
  let lastError = 'No AI is available right now.';
  const wantedProvider = providerFor(agent.model || defaultModel());
  // Everything the teammate is given for this card. It also decides which links they may put on your tablet.
  const prompt = buildPrompt(project, card, getStore().cards || []);
  // Heavy graphics work goes to Unreal through Aura first, when it's open (see graphics.ts).
  const viaUnreal = graphicsModelFor(card, getStore().agents, agent);
  // A project set to use its own AI connection (Toolbox): its cards are answered there, with the project's keys.
  // Unless the project allows a backup, nothing is sent to the team's AIs when that connection fails.
  let viaProject: string | undefined;
  let teamAllowed = true;
  if (project.ai?.use) {
    try {
      const r = await generateForProject(project, { system: systemFor(agent, prompt), prompt, role: agent.role, localModel: agent.localModel, maxTokens: 8000 });
      if (r?.text.trim()) {
        agent.totalRuns += 1;
        agent.totalTokens += r.tokens || 0;
        usedTokens += r.tokens || 0;
        result = { text: r.text.trim(), provider: r.notice ? 'extra' : wantedProvider, notice: r.notice };
        viaProject = r.via;
      } else lastError = `${projectAiLabel(project.ai.use)} returned an empty answer.`;
    } catch (err: any) {
      lastError = err?.message || 'failed';
      if (stopProviderRetries(err)) teamAllowed = false;
    }
    teamAllowed = teamAllowed && project.ai.fallback === true;
    if (!result && project.ai.fallback !== true && !lastError.startsWith('Request skipped.')) lastError += ' The team\'s AIs were not used, because this project only uses its own connection.';
  }
  for (const model of result || !teamAllowed ? [] : [...(viaUnreal ? [viaUnreal] : []), ...modelQueue(agent)]) {
    try {
      const r = await generate({ model, system: systemFor(agent, prompt), prompt, role: agent.role, localModel: agent.localModel, hard: card.priority === 'high', web: canUseWeb(agent), maxTokens: 8000 });
      if (r.text.trim()) {
        agent.totalRuns += 1;
        agent.totalTokens += r.tokens || 0;
        usedTokens += r.tokens || 0;
        usedCost += estimateCost(r.provider, r.tokens || 0);
        result = { text: r.text.trim(), provider: r.provider, usedWeb: r.usedWeb, notice: r.notice };
        break;
      }
      lastError = 'The AI returned an empty answer.';
    } catch (err: any) {
      lastError = err?.message || 'failed';
      if (stopProviderRetries(err)) break;
    }
  }

  // The owner may have edited, moved or deleted the card while the AI was working.
  const current = find();
  if (!current) return;
  const stillOurs = current.column === 'doing' && current.runState === 'running';
  // Running totals for the card, across every run (a card sent back for changes adds to them).
  if (usedTokens) {
    current.tokens = (current.tokens || 0) + usedTokens;
    current.estimatedCost = Number(((current.estimatedCost || 0) + usedCost).toFixed(4));
  }
  if (result) {
    current.notes.push({
      id: noteId(),
      author: agent.name,
      text: withSpendingNotice(result),
      at: now(),
      kind: 'result',
      via: result.notice ? 'Ollama' : viaProject || (result.provider !== wantedProvider ? providerLabel(result.provider) : undefined),
      web: result.usedWeb || undefined,
    });
    if (stillOurs) {
      current.column = 'review';
      current.reviewAt = now();
      current.order = Date.now();
    }
    current.runState = undefined;
    current.runMessage = undefined;
    logActivity('done', `${agent.name} finished "${current.title}" (${project.name}). It is waiting in Review.`);
    const shown = showFromResult(result.text, prompt);
    if (shown.length) logActivity('info', `${agent.name} put a link on ${shown.join(' and ')}.`);
  } else {
    current.notes.push({ id: noteId(), author: 'System', text: `${agent.name} couldn't finish this: ${lastError}`, at: now(), kind: 'error' });
    if (stillOurs) current.column = 'todo';
    current.runState = 'failed';
    current.runMessage = lastError;
    logActivity('error', `${agent.name} could not finish "${current.title}" (${project.name}): ${lastError}`, { reason: lastError, retry: { kind: 'card', id: current.id } });
  }
  current.updatedAt = now();
  save();
}

// The scheduler. Each teammate works on one card at a time. When their card moves on (to Review, or
// it is waiting for something), they are free again and take, in order:
//   1. their own next Ready card, preferring the workstream they last worked in;
//   2. an unassigned Ready card in any workstream they are a member of, which they then own.
// So a teammate waiting on you in one workstream keeps busy in another until their next card is back.
const lastBranch = new Map<string, string>(); // teammate id -> workstream they last worked in

export const runningCards = () => running.size;
// The cards being worked on right now, named for the owner (title and teammate).
export const runningCardNames = () => [...running].map((id) => runningTitles.get(id) || 'a card');
// Is the runner working on this card right now?
export const isCardRunning = (cardId: string) => running.has(cardId);

// Cards already skipped (and logged), so the same line is not written every few seconds.
const skipped = new Set<string>();
function skipOnce(cardId: string, message: string) {
  if (skipped.has(cardId)) return;
  skipped.add(cardId);
  logActivity('info', message);
}

function tick(getStore: () => RunnerStore, save: () => void) {
  if (aiPaused()) return; // Pause AI: start nothing new
  const store = getStore();
  const projects = store.projects || [];
  const all = store.cards || [];
  const rank = { high: 0, normal: 1, low: 2 } as const;
  const runnable = (c: Card) => {
    const p = projects.find((p) => p.id === c.projectId);
    return c.column === 'ready' && !running.has(c.id) && !!p && p.status === 'active' && p.autoRun !== false;
  };
  const byPriority = (a: Card, b: Card) => rank[a.priority] - rank[b.priority] || a.order - b.order;
  const blockersOf = (c: Card) => (c.dependsOn || []).map((id) => all.find((x) => x.id === id)).filter((x) => x && x.column !== 'done') as Card[];
  const branchName = (c: Card) => projects.find((p) => p.id === c.projectId)?.branches?.find((b) => b.id === c.branchId)?.name || '';

  let changed = false;
  const hold = (card: Card, message: string) => {
    if (card.runState !== 'waiting' || card.runMessage !== message) {
      card.runState = 'waiting';
      card.runMessage = message;
      changed = true;
    }
  };

  // Mark cards that can't start yet, so the board says why.
  const candidates = all.filter(runnable);
  for (const card of candidates) {
    const blockers = blockersOf(card);
    if (blockers.length) hold(card, `Waiting for: ${blockers.map((c) => c.title).join(', ')}`.slice(0, 220));
    else if (card.runState === 'waiting' && card.runMessage?.startsWith('Waiting for:')) {
      card.runState = undefined;
      card.runMessage = undefined;
      changed = true;
    }
  }
  // Queued cards wait until their start time.
  const due = (c: Card) => !c.startAfter || Date.parse(c.startAfter) <= Date.now();
  for (const card of candidates) {
    if (!due(card) && !blockersOf(card).length) hold(card, `Queued: starts ${new Date(card.startAfter!).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`);
    else if (due(card) && card.runState === 'waiting' && card.runMessage?.startsWith('Queued:')) {
      card.runState = undefined;
      card.runMessage = undefined;
      changed = true;
    }
  }
  const startable = candidates.filter((c) => {
    if (blockersOf(c).length || !due(c)) return false;
    if (manualProviderFor(c.tags) === 'grok') {
      hold(c, 'Grok is waiting for a pasted reply. Open this card to copy its brief.');
      return false;
    }
    return true;
  }).sort(byPriority);
  // A card that just finished is in Review while the runner is still wrapping it up: note it, start nothing.
  for (const c of all) {
    if (c.column === 'review' && running.has(c.id)) skipOnce(c.id, `${store.agents.find((a) => a.id === c.assigneeId)?.name || 'The teammate'} already has this card in Review`);
    else if (c.column !== 'review') skipped.delete(c.id);
  }

  const busy = new Set(all.filter((c) => c.runState === 'running' && c.assigneeId).map((c) => c.assigneeId!));
  for (const agent of store.agents) {
    if (running.size >= MAX_AT_ONCE) break;
    if (busy.has(agent.id)) continue;

    const mine = startable.filter((c) => c.assigneeId === agent.id);
    const preferred = lastBranch.get(agent.id);
    let card: Card | undefined = mine.find((c) => c.branchId === preferred) || mine[0];
    let claimed = false;
    if (!card) {
      // Nothing of their own: pick up unassigned work in a workstream they belong to.
      card = startable.find((c) => {
        if (c.assigneeId) return false;
        const branch = projects.find((p) => p.id === c.projectId)?.branches?.find((b) => b.id === c.branchId);
        return !!branch?.memberIds.includes(agent.id);
      });
      claimed = !!card;
    }
    if (!card) continue;

    // A card that is already being worked on, or has just finished and sits in Review, is never started again
    // here. Only the owner sending it back (the "redo" action) puts it in Ready to run once more.
    if (running.has(card.id) || card.column === 'review') {
      skipOnce(card.id, `${store.agents.find((a) => a.id === card.assigneeId)?.name || agent.name} already has this card in Review`);
      continue;
    }

    // Offline: Aura runs through Claude, so its cards wait for the internet (they start by themselves after).
    if (isOffline() && agent.model?.startsWith('aura') && !needsSpendingFallback(agent.model)) {
      hold(card, 'Waiting for internet: Aura needs it. Starts by itself when you are back online.');
      continue;
    }
    if (card.runState === 'waiting' && card.runMessage?.startsWith('Waiting for internet')) {
      card.runState = undefined;
      card.runMessage = undefined;
      changed = true;
    }
    if (!projects.find((p) => p.id === card!.projectId)?.ai?.use && !isOffline() && !modelQueue(agent).length) {
      hold(card, autoSwitch() ? "Waiting: no AI is connected." : "Waiting: this teammate's AI is unavailable. Turn on Auto-switch model in Settings to use another AI.");
      continue;
    }
    if (claimed) {
      card.assigneeId = agent.id;
      startable.splice(startable.indexOf(card), 1);
    }
    busy.add(agent.id);
    running.add(card.id);
    runningTitles.set(card.id, `"${card.title}" (${agent.name})`);
    if (card.branchId) lastBranch.set(agent.id, card.branchId);
    card.column = 'doing';
    card.runState = 'running';
    card.runMessage = undefined;
    card.runStartedAt = now();
    card.updatedAt = now();
    changed = true;
    const where = [projects.find((p) => p.id === card!.projectId)?.name, branchName(card)].filter(Boolean).join(' · ');
    logActivity('work', `${agent.name} ${claimed ? 'picked up' : 'started'} "${card.title}" (${where}).`);
    const cardId = card.id;
    work(cardId, getStore, save)
      .catch((err) => console.error('Card runner error:', err))
      .finally(() => {
        running.delete(cardId);
        runningTitles.delete(cardId);
      });
  }
  if (changed) save();
}

export function startCardRunner(getStore: () => RunnerStore, save: () => void) {
  // Cards that were mid-run when the server last stopped go back to Ready and are picked up again.
  let recovered = false;
  for (const c of getStore().cards || []) {
    if (c.runState === 'running') {
      c.column = 'ready';
      c.runState = undefined;
      recovered = true;
    }
  }
  // Cards left in "In progress" that nothing is working on (moved there by hand, or left over from a
  // restart) go back to Ready if someone is assigned, so the team picks them up.
  for (const c of getStore().cards || []) {
    if (c.column === 'doing' && !c.runState && c.assigneeId && c.runStartedAt) {
      c.column = 'ready';
      recovered = true;
    }
  }
  if (recovered) save();
  setInterval(() => {
    try {
      tick(getStore, save);
    } catch (err) {
      console.error('Card runner tick failed:', err);
    }
  }, TICK_MS);
}
