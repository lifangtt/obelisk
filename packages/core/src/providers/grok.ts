// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Grok Build (xAI) agent-host sessions. PROTOTYPE: the outer layout is known,
// the blob payload format is not.
//
// Layout (observed structure, no upstream format docs):
//   <root>/sessions/<uuid>/meta.json       schemaVersion, sessionId, origin,
//                                          createdAtMs, updatedAtMs, isArchived,
//                                          workspacePaths, latestRootBlobIdHex
//   <root>/sessions/<uuid>/session.sqlite  ItemTable(key, value)
//                                          cursorDiskKV(key, value), keys
//                                          `agentKv:blob:<sha256hex>` (content-addressed)
// <root> defaults to ~/.grok/agent-host.
//
// Blob content is unverified, so projection is defensive. Each blob is decoded
// as UTF-8 and parsed as JSON. Starting at latestRootBlobIdHex, any string that
// names another stored blob is followed depth-first in document order; objects
// with a `role` become messages in that order. Blobs the root never reaches are
// kept as `inactive` evidence. A blob that is not JSON, or is JSON without any
// message shape, becomes one hidden `is_meta` record (text, or null when the
// bytes are not UTF-8) so nothing the source holds is silently dropped.
//
// One unit replaces one whole session. The cursor fingerprints exact stats
// (mtime, ctime, size, inode) of meta.json, session.sqlite and its WAL.
// Sessions whose directory disappears are retained, never tombstoned: the
// prototype has no evidence for how Grok deletes or archives sessions.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative } from 'node:path';

import { exactStatSync, type ExactFileStats } from './exact-stat.ts';
import {
  normalizeObservedCwd, normalizeTranscriptTimestamp, projectSlugFromPath, sourceInventoryIssue, trunc, truncJson,
  usageFieldsOf, withTextLimit, type UsageFields,
} from '../parsing.ts';
import type { SqliteDb } from '../sqlite-types.ts';
import type {
  Cursor, DiscoverContext, IndexUnit, MessageRecord, MessageVisibility, ProviderAdapter,
  RawLookup, RawRecord, TranscriptRecord, WatchTarget,
} from './types.ts';

export type GrokDatabaseOpener = (path: string) => SqliteDb;

const name = 'grok';
const GROK_CANONICAL_TRANSCRIPT_MARKER = '__grok_canonical_transcript_v1__';
const CURSOR_TAG = 'grok-v1';
const SESSIONS_DIR = 'sessions';
const META_FILE = 'meta.json';
const STORE_FILE = 'session.sqlite';
const BLOB_PREFIX = 'agentKv:blob:';
const BUSY_TIMEOUT_MS = 500;
const SESSION_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLOB_ID = /^[0-9a-f]{64}$/i;
const FILE_TOOLS = new Set(['read', 'read_file', 'edit', 'edit_file', 'write', 'write_file']);
const MAX_DEPTH = 64;

type Json = Record<string, any>;

const require = createRequire(import.meta.url);

function defaultOpenDatabase(path: string): SqliteDb {
  // Keep the Node-only binding out of the Electron bundle (see zcode.ts).
  const specifier = ['node', 'sqlite'].join(':');
  const { DatabaseSync } = require(specifier) as {
    DatabaseSync: new (path: string, options: { readOnly: boolean; timeout: number }) => SqliteDb;
  };
  return new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
}

/** @internal Exported for tests. */
export function grokSessionId(rawSessionId: string): string {
  return `${name}:${rawSessionId}`;
}

function object(value: unknown): Json | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function isoFromMs(value: unknown): string | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isAbsence(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// ---- meta.json ------------------------------------------------------------

interface GrokMeta {
  schemaVersion: number | null;
  sessionId: string | null;
  origin: string | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  isArchived: boolean;
  workspacePaths: string[];
  latestRootBlobIdHex: string | null;
}

function readMeta(path: string): GrokMeta {
  const parsed = object(JSON.parse(readFileSync(path, 'utf8')));
  if (parsed === null) throw new Error('Grok meta.json is not a JSON object');
  return {
    schemaVersion: typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : null,
    sessionId: str(parsed.sessionId),
    origin: str(parsed.origin),
    createdAtMs: count(parsed.createdAtMs),
    updatedAtMs: count(parsed.updatedAtMs),
    isArchived: parsed.isArchived === true,
    workspacePaths: Array.isArray(parsed.workspacePaths) ? parsed.workspacePaths.filter((p): p is string => typeof p === 'string') : [],
    latestRootBlobIdHex: str(parsed.latestRootBlobIdHex)?.toLowerCase() ?? null,
  };
}

// ---- cursor ---------------------------------------------------------------

function statOrNull(path: string): ExactFileStats | null {
  try {
    return exactStatSync(path);
  } catch (error) {
    if (isAbsence(error)) return null;
    throw error;
  }
}

function statPart(stat: ExactFileStats | null): unknown {
  return stat === null ? null : [stat.mtimeMs, stat.ctimeMs, stat.size, stat.devJson, stat.inoJson];
}

function cursorFor(dir: string, metaStat: ExactFileStats, storeStat: ExactFileStats): string {
  const wal = statOrNull(join(dir, `${STORE_FILE}-wal`));
  const digest = createHash('sha256')
    .update(JSON.stringify([statPart(metaStat), statPart(storeStat), statPart(wal)]))
    .digest('hex').slice(0, 24);
  const mtime = Math.max(metaStat.mtimeMs, storeStat.mtimeMs, wal?.mtimeMs ?? 0);
  // Leading numeric fields follow persist's index_state mtime/lines_processed convention.
  return `${Math.floor(mtime)}:${storeStat.size + (wal?.size ?? 0)}:${CURSOR_TAG}:${digest}`;
}

// ---- store ----------------------------------------------------------------

interface StoreSnapshot {
  items: Map<string, Uint8Array | string | null>;
  blobs: Map<string, Uint8Array | string | null>;
}

function shapeError(db: SqliteDb): string | null {
  for (const table of ['ItemTable', 'cursorDiskKV']) {
    const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)));
    if (columns.size === 0) return `Grok session store has no ${table} table`;
    if (!columns.has('key') || !columns.has('value')) return `Grok session store ${table} lacks key/value columns`;
  }
  return null;
}

function readStore(db: SqliteDb): StoreSnapshot {
  const shape = shapeError(db);
  if (shape !== null) throw new Error(shape);
  db.exec('BEGIN');
  try {
    const items = new Map(db.prepare('SELECT key, value FROM ItemTable ORDER BY key').all()
      .map(row => [String(row.key), row.value ?? null] as const));
    const blobs = new Map<string, Uint8Array | string | null>();
    for (const row of db.prepare('SELECT key, value FROM cursorDiskKV WHERE substr(key, 1, ?) = ? ORDER BY key')
      .all(BLOB_PREFIX.length, BLOB_PREFIX)) {
      const id = String(row.key).slice(BLOB_PREFIX.length).toLowerCase();
      if (BLOB_ID.test(id)) blobs.set(id, row.value ?? null);
    }
    return { items, blobs };
  } finally {
    db.exec('COMMIT');
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

type Decoded =
  | { kind: 'json'; value: unknown; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'binary'; bytes: number };

function decode(value: Uint8Array | string | null): Decoded {
  let text: string;
  if (value === null) return { kind: 'binary', bytes: 0 };
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = utf8.decode(value);
    } catch {
      return { kind: 'binary', bytes: value.byteLength };
    }
  }
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      return { kind: 'json', value: JSON.parse(trimmed), text };
    } catch {
      // Not JSON after all; fall through to text.
    }
  }
  return { kind: 'text', text };
}

function itemString(value: Uint8Array | string | null | undefined): string | null {
  if (value === undefined) return null;
  const decoded = decode(value);
  if (decoded.kind === 'json') return typeof decoded.value === 'string' ? str(decoded.value) : null;
  return decoded.kind === 'text' ? str(decoded.text.trim()) : null;
}

function itemJson(value: Uint8Array | string | null | undefined): Json | null {
  if (value === undefined) return null;
  const decoded = decode(value);
  return decoded.kind === 'json' ? object(decoded.value) : null;
}

// ---- message extraction ---------------------------------------------------

interface Found {
  message: Json;
  blobId: string;
  reachable: boolean;
}

interface Leftover {
  blobId: string;
  decoded: Decoded;
}

function walkBlobs(snapshot: StoreSnapshot, rootId: string | null): { found: Found[]; leftovers: Leftover[] } {
  const decoded = new Map<string, Decoded>();
  const decodedOf = (id: string): Decoded => {
    if (!decoded.has(id)) decoded.set(id, decode(snapshot.blobs.get(id) ?? null));
    return decoded.get(id)!;
  };
  const visited = new Set<string>();
  const yielded = new Set<string>();
  const found: Found[] = [];

  const visitValue = (value: unknown, blobId: string, reachable: boolean, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    if (typeof value === 'string') {
      const ref = value.toLowerCase();
      if (BLOB_ID.test(ref) && snapshot.blobs.has(ref)) visitBlob(ref, reachable, depth + 1);
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) visitValue(entry, blobId, reachable, depth + 1);
      return;
    }
    const record = object(value);
    if (record === null) return;
    if (typeof record.role === 'string') {
      found.push({ message: record, blobId, reachable });
      yielded.add(blobId);
      return;
    }
    for (const entry of Object.values(record)) visitValue(entry, blobId, reachable, depth + 1);
  };
  const visitBlob = (id: string, reachable: boolean, depth: number): void => {
    if (visited.has(id)) return;
    visited.add(id);
    const blob = decodedOf(id);
    if (blob.kind === 'json') visitValue(blob.value, id, reachable, depth);
  };

  if (rootId !== null && snapshot.blobs.has(rootId)) visitBlob(rootId, true, 0);
  for (const id of snapshot.blobs.keys()) visitBlob(id, false, 0);

  // A blob that produced no message and links no other blob (so is not a
  // structural container) is kept as raw evidence.
  const containers = new Set<string>();
  for (const id of snapshot.blobs.keys()) {
    const blob = decodedOf(id);
    if (blob.kind !== 'json') continue;
    const stack: unknown[] = [blob.value];
    while (stack.length > 0) {
      const value = stack.pop();
      if (typeof value === 'string') {
        const ref = value.toLowerCase();
        if (ref !== id && BLOB_ID.test(ref) && snapshot.blobs.has(ref)) containers.add(id);
      } else if (Array.isArray(value)) stack.push(...value);
      else if (object(value) !== null) stack.push(...Object.values(value as Json));
    }
  }
  const leftovers: Leftover[] = [];
  for (const id of snapshot.blobs.keys()) {
    if (yielded.has(id) || containers.has(id)) continue;
    leftovers.push({ blobId: id, decoded: decodedOf(id) });
  }
  return { found, leftovers };
}

function timestampOf(message: Json): string | null {
  for (const key of ['createdAtMs', 'timestampMs', 'createdAt', 'timestamp', 'at', 'created_at']) {
    const value = message[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return new Date(value > 1e12 ? value : value * 1000).toISOString();
    }
    if (typeof value === 'string' && value.length > 0) return normalizeTranscriptTimestamp(value);
  }
  return null;
}

interface Parts {
  text: string | null;
  thinking: string | null;
  calls: { id: string; name: string; input: unknown }[];
  results: { id: string; content: string; isError: boolean }[];
}

function blockText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(blockText).filter(Boolean).join('\n');
  const record = object(value);
  if (record === null) return '';
  return typeof record.text === 'string' ? record.text : typeof record.content === 'string' ? record.content : '';
}

function partsOf(message: Json): Parts {
  const texts: string[] = [];
  const thinking: string[] = [];
  const calls: Parts['calls'] = [];
  const results: Parts['results'] = [];
  const content = message.content;
  if (typeof content === 'string') texts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block === 'string') { texts.push(block); continue; }
      const part = object(block);
      if (part === null) continue;
      const type = str(part.type);
      if (type === 'text' || type === 'output_text' || type === 'input_text') texts.push(blockText(part));
      else if (type === 'thinking' || type === 'reasoning') thinking.push(str(part.thinking) ?? blockText(part));
      else if (type === 'tool_use' || type === 'tool_call' || type === 'function_call') {
        const id = str(part.id) ?? str(part.call_id);
        const toolName = str(part.name);
        if (id !== null && toolName !== null) calls.push({ id, name: toolName, input: part.input ?? part.arguments ?? {} });
      } else if (type === 'tool_result' || type === 'function_call_output') {
        const id = str(part.tool_use_id) ?? str(part.call_id);
        if (id !== null) results.push({ id, content: blockText(part.content ?? part.output), isError: part.is_error === true });
      }
    }
  }
  for (const key of ['reasoning', 'reasoning_content', 'thinking']) {
    const value = message[key];
    if (typeof value === 'string' && value.length > 0) thinking.push(value);
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const record = object(call);
      if (record === null) continue;
      const fn = object(record.function);
      const id = str(record.id);
      const toolName = str(record.name) ?? str(fn?.name);
      if (id === null || toolName === null) continue;
      let input: unknown = record.input ?? record.arguments ?? fn?.arguments ?? {};
      if (typeof input === 'string') {
        try { input = JSON.parse(input); } catch { /* Keep a non-JSON argument string verbatim. */ }
      }
      calls.push({ id, name: toolName, input });
    }
  }
  const text = texts.filter(part => part.length > 0).join('\n');
  return {
    text: text.length > 0 ? text : null,
    thinking: thinking.length > 0 ? thinking.join('\n') : null,
    calls,
    results,
  };
}

function usageOf(message: Json, hasThinking: boolean): UsageFields {
  const usage = object(message.usage) ?? object(message.tokenUsage);
  if (usage === null) return { input_tokens: null, output_tokens: null };
  const input = count(usage.input_tokens) ?? count(usage.prompt_tokens) ?? count(usage.inputTokens);
  const output = count(usage.output_tokens) ?? count(usage.completion_tokens) ?? count(usage.outputTokens);
  return usageFieldsOf({
    input,
    cached: usage.cached_tokens ?? usage.cachedTokens ?? object(usage.prompt_tokens_details)?.cached_tokens,
    output,
    reasoning: usage.reasoning_tokens ?? usage.reasoningTokens ?? object(usage.completion_tokens_details)?.reasoning_tokens,
    hasThinking,
  });
}

function toolFilePath(toolName: string, input: unknown): string | null {
  const record = object(input);
  return FILE_TOOLS.has(toolName.toLowerCase()) && record !== null ? str(record.file_path) ?? str(record.path) : null;
}

// ---- projection -----------------------------------------------------------

interface GrokUnitMeta {
  dir: string;
  rawSessionId: string;
  currentCursor: string;
}

function* projectSession(
  meta: GrokMeta, snapshot: StoreSnapshot, sessionId: string, storePath: string,
): Generator<TranscriptRecord> {
  const cwd = meta.workspacePaths.map(normalizeObservedCwd).find(path => path !== null) ?? null;
  const turnModel = itemString(snapshot.items.get('agentHost:turnModel'));
  const listing = itemJson(snapshot.items.get('agentHost:listingProjection'));
  const { found, leftovers } = walkBlobs(snapshot, meta.latestRootBlobIdHex);
  const claimed = new Set<string>();
  const callMessage = new Map<string, string>();
  const results = new Set<string>();
  let visibleCount = 0;
  let endedAt = isoFromMs(meta.updatedAtMs);
  let firstUser: string | null = null;

  const base = (timestamp: string | null, model: string | null) => ({
    kind: 'message' as const,
    session_id: sessionId,
    timestamp,
    model,
    is_sidechain: 0 as const,
    agent_id: null,
    cwd,
    skill: null,
    source: name,
  });
  const emitResult = (id: string, content: string, isError: boolean): TranscriptRecord | null => {
    const toolUseId = `${sessionId}:${id}`;
    if (results.has(toolUseId)) return null;
    results.add(toolUseId);
    return {
      kind: 'tool_result',
      tool_use_id: toolUseId,
      message_uuid: callMessage.get(toolUseId) ?? '',
      session_id: sessionId,
      content: trunc(content),
      file_path: null,
      is_error: isError ? 1 : 0,
    };
  };

  const perBlob = new Map<string, number>();
  for (const { message, blobId, reachable } of found) {
    const position = perBlob.get(blobId) ?? 0;
    perBlob.set(blobId, position + 1);
    const ownId = str(message.id) ?? str(message.messageId) ?? str(message.uuid);
    // Stable across appends: the source's own id, else the content address.
    const localId = ownId !== null ? `m:${ownId}` : `b:${blobId}:${String(position).padStart(6, '0')}`;
    if (claimed.has(localId)) continue;
    claimed.add(localId);
    const role = str(message.role)?.toLowerCase() ?? 'unknown';
    const visibility: MessageVisibility = reachable ? 'visible' : 'inactive';
    const timestamp = timestampOf(message);
    if (visibility === 'visible' && timestamp !== null && (endedAt === null || timestamp > endedAt)) endedAt = timestamp;
    const parts = partsOf(message);

    if (role === 'tool' || role === 'function') {
      const callId = str(message.tool_call_id) ?? str(message.toolCallId) ?? str(message.call_id);
      if (callId !== null) {
        const record = emitResult(callId, blockText(message.content), message.is_error === true);
        if (record !== null) yield record;
        continue;
      }
    }
    // A user turn that only carries tool results is the harness returning them.
    if (role === 'user' && parts.results.length > 0 && parts.text === null) {
      for (const result of parts.results) {
        const record = emitResult(result.id, result.content, result.isError);
        if (record !== null) yield record;
      }
      continue;
    }

    const uuid = `${sessionId}:${localId}`;
    const conversational = role === 'user' || role === 'assistant';
    const model = role === 'assistant' ? str(message.model) ?? turnModel : null;
    const common = {
      ...base(timestamp, model),
      is_meta: conversational ? 0 as const : 1 as const,
      harness_kind: conversational ? null : 'other' as const,
    };
    const effective: MessageVisibility = conversational ? visibility : 'hidden';
    if (role === 'user' && firstUser === null && parts.text !== null && effective === 'visible') firstUser = parts.text;

    if (role === 'assistant' && parts.thinking !== null) {
      if (effective === 'visible') visibleCount++;
      yield {
        ...common, uuid: `${uuid}:thinking`, type: 'assistant', parent_uuid: uuid, role: 'assistant',
        text: trunc(parts.thinking), content_type: 'thinking', visibility: effective, input_tokens: null, output_tokens: null,
      } satisfies MessageRecord;
    }
    if (effective === 'visible') visibleCount++;
    yield {
      ...common,
      ...(role === 'assistant' ? usageOf(message, parts.thinking !== null) : { input_tokens: null, output_tokens: null }),
      uuid,
      type: conversational ? role : 'system',
      parent_uuid: null,
      role: conversational ? role : role === 'unknown' ? 'system' : role,
      text: parts.text === null ? null : trunc(parts.text),
      content_type: parts.text !== null ? 'text' : parts.calls.length > 0 ? 'tool_use' : 'unknown',
      visibility: effective,
    } satisfies MessageRecord;
    for (const call of parts.calls) {
      const id = `${sessionId}:${call.id}`;
      if (callMessage.has(id)) continue;
      callMessage.set(id, uuid);
      yield {
        kind: 'tool_call', id, message_uuid: uuid, session_id: sessionId, name: call.name, presentation: 'default',
        input_json: truncJson(call.input as never) ?? '{}', file_path: toolFilePath(call.name, call.input),
      };
    }
    for (const result of parts.results) {
      const record = emitResult(result.id, result.content, result.isError);
      if (record !== null) yield record;
    }
  }

  // Blobs with no message shape: preserve them out of default retrieval.
  for (const { blobId, decoded } of leftovers) {
    const text = decoded.kind === 'binary' ? null : decoded.text;
    yield {
      ...base(null, null),
      uuid: `${sessionId}:blob:${blobId}`,
      type: 'system',
      parent_uuid: null,
      role: 'system',
      text: text === null ? null : trunc(text),
      content_type: text === null ? 'unknown' : 'text',
      is_meta: 1,
      harness_kind: 'other',
      visibility: 'hidden',
      input_tokens: null,
      output_tokens: null,
    } satisfies MessageRecord;
  }

  yield {
    kind: 'session',
    id: sessionId,
    title: str(listing?.title) ?? (firstUser === null ? null : firstUser.split('\n')[0]!.slice(0, 200)),
    project: projectSlugFromPath(cwd),
    started_at: isoFromMs(meta.createdAtMs),
    ended_at: endedAt,
    git_branch: null,
    version: null,
    message_count: visibleCount,
    countMode: 'total',
    jsonl_path: storePath,
    source: name,
  };
}

// ---- provider -------------------------------------------------------------

/** @internal Exported for tests. */
export function defaultGrokRoot(homeDir: string = homedir()): string {
  return join(homeDir, '.grok', 'agent-host');
}

export function createGrokProvider({
  rootDir,
  homeDir = homedir(),
  openDatabase = defaultOpenDatabase,
}: {
  rootDir?: string;
  homeDir?: string;
  openDatabase?: GrokDatabaseOpener;
} = {}): ProviderAdapter {
  const trimmed = rootDir?.trim() ?? '';
  const root = trimmed === ''
    ? defaultGrokRoot(homeDir)
    : trimmed.startsWith('~/') || trimmed.startsWith('~\\') ? join(homeDir, trimmed.slice(2)) : normalize(trimmed);
  const sessionsRoot = join(root, SESSIONS_DIR);

  function discover(ctx: DiscoverContext): IndexUnit[] {
    const indexed = (ctx.indexedSessions?.() ?? []).filter(session => inside(sessionsRoot, session.jsonlPath));
    const live = new Set<string>();
    const units: IndexUnit[] = [];
    let entries;
    try {
      entries = readdirSync(sessionsRoot, { withFileTypes: true });
    } catch (error) {
      if (!isAbsence(error) || indexed.length > 0) ctx.reportIncompleteInventory?.(sourceInventoryIssue(sessionsRoot, error));
      for (const session of indexed) ctx.retainSession?.(session.sessionId);
      return [];
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || !SESSION_DIR.test(entry.name)) continue;
      const dir = join(sessionsRoot, entry.name);
      const storePath = join(dir, STORE_FILE);
      const sessionId = grokSessionId(entry.name.toLowerCase());
      let metaStat: ExactFileStats | null;
      let storeStat: ExactFileStats | null;
      let cursor: string;
      try {
        metaStat = statOrNull(join(dir, META_FILE));
        storeStat = statOrNull(storePath);
        if (metaStat === null || storeStat === null) continue;
        cursor = cursorFor(dir, metaStat, storeStat);
      } catch (error) {
        ctx.reportIncompleteInventory?.(sourceInventoryIssue(dir, error));
        continue;
      }
      live.add(sessionId);
      if (ctx.lastCursor(storePath) === cursor) continue;
      let meta: GrokMeta;
      try {
        meta = readMeta(join(dir, META_FILE));
      } catch (error) {
        // Unprojectable, but its identity is known: keep any rows already indexed.
        ctx.reportSkippedArtifact?.(sourceInventoryIssue(join(dir, META_FILE), error));
        ctx.retainSession?.(sessionId);
        continue;
      }
      units.push({
        key: storePath,
        sessionId,
        project: projectSlugFromPath(meta.workspacePaths.map(normalizeObservedCwd).find(path => path !== null) ?? null) ?? undefined,
        retractSessionIds: [sessionId],
        meta: { dir, rawSessionId: entry.name.toLowerCase(), currentCursor: cursor } satisfies GrokUnitMeta,
      });
    }
    // No deletion evidence yet: a vanished session directory keeps its rows.
    for (const session of indexed) {
      if (!live.has(session.sessionId)) ctx.retainSession?.(session.sessionId);
    }
    return units;
  }

  function readSession(unit: IndexUnit): { meta: GrokMeta; snapshot: StoreSnapshot } {
    const { dir } = unit.meta as GrokUnitMeta;
    const meta = readMeta(join(dir, META_FILE));
    const db = openDatabase(join(dir, STORE_FILE));
    try {
      return { meta, snapshot: readStore(db) };
    } finally {
      db.close();
    }
  }

  function* parse(unit: IndexUnit): Generator<TranscriptRecord, Cursor> {
    const { meta, snapshot } = readSession(unit);
    yield* projectSession(meta, snapshot, unit.sessionId, unit.key);
    // The census cursor sampled before the read: a write during the read re-plans next run.
    return (unit.meta as GrokUnitMeta).currentCursor;
  }

  function raw(input: RawLookup): RawRecord | null {
    const storePath = str(input.session?.jsonl_path);
    if (input.source !== name || storePath === null || basename(storePath) !== STORE_FILE || !inside(sessionsRoot, storePath)) return null;
    const dir = dirname(storePath);
    const rawSessionId = basename(dir).toLowerCase();
    const sessionId = grokSessionId(rawSessionId);
    if (!input.messageUuid.startsWith(`${sessionId}:`)) return null;
    try {
      const unit: IndexUnit = { key: storePath, sessionId, meta: { dir, rawSessionId, currentCursor: '' } satisfies GrokUnitMeta };
      const { meta, snapshot } = readSession(unit);
      // Indexed rows are truncated; raw() re-projects the message whole.
      return withTextLimit(Infinity, () => {
        for (const record of projectSession(meta, snapshot, sessionId, storePath)) {
          if (record.kind !== 'message' || record.uuid !== input.messageUuid) continue;
          const text = JSON.stringify(record, null, 1);
          return { text, totalLength: text.length, hasMore: false, messageText: record.text };
        }
        return null;
      });
    } catch {
      // The session store moved, vanished, or is locked since indexing.
      return null;
    }
  }

  return {
    name,
    descriptor: { id: name, name: 'Grok Build', vendor: 'xAI', defaultRoot: root, color: '#71717a' },
    indexVersionMarker: GROK_CANONICAL_TRANSCRIPT_MARKER,
    discover,
    parse,
    watchHints: key => (inside(sessionsRoot, key) && basename(key) === STORE_FILE
      ? [key, `${key}-wal`, join(dirname(key), META_FILE)] : []),
    watchTargets: (configuredRoot: string): WatchTarget[] => [{
      kind: 'tree',
      path: join(configuredRoot.trim() === '' ? root : configuredRoot, SESSIONS_DIR),
      filter: /^(?:meta\.json|session\.sqlite(?:-wal)?)$/,
    }],
    raw,
  };
}
