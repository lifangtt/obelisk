// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Grok Build agent-host sessions. PROTOTYPE fixtures: meta.json and the two
// session.sqlite tables follow the observed layout; the blob payloads are
// synthetic JSON because the real blob format is not yet known. Every value
// here is invented. No real session content is checked in.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { persist } from '../packages/core/src/persist.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { createGrokProvider, defaultGrokRoot, grokSessionId } from '../packages/core/src/providers/grok.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';
import { assertHarnessConformance } from './harness-conformance.mjs';

const INDEX_SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
const T0 = Date.UTC(2026, 5, 1, 9, 0, 0);
const SID = '0b7c1e2a-4d5f-4a6b-8c9d-0e1f2a3b4c5d';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

class SessionStore {
  constructor(root, id, { workspace = '/work/demo', archived = false } = {}) {
    this.dir = join(root, 'sessions', id);
    mkdirSync(this.dir, { recursive: true });
    this.id = id;
    this.workspace = workspace;
    this.archived = archived;
    this.db = new DatabaseSync(join(this.dir, 'session.sqlite'));
    this.db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    this.db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  }
  item(key, value) {
    this.db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(key, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
  }
  /** Store bytes content-addressed and return their id. */
  blob(value) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
    const id = sha(bytes);
    this.db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(`agentKv:blob:${id}`, bytes);
    return id;
  }
  meta(rootBlob, { updatedAtMs = T0 + 60_000 } = {}) {
    writeFileSync(join(this.dir, 'meta.json'), JSON.stringify({
      schemaVersion: 1,
      sessionId: this.id,
      origin: 'cli',
      createdAtMs: T0,
      updatedAtMs,
      isArchived: this.archived,
      workspacePaths: [this.workspace],
      latestRootBlobIdHex: rootBlob,
    }));
  }
  close() { this.db.close(); }
}

/** One session: user prompt, assistant with reasoning + tool call, tool result,
 * final answer; an orphaned superseded draft; a plain-text and a binary blob. */
function seedSession(root, id = SID) {
  const store = new SessionStore(root, id);
  store.item('agentHost:turnModel', 'synthetic-grok-model');
  store.item('agentHost:listingProjection', { title: 'Fix the flaky upload test' });
  store.item('agentHost:owningClientInstanceId', 'client-0001');
  const m1 = store.blob({ id: 'm1', role: 'user', createdAtMs: T0 + 1000, content: 'please fix the flaky upload test' });
  const m2 = store.blob({
    id: 'm2', role: 'assistant', createdAtMs: T0 + 2000, reasoning: 'run the tests first',
    content: [{ type: 'text', text: 'Running the suite.' }],
    tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '/work/demo/upload.test.mjs' }) } }],
    usage: { prompt_tokens: 1200, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 1000 } },
  });
  const m3 = store.blob({ id: 'm3', role: 'tool', tool_call_id: 'call-1', createdAtMs: T0 + 3000, content: 'test("upload", async () => {})' });
  const m4 = store.blob({ id: 'm4', role: 'assistant', createdAtMs: T0 + 4000, content: 'The upload test races the server start.' });
  store.blob({ id: 'draft', role: 'assistant', createdAtMs: T0 + 3500, content: 'superseded draft answer' });
  store.blob('plain text note, not JSON');
  store.blob(Buffer.from([0xff, 0xfe, 0x00, 0x81]));
  const root1 = store.blob({ kind: 'turnTree', messages: [m1, m2, m3, m4] });
  store.meta(root1);
  store.close();
  return store;
}

function collect(provider, ctx = {}) {
  const issues = [];
  const skipped = [];
  const retained = [];
  const units = provider.discover({
    lastCursor: () => null,
    reportIncompleteInventory: issue => issues.push(issue),
    reportSkippedArtifact: issue => skipped.push(issue),
    retainSession: id => retained.push(id),
    ...ctx,
  });
  return { units, issues, skipped, retained };
}

function parseAll(provider, unit) {
  const records = [];
  const iterator = provider.parse(unit, null);
  let step = iterator.next();
  while (!step.done) {
    records.push(step.value);
    step = iterator.next();
  }
  return { records, cursor: step.value };
}

test('the default root is ~/.grok/agent-host', () => {
  assert.equal(defaultGrokRoot('/home/me'), join('/home/me', '.grok', 'agent-host'));
});

test('discover() finds every session directory that has meta.json and session.sqlite', () => {
  const root = makeTempDir('obelisk-grok-discover-');
  seedSession(root);
  mkdirSync(join(root, 'sessions', 'not-a-uuid'), { recursive: true });
  mkdirSync(join(root, 'sessions', '11111111-2222-4333-8444-555555555555'), { recursive: true });
  const { units, issues } = collect(createGrokProvider({ rootDir: root }));
  assert.deepEqual(issues, []);
  assert.deepEqual(units.map(unit => unit.sessionId), [grokSessionId(SID)]);
  assert.equal(units[0].key, join(root, 'sessions', SID, 'session.sqlite'));
  assert.equal(units[0].project, '-work-demo');
});

test('parse() follows blobs from the root in order and keeps unreached blobs as evidence', () => {
  const root = makeTempDir('obelisk-grok-parse-');
  seedSession(root);
  const provider = createGrokProvider({ rootDir: root });
  const [unit] = collect(provider).units;
  const { records, cursor } = parseAll(provider, unit);
  const sid = grokSessionId(SID);
  assertHarnessConformance(records);
  assert.match(cursor, /^\d+:\d+:grok-v1:[0-9a-f]{24}$/);

  const messages = records.filter(record => record.kind === 'message');
  const visible = messages.filter(record => record.visibility === 'visible');
  assert.deepEqual(visible.map(record => [record.role, record.content_type, record.text]), [
    ['user', 'text', 'please fix the flaky upload test'],
    ['assistant', 'thinking', 'run the tests first'],
    ['assistant', 'text', 'Running the suite.'],
    ['assistant', 'text', 'The upload test races the server start.'],
  ]);
  assert.equal(messages.length, new Set(messages.map(record => record.uuid)).size, 'every message is emitted once');
  const answer = visible[2];
  assert.equal(answer.uuid, `${sid}:m:m2`);
  assert.equal(answer.model, 'synthetic-grok-model');
  assert.equal(answer.input_tokens, 1200);
  assert.equal(answer.cached_tokens, 1000);
  assert.equal(answer.output_tokens, 40);
  assert.equal(visible[0].cwd, normalize('/work/demo'));

  const draft = messages.find(record => record.text === 'superseded draft answer');
  assert.equal(draft.visibility, 'inactive', 'a message blob the root never reaches is superseded evidence');
  const leftovers = messages.filter(record => record.uuid.startsWith(`${sid}:blob:`));
  assert.deepEqual(
    leftovers.map(record => [record.text, record.content_type, record.is_meta, record.visibility, record.harness_kind])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    [[null, 'unknown', 1, 'hidden', 'other'], ['plain text note, not JSON', 'text', 1, 'hidden', 'other']],
    'non-JSON blobs degrade to text, undecodable bytes to a null-text row',
  );

  assert.deepEqual(records.filter(record => record.kind === 'tool_call').map(call => [call.id, call.message_uuid, call.name, call.file_path, JSON.parse(call.input_json)]), [
    [`${sid}:call-1`, `${sid}:m:m2`, 'read_file', '/work/demo/upload.test.mjs', { path: '/work/demo/upload.test.mjs' }],
  ]);
  assert.deepEqual(records.filter(record => record.kind === 'tool_result').map(result => [result.tool_use_id, result.message_uuid, result.content, result.is_error]), [
    [`${sid}:call-1`, `${sid}:m:m2`, 'test("upload", async () => {})', 0],
  ]);
  const session = records.find(record => record.kind === 'session');
  assert.equal(session.title, 'Fix the flaky upload test');
  assert.equal(session.message_count, 4);
  assert.equal(session.started_at, new Date(T0).toISOString());
  assert.equal(session.ended_at, new Date(T0 + 60_000).toISOString());
  assert.equal(session.jsonl_path, unit.key);
});

test('parse output assembles and survives a SQLite round-trip (ADR-0007)', () => {
  const root = makeTempDir('obelisk-grok-adr7-');
  seedSession(root);
  const provider = createGrokProvider({ rootDir: root });
  const [unit] = collect(provider).units;
  const direct = assembleSessionDetail(parseAll(provider, unit).records);
  assert.ok(direct.messages.some(entry => entry.text === 'The upload test races the server start.'));

  const db = new DatabaseSync(':memory:');
  db.exec(INDEX_SCHEMA);
  persist(db, unit, provider.parse(unit, null));
  const sessionId = grokSessionId(SID);
  const persisted = assembleSessionDetail({
    session: db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId),
    messages: db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp, uuid').all(sessionId),
    toolCalls: db.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY rowid').all(sessionId),
    toolResults: db.prepare('SELECT * FROM tool_results WHERE session_id = ?').all(sessionId),
    subagents: db.prepare('SELECT * FROM subagents WHERE session_id = ?').all(sessionId),
    summaries: db.prepare('SELECT * FROM summaries WHERE session_id = ?').all(sessionId),
  });
  assert.deepEqual(persisted, direct);
  db.close();
});

test('an unchanged session is skipped; a rewrite of the store is re-planned', () => {
  const root = makeTempDir('obelisk-grok-cursor-');
  seedSession(root);
  const provider = createGrokProvider({ rootDir: root });
  const [unit] = collect(provider).units;
  const { cursor } = parseAll(provider, unit);
  const cursors = new Map([[unit.key, cursor]]);
  assert.deepEqual(collect(provider, { lastCursor: key => cursors.get(key) ?? null }).units, []);

  const db = new DatabaseSync(unit.key);
  db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('agentHost:sessionManifest', Buffer.from('{}'));
  db.close();
  assert.equal(collect(provider, { lastCursor: key => cursors.get(key) ?? null }).units.length, 1);
});

test('a malformed meta.json is skipped and retained, never projected empty', () => {
  const root = makeTempDir('obelisk-grok-badmeta-');
  const store = seedSession(root);
  writeFileSync(join(store.dir, 'meta.json'), '{not json');
  const { units, skipped, retained } = collect(createGrokProvider({ rootDir: root }));
  assert.deepEqual(units, []);
  assert.equal(skipped.length, 1);
  assert.deepEqual(retained, [grokSessionId(SID)]);
});

test('a vanished session directory or root is retained, not tombstoned', () => {
  const root = makeTempDir('obelisk-grok-vanish-');
  const store = seedSession(root);
  const provider = createGrokProvider({ rootDir: root });
  const indexed = [{ sessionId: grokSessionId(SID), jsonlPath: join(store.dir, 'session.sqlite') }];
  rmSync(store.dir, { recursive: true });
  const afterDir = collect(provider, { indexedSessions: () => indexed });
  assert.deepEqual([afterDir.units, afterDir.retained], [[], [grokSessionId(SID)]]);
  rmSync(join(root, 'sessions'), { recursive: true });
  const afterRoot = collect(provider, { indexedSessions: () => indexed });
  assert.deepEqual([afterRoot.units, afterRoot.retained, afterRoot.issues.length], [[], [grokSessionId(SID)], 1]);
});

test('a missing root with nothing indexed is quiet', () => {
  const root = makeTempDir('obelisk-grok-empty-');
  assert.deepEqual(collect(createGrokProvider({ rootDir: join(root, 'absent') })), { units: [], issues: [], skipped: [], retained: [] });
});

test('raw() returns full message text from the configured root only', () => {
  const root = makeTempDir('obelisk-grok-raw-');
  const store = seedSession(root);
  const provider = createGrokProvider({ rootDir: root });
  const sid = grokSessionId(SID);
  const session = { id: sid, jsonl_path: join(store.dir, 'session.sqlite') };
  assert.equal(provider.raw({ source: 'grok', messageUuid: `${sid}:m:m4`, session, agentId: null }).messageText,
    'The upload test races the server start.');
  assert.equal(provider.raw({ source: 'grok', messageUuid: `${sid}:m:m2`, session: { id: sid, jsonl_path: '/elsewhere/session.sqlite' }, agentId: null }), null);
});

test('the built-in registry exposes grok with a tree watch on its sessions directory', () => {
  const registry = createBuiltinProviderRegistry({ grok: '/sources/grok' });
  const provider = registry.get('grok');
  assert.equal(provider.descriptor.name, 'Grok Build');
  assert.deepEqual(provider.watchTargets('/sources/grok'), [
    { kind: 'tree', path: join('/sources/grok', 'sessions'), filter: /^(?:meta\.json|session\.sqlite(?:-wal)?)$/ },
  ]);
});

test('the CLI indexes the default Grok root under an isolated OBELISK_HOME and counts the session', () => {
  const home = makeTempDir('obelisk-grok-cli-');
  seedSession(defaultGrokRoot(home));
  writeFileSync(join(home, 'q.mjs'), `return {
    sessions: sessions({ source: 'grok' }).length,
    hits: search('races the server', { source: 'grok', limit: 5 }).map(hit => hit.session.id),
  };`);
  const result = runCli(['--query', join(home, 'q.mjs')], { home, env: { OBELISK_HOME: join(home, 'obelisk-home') } });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const out = JSON.parse(result.stdout);
  assert.equal(out.sessions, 1);
  assert.deepEqual(out.hits, [grokSessionId(SID)]);
});
