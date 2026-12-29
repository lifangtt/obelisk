# RESULT: Grok Build + Muse adapters, phase 1

Branch `feat/grok-muse-adapters` (local only), base `c88518e`. Committed as
`2be96ed` (author `lifangtt`, 2026-12-30 06:30). This session did not make that
commit. Nothing was pushed, and no hub data was touched.

## Re-verification (2026-12-30, host Node v24.11.0, HEAD `2be96ed`)

| Check | Result |
| --- | --- |
| `tests/grok-provider.test.mjs` | 11/11 pass |
| Touched suites (grok, provider-registry, provider-harness-conformance, query, app-main-settings, usf-viewer) | 175/175 pass |
| `npm run typecheck` | exit 0 |
| `npm run lint` (eslint, knip, knip --production) | exit 0 |
| Full suite `node --test tests/*.test.mjs` | 2150 tests: 2122 pass, 26 fail, 2 skipped |
| Same 4 failing files at base `c88518e` (clean worktree) | 248 tests: 215 pass, **33 fail** |
| Same 4 failing files at `2be96ed` | 248 tests: 222 pass, 26 fail |

On Node 24 the 26 failures are in `app-provider-retention` (23),
`app-zcode-index`, `hermes-provider`, and `messages` (1 each). The retention
failures fail with `Path is a directory: …/sessions-alias`. Each of these files
fails at least as often at the base commit, so the Grok change does not cause
the failures. Node 22, which CONTRIBUTING requires, is still not installed here.

A second isolated check used `/tmp/grok-verify2-4IFA` with `HOME` and
`OBELISK_HOME` both inside it. It seeded two synthetic sessions, each with a
root list blob, user, assistant+tool_call, and tool blobs, plus one non-JSON
blob, then ran `obelisk --local --query`. It returned 2 `grok` sessions,
`message_count` 2 each, 2 tool calls, 2 hidden fallback rows, and 2
`search('zebra')` hits.

The sections below are the original report from the first run (Node v26.15.0).

## Deliverables

- `ADAPTER-NOTES.md`: the provider interface, the Grok field mapping, and the Muse feasibility finding.
- Grok Build provider prototype with synthetic fixture tests.
- Muse: no adapter (there is no local source). The import path was verified with the existing `obelisk trace import`.

## Diff summary

New:
- `packages/core/src/providers/grok.ts` (706 lines): `createGrokProvider`.
  Discovers `<root>/sessions/<uuid>/` directories that contain `meta.json` and
  `session.sqlite` and opens the store read-only. Traverses blobs from
  `latestRootBlobIdHex`: reachable messages are `visible`, unreachable ones
  `inactive`, and blobs that are not JSON or have no message shape become hidden
  `is_meta` rows. Tool calls and results are linked. The cursor is an exact-stat
  digest of meta, store, and WAL. Malformed meta is skipped and retained. Vanished
  sessions are retained, never tombstoned. `raw()` re-projects the message with no
  text limit.
- `tests/grok-provider.test.mjs`: 11 tests. They cover discovery, parse and order,
  inactive and leftover blobs, harness conformance, the ADR-0007 SQLite
  round-trip, cursor skip and re-plan, malformed meta, vanished directory and
  root, a quiet missing root, `raw()` scoping, registry and watch targets, and a
  CLI run under an isolated `OBELISK_HOME` with the `sessions` count.

Modified (registration plus the tests that enumerate every provider, 33 lines added and 3 removed):
- `packages/core/src/providers/builtins.ts`, `provider-settings.ts`, `app/src/main/indexer.ts`: register grok and the opener.
- `packages/usf-viewer/src/components/HarnessIcon.tsx`: grok mark from `@lobehub/icons-static-svg`.
- `tests/provider-registry`, `provider-harness-conformance`, `app-main-settings`, `query`, `fixtures/usf-viewer/harness-calls.mjs`: add the grok entries. No existing assertion was loosened.

## Commands and results (host Node v26.15.0)

| Command | Result |
| --- | --- |
| `node --experimental-test-module-mocks --test tests/grok-provider.test.mjs` | 11/11 pass |
| Touched suites (query, usf-viewer, grok, provider-registry, provider-harness-conformance, app-main-settings) | 175/175 pass |
| `npm run typecheck` | exit 0 |
| `npm run lint` (eslint, knip, knip --production) | exit 0 |
| `npm test` | 2150 tests: 2111 pass, 37 fail, 2 skipped |

All 37 `npm test` failures exist before this change. I ran the same files on a
clean stash and got the same 37 failures: `kimi-manifest` (24), `codex-zst` (11),
`codex-zst-fallback` (1), and `messages` (1). The Kimi failures raise
`TypeError: Cannot redefine property: constants` from the Node 26 test-runner
module mocks. CONTRIBUTING requires Node 22, which was not available on this
host, so I have not confirmed that these suites pass on Node 22.

Electron suites (`npm run test:electron:all`) were **not run**. The app change is
one opener line in `indexer.ts`.

## Isolated-library verification

Location: `/tmp/grok-verify-673i` (`HOME` and `OBELISK_HOME` both point inside it).

- Two synthetic Grok sessions were indexed with `obelisk --local --query`. Result:
  `sessions({source:'grok'}).length = 2`, 4 messages, 2 tool calls, and `search('zebra')` hit both sessions.
- Muse via import: `trace import muse-sample.atif.json` (ATIF 1.8, `agent.name: "muse"`) gave `ok: true`.
  `trace import` of a USF file without turn ids failed with `turns[0]: "id" is missing`.
  The same file with ids from `computeUsfTurnId` gave `ok: true`.
  Final counts: `grok` 2, `muse` 2, and `search()` found both Muse sessions.

## Not done / open

- The real Grok blob format is unconfirmed, and the fixtures are synthetic. Per
  CONTRIBUTING, fixtures must be real provider output before a PR.
- `isArchived`, `schemaVersion`, and Grok's deletion semantics are not handled. The adapter retains sessions.
- No adapter-review from a clean session yet, and no upstream issue (CONTRIBUTING requires both before a PR).
