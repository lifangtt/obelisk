// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Grok Build (xAI) agent-host sessions. PROTOTYPE: shapes below come from a
// structure-only survey of 4 real sessions; there are no upstream format docs.
//
// Layout:
//   <root>/sessions/<uuid>/meta.json       schemaVersion, sessionId, origin,
//                                          createdAtMs, updatedAtMs, isArchived,
//                                          workspacePaths, latestRootBlobIdHex
//   <root>/sessions/<uuid>/session.sqlite  ItemTable(key, value):
//                                            agentHost:sessionManifest {sessionId, origin, createdAtMs,
//                                              migratedBlobCount, manifestVersion, latestRootBlobIdHex}
//                                            agentHost:turnModel {modelId, parameters}
//                                            agentHost:listingProjection {title, updatedAtMs}
//                                          cursorDiskKV(key, value), keys
//                                          `agentKv:blob:<sha256hex>` (content-addressed)
// <root> defaults to ~/.grok/agent-host.
//
// Blobs are one of three things:
//   - a JSON message {role: system|user|assistant|tool, content: string|part[],
//     id?, providerOptions?}. Parts: {type, text}; a tool call
//     {type, toolCallId, toolName, args}; a tool result
//     {type, toolCallId, toolName, result, experimental_content}.
//   - a binary node (protobuf-like, leading 0x0a/0x12), presumably the
//     root/tree structure. Its encoding is unknown, so it is not followed.
//   - an empty value.
// Every JSON message blob is indexed in store (rowid) order; user and
// assistant messages are visible, system messages hidden harness rows. Tool
// results link to their call by toolCallId. Every other blob becomes one hidden
// `is_meta` row, so nothing the source holds is silently dropped. Without the
// tree there is no supersession evidence, so nothing is marked `inactive`.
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
  normalizeObservedCwd, projectSlugFromPath, sourceInventoryIssue, trunc, truncJson, withTextLimit,
} from '../parsing.ts';
import type { SqliteDb } from '../sqlite-types.ts';
import type {
  Cursor, DiscoverContext, IndexUnit, MessageRecord, MessageVisibility, ProviderAdapter,
  RawLookup, RawRecord, TranscriptRecord, WatchTarget,
} from './types.ts';

export type GrokDatabaseOpener = (path: string) => SqliteDb;

const name = 'grok';
const GROK_CANONICAL_TRANSCRIPT_MARKER = '__grok_canonical_transcript_v2__';
const CURSOR_TAG = 'grok-v1';
const SESSIONS_DIR = 'sessions';
const META_FILE = 'meta.json';
const STORE_FILE = 'session.sqlite';
const BLOB_PREFIX = 'agentKv:blob:';
const BUSY_TIMEOUT_MS = 500;
const SESSION_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLOB_ID = /^[0-9a-f]{64}$/i;
const FILE_TOOLS = new Set(['read', 'read_file', 'edit', 'edit_file', 'write', 'write_file']);
// eslint-disable-next-line no-control-regex -- Matching control bytes is the point.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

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
    // Insertion order is the only message-order evidence the store keeps.
    for (const row of db.prepare('SELECT key, value FROM cursorDiskKV WHERE substr(key, 1, ?) = ? ORDER BY rowid')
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
  // Protobuf-style tree nodes can be valid UTF-8; control bytes mark them binary.
  if (text.length === 0 || CONTROL.test(text)) return { kind: 'binary', bytes: text.length };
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
}

interface Leftover {
  blobId: string;
  decoded: Decoded;
}

// Store order (rowid) is the only ordering evidence: messages carry no
// timestamps and the tree nodes that link them are not JSON.
function splitBlobs(snapshot: StoreSnapshot): { found: Found[]; leftovers: Leftover[] } {
  const found: Found[] = [];
  const leftovers: Leftover[] = [];
  for (const [blobId, value] of snapshot.blobs) {
    const decoded = decode(value);
    const message = decoded.kind === 'json' ? object(decoded.value) : null;
    if (message !== null && typeof message.role === 'string') found.push({ message, blobId });
    else leftovers.push({ blobId, decoded });
  }
  return { found, leftovers };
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
  return record !== null && typeof record.text === 'string' ? record.text : '';
}

function resultText(part: Json): string {
  if (typeof part.result === 'string') return part.result;
  const fromContent = blockText(part.experimental_content);
  if (fromContent.length > 0) return fromContent;
  return part.result === undefined ? '' : JSON.stringify(part.result) ?? '';
}

// Parts are recognized by shape, not by `type`: a call carries toolCallId,
// toolName and args; a result carries toolCallId with result or
// experimental_content. Any other part contributes its `text`.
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
      const callId = str(part.toolCallId);
      if (callId !== null && ('result' in part || 'experimental_content' in part)) {
        results.push({ id: callId, content: resultText(part), isError: part.isError === true });
      } else if (callId !== null && str(part.toolName) !== null) {
        calls.push({ id: callId, name: part.toolName as string, input: part.args ?? {} });
      } else if (part.type === 'reasoning' || part.type === 'thinking') {
        thinking.push(blockText(part));
      } else {
        texts.push(blockText(part));
      }
    }
  }
  const text = texts.filter(part => part.length > 0).join('\n');
  const thought = thinking.filter(part => part.length > 0).join('\n');
  return { text: text.length > 0 ? text : null, thinking: thought.length > 0 ? thought : null, calls, results };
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
  const turnModelItem = snapshot.items.get('agentHost:turnModel');
  const turnModel = str(itemJson(turnModelItem)?.modelId) ?? itemString(turnModelItem);
  const listing = itemJson(snapshot.items.get('agentHost:listingProjection'));
  const manifest = itemJson(snapshot.items.get('agentHost:sessionManifest'));
  const { found, leftovers } = splitBlobs(snapshot);
  let visibleCount = 0;
  let firstUser: string | null = null;

  const base = (model: string | null) => ({
    kind: 'message' as const,
    session_id: sessionId,
    // Grok messages carry no timestamps. Detail order comes from the uuid,
    // which leads with the store ordinal.
    timestamp: null,
    model,
    is_sidechain: 0 as const,
    agent_id: null,
    cwd,
    skill: null,
    source: name,
  });

  // Every message's uuid first, so a result can name its call's message
  // wherever the two blobs sit in the store.
  const projected = found.map(({ message, blobId }, index) => ({
    message,
    uuid: `${sessionId}:${String(index).padStart(6, '0')}:${str(message.id) ?? blobId.slice(0, 16)}`,
    role: str(message.role)?.toLowerCase() ?? 'unknown',
    parts: partsOf(message),
  }));
  const callMessage = new Map<string, string>();
  for (const { uuid, role, parts } of projected) {
    if (role !== 'assistant') continue;
    for (const call of parts.calls) {
      const id = `${sessionId}:${call.id}`;
      if (!callMessage.has(id)) callMessage.set(id, uuid);
    }
  }
  const calls = new Set<string>();
  const results = new Set<string>();

  for (const { uuid, role, parts } of projected) {
    if (role === 'tool') {
      // Results whose call is indexed attach to that call. A result with no
      // call, or a tool message with nothing linkable, stays as hidden evidence.
      const orphans: string[] = [];
      for (const result of parts.results) {
        const toolUseId = `${sessionId}:${result.id}`;
        const callUuid = callMessage.get(toolUseId);
        if (callUuid === undefined || results.has(toolUseId)) { orphans.push(result.content); continue; }
        results.add(toolUseId);
        yield {
          kind: 'tool_result', tool_use_id: toolUseId, message_uuid: callUuid, session_id: sessionId,
          content: trunc(result.content), file_path: null, is_error: result.isError ? 1 : 0,
        };
      }
      if (orphans.length === 0 && parts.results.length > 0) continue;
      const text = [...orphans, parts.text ?? ''].filter(part => part.length > 0).join('\n');
      yield {
        ...base(null), uuid, type: 'system', parent_uuid: null, role: 'tool',
        text: text.length > 0 ? trunc(text) : null, content_type: parts.results.length > 0 ? 'tool_result' : text.length > 0 ? 'text' : 'unknown',
        is_meta: 1, harness_kind: 'other', visibility: 'hidden', input_tokens: null, output_tokens: null,
      } satisfies MessageRecord;
      continue;
    }

    const conversational = role === 'user' || role === 'assistant';
    const model = role === 'assistant' ? turnModel : null;
    const common = {
      ...base(model),
      is_meta: conversational ? 0 as const : 1 as const,
      harness_kind: conversational ? null : 'other' as const,
    };
    // System prompts and unknown roles are the harness: stored, out of default retrieval.
    const visibility: MessageVisibility = conversational ? 'visible' : 'hidden';
    if (role === 'user' && firstUser === null && parts.text !== null) firstUser = parts.text;

    if (role === 'assistant' && parts.thinking !== null) {
      visibleCount++;
      yield {
        ...common, uuid: `${uuid}:thinking`, type: 'assistant', parent_uuid: uuid, role: 'assistant',
        text: trunc(parts.thinking), content_type: 'thinking', visibility, input_tokens: null, output_tokens: null,
      } satisfies MessageRecord;
    }
    if (visibility === 'visible') visibleCount++;
    yield {
      ...common,
      uuid,
      type: conversational ? role : 'system',
      parent_uuid: null,
      role: conversational ? role : 'system',
      text: parts.text === null ? null : trunc(parts.text),
      content_type: parts.text !== null ? 'text' : parts.calls.length > 0 ? 'tool_use' : 'unknown',
      visibility,
      input_tokens: null,
      output_tokens: null,
    } satisfies MessageRecord;
    if (role !== 'assistant') continue;
    for (const call of parts.calls) {
      const id = `${sessionId}:${call.id}`;
      if (calls.has(id)) continue;
      calls.add(id);
      yield {
        kind: 'tool_call', id, message_uuid: uuid, session_id: sessionId, name: call.name, presentation: 'default',
        input_json: truncJson(call.input as never) ?? '{}', file_path: toolFilePath(call.name, call.input),
      };
    }
  }

  // Blobs that are not JSON messages (tree nodes, empty values): kept hidden.
  for (const { blobId, decoded } of leftovers) {
    const text = decoded.kind === 'binary' ? null : decoded.text;
    yield {
      ...base(null),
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

  const updated = [meta.updatedAtMs, count(listing?.updatedAtMs)].filter((ms): ms is number => ms !== null && ms > 0);
  yield {
    kind: 'session',
    id: sessionId,
    title: str(listing?.title) ?? (firstUser === null ? null : firstUser.split('\n')[0]!.slice(0, 200)),
    project: projectSlugFromPath(cwd),
    started_at: isoFromMs(meta.createdAtMs ?? count(manifest?.createdAtMs)),
    ended_at: updated.length > 0 ? isoFromMs(Math.max(...updated)) : null,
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
