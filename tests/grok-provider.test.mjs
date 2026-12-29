// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Grok Build agent-host sessions. Fixtures are SYNTHETIC structure samples:
// the shapes (ItemTable keys, cursorDiskKV blob kinds, message and content-part
// fields) follow a structure-only survey of 4 real sessions; every value is
// invented. No real session content is checked in.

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

// Protobuf-like tree nodes as seen in the store (leading 0x0a / 0x12). Their
// encoding is unknown; the adapter keeps them as hidden evidence.
const treeNode = (...refs) => Buffer.concat(refs.map((ref, i) => Buffer.concat([Buffer.from([i === 0 ? 0x0a : 0x12, 32]), Buffer.from(ref, 'hex')])));

/** One session in the observed shapes: system prompt, user prompt, assistant
 * text + tool-call part, tool message with a tool-result part, final answer,
 * plus tree-node and empty blobs. */
function seedSession(root, id = SID) {
  const store = new SessionStore(root, id);
  const m0 = store.blob({ role: 'system', content: 'You are a synthetic coding agent.' });
  const m1 = store.blob({ role: 'user', content: [{ type: 'text', text: 'please fix the flaky upload test' }] });
  const m2 = store.blob({
    id: 'msg-a1', role: 'assistant',
    content: [
      { type: 'text', text: 'Running the suite.' },
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'read_file', args: { path: '/work/demo/upload.test.mjs' } },
    ],
    providerOptions: { xai: { synthetic: true } },
  });
  const m3 = store.blob({
    role: 'tool',
    content: [{
      type: 'tool-result', toolCallId: 'call-1', toolName: 'read_file',
      result: 'test("upload", async () => {})',
      experimental_content: [{ type: 'text', text: 'test("upload", async () => {})' }],
    }],
  });
  const m4 = store.blob({ id: 'msg-a2', role: 'assistant', content: 'The upload test races the server start.' });
  const tree = store.blob(treeNode(m0, m1, m2, m3, m4));
  store.blob(Buffer.alloc(0));
  store.item('agentHost:sessionManifest', {
    sessionId: id, origin: 'cli', createdAtMs: T0, migratedBlobCount: 0, manifestVersion: 1, latestRootBlobIdHex: tree,
  });
  store.item('agentHost:turnModel', { modelId: 'synthetic-grok-model', parameters: { temperature: 0 } });
  store.item('agentHost:listingProjection', { title: 'Fix the flaky upload test', updatedAtMs: T0 + 90_000 });
  store.meta(tree);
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

test('parse() indexes every JSON message blob in store order and links tool results by toolCallId', () => {
  const root = makeTempDir('obelisk-grok-parse-');
  seedSession(root);
  const provider = createGrokProvider({ rootDir: root });
  const [unit] = collect(provider).units;
  const { records, cursor } = parseAll(provider, unit);
  const sid = grokSessionId(SID);
  assertHarnessConformance(records);
  assert.match(cursor, /^\d+:\d+:grok-v1:[0-9a-f]{24}$/);

  const messages = records.filter(record => record.kind === 'message');
  assert.equal(messages.length, new Set(messages.map(record => record.uuid)).size, 'every message is emitted once');
  const visible = messages.filter(record => record.visibility === 'visible');
  assert.deepEqual(visible.map(record => [record.role, record.content_type, record.text]), [
    ['user', 'text', 'please fix the flaky upload test'],
    ['assistant', 'text', 'Running the suite.'],
    ['assistant', 'text', 'The upload test races the server start.'],
  ]);
  const [prompt, running, answer] = visible;
  assert.equal(running.uuid, `${sid}:000002:msg-a1`, 'uuid = store ordinal + source id');
  assert.equal(running.model, 'synthetic-grok-model', 'model comes from turnModel.modelId');
  assert.equal(prompt.model, null);
  assert.equal(prompt.cwd, normalize('/work/demo'));
  assert.ok(visible.every(record => record.timestamp === null), 'Grok messages carry no timestamp');
  assert.deepEqual(visible.map(record => record.uuid), [...visible.map(record => record.uuid)].sort(), 'uuid order is store order');
  assert.equal(answer.uuid, `${sid}:000004:msg-a2`);

  const system = messages.find(record => record.text === 'You are a synthetic coding agent.');
  assert.deepEqual([system.role, system.is_meta, system.visibility, system.harness_kind], ['system', 1, 'hidden', 'other']);
  assert.equal(messages.filter(record => record.role === 'tool').length, 0, 'a linked tool result is not also a message');

  const blobs = messages.filter(record => record.uuid.startsWith(`${sid}:blob:`));
  assert.deepEqual(
    blobs.map(record => [record.text, record.content_type, record.is_meta, record.visibility, record.harness_kind]),
    [[null, 'unknown', 1, 'hidden', 'other'], [null, 'unknown', 1, 'hidden', 'other']],
    'the tree node and the empty blob degrade to hidden null-text rows',
  );

  assert.deepEqual(records.filter(record => record.kind === 'tool_call').map(call => [call.id, call.message_uuid, call.name, call.file_path, JSON.parse(call.input_json)]), [
    [`${sid}:call-1`, running.uuid, 'read_file', '/work/demo/upload.test.mjs', { path: '/work/demo/upload.test.mjs' }],
  ]);
  assert.deepEqual(records.filter(record => record.kind === 'tool_result').map(result => [result.tool_use_id, result.message_uuid, result.content, result.is_error]), [
    [`${sid}:call-1`, running.uuid, 'test("upload", async () => {})', 0],
  ]);
  const session = records.find(record => record.kind === 'session');
  assert.equal(session.title, 'Fix the flaky upload test');
  assert.equal(session.message_count, 3);
  assert.equal(session.started_at, new Date(T0).toISOString());
  assert.equal(session.ended_at, new Date(T0 + 90_000).toISOString(), 'the later of meta.updatedAtMs and listingProjection.updatedAtMs');
  assert.equal(session.jsonl_path, unit.key);
});

test('a result stored before its call still links; an unmatched result is kept hidden', () => {
  const root = makeTempDir('obelisk-grok-link-');
  const store = new SessionStore(root, SID);
  store.blob({ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'early', toolName: 'bash', result: 'ok', experimental_content: [] }] });
  store.blob({ role: 'user', content: 'list files' });
  store.blob({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'early', toolName: 'bash', args: { command: 'ls' } }] });
  store.blob({ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'nobody', toolName: 'bash', experimental_content: [{ type: 'text', text: 'stray output' }] }] });
  store.meta(null);
  store.close();
  const provider = createGrokProvider({ rootDir: root });
  const [unit] = collect(provider).units;
  const { records } = parseAll(provider, unit);
  assertHarnessConformance(records);
  const sid = grokSessionId(SID);
  const call = records.find(record => record.kind === 'tool_call');
  assert.deepEqual(records.filter(record => record.kind === 'tool_result').map(result => [result.tool_use_id, result.message_uuid, result.content]),
    [[`${sid}:early`, call.message_uuid, 'ok']]);
  const stray = records.find(record => record.kind === 'message' && record.role === 'tool');
  assert.deepEqual([stray.text, stray.content_type, stray.is_meta, stray.visibility, stray.harness_kind],
    ['stray output', 'tool_result', 1, 'hidden', 'other'], 'a result with no indexed call falls back to experimental_content text');
  const session = records.find(record => record.kind === 'session');
  assert.equal(session.title, 'list files', 'without listingProjection the title is the first user line');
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
  assert.equal(provider.raw({ source: 'grok', messageUuid: `${sid}:000004:msg-a2`, session, agentId: null }).messageText,
    'The upload test races the server start.');
  assert.equal(provider.raw({ source: 'grok', messageUuid: `${sid}:000002:msg-a1`, session: { id: sid, jsonl_path: '/elsewhere/session.sqlite' }, agentId: null }), null);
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
