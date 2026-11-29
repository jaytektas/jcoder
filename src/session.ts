// jcoder — a coding agent for a local LLM server
// Copyright (C) 2026 Jason Roughley
// SPDX-License-Identifier: GPL-3.0-or-later
//
// This program is free software: you can redistribute it and/or modify it
// under the terms of the GNU General Public License as published by the Free
// Software Foundation, either version 3 of the License, or (at your option)
// any later version. It is distributed WITHOUT ANY WARRANTY; see the LICENSE
// file for details.

import fs from "node:fs";
import path from "node:path";
import { textOf, type Content, type Message } from "./client.js";
import { HOME } from "./config.js";
import { restoreImage, storeImage } from "./images.js";
import { systemPrompt } from "./prompt.js";

export interface Session {
  id: string;
  cwd: string;
  model: string;
  messages: Message[];
  updated: string;
}

const DIR = path.join(HOME, "sessions");

export function newSession(cwd: string, model: string, system: string): Session {
  const id = new Date().toISOString().replace(/[:.]/g, "-");
  return { id, cwd, model, messages: [{ role: "system", content: system }], updated: "" };
}

/** Images as files under ~/.jcoder/images instead of base64 in the JSON. */
export function storeContent<T extends Content | null>(c: T): T {
  if (!Array.isArray(c)) return c;
  return c.map((p) => (p.type === "image_url" ? { ...p, image_url: { url: storeImage(p.image_url.url) } } : p)) as T;
}

function restoreContent(c: Content | null): Content | null {
  if (!Array.isArray(c)) return c;
  return c.map((p) => {
    if (p.type !== "image_url") return p;
    const url = restoreImage(p.image_url.url);
    return url ? { ...p, image_url: { url } } : { type: "text" as const, text: "[image no longer on disk]" };
  });
}

/** The current conversation, overwritten as a turn goes; what resume loads. */
export function saveSession(s: Session): void {
  if (s.messages.length < 2) return;
  s.updated = new Date().toISOString();
  const messages = s.messages.map((m) => ({ ...m, content: storeContent(m.content) }));
  fs.mkdirSync(DIR, { recursive: true });
  // Written then renamed, so a crash mid-write never leaves half a file.
  const file = path.join(DIR, `${s.id}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...s, messages }));
  fs.renameSync(`${file}.tmp`, file);
}

/** Loads a listed session's images back in, ready to send. */
export function openSession(s: Session): Session {
  s.messages = s.messages.map((m) => ({ ...m, content: restoreContent(m.content) }) as Message);
  // Today's system prompt, not the one it started with: prompt fixes reach old conversations too.
  if (s.messages[0]?.role === "system") s.messages[0] = { role: "system", content: systemPrompt(s.cwd) };
  return s;
}

export const logPath = (s: Session) => path.join(DIR, `${s.id}.log.jsonl`);

export const actionsPath = (s: Session) => path.join(DIR, `${s.id}.actions.log`);

/**
 * Append one deterministic, single-line record of a side-effecting tool call
 * (file edits, shell commands, background jobs, sub-agents, etc.) so compaction
 * can re-inject ground-truth memory of what this session did without relying on
 * the model's lossy summary.
 */
export function logAction(
  s: Session,
  entry: { tool: string; summary: string; status: string; agent?: string },
): void {
  fs.mkdirSync(DIR, { recursive: true });
  const t = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const who = entry.agent ? `[subagent: ${entry.agent.replace(/\s+/g, " ").trim().slice(0, 40)}] ` : "";
  const body = entry.summary.replace(/\s+/g, " ").trim().slice(0, 240);
  fs.appendFileSync(actionsPath(s), `${t} [${entry.status}] ${who}${entry.tool}: ${body}\n`);
}

/** All recorded side-effecting actions in this session, oldest first. */
export function readActions(s: Session): string[] {
  try {
    return fs.readFileSync(actionsPath(s), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Compact ground-truth ledger of actions taken in this session, formatted for
 * re-injection after compaction: deduplicated files modified across the entire
 * session + the most recent side-effecting actions + path to the full log.
 */
export function formatActionLedger(s: Session, maxRecent = 40): string {
  const lines = readActions(s);
  if (!lines.length) return "";
  const files = new Map<string, number>();
  for (const line of lines) {
    const m = / (?:write_file|edit_file): (.+)$/.exec(line);
    if (m) files.set(m[1], (files.get(m[1]) ?? 0) + 1);
  }
  const out: string[] = [
    "Actions YOU took earlier in this session (ground-truth harness record — not another agent):",
  ];
  if (files.size) {
    const all = [...files.entries()];
    const shown = all.slice(0, 60).map(([f, n]) => (n > 1 ? `${f} (${n}x)` : f));
    if (all.length > 60) shown.push(`… +${all.length - 60} more`);
    out.push(`Files you modified: ${shown.join(", ")}`);
  }
  const recent = lines.slice(-maxRecent).map((l) => "- " + l.replace(/^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2})Z /, "$1 "));
  out.push(
    lines.length > maxRecent ? `Recent actions (last ${recent.length} of ${lines.length}):` : `Actions (${recent.length}):`,
    ...recent,
    `Full session action log: ${actionsPath(s)} (read or grep this file if you are ever unsure whether YOU ran, modified, or started something earlier).`,
  );
  return out.join("\n");
}

/**
 * The full record, one JSON line per event, only ever appended to: every
 * message including the model's thinking, tool calls and results, errors,
 * and what compaction replaced.
 */
export function log(s: Session, event: Record<string, unknown>): void {
  fs.mkdirSync(DIR, { recursive: true });
  fs.appendFileSync(logPath(s), JSON.stringify({ t: new Date().toISOString(), ...event }) + "\n");
}

/** The log's events, oldest first; empty when there's no log. A torn last line is skipped. */
export function readLog(s: Session): Record<string, any>[] {
  let text: string;
  try {
    text = fs.readFileSync(logPath(s), "utf8");
  } catch {
    return [];
  }
  const events: Record<string, any>[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch {}
  }
  return events;
}

/** Sessions for this directory, newest first. */
export function listSessions(cwd: string): Session[] {
  let files: string[];
  try {
    files = fs.readdirSync(DIR).filter((f) => f.endsWith(".json") && !f.endsWith(".log.jsonl"));
  } catch {
    return [];
  }
  const out: Session[] = [];
  for (const f of files) {
    try {
      const s: Session = JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"));
      if (s.cwd === cwd) out.push(s);
    } catch {}
  }
  return out.sort((a, b) => b.updated.localeCompare(a.updated));
}

/** The first thing the user asked, as a one-line title. */
export function title(s: Session): string {
  const m = s.messages.find((m) => m.role === "user");
  const t = m ? textOf(m.content).replace(/\s+/g, " ").trim() : "(empty)";
  return t.length > 70 ? t.slice(0, 70) + "…" : t;
}
