# RESULT 2: Grok adapter aligned with the real structure (phase 2)

Branch `feat/grok-muse-adapters`, on top of `2be96ed` (phase 1). Committed
locally and not pushed. No real Grok data or company data was read. `~/.grok`
does not exist on this host. The only input was the structure survey in the
task (field names and shapes from 4 sessions, no content).

## Phase 1 assumptions vs. the real structure

| Area | Phase 1 assumption (`grok.ts` @ `2be96ed`) | Real structure (survey) | Phase 2 change |
| --- | --- | --- | --- |
| Message discovery | JSON blobs reference each other by hex id. The walk starts at `latestRootBlobIdHex`. Reachable blobs are `visible` and unreachable ones `inactive`. | Messages are standalone JSON blobs. The root and tree nodes are non-JSON (protobuf-like, leading `0a`/`12`), so the JSON walk reached nothing. | Every JSON blob with a string `role` is indexed as a message. The tree is not followed, and nothing is marked `inactive` because there is no supersession evidence. Before this fix, every real message would have been `inactive` and excluded from default search. The first fixture run confirmed this: `search` returned `[]`. |
| Message order | Order of the walk | No timestamps, no JSON tree | `cursorDiskKV` is read `ORDER BY rowid` (insertion order). The uuid `grok:<sid>:<ordinal6>:<id or blobsha16>` keeps that order in detail views, which sort by `(timestamp, uuid)`. |
| Message id | `m:<id>`, else `b:<blobsha>:<n>` | `id` is optional | As above. The source `id` is kept in the uuid when present. |
| Tool call | OpenAI `tool_calls[].function.arguments` (a JSON string), or a `{type:tool_use, id, name, input}` part | Part `{type, toolCallId, toolName, args: object}` | Recognized by shape (`toolCallId` + `toolName`, no `result`). `args` is used as is. |
| Tool result | `role:'tool'` + `tool_call_id`, content in `content`, or a `{type:tool_result, tool_use_id}` part | `role:'tool'` message containing part(s) `{type, toolCallId, toolName, result: str, experimental_content: list}` | Linked by `toolCallId`. All calls are resolved before any result, so store order does not matter. Content is `result` when it is a string, else the text of `experimental_content`. A result with no indexed call becomes a hidden `role:'tool'` row (`is_meta:1`, `harness_kind:'other'`) and is not dropped. |
| Reasoning / usage | `reasoning*` fields, `usage.*_tokens` | Not in the survey | The field-level reasoning and usage parsing was removed. A `{type:'reasoning'\|'thinking'}` part still becomes a thinking row. Token counts are `null`. |
| Timestamps | `createdAtMs`/`timestamp` on messages | None on messages | Messages have `timestamp: null`. `ended_at` = max(`meta.updatedAtMs`, `listingProjection.updatedAtMs`). |
| `agentHost:turnModel` | Plain string | `{modelId, parameters}` | `modelId` is read. A plain string still works. |
| `agentHost:listingProjection` | `{title}` | `{title, updatedAtMs}` | `title` → `session.title` (fallback: first user line). `updatedAtMs` feeds `ended_at`. |
| `agentHost:sessionManifest` | Unused | `{sessionId, origin, createdAtMs, migratedBlobCount, manifestVersion, latestRootBlobIdHex}` | `createdAtMs` is a fallback for `started_at`. The other fields are unused. |
| Non-JSON / empty blobs | Non-JSON UTF-8 kept as text. Bytes that are not UTF-8 give `text:null`. | Many protobuf-style blobs, plus empty blobs | Still hidden `is_meta` rows. A value that contains control bytes or is empty is now treated as binary (`text:null`, `content_type:'unknown'`), so protobuf bytes that happen to be valid UTF-8 are not indexed as text. |
| `role:'system'` | Hidden harness row | Present | Unchanged: `is_meta:1`, `harness_kind:'other'`, `visibility:'hidden'`. |
| Index marker | `__grok_canonical_transcript_v1__` | | Bumped to `v2` because the uuids and visibility of stored rows changed. |

Unchanged: discovery, cursor (exact stats of meta, store, and WAL), retention
when a session or the root vanishes, malformed meta handling, `raw()` scoping,
watch targets, and registration.

## Files

- `packages/core/src/providers/grok.ts`: header now documents the surveyed
  shapes. `walkBlobs` was replaced by `splitBlobs`. `partsOf` and
  `projectSession` were rewritten. Reasoning and usage parsing and
  `MAX_DEPTH` were removed.
- `tests/grok-provider.test.mjs`: the fixture now uses the surveyed shapes with
  invented values: system, user (text parts), assistant (text + tool-call
  part, `providerOptions`), tool (tool-result part with `result` and
  `experimental_content`), assistant string, a protobuf-like tree blob, an empty
  blob, and the `sessionManifest`, `turnModel {modelId,parameters}`, and
  `listingProjection {title,updatedAtMs}` items. The parse test was rewritten
  for the new semantics. One new test covers a result stored before its call,
  an unmatched result, and the title fallback. The uuids in the `raw()` test
  were updated.
- `tests/fixtures/usf-viewer/harness-calls.mjs`: comment only.
- `ADAPTER-NOTES.md` §2: mapping table replaced with the surveyed mapping.

The fixtures are still **synthetic**, though now structurally faithful.
CONTRIBUTING item 5 requires real provider output before a PR, so that remains
open.

## Verification (host Node v24.11.0)

| Command | Result |
| --- | --- |
| `npm run build:cli` | ok. Required: the CLI test runs the gitignored `packages/cli/dist`, and the stale dist made it fail before the rebuild. |
| `node --experimental-test-module-mocks --test tests/grok-provider.test.mjs` | 12/12 pass |
| Touched suites: grok, provider-registry, provider-harness-conformance, query, app-main-settings, usf-viewer | 176/176 pass |
| `npm run typecheck` | exit 0 |
| `npm run lint` (eslint, knip, knip --production) | exit 0 |
| `npm test` | 2151 tests: 2123 pass, 26 fail, 2 skipped |

The 26 failures are in the same four files as the phase 1 Node 24 baseline:
`app-provider-retention` (23), `app-zcode-index`, `hermes-provider`, and
`messages` (1 each). All four files fail at least as often at base `c88518e`.
Electron suites were not run, and this phase did not touch `app/`. Node 22,
which CONTRIBUTING requires, is not installed here.

End to end with the built CLI under an isolated `HOME`/`OBELISK_HOME`
(`/tmp/grok-verify3-sM3O`, 2 synthetic sessions in the surveyed shapes):
`message_count` 3 each (user + 2 assistant), titles from `listingProjection`,
2 tool calls, 2 results linked to their call's message, 6 hidden rows
(system, tree node, and empty blob for each session), and `search('zebra')`
returned 2 hits. The same result came from a copy of `dist/` plus
`package.json` alone in `/tmp/grok-deploy-bgPc`, with no `node_modules`.

## Running the fork CLI on this host (Node 24)

```sh
cd ~/code/obelisk-adapter
npm ci                      # once, if node_modules is missing
npm run build:cli           # tsc → packages/cli/dist, plus schema.sql and vendored QuickJS
# entry: packages/cli/dist/cli/src/obelisk.js   (package bin "obelisk")
/home/lfy/.local/node24/bin/node packages/cli/dist/cli/src/obelisk.js --help
```

Deployable artifact: `packages/cli/dist/` plus `packages/cli/package.json`
(about 5.3 MB, no runtime npm dependencies; `@parcel/watcher` is optional).
Ways to use it:

- Run it directly: `node /path/to/dist/cli/src/obelisk.js …`, or create
  a shim: `ln -s ~/code/obelisk-adapter/packages/cli/dist/cli/src/obelisk.js ~/.local/bin/obelisk-fork`
  (the file has a shebang, and the build marks it executable).
- Global install from the workspace: `npm install -g ./packages/cli` (this
  replaces any global `obelisk`), or `cd packages/cli && npm pack`, then
  `npm i -g obelisk-apps-cli-1.0.0-rc.1.tgz`. `prepack` rebuilds.
- To try it without touching an existing library, set `OBELISK_HOME` to a
  scratch directory. Grok's default root is `~/.grok/agent-host`. The
  configured root is set through `obelisk config` / provider settings.
- The first run on an existing library re-parses Grok sessions because the
  index marker went from v1 to v2.

## Open

- Fixtures are not real output. Before a PR, capture a redacted real session,
  or get maintainer agreement that structure-faithful synthetic data is enough.
- The binary tree encoding (`latestRootBlobIdHex` and the `0a`/`12` nodes) is
  unknown. If it encodes branches or edits, superseded messages are currently
  `visible`, and their order is insertion order, not tree order.
- `isArchived`, deletion semantics, and real tool names are still unknown.
- No clean-session adapter review has been done, and there is no upstream issue
  yet. CONTRIBUTING requires both.
