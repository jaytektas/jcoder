// jcoder — a coding agent for a local LLM server
// Copyright (C) 2026 Jason Roughley
// SPDX-License-Identifier: GPL-3.0-or-later
//
// This program is free software: you can redistribute it and/or modify it
// under the terms of the GNU General Public License as published by the Free
// Software Foundation, either version 3 of the License, or (at your option)
// any later version. It is distributed WITHOUT ANY WARRANTY; see the LICENSE
// file for details.

import { chat, listModels, serverContext, serverInfo, imageCount, textOf, type Content, type Handlers, type Message, type Part, type Reply, type ToolCall, type ToolSchema } from "./client.js";
import { saveSettings, type Config } from "./config.js";
import type { Image } from "./images.js";
import { DROP_DAYS, dropped, PRESETS, resolveAdvisors, type Advisor } from "./advisors.js";
import { agentPrompt } from "./prompt.js";
import { formatActionLedger, log as writeLog, logAction, saveSession, storeContent, type Session } from "./session.js";
import { Jobs } from "./jobs.js";
import { readOnly, schemas, TOOLS, type Approval, type Todo, type ToolContext, type ToolResult } from "./tools.js";
import { resolveToolName, textToolCalls } from "./recover.js";
import { duration, preview } from "./ui.js";
import { continuePrompt, IDLE_LIMIT, parseVerdict, runCheck, verdictPrompt, type Goal } from "./goal.js";
import type { AgentStatus, View } from "./view.js";

export const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** A bar for reading the prompt, but only when there's enough uncached to take a while. */
function readingProgress(view: View, label: string, extra = () => "") {
  return (done: number, total: number, cached: number) => {
    if (total - cached < 2000 || done >= total) return;
    view.busy(label, [`${k(done)}/${k(total)} tokens`, extra()].filter(Boolean).join(" · "), done / total);
  };
}

/** A server sub-agents can run on. */
interface Endpoint {
  name: string;
  cfg: Config;
  contextWindow: number;
  slots: number;
  running: number;
}

/**
 * Hands out endpoints to sub-agents: the first with a free slot, agent
 * servers before the main one, never more than `max` agents in all. When
 * everything is busy, callers wait for a release.
 */
const BROWSER_READ_ACTIONS = new Set(["screenshot", "text", "html", "tabs", "console", "url", "title", "get", "read"]);

function msgTokens(m: Message): number {
  let chars = textOf(m.content).length;
  const images = imageCount(m.content);
  if (m.role === "assistant" && m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  if (m.role === "assistant" && m.reasoning_content) chars += m.reasoning_content.length;
  return Math.ceil(chars / 3.5) + images * 1024;
}

/**
 * Keep the most recent complete exchanges verbatim across compaction so the model
 * never loses immediate context (or what it just ran mid-turn), while guaranteeing
 * tool_calls and their tool results stay paired and token usage stays bounded.
 */
function sliceTail(messages: Message[], maxTokens: number, maxUnits = 6): { tail: Message[]; startIndex: number } {
  const units: { start: number; msgs: Message[]; tokens: number }[] = [];
  for (let i = 1; i < messages.length; ) {
    const m = messages[i];
    if (m.role === "assistant" && m.tool_calls?.length) {
      let j = i + 1;
      while (j < messages.length && messages[j].role === "tool") j++;
      const group = messages.slice(i, j);
      const stripped = group.map((x) =>
        x.role === "assistant" && x.reasoning_content ? { ...x, reasoning_content: undefined } : x,
      );
      units.push({ start: i, msgs: stripped, tokens: stripped.reduce((s, x) => s + msgTokens(x), 0) });
      i = j;
    } else if (m.role === "tool") {
      // Orphaned tool result — skip so we never start a tail on a tool message.
      i++;
    } else {
      const stripped = m.role === "assistant" && m.reasoning_content ? { ...m, reasoning_content: undefined } : m;
      units.push({ start: i, msgs: [stripped], tokens: msgTokens(stripped) });
      i++;
    }
  }
  // Never keep every unit — leave at least the oldest unit for compaction to actually shrink history.
  if (units.length <= 1 || maxTokens <= 0) return { tail: [], startIndex: messages.length };
  const kept: typeof units = [];
  let used = 0;
  for (let u = units.length - 1; u >= 1 && kept.length < maxUnits; u--) {
    if (used + units[u].tokens > maxTokens) break;
    kept.unshift(units[u]);
    used += units[u].tokens;
  }
  if (!kept.length) return { tail: [], startIndex: messages.length };
  return { tail: kept.flatMap((u) => u.msgs), startIndex: kept[0].start };
}

/** A tool call's one-line summary, as shown when it runs. Paths inside the project read shorter relative to it. */
export function toolLine(name: string, args: any, cwd: string): string {
  const tool = TOOLS[name];
  if (!tool) return "";
  try {
    return tool.summary(args ?? {}).replaceAll(cwd + "/", "").replaceAll(cwd, ".");
  } catch {
    return "";
  }
}

class Pool {
  private waiting: (() => void)[] = [];
  private total = 0;
  constructor(
    readonly endpoints: Endpoint[],
    /** Read on every acquire: /setting maxAgents changes it mid-session. */
    private max: () => number,
  ) {}
  async acquire(signal: AbortSignal): Promise<Endpoint | null> {
    for (;;) {
      if (signal.aborted) return null;
      const free = this.total < this.max() ? this.endpoints.find((e) => e.running < e.slots) : undefined;
      if (free) {
        free.running++;
        this.total++;
        return free;
      }
      await new Promise<void>((r) => this.waiting.push(r));
    }
  }
  release(e: Endpoint) {
    e.running--;
    this.total--;
    this.waiting.shift()?.();
  }
  /** The cap changed: everyone waiting looks again. */
  wake() {
    const w = this.waiting;
    this.waiting = [];
    w.forEach((r) => r());
  }
}

/**
 * What a sub-agent shows: not its output, which is for the main model, but
 * one status line in the parent's view. Its permission questions go to the
 * user labelled with its name; it can't ask anything else.
 */
class SubView implements View {
  private st: AgentStatus;
  private timer?: NodeJS.Timeout;
  constructor(
    private parent: View,
    private id: string,
    description: string,
    server = "",
  ) {
    this.st = { description, label: "Starting", detail: "", tools: 0, started: Date.now(), server };
    parent.agentUpdate(id, { ...this.st });
  }
  /** It got a slot after waiting for one: the clock starts now. */
  start(server: string) {
    Object.assign(this.st, { label: "Starting", detail: "", started: Date.now(), server });
    this.parent.agentUpdate(this.id, { ...this.st });
  }
  private update() {
    // Tokens stream fast; the status line needn't.
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.parent.agentUpdate(this.id, { ...this.st });
    }, 150);
  }
  busy(label: string, detail = "") {
    this.st.label = label;
    this.st.detail = detail;
    this.update();
  }
  thinking() {}
  text() {}
  endMessage() {}
  tool(name: string, summary: string) {
    this.st.tools++;
    this.st.last = `${name} ${summary.split("\n")[0]}`;
    this.update();
  }
  result() {}
  notice(text: string, tone?: "info" | "warn" | "error") {
    if (tone === "error") this.parent.notice(`agent "${this.st.description}": ${text}`, tone);
  }
  approve(tool: string, summary: string) {
    return this.parent.approve(tool, `(agent "${this.st.description}") ${summary}`);
  }
  async ask() {
    return null;
  }
  todos() {}
  agentUpdate() {}
  turnDone() {}
  close() {
    clearTimeout(this.timer);
  }
  get tools() {
    return this.st.tools;
  }
}

/** The same tool on the same target this many times in a row gets a nudge to stop redoing it. */
const REDO_LIMIT = 4;

export class Agent {
  /** Tokens the next request's prompt will be, roughly: last prompt + last reply. */
  used = 0;
  private lastCached = 0;
  private lastPrompt = 0;
  private lastSpeed?: number;
  /** path -> mtime when the model last read or wrote it. */
  readonly seen = new Map<string, number>();
  private allowed = new Set<string>();
  private abort?: AbortController;
  /** Consecutive identical tool calls, to catch loops. */
  private repeat = { key: "", result: "", count: 0 };
  /** The same tool on the same target in a row, whatever the content: redoing one thing. */
  private redo = { key: "", count: 0 };
  /** Tool calls in the current turn, for a sub-agent's budget. */
  private calls = 0;
  readonly jobs = new Jobs();
  todos: Todo[] = [];
  /** Fixed for the session, except by /browser: the tool list is part of the prompt the server caches. */
  tools: ToolSchema[];
  readonly advisors: Advisor[];
  private agents = 0;
  /** Where sub-agents run; worked out on first use. */
  private pool?: Promise<Pool>;
  /** Messages the user typed while a turn runs, taken between tool calls so the model sees them before its next step. */
  inbox?: () => Promise<{ text: string; images: Image[] } | null>;
  /** /goal: worked towards turn after turn until it's met. */
  goal?: Goal;
  /** Whether the last turn was stopped by the user. */
  private lastStopped = false;
  /** True while an automatic idle compaction is running (abortable without noise when the user returns). */
  private idleCompacting = false;
  /** Prevents idle auto-compaction from firing more than once without new work in between. */
  private idleCompactDone = false;
  /** How the last goal ended: met, or given up on (out of turns, stuck, or the check failed). */
  goalOutcome?: "met" | "gave up";

  constructor(
    private cfg: Config,
    public session: Session,
    public contextWindow: number,
    private view: View,
    /** Set for a sub-agent: its name, and the conversation whose log gets its record. */
    private sub?: { description: string; parent: Session; maxTools: number },
  ) {
    this.advisors = resolveAdvisors(cfg.advisors, cfg.advisorTimeout);
    this.tools = this.toolList();
  }

  private toolList(): ToolSchema[] {
    const cfg = this.cfg;
    return schemas({ advisors: this.advisors, searchUrl: cfg.searchUrl, maxAgents: cfg.maxAgents, browser: cfg.browser }, !!this.sub);
  }

  /** /browser on or off: the tool list changes, so the server's cache of the prompt starts again. */
  toolsChanged(): void {
    this.tools = this.toolList();
  }

  /** maxAgents changed: agents waiting for a slot go by the new cap. */
  agentsChanged(): void {
    void this.pool?.then((p) => p.wake());
  }

  /** A sub-agent's record goes into its parent's log, marked with its name. */
  private log(event: Record<string, unknown>) {
    if (this.sub) writeLog(this.sub.parent, { ...event, agent: this.sub.description });
    else writeLog(this.session, event);
  }

  get messages(): Message[] {
    return this.session.messages;
  }

  get running(): boolean {
    return this.abort !== undefined;
  }

  get isIdleCompacting(): boolean {
    return this.idleCompacting;
  }

  /** True when this session has uncompacted work sitting at or above idleCompactAt. */
  get canIdleCompact(): boolean {
    return (
      !this.running &&
      !this.goal &&
      !this.idleCompactDone &&
      this.messages.length > 2 &&
      this.contextWindow > 0 &&
      this.used >= this.cfg.idleCompactAt * this.contextWindow
    );
  }

  stop(): void {
    this.abort?.abort();
  }

  toolContext(signal: AbortSignal): ToolContext {
    return {
      cwd: this.session.cwd,
      mode: this.cfg.mode,
      signal,
      maxChars: this.cfg.maxToolChars,
      bashTimeout: this.cfg.bashTimeout,
      searchUrl: this.cfg.searchUrl,
      jobs: this.jobs,
      advisors: this.advisors,
      dropAdvisor: this.cfg.dropAdvisors === "never" ? undefined : (a, why) => this.dropAdvisor(a, why),
      ask: (q, options) => this.view.ask(q, options),
      setTodos: (items) => {
        this.todos = items;
        this.view.todos(items);
      },
      approve: (t, summary) => this.approve(t, summary),
      seen: this.seen,
      runAgent: this.sub ? undefined : (description, task) => this.runAgent(description, task, signal),
    };
  }

  /** Stops asking an advisor that ignores us: until restart, or for good in the settings. */
  private dropAdvisor(a: Advisor, why: string) {
    if (dropped.has(a.name)) return;
    dropped.add(a.name);
    const policy = this.cfg.dropAdvisors;
    const days = DROP_DAYS[policy];
    if (policy !== "permanent" && !days) {
      this.view.notice(`Not asking ${a.name} again this session (${why}).`, "warn");
      return;
    }
    // Saved in the settings, on its entry: a preset entry, a named one, or a
    // new entry for a preset that came from the environment.
    const mark = days ? { disabledUntil: new Date(Date.now() + days * 86_400_000).toISOString() } : { disabled: true };
    const list = [...this.cfg.advisors];
    const at = list.findIndex((s) => (s.name ?? (s.preset ? PRESETS[s.preset.toLowerCase()]?.name : "") ?? "").toLowerCase() === a.name.toLowerCase());
    if (at >= 0) list[at] = { ...list[at], ...mark };
    else {
      const preset = Object.entries(PRESETS).find(([, p]) => p.name === a.name)?.[0];
      list.push(preset ? { preset, ...mark } : { name: a.name, baseUrl: a.baseUrl, model: a.model, ...mark });
    }
    this.cfg.advisors = list;
    saveSettings({ advisors: list });
    this.view.notice(
      days
        ? `Not asking ${a.name} until ${new Date(mark.disabledUntil!).toLocaleString()} (${why}); its disabledUntil in the settings.`
        : `Advisor ${a.name} turned off in the settings (${why}). Remove its "disabled" to bring it back.`,
      "warn",
    );
  }

  /**
   * The servers sub-agents can use: the agentServers that answer (their
   * model, slots and context read from them when not set), then the main
   * server unless agentsOnMain is off.
   */
  private buildPool(): Promise<Pool> {
    return (this.pool ??= (async () => {
      const endpoints: Endpoint[] = [];
      for (const s of this.cfg.agentServers.filter((s) => !s.disabled && s.baseUrl)) {
        const name = s.name ?? s.baseUrl.replace(/^https?:\/\//, "");
        const cfg: Config = { ...this.cfg, baseUrl: s.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, ""), apiKey: s.apiKey ?? "", model: s.model ?? "" };
        // The mode is the user's now, not what it was when the pool was made.
        Object.defineProperty(cfg, "mode", { get: () => this.cfg.mode, enumerable: true });
        try {
          if (!cfg.model) cfg.model = (await listModels(cfg))[0] ?? "";
          if (!cfg.model) throw new Error("it lists no models");
          const ctx = (await serverContext(cfg)) ?? this.cfg.contextWindow;
          endpoints.push({ name, cfg, contextWindow: ctx, slots: s.slots ?? serverInfo(cfg.baseUrl).slots ?? 1, running: 0 });
        } catch (e: any) {
          this.view.notice(`Agent server ${name} isn't answering (${e.cause?.code ?? e.message}); not using it this session.`, "warn");
        }
      }
      if (this.cfg.agentsOnMain || !endpoints.length) {
        if (!this.cfg.agentsOnMain) this.view.notice("No agent server answered, so agents run on the main server.", "warn");
        endpoints.push({ name: "main", cfg: this.cfg, contextWindow: this.contextWindow, slots: this.cfg.slots > 0 ? this.cfg.slots : (serverInfo(this.cfg.baseUrl).slots ?? 4), running: 0 });
      }
      const slots = endpoints.reduce((n, e) => n + e.slots, 0);
      return new Pool(endpoints, () => (this.cfg.maxAgents > 0 ? Math.min(this.cfg.maxAgents, slots) : slots));
    })());
  }

  /** A sub-agent with a fresh context does `task` and reports back. */
  private async runAgent(description: string, task: string, signal: AbortSignal): Promise<ToolResult> {
    if (this.cfg.maxAgents === 0) return { content: "Not run: the user has turned sub-agents off. Do the work yourself.", error: true };
    const id = `${this.session.id}-agent${++this.agents}`;
    // On screen while it waits for a slot too, so an agent is never invisible.
    const view = new SubView(this.view, id, description);
    view.busy("Waiting for a free slot");
    const pool = await this.buildPool();
    const ep = await pool.acquire(signal);
    if (!ep) {
      view.close();
      this.view.agentUpdate(id, null);
      return { content: "Not run: the user interrupted." };
    }
    {
      const cwd = this.session.cwd;
      const session: Session = { id, cwd, model: ep.cfg.model, messages: [{ role: "system", content: agentPrompt(cwd) }], updated: "" };
      const where = ep.name === "main" ? "" : ep.name;
      view.start(where);
      const agent = new Agent(ep.cfg, session, ep.contextWindow, view, { description, parent: this.session, maxTools: this.cfg.agentMaxTools });
      agent.allowed = this.allowed; // "don't ask again" covers its agents too
      const stop = () => agent.stop();
      signal.addEventListener("abort", stop);
      const started = Date.now();
      this.log({ type: "agent", description, task, server: ep.name, model: ep.cfg.model });
      try {
        const report = await agent.turn(task);
        const secs = Math.round((Date.now() - started) / 1000);
        const summary = `"${description}"${where ? ` on ${where}` : ""} · ${duration(secs)} · ${view.tools} tool call${view.tools === 1 ? "" : "s"}`;
        if (signal.aborted) return { content: "The user interrupted the agent.", display: `stopped after ${summary}` };
        if (!report.trim()) return { content: "The agent finished without a report.", display: `no report · ${summary}`, error: true };
        return { content: `Report from the agent ("${description}"):\n\n${report}`, display: `${summary}\n${preview(report, 4)}` };
      } finally {
        signal.removeEventListener("abort", stop);
        view.close();
        this.view.agentUpdate(id, null);
        pool.release(ep);
      }
    }
  }

  /** `goal`: written by jcoder to carry on towards the goal, not typed by the user. */
  private addUser(text: string, images: Image[], goal = false) {
    const content: Content = images.length
      ? [{ type: "text", text }, ...images.map((i): Part => ({ type: "image_url", image_url: { url: i.url } }))]
      : text;
    this.messages.push({ role: "user", content });
    this.log({ type: "user", content: storeContent(content), goal: goal || undefined });
  }

  /**
   * A side question about the conversation (/btw): one reply, no tools, kept
   * out of the history and the log, so a running turn carries on untouched.
   * Sends the same messages and tools as the turn, so the server can reuse
   * the prompt it has cached.
   */
  async btw(question: string, h: Handlers, signal: AbortSignal): Promise<string> {
    const ask = `[A side question from the user while you work. Answer it briefly from what you already know: you can't use tools for it, and your task carries on afterwards.]\n\n${question}`;
    const reply = await chat(this.cfg, this.aside(ask), this.tools, h, signal, {
      toolChoice: "none",
      effort: this.cfg.effort === "off" ? "off" : "low",
    });
    return reply.content;
  }

  /** The history with `ask` added as a user message, for a one-off question kept out of it. */
  private aside(ask: string): Message[] {
    const messages = [...this.messages];
    // Mid-turn the last tool calls may not have results yet; every call needs one.
    const last = messages.findLastIndex((m) => m.role === "assistant");
    const calls = last >= 0 ? (messages[last] as { tool_calls?: ToolCall[] }).tool_calls ?? [] : [];
    const answered = new Set(messages.slice(last + 1).flatMap((m) => (m.role === "tool" ? [m.tool_call_id] : [])));
    for (const c of calls)
      if (!answered.has(c.id)) messages.push({ role: "tool", tool_call_id: c.id, content: "(still running)" });
    const end = messages[messages.length - 1];
    // Some chat templates won't take two user messages in a row.
    if (end?.role === "user")
      messages[messages.length - 1] = {
        role: "user",
        content: typeof end.content === "string" ? `${end.content}\n\n${ask}` : [...end.content, { type: "text", text: ask }],
      };
    else messages.push({ role: "user", content: ask });
    return messages;
  }

  /** Sets the goal (turn count from 0), or clears it. */
  setGoal(g?: { text: string; check?: string }): void {
    this.goal = g && { text: g.text, check: g.check, turns: 0, idle: 0 };
    this.goalOutcome = undefined;
    this.log(g ? { type: "goal", event: "set", text: g.text, check: g.check } : { type: "goal", event: "clear" });
  }

  /**
   * After a turn, with a goal set: checks it, and returns the message that
   * starts the next turn, or null when there's no next turn (no goal, met,
   * out of turns, stuck, or the user stopped it).
   */
  async goalNext(): Promise<string | null> {
    const g = this.goal;
    if (!g) return null;
    if (this.lastStopped) {
      this.view.notice("◎ Goal paused. It's checked again after your next message; /goal clear drops it.", "warn");
      return null;
    }
    g.idle = this.calls ? 0 : g.idle + 1;
    g.turns++;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    let v: { met: boolean; reason: string };
    try {
      this.view.busy(g.check ? `Checking the goal: ${g.check}` : "Checking the goal");
      v = g.check
        ? await runCheck(g.check, this.session.cwd, this.cfg.bashTimeout, signal)
        : parseVerdict((await chat(this.cfg, this.aside(verdictPrompt(g)), this.tools, {}, signal, {
            toolChoice: "none",
            effort: this.cfg.effort === "off" ? "off" : "low",
          })).content);
    } catch (e: any) {
      if (!signal.aborted) {
        this.view.notice(`◎ Couldn't check the goal (${e.message}); paused. Send a message to carry on, or /goal clear.`, "error");
        this.log({ type: "goal", event: "error", message: e.message });
      }
      v = { met: false, reason: "" };
      this.goalOutcome = "gave up";
    } finally {
      this.abort = undefined;
    }
    if (signal.aborted) {
      this.view.notice("◎ Goal check stopped; goal paused. It's checked again after your next message.", "warn");
      return null;
    }
    if (!v.reason) return null; // the check failed: said above
    this.log({ type: "goal", event: v.met ? "met" : "unmet", turn: g.turns, reason: v.reason });
    if (v.met) {
      this.goal = undefined;
      this.goalOutcome = "met";
      this.view.notice(`◎ Goal met after ${g.turns} turn${g.turns === 1 ? "" : "s"}: ${v.reason}`);
      return null;
    }
    g.last = v.reason;
    const first = v.reason.split("\n")[0].replace(/[.\s]+$/, "");
    if (g.turns >= this.cfg.goalMaxTurns) {
      this.goal = undefined;
      this.goalOutcome = "gave up";
      this.view.notice(`◎ Goal not met after ${g.turns} turns (goalMaxTurns); dropped. Last check: ${first}. /goal again to keep going.`, "warn");
      return null;
    }
    if (g.idle >= IDLE_LIMIT) {
      this.goal = undefined;
      this.goalOutcome = "gave up";
      this.view.notice(`◎ Goal dropped: ${g.idle} turns in a row with no tool calls, so it looks stuck. Last check: ${first}`, "warn");
      return null;
    }
    this.view.notice(`◎ Goal not met (turn ${g.turns}/${this.cfg.goalMaxTurns}): ${first}`);
    return continuePrompt(g, v.reason);
  }

  /** Runs one user request to the end: model, tools, model, ... Resolves with the final reply. */
  async turn(text: string, images: Image[] = [], goal = false): Promise<string> {
    let final = "";
    // Older turns keep their thinking: stripping it changes the prompt right after the system prompt,
    // so the server re-reads the whole conversation (minutes on a long one). Compacting drops it.
    this.turnTokens = 0;
    this.idleCompactDone = false;
    this.addUser(text, images, goal);
    this.abort = new AbortController();
    const signal = this.abort.signal;
    const started = Date.now();
    this.calls = 0;
    let nudged = false;
    try {
      for (;;) {
        if (this.used > this.cfg.compactAt * this.contextWindow) await this.compact(signal, true);
        const reply = await this.generate(signal);
        if (!reply) break;
        this.recoverCalls(reply);
        final = reply.content;
        this.log({
          type: "assistant",
          content: reply.content,
          reasoning: reply.reasoning || undefined,
          tool_calls: reply.toolCalls.length ? reply.toolCalls : undefined,
          finish: reply.finish,
          usage: reply.usage,
        });
        this.messages.push({
          role: "assistant",
          content: reply.content || null,
          ...(reply.toolCalls.length ? { tool_calls: reply.toolCalls } : {}),
          // Its thinking goes back with it: without it a model loses track over a long turn.
          ...(this.cfg.keepThinking && reply.reasoning.trim() ? { reasoning_content: reply.reasoning } : {}),
        });
        if (reply.finish === "length") {
          this.view.notice("The reply hit the server's length limit, or the context is full.", "warn");
          break;
        }
        if (!reply.toolCalls.length) {
          // A call left in the text that names no tool: say so once and let the model try again.
          if (!nudged && /<tool_call>|<function=/.test(reply.content)) {
            nudged = true;
            const ask = `[Your tool call came through as text and wasn't run: it names no tool. The tools are ${this.tools.map((t) => t.function.name).join(", ")}. Make the call again with one of them.]`;
            this.view.notice("The model wrote a tool call as text; asking it to retry.", "warn");
            this.messages.push({ role: "user", content: ask });
            this.log({ type: "user", content: ask });
            continue;
          }
          break;
        }
        await this.runTools(reply.toolCalls, signal);
        // Saved as it goes, so a crash or a kill mid-turn keeps the work done so far.
        if (!this.sub) saveSession(this.session);
        if (signal.aborted) break;
        const more = this.sub ? null : await this.inbox?.();
        if (more) this.addUser(more.text, more.images);
        if (this.sub && this.calls >= this.sub.maxTools) {
          // Out of budget: no more tools, just the report.
          const ask = `You've used ${this.calls} tool calls, the limit for a sub-agent. Stop now and write your report: what's done, what isn't, and what you found.`;
          this.messages.push({ role: "user", content: ask });
          this.log({ type: "user", content: ask });
          const last = await this.generate(signal, true);
          if (last) {
            final = last.content;
            this.messages.push({ role: "assistant", content: last.content || null });
            this.log({ type: "assistant", content: last.content, reasoning: last.reasoning || undefined, usage: last.usage });
          }
          break;
        }
      }
    } catch (e: any) {
      if (!signal.aborted) this.view.notice(`error: ${e.message}`, "error");
      this.log({ type: "error", message: e.message });
    } finally {
      this.abort = undefined;
      this.lastStopped = signal.aborted;
      if (!this.sub) saveSession(this.session);
    }
    this.view.turnDone({
      seconds: (Date.now() - started) / 1000,
      status: [this.tokens, this.used ? this.status() : ""].filter(Boolean).join(" · "),
      stopped: signal.aborted,
    });
    return final;
  }

  /**
   * Repairs tool calls a model got slightly wrong, before they're recorded:
   * a near-miss name (`read` for `read_file`) is mapped to the tool it means,
   * and a call left in the reply's text (the server couldn't parse it, or the
   * name matched nothing) is taken out of the text and run. Without this the
   * turn ended with the raw <tool_call> on screen and nothing run.
   */
  private recoverCalls(reply: Reply) {
    const offered = this.tools.map((t) => t.function.name);
    for (const c of reply.toolCalls) {
      const name = resolveToolName(c.function.name, offered);
      if (name && name !== c.function.name) c.function.name = name;
    }
    if (reply.toolCalls.length || reply.finish === "length") return;
    const found = textToolCalls(reply.content, this.tools);
    if (!found) return;
    reply.content = found.rest;
    reply.toolCalls = found.calls;
    reply.finish = "tool_calls";
  }

  status(): string {
    const parts = [`ctx ${k(this.used)}/${k(this.contextWindow)} (${this.usedPct}%)`];
    if (this.lastPrompt) parts.push(`cache ${Math.round((100 * this.lastCached) / this.lastPrompt)}%`);
    if (this.lastSpeed) parts.push(`${this.lastSpeed.toFixed(0)} tok/s`);
    return parts.join(" · ");
  }

  get usedPct(): number {
    return Math.round((100 * this.used) / this.contextWindow);
  }

  /** Tokens the model has written this turn, over every call: thinking, text and tool calls. */
  private turnTokens = 0;
  private get tokens(): string {
    return this.turnTokens ? `↓ ${k(this.turnTokens)} tokens` : "";
  }

  /** One model call, streamed to the view. Returns null if interrupted or failed. */
  private async generate(signal: AbortSignal, noTools = false, retried = false): Promise<Reply | null> {
    const before = this.turnTokens;
    let printed = "";
    let streamed = false;
    this.view.busy("Thinking", this.tokens);
    try {
      const reply = await chat(
        this.cfg,
        this.messages,
        this.tools,
        {
          onReasoning: (t) => {
            streamed = true;
            this.turnTokens++;
            if (this.cfg.showThinking) this.view.thinking(t);
            this.view.busy("Thinking", this.tokens);
          },
          onContent: (t) => {
            streamed = true;
            printed += t;
            this.turnTokens++;
            this.view.text(t);
            this.view.busy("Writing", this.tokens);
          },
          onToolArgs: (name) => {
            streamed = true;
            this.turnTokens++;
            this.view.busy(`Preparing ${name}`, this.tokens);
          },
          onPromptProgress: readingProgress(this.view, "Reading", () => this.tokens),
        },
        signal,
        noTools ? { toolChoice: "none" } : {},
      );
      this.view.endMessage();
      if (reply.usage) {
        this.lastPrompt = reply.usage.prompt;
        this.lastCached = reply.usage.cached;
        this.used = reply.usage.prompt + reply.usage.completion;
        // Streamed chunks are only roughly tokens; the server's count is exact.
        if (reply.usage.completion) this.turnTokens = before + reply.usage.completion;
        if (reply.usage.genPerSec) this.lastSpeed = reply.usage.genPerSec;
      }
      if (!reply.content && !reply.toolCalls.length && reply.reasoning)
        this.view.notice("The model only thought and gave no answer.", "warn");
      return reply;
    } catch (e: any) {
      this.view.endMessage();
      if (signal.aborted) {
        // Keep the history well-formed: every user message gets an answer.
        this.messages.push({ role: "assistant", content: (printed ? printed + "\n" : "") + "[interrupted by the user]" });
        this.log({ type: "interrupted", content: printed });
        return null;
      }
      // The connection dropped before anything came back (a server restarting, or one that died on the
      // request): try once more before giving up on the turn. Not after output, which would show twice.
      if (!retried && !streamed && (e.message === "fetch failed" || /terminated|ECONNRESET|socket/i.test(e.message))) {
        this.view.notice(`The server dropped the connection (${e.message}); trying again…`, "warn");
        this.log({ type: "retry", message: e.message });
        await new Promise((r) => setTimeout(r, 3000));
        return this.generate(signal, noTools, true);   // stopped meanwhile: that call says so
      }
      this.view.notice(`error: ${e.message}`, "error");
      this.messages.push({ role: "assistant", content: `[request failed: ${e.message}]` });
      this.log({ type: "error", message: e.message });
      return null;
    }
  }

  private async runTools(calls: ToolCall[], signal: AbortSignal): Promise<void> {
    // Stopping isn't failing: not shown in red or counted as failed.
    const interrupted: ToolResult = { content: "Not run: the user interrupted." };
    for (let i = 0; i < calls.length; ) {
      // Agent calls side by side run at the same time; everything else in turn.
      let j = i + 1;
      if (calls[i].function.name === "agent") while (j < calls.length && calls[j].function.name === "agent") j++;
      const batch = calls.slice(i, j);
      const results = await Promise.all(batch.map((c) => (signal.aborted ? interrupted : this.runTool(c, signal))));
      batch.forEach((c, n) => this.record(c, results[n]));
      i = j;
    }
  }

  private record(call: ToolCall, result: ToolResult) {
    {
      this.messages.push({ role: "tool", tool_call_id: call.id, content: result.content });
      this.log({
        type: "tool",
        id: call.id,
        name: call.function.name,
        content: storeContent(result.content),
        display: result.display,
        error: result.error || undefined,
      });
    }
  }

  private async runTool(call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    const name = call.function.name;
    const tool = TOOLS[name];
    let args: any;
    try {
      args = JSON.parse(call.function.arguments || "{}");
    } catch {
      this.view.tool(name, "");
      this.view.result("bad arguments", true);
      return { content: `Your arguments for ${name} were not valid JSON. Send them again.`, error: true };
    }
    if (!tool) {
      this.view.tool(name, "");
      this.view.result("no such tool", true);
      return { content: `There is no tool called ${name}. Tools: ${Object.keys(TOOLS).join(", ")}.`, error: true };
    }
    this.view.tool(name, toolLine(name, args, this.session.cwd));
    this.view.busy(`Running ${name}`, this.tokens);

    let result: ToolResult;
    if (this.cfg.mode === "ro" && tool.writes) {
      result = { content: `Read-only mode: ${name} is not allowed. Tell the user what you would do instead.`, error: true };
    } else {
      try {
        result = await tool.run(args, this.toolContext(signal));
      } catch (e: any) {
        result = { content: `${name} failed: ${e.message}`, error: true };
      }
    }
    this.view.result(result.display ?? preview(textOf(result.content), 6), !!result.error, textOf(result.content));
    this.recordAction(name, tool, args, result);

    this.calls++;
    const target = args.path ?? args.command ?? args.url ?? args.pattern;
    const redoKey = target === undefined ? "" : `${name}:${target}`;
    if (redoKey && redoKey === this.redo.key) this.redo.count++;
    else this.redo = { key: redoKey, count: 1 };
    if (this.redo.count >= REDO_LIMIT && typeof result.content === "string") {
      const what = name === "write_file" ? `rewritten ${target}` : name === "edit_file" ? `edited ${target}` : `run ${name} on ${String(target).slice(0, 80)}`;
      result.content += `\n\n[You've ${what} ${this.redo.count} times in a row. Stop redoing it: it's done unless something is actually broken. Move on, or finish.]`;
    }
    // A sub-agent is told to wrap up at two thirds of its tool calls, and stopped for its report at all of them.
    const soft = this.sub && Math.max(1, Math.floor((this.sub.maxTools * 2) / 3));
    if (soft && this.calls === soft && typeof result.content === "string")
      result.content += `\n\n[That's ${soft} tool calls. Wrap up: finish only what's essential, then write your report. At ${this.sub!.maxTools} your tools stop.]`;

    const key = name + call.function.arguments;
    const text = textOf(result.content);
    if (key === this.repeat.key && text === this.repeat.result) this.repeat.count++;
    else this.repeat = { key, result: text, count: 1 };
    if (this.repeat.count >= 3 && typeof result.content === "string")
      result.content += `\n\n[You have made this exact call ${this.repeat.count} times with the same result. Stop and try something different.]`;
    return result;
  }

  private async approve(tool: string, summary: string): Promise<Approval> {
    const mode = this.cfg.mode;
    if (mode === "auto" || this.allowed.has(tool)) return { ok: true };
    if (mode === "edit" && (tool === "write_file" || tool === "edit_file")) return { ok: true };
    if (mode === "edit" && tool === "bash" && readOnly(summary)) return { ok: true };
    const a = await this.view.approve(tool, summary);
    if (a.always) this.allowed.add(tool);
    return a;
  }

  /** Record any side-effecting tool call into the session's generalised action log. */
  private recordAction(name: string, tool: { writes: boolean }, args: any, result: ToolResult): void {
    const out = textOf(result.content);
    if (result.error && /^(?:User declined\.|Read-only mode:)/.test(out)) return;
    const rel = (p: string) => p.replaceAll(this.session.cwd + "/", "").replaceAll(this.session.cwd, ".");
    let summary: string | null = null;
    let status = result.error ? "err" : "ok";
    if (name === "write_file" || name === "edit_file") {
      summary = rel(String(args.path ?? ""));
    } else if (name === "bash") {
      const cmd = String(args.command ?? "").trim();
      if (!cmd) return;
      if (!args.background && readOnly(cmd)) return;
      summary = cmd;
      if (args.background) {
        const bg = /^Started (\S+)/.exec(out);
        status = bg ? `bg ${bg[1]}` : "bg";
      } else {
        const st = /\[(exit \d+|killed [^\]]+|interrupted[^\]]*)\]\s*$/.exec(out);
        if (st) status = st[1];
      }
    } else if (name === "bash_stop") {
      summary = String(args.id ?? "");
    } else if (name === "agent") {
      summary = String(args.description ?? "");
    } else if (name === "browser") {
      const act = String(args.action ?? "").toLowerCase();
      if (!act || BROWSER_READ_ACTIONS.has(act)) return;
      summary = toolLine(name, args, this.session.cwd);
    } else if (tool.writes) {
      summary = toolLine(name, args, this.session.cwd);
    }
    if (summary === null) return;
    const target = this.sub ? this.sub.parent : this.session;
    logAction(target, { tool: name, summary, status, agent: this.sub?.description });
  }

  /**
   * Replaces the history with a summary. It sends the same tools and history
   * as a normal turn so the server can reuse its cache for all of it.
   */
  async compact(signal: AbortSignal, midTurn: boolean, idle = false): Promise<void> {
    let lastUserIdx = -1;
    for (let i = this.messages.length - 1; i >= 1; i--) {
      if (this.messages[i].role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    const lastUser = lastUserIdx >= 0 ? this.messages[lastUserIdx] : undefined;
    const ask =
      "Stop working for a moment. The conversation is about to be cut to save space. " +
      "Write a first-person summary ('I did ...', 'I edited ...', 'I started ...') that lets you carry on seamlessly: " +
      "the user's goal and requests, everything YOU already did, changed, ran, or left active in the environment, " +
      "decisions made, files changed and how, the current state (what works, what fails, exact errors), " +
      "and the next steps. Be specific: paths, commands, function names, identifiers. About 800 to 1200 words. No tool calls.";
    this.view.busy("Compacting: reading", "", 0);
    // Writing: the bar fills towards the length asked for (~1500 tokens) and
    // waits at 95% if the summary runs long.
    const EXPECTED = 1500;
    let tokens = 0;
    const reply = await chat(
      this.cfg,
      [...this.messages, { role: "user", content: ask }],
      this.tools,
      {
        onPromptProgress: readingProgress(this.view, "Compacting: reading"),
        onContent: () => this.view.busy("Compacting: summarising", `${k(++tokens)} tokens`, Math.min(0.95, tokens / EXPECTED)),
      },
      signal,
      { effort: "off", toolChoice: "none", maxTokens: 4096 },
    );
    const summary = reply.content.trim();
    if (!summary) throw new Error("compaction produced no summary");
    const before = this.used;
    const maxTail = Math.min(Math.floor(this.contextWindow * 0.15), 16000);
    const { tail, startIndex } = sliceTail(this.messages, maxTail, 6);
    const tailHasLastUser = lastUserIdx >= startIndex;
    let text =
      "This conversation was compacted to save space. Everything in the summary and action log below was done by YOU earlier in this same session (not by another agent or a separate session).\n\n" +
      `Summary of your work so far:\n\n${summary}`;
    const ledger = formatActionLedger(this.sub ? this.sub.parent : this.session);
    if (ledger) text += `\n\n${ledger}`;
    let images: Part[] = [];
    if (midTurn && lastUser && !tailHasLastUser) {
      text += `\n\nThe last thing the user said before the cut, word for word (already part of the summary above, not a new message):\n${textOf(lastUser.content)}\n\nCarry on with the work. Anything the user says from here on comes after this summary, and the newest message is the one to answer.`;
      if (Array.isArray(lastUser.content)) images = lastUser.content.filter((p) => p.type === "image_url");
    } else if (midTurn && tail.length) {
      text += "\n\nThe most recent turns follow verbatim below. Carry on with the work.";
    }
    if (this.todos.length)
      text += `\n\nYour to-do list:\n${this.todos.map((t) => `[${t.status === "done" ? "x" : t.status === "in_progress" ? ">" : " "}] ${t.text}`).join("\n")}`;
    if (this.goal)
      text += `\n\nThe goal you're working towards (/goal): ${this.goal.text}${this.goal.check ? `\nIt's met when \`${this.goal.check}\` exits 0.` : ""}`;
    const running = this.jobs.list().filter((j) => !j.exit);
    if (running.length) text += `\n\nBackground jobs still running:\n${running.map((j) => `${j.id}: ${j.command}`).join("\n")}`;
    const content: Content = images.length ? [{ type: "text", text }, ...images] : text;
    this.log({ type: "compact", tokensBefore: this.used, summary, keptTail: tail.length });
    const next: Message[] = [this.messages[0], { role: "user", content }];
    if (tail.length) {
      if (tail[0].role === "user") next.push({ role: "assistant", content: "Understood — continuing from the compacted context." });
      next.push(...tail);
    }
    if (!midTurn && next[next.length - 1].role !== "assistant") next.push({ role: "assistant", content: "Got it. What next?" });
    this.session.messages = next;
    this.estimateUsed();
    this.seen.clear();
    this.idleCompactDone = true;
    this.view.notice(`${idle ? "Idle auto-compacted" : "Compacted"}: ~${k(before)} → ~${k(this.used)} tokens`);
    if (!this.sub) saveSession(this.session);
  }

  /** /compact from the prompt, or automatic idle compaction when idle=true. */
  async compactNow(idle = false): Promise<void> {
    this.abort = new AbortController();
    this.idleCompacting = idle;
    const signal = this.abort.signal;
    try {
      await this.compact(signal, false, idle);
    } catch (e: any) {
      if (idle) {
        // Stay quiet when aborted by the user returning or when the server is offline (e.g. GPUs switched away).
        this.idleCompactDone = true;
        if (!signal.aborted && !/fetch failed|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket|terminated/i.test(String(e?.message ?? ""))) {
          this.view.notice(`Idle auto-compact skipped: ${e.message}`, "warn");
        }
      } else {
        this.view.notice(signal.aborted ? "Compaction stopped." : `error: ${e.message}`, signal.aborted ? "warn" : "error");
      }
    } finally {
      this.idleCompacting = false;
      this.abort = undefined;
    }
  }

  /** Estimate after loading a saved session; corrected by the first reply. */
  estimateUsed(): void {
    // ~3.5 characters a token, ~1000 an image (it varies by model; the first reply gives the real count).
    let chars = JSON.stringify(this.tools).length;
    let images = 0;
    for (const m of this.messages) {
      chars += textOf(m.content).length;
      images += imageCount(m.content);
      if (m.role === "assistant" && m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
      if (m.role === "assistant" && m.reasoning_content) chars += m.reasoning_content.length;
    }
    this.used = Math.ceil(chars / 3.5) + images * 1024;
  }
}
