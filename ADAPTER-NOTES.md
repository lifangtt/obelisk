# Adapter notes: Grok Build and Muse (phase 1 prototype)

Branch `feat/grok-muse-adapters`, base `c88518e`. Working notes for this
prototype, not repository guidance. Put durable rules in `CONTRIBUTING.md` or an ADR.

## 1. How to add a provider

Sources read: `maintainer-skills/adapter-review/SKILL.md`, `CONTRIBUTING.md`
(the provider adapter section and the verification contract),
`packages/core/src/providers/types.ts`, `registry.ts`, `builtins.ts`, `pi.ts`,
`antigravity.ts`, and `devin.ts`. Devin was the closest model because it also
reads a SQLite store. Tests read: `tests/app-devin-index.test.mjs`,
`tests/harness-conformance.mjs`, and `tests/provider-*.test.mjs`.

### Interface (`ProviderAdapter`, `providers/types.ts`)

| Member | Contract |
| --- | --- |
| `name` | Stable source tag stored on rows. Must equal `descriptor.id`, which the registry enforces. |
| `descriptor` | `{ id, name, vendor, defaultRoot, color }`. Shown in settings and the catalog. |
| `indexVersionMarker` | `__<provider>_canonical_transcript_vN__`. Bump it when stored rows become wrong (uuid format, role normalization, `is_meta` moves). |
| `discover(ctx)` | Returns the `IndexUnit[]` that need (re)indexing. Compare `ctx.lastCursor(key)`. Report problems through `reportIncompleteInventory`, `reportSkippedArtifact`, and `retainSession`. A source that is absent or unreadable is never evidence of deletion. |
| `parse(unit, cursor)` | A generator that yields `TranscriptRecord`s and **returns** the new cursor. Persist reads the cursor's leading `mtime:lines:` fields. |
| `watchTargets(root)` | `{kind:'tree'|'file', path, filter?}` for the daemon watcher. |
| `watchHints?(key)` | Maps a virtual unit key to the real files to poll. |
| `raw(lookup)` | Full, untruncated message text for one stored uuid, read only from the configured root. |
| `discoverStandalone?` | Only for file-based formats usable by `trace convert/import`. SQLite-store providers omit it. |

### Records

`message` (uuid, role, text, `content_type`, `is_meta`, `harness_kind`,
`visibility`, tokens, cwd), `tool_call`, `tool_result`, `summary`, `subagent`,
`session` (emitted last, `countMode: 'total'` for full-reparse adapters), and
`delete-session`.

### Requirements that apply to Grok

- The session id cannot be the source id alone. Grok directory names are UUIDs, and the
  adapter namespaces them as `grok:<uuid>`.
- The cursor must detect same-millisecond rewrites. It hashes mtime, ctime, size,
  dev, and ino for meta.json, session.sqlite, and session.sqlite-wal.
- Never drop a record because it has no text. Undecodable blobs still produce a
  row with `text: null` and `content_type: 'unknown'`.
- Every non-user/assistant message carries a `harness_kind`. The adapter's tests
  run `assertHarnessConformance()`, and the provider is listed in
  `tests/provider-harness-conformance.test.mjs`.
- ADR-0007: assembling the parse output directly must equal assembling it after a
  SQLite round-trip. A test covers this.
- Use `visibility` for superseded or hidden content. Do not repurpose `is_sidechain`.
- The tests must call `discover()` itself, not only resolve the root path.

### Places a new built-in provider must be registered

`providers/builtins.ts`, `provider-settings.ts` (the opener option),
`app/src/main/indexer.ts` (the better-sqlite3 opener for Electron), and
`usf-viewer/.../HarnessIcon.tsx`. These tests enumerate every provider:
`provider-registry`, `provider-harness-conformance`, `app-main-settings`
(watch targets), `query` (native-id lookup and verbatim embedding), and
`usf-viewer` (tool table and harness mark).

## 2. Grok Build field mapping

Source: `~/.grok/agent-host/sessions/<uuid>/`. Phase 2 aligned the mapping
with a **structure-only survey of 4 real sessions** (field names and shapes, no
content). See `RESULT2.md` for how it differs from phase 1.

| Source | Obelisk field | Notes |
| --- | --- | --- |
| directory `<uuid>` | `session.id = grok:<uuid>` | The unit key is `<dir>/session.sqlite`, which is also `jsonl_path`. |
| `meta.json.createdAtMs` (else `sessionManifest.createdAtMs`) | `session.started_at` | ms → ISO |
| max(`meta.json.updatedAtMs`, `listingProjection.updatedAtMs`) | `session.ended_at` | Messages carry no timestamps. |
| `meta.json.workspacePaths[0]` (first absolute) | `message.cwd`, `session.project` slug | |
| `meta.json` / `sessionManifest.latestRootBlobIdHex` | (not used) | Points at a binary tree node with an unknown encoding. It is not followed, so nothing is marked `inactive`. |
| `meta.json.isArchived`, `schemaVersion`; `sessionManifest.manifestVersion`, `migratedBlobCount` | (not used) | No version gate. Malformed meta.json is reported with `reportSkippedArtifact` and the session is retained. |
| `ItemTable['agentHost:turnModel'].modelId` | `message.model` for assistant | A plain-string value is still accepted. `parameters` is ignored. |
| `ItemTable['agentHost:listingProjection'].title` | `session.title` | Otherwise the first line of the first user message. |
| `cursorDiskKV['agentKv:blob:<sha256>']`, in rowid order | Message source | JSON object with a string `role` → message. Anything else → hidden row. |
| message `{role, content, id?, providerOptions?}` | `message`, uuid `grok:<uuid>:<ordinal6>:<id or blobsha[0:16]>` | The ordinal is the message's position in store order. With null timestamps, detail views sort by uuid, so the ordinal keeps store order. |
| `content` string, or `{type, text}` parts | `text`, `content_type: 'text'` | `{type:'reasoning'|'thinking'}` parts become a `…:thinking` row. |
| part `{type, toolCallId, toolName, args}` (on an assistant message) | `tool_call` id `grok:<uuid>:<toolCallId>` | `file_path` is set for read/edit/write tools. |
| `role:'tool'` part `{type, toolCallId, toolName, result, experimental_content}` | `tool_result` linked by `toolCallId` to the call's message | Content is `result` when it is a string, else the text of `experimental_content`. A result with no indexed call becomes a hidden `role:'tool'` row. |
| `role:'system'` | `is_meta: 1`, `harness_kind: 'other'`, `visibility: 'hidden'` | |
| non-JSON blob (protobuf-like, leading 0x0a/0x12), empty blob | Hidden `system` row `…:blob:<sha>`, `is_meta: 1`, `harness_kind: 'other'`, `text: null` | Values with control bytes or no bytes count as binary. Other UTF-8 non-JSON is kept as text. |

Deletion: when a session directory or the root disappears, the session is
**retained**, never tombstoned. There is no evidence yet of how Grok deletes or
archives sessions.

## 3. Muse feasibility

**Finding: a local Muse adapter is not feasible. Use import instead.**

- There is no reference to Muse anywhere in this repository (code, docs, ADRs, skill docs).
- Known fact for this task: Muse is a cloud agent and writes no local transcript
  file, so there is no source root to `discover()`. A `Provider` in the sense of
  `types.ts` (a local source with cursors and a watcher) would have nothing to read.
  I did not write a fake adapter.
- **The import path works today without new code.** `obelisk trace import`
  accepts USF v1, Harbor ATIF 1.8, and HF STS files and writes them into
  `obelisk.sqlite` as self-contained sessions with `source = harness.name` /
  `agent.name`. I verified this against an isolated `OBELISK_HOME`:
  - ATIF 1.8 file with `agent.name: "muse"`: imported, `sessions` count for `muse` was 1, and `search()` found it.
  - USF v1 file with `harness.name: "muse"`: rejected until every turn carries its
    content-hash `id` (`computeUsfTurnId` in `@obelisk/core/usf-hash`). With
    ids added, it imported and `search()` found it.
- Recommended alternatives, in order:
  1. If Muse offers a session export (API or UI), write a small converter outside
     core from that export to ATIF 1.8, the easiest target because it needs no
     hashes, then run `obelisk trace import`. This needs the real export schema first.
  2. Manual USF export: produce `.usf.json` with turn ids from `computeUsfTurnId`.
  3. Only if Muse later writes a local cache or log does a real `Provider` make sense.
- Open item for the maintainers: imported `muse` sessions have no `HarnessIcon`
  mark or tool table in the viewer. That is acceptable for non-built-in sources.

## 4. Open questions before this leaves prototype

1. The real blob format. Everything after "decode JSON" is a guess. A census of
   real data is required (adapter-review trap 8), and fixtures must become real
   provider output (verification contract item 5).
2. The meaning of `isArchived` and `origin`, and how Grok deletes sessions. Until
   that is known, the adapter only retains sessions.
3. Whether `schemaVersion` needs a gate. Today any version is read.
4. Grok's real tool names, needed for the viewer tool table (`harness-calls.mjs`
   has one fixture row).
5. Per CONTRIBUTING, run adapter-review from a clean session and open an issue
   before any PR (feature PRs need an issue first).
