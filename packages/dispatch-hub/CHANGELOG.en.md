# Changelog

This repository is a fork of `deepseek-ai/dsh-web-submit` (maintained by the maintainer).
Version numbers follow the plugin's own `package.json`. Usage and install: [README.en.md](README.en.md).

> **The entries between v0.2.15 and v0.6.10 were never translated** — for that range see the
> Chinese [CHANGELOG.md](CHANGELOG.md), which is complete and authoritative.

## 1.1.2

**npm repository metadata only: `repository.directory` points to this monorepo subpackage; no runtime code changes.**

- `package.json`: add `repository` (`https://github.com/ccwssy/dsh-plugins.git`, `directory: packages/dispatch-hub`); version 1.1.1 → 1.1.2.
- `VERSION` → 1.1.2; `test/identity.test.mjs` assertion synchronized; `engines.dsh` / peer range and `lib/` unchanged.

## Unreleased

### Added · `turn/end` events carry this turn's result text (1.1.0, evtext)

- `lib/event-push.js`: records each session's latest `assistant/message` plain-text blocks
  (**reasoning excluded**), keeping the max by `(turn, step)` (highest step within a turn, highest
  turn across turns); `assistant/message` itself is not pushed.
- `turn/end` payload `data` keeps its original fields (`turn`/`reason`) and adds `resultText`
  (string) and `resultTurn` (integer); neither key is added when no usable text exists (old bridges
  ignore the new fields; new bridges fall back to `pollOnce`). Other events keep their payload shape.
- Truncation: `eventPush.maxResultChars` (default 32768) cuts on a character boundary without
  splitting UTF-16 surrogate pairs, suffixed `（已截断，原 N 字符）`.
- Bounded: `eventPush.maxResultSessions` (default 256) caps the per-session text buffer, evicting
  the oldest; released on `turn/end`, eviction and `close()`; `stats()` gains a `buffered` reading.
- Config: `index.js` schema and `resolveEventPushConfig` read `maxResultChars` /
  `maxResultSessions` (with defaults; old configs keep the default-on and missing url/token disable
  semantics).
- Tests: `test/event-push.test.js` gains E1–E5 (reasoning excluded, max step/turn, no-text omits
  keys, truncation + marker + surrogate boundary + config override, bounded buffer and close
  release); `test/identity.test.mjs` version expectations synced to 1.1.0.

## 1.0.0

**Merge + rename (breaking): `dsh-web-submit` 0.9.7 + `dsh-approval-rt` 0.3.4 become `dsh-dispatch-hub` 1.0.0.**
Package directory `packages/web-submit` → `packages/dispatch-hub`; package name `dsh-web-submit` →
`dsh-dispatch-hub`; the separate `packages/approval-rt` package is removed (its README/CHANGELOG stay in
git history and in this migration note). The hub is now the single dispatch-chain plugin on the host side:
inbound dispatch surface, instance registry, A2A + approvals, outbound `a2a_call`, session event push,
cancel + credentials.

### Migration (from 0.9.7 + approval-rt 0.3.4)

- Profile dependency: `path:/packages/web-submit` → `path:/packages/dispatch-hub`; drop the
  `dsh-approval-rt` dependency. `dsh-web-submit` is no longer published.
- Identity literals changed together: instance registry dir `$DSH_HOME/web-submit-instances/` →
  `$DSH_HOME/dispatch-hub-instances/`; credential cookie `$DSH_HOME/storages/dsh-web-submit/cookie` →
  `$DSH_HOME/storages/dsh-dispatch-hub/cookie`; `plugin` in `/x/headless/health` is now
  `dsh-dispatch-hub`, and `/a2a/health` + `/approvals/health` report the new name and version `1.0.0`.
- Public paths are unchanged: `/x/headless/*`, `/a2a`, `/approvals`; `a2a_call` stays in the hub.
- `engines` takes the intersection: `dsh >=0.2.2-rc.5 <0.4.0`, `node >=22.19` (top-level `engines`;
  `dsh.engines` is no longer written).

### Approvals merged into the hub

- The hub itself registers the `webSubmitApprovals` cordis service (overridable via
  `approval.serviceName`) and mounts the pending registry on the standalone listener's `/approvals`
  prefix. Behaviour matches `dsh-approval-rt` 0.3.4 item by item: `GET /approvals`, `POST /approvals/decide`
  (`allowed-once|rejected` only; timeout → `decidedBy=timeout`; re-decide → 409), timeout rejection,
  `retentionMs` pruning, notify (Bearer from `notifyToken`, notify only, never blocks, never logs tokens).
- Config block: `approval.enabled / serviceName / timeoutMs / retentionMs / notifyUrl / notifyToken / notifyTimeoutMs`
  with the same defaults as approval-rt. With no listener (`a2aListenPort=0` or empty token) `approval/request`
  is not taken over.

### Session event push (new)

- Subscribes to the host `session/event` bus and covers `turn/end`, `session/end-seed`, `approval/asked`,
  `approval/decided`, `step/end`; POSTs `{event, sessionId, contextId, seq, at, data}` to `eventPush.url`
  (default `http://127.0.0.1:9902/internal/event`) with `Authorization: Bearer <token>` from
  `eventPush.token` or `DSH_EVENT_PUSH_TOKEN` (never hard-coded).
- Idempotent by `sessionId:seq:event` with a bounded local table; async non-blocking; failures enter a
  bounded queue (default 128) with exponential backoff, overflow drops the oldest with a summary log,
  delivery resumes when the network returns; the queue is not persisted (events may drop across a restart,
  never crash). `eventPush.enabled` defaults on only when url+token are configured; missing either silently
  disables it with one warning.

## v0.9.4

**Internal only: five functions over the cyclomatic-complexity threshold are brought to <= 15. Zero
behaviour change, no files split.**

### Why

After the audit moved from file length to function-level thresholds (`func_hot` / `func_size` /
`complexity`), this package still carried five `complexity` findings: `pruneDeadInstances` 20,
`SidebarRestartButton` 17, `readInstances` 17, `mountA2A` 16, `resolvePeer` 16. None of them is long
(25-85 lines); the problem was branches piled in one place, so reading a normal path meant holding
three or four `??`, ternaries and `try` blocks in mind at once.

### What changed

Only three tools: early return, extracted pure predicates, lookup tables. **No error-handling branch
was dropped**, and thrown types and messages are unchanged word for word.

- `mountA2A` 16 -> **9** (85 -> 84 lines): the nine required capabilities are checked with `find`,
  so the first missing one is still the one reported (same order); the three numeric knobs
  (poll interval, body limit, max wait) share one `positiveNumber(value, fallback)`, so the
  `??` + `||` semantics live in a single place.
- `SidebarRestartButton` 17 -> **7** (48 -> 32 lines): phase label, health label and dot modifier
  became `PHASE_LABEL` / `HEALTH_TEXT` / `HEALTH_DOT` lookups; the two ternary chains became
  `phaseLabel` / `phaseTitle`; the "armed" test became `ARMED_PHASES.has(phase)`. Render branches and
  the strict `wide === true` comparisons are untouched.
- `pruneDeadInstances` 20 -> **8** (37 -> 10 lines): directory scan and parsing moved into
  `scanEntries` (shared with `readInstances`, previously duplicated), and the two safety rules
  ("only a positively gone pid" / "never this process own entry") live in `removeDead`.
- `readInstances` 17 -> **7** (35 -> 10 lines): same `scanEntries` reuse; per-entry annotation moved
  into `annotateEntry`.
- `resolvePeer` 16 -> **6** (25 -> 9 lines): `a2aPeers` fallback, unknown-peer error, field reading and
  token reading each became a pure function.

### Result

- Ten helper functions added; the largest is `scanEntries` at 20 lines / CCN 8, all far inside the
  thresholds;
- no files split, no new modules, `exports` / `files` unchanged, no dependency bump,
  `security-gates.js` and the tests untouched;
- `node --test`: 8 suites green on Linux; on Windows the per-suite counts are identical to v0.9.3
  (7 passing, plus the pre-existing 15 fake-fs failures in `platform/registry.test.mjs`);
- `node packcheck.mjs` rc=0 (36 files, 6 under `platform/`);
- `drift-audit.py --only complex` is empty for `packages/web-submit`.
## v0.9.3

**Internal-only split: the three oversized files (`index.js` / `a2a.js` / `a2a-tool.js`) are
separated by responsibility into `lib/`. Zero behaviour change.**

### Why

`index.js` was 1648 lines and `a2a.js` 1138; the request `handler` scored 132 on cyclomatic
complexity (threshold 15), `callPeer` 49 and `handleRpc` 30. Changing one route meant reading four
hundred lines of handler first, and every Windows-side fix had to step around the systemd code.

### What changed

- New `lib/` modules (12, all imported by relative path; `exports` / `main` untouched):
  `compare.js` (version parsing and the supported range), `status.js` (host dsh version probe),
  `rpc.js` (this process's own /api channel), `apply-config.js` (route table and the ops escape
  hatch), `session-ops.js` (workspace resolution, session liveness, history paging), `routes.js`
  (the /x endpoint bodies), `a2a-mount.js` (the three A2A surfaces), `a2a-records.js` (record
  parsing and JSON-RPC envelopes), `a2a-context.js` (contextId table), `a2a-card.js` (agent card
  and task snapshot), `a2a-session.js` (continuation and creation), `a2a-poll.js` (turn polling and
  push notifications).
- `index.js` 1648 -> 628 lines, `a2a.js` 1138 -> 728 lines. `handler` is now
  "two gates -> health -> dispatch -> 404".
- Oversized functions were split along their existing branch families: `callPeer` 49 -> 8,
  `handleRpc` 30 -> 7, `dispatch` 21 -> 9, `taskSnapshot` 17 -> 8, `detectDshVersion` 17 -> 8,
  `resolveTurn` 21 -> 7, `normalizeRecord` 16 -> 8, `assistantText` 17 -> 6, `rpcOnce` 20 -> 8,
  `compareVersions` 21 -> 6. Branch order, status codes and response fields are unchanged.
- `files` in `package.json` gained `lib`: that list is an allowlist, so omitting it would mean
  "runs from source, crashes once installed" — the same failure as v0.6.5 missing `platform/`.
  No new `exports` entry; the external import surface is unchanged.
- The `health` response literal stays in `index.js`: `transport.test.mjs` pins its source shape
  (key names plus indentation), and moving it would leave that assertion without a target.

### Verification

- `node --test`: 8 suites, per-suite pass/fail counts identical to 0.9.2
  (`platform/registry.test.mjs` fails on Windows because its fake fs matches on `/` while
  `join()` produces `\\` — a platform issue that predates this change; the file was not touched).
- `node packcheck.mjs` passes: 36 files packed (baseline 24 + 12 under `lib/`), `platform/` still 6.
- No file exceeds 800 lines afterwards, and every added or moved function scores at most 15;
  the above-threshold functions in `a2a-server.js`, `platform/registry.js` and `client.js` were
  left as-is because those files are outside this change's allowed scope.

> Split authored by 小鱼2.

## v0.9.2

**Security fix: the `/x` content-type gate reads the media-type essence again (the same rule the A2A
listener uses); the duplicated guard functions are now a single implementation.**

### Why

The forged-request gate on `POST /x/headless` decided "is this JSON?" with
`String(...).toLowerCase().includes("application/json")` — the **raw header**. A browser decides
whether a request is a CORS *simple* one from the essence (everything before the first `;`), so
`content-type: text/plain; x="application/json"` is `text/plain` to the browser: no preflight, a
cross-site page sends it directly, and the old check passed it because the header contained a JSON
spelling. `POST /x/headless` with `permission: danger-full-access` is local code execution.
The A2A listener had already been fixed to read the essence (0.6.10); `/x` had not, so the two
surfaces drifted apart and `security.test.mjs` could only pin the drift with a "known difference"
assertion instead of removing it.

The root cause was copying: `isLoopbackHost`, the content-type predicate, `normalizePrefix` and the
CSRF gate body each existed in `index.js`, `a2a-server.js` and `a2a.js`. Three of the 12
duplications reported by `drift-audit` were exactly those copies.

### What changed

- New leaf module `security-gates.js` (imports nothing, so neither consumer closes a cycle):
  `isLoopbackHost`, `contentTypeEssence`, `isJsonContentType`, `normalizePrefix`,
  `guardStateChangingRequest(headers, method)`. `index.js` / `a2a-server.js` / `a2a.js` import from
  it. Every previously exported name still resolves from where it did before, and
  `rejectForeignRequest` / `rejectForgedRequest` stay as thin delegates (no call site changed).
  Importing `index.js` back from `a2a-server.js` was not an option: that is the cycle.
- The `/x` side now uses `isJsonContentType` (essence), so
  `content-type: text/plain; x="application/json"` answers **415**, exactly like the A2A listener.
- Test scaffolding moved to `helpers.mjs` at the package root: the runner, the fake A2A deps, the
  HTTP round trip, the bind wait. No assertion was deleted and every suite still reports the same
  `N passed` (except `security.test.mjs`, which gained one case). The copied `readBody` in the fake
  deps now reuses the real one from `index.js`.
- `security.test.mjs` gained a regression case (three disguised types × both guard paths → 415) and
  the old "known difference: a2a is stricter, /x still allows it" assertion was tightened into
  "both reject".
- `packages/agent-preset/scripts/tool-cost-audit.py`: removed the unused `import sys` (ruff F401).

`drift-audit --only dup` drops from 12 duplications to **0**.

### Unchanged

Nothing else in the external contract moved: routes, response bodies, status codes, the 401-before-
415 ordering, GET needing no content-type, non-browser callers without `Origin`, the
`application/json; charset=utf-8` allowance, and the `/approvals` mount/unmount semantics.
`dsh-web.service` was not restarted.

> The entries between v0.7.0 and v0.9.1 exist only in the Chinese [CHANGELOG.md](CHANGELOG.md).

## v0.7.0

**Breaking: the gateway channel is gone, only api remains; two `health` fields are removed.**

### Why

`pickTransport()` used to choose once on first use between the in-process `typertGateway.invoke()`
(gateway) and this process's own `/api` plus a signed cookie (api), then stay fixed. The gateway path
**never switched on failure** — once its peer went stale the whole channel was dead, and it could be
neither reproduced nor self-tested from outside the process; the only remedy was restarting the host.
The api path self-heals on 401 and is fully reproducible from outside (measured: exchange the launch
token for a cookie, then `POST /api/session/cancel` stops a runaway session).

This is an unattended dispatch path, where **determinism and observability beat one loopback hop**.

### Changes

| Action | What changed |
|---|---|
| Removed | `gatewayCall()`, `gatewayService()`, `connectionService()`, `gatewayReady()`, `pickTransport()`, `splitRemote()` and the `transport` branch in `index.js`. The endpoint-spelling / `args` envelope / parameter-name probing inside `rpc()` is **untouched** |
| Deprecated | The `Config.transport` key is **kept but ignored**: any string is accepted (no value validation) and behaviour is always api. A non-empty value other than `api` emits one warning — `transport "<value>" is ignored — this plugin only speaks api since 0.7.0` — **once per process**. `DSH_WEB_SUBMIT_TRANSPORT` is accepted, ignored, and emits the same warning |
| Why the key stays | An existing profile may carry `transport: gateway` / `auto`, and deleting the field risks failing that profile's schemastery check |
| `health` | `transport` is a constant `"api"`; `transportPreference` and `gatewayReady` are **removed**; every other field is unchanged |
| Bugfix | `health.credential` used to report "is a cookie held right now" — cleared during a 401 re-exchange, and never set at all on a harness whose `/api` is open, so a process that had **just submitted a task successfully still answered `pending`**. It now latches on "did this process ever obtain one": `session-cookie` from the first successful mint (including a 401 re-mint) until the process ends, `pending` only when that never happened |
| Client | The whole **Settings → General → "Headless transport"** row is **deleted** (`headless-transport` under `settings.general.item`). A picker with one remaining option changes nothing when clicked, which is worse than no picker. The sidebar "重启 DSH" button stays |

### What callers must change

- Code that reads `health` to decide the channel: `transport` is now always `"api"`, and
  `transportPreference` / `gatewayReady` no longer exist (reading them yields `undefined`).
- A profile configured with `transport: gateway` **still starts** — it just logs one warning and uses
  api. Delete the key from the profile to silence the warning.
- The Settings transport row is gone; the sidebar footer is the only restart entry point.

## v0.6.11

**Retires the in-house shim (P4 cleanup) — the plugin's own capabilities are unchanged.**

The shim (`examples/headless-shim.{sh,py,go}` plus two platform files and an 802-line contract
probe) was re-implementing what the official CLI already does, and it **had no cancel** — a
dispatch could not be stopped, only waited out. `dsh --profile headless --json` covers the same
ground (6-second return, reliable exit codes), and with `preset-mount.mjs` removed from `~/.dsh`
the official `--session-id` continuation works again.

| Action | What changed |
|---|---|
| Removed | `examples/headless-shim.{sh,py,go}`, `headless-shim_{unix,windows}.go`, `shim-contract-probe.py` |
| Archived | `examples/SHIM-CONTRACT.md` → `examples/ARCHIVE-shim-contract.md` (clauses void, kept as evidence) |
| Removed | The Go cross-build targets in `Makefile` (`build` / `all` / `windows` / `linux` / `darwin` / `clean`); only `packcheck` and `test` remain |
| Packaging | Dropped the five shim entries from `package.json` `files`, added `examples/usage.mjs` |
| Docs | Both READMEs lose the "install the shim", "Go/Python shim" and "completion-envelope" sections plus two troubleshooting rows; the install section is now "plugin only" |

**For callers**: the one-liner `dsh headless "task"` no longer routes into the web process. Call
`POST /x/headless` instead (sections A/B of the README have ready-made scripts), or use the
official `dsh --profile headless --json` on the command line. The archived shim — including the
copy that was deployed at `~/.local/bin/dsh` — lives in
`.internal/web-submit/shim-archive-20261204/`; it can be restored from there but is not published.

## v0.2.14

- **Windows restart support: the supervisor is now detected per platform**
  (`health.restartMode`, and `mode` in the `POST /x/headless/restart` reply). The endpoint used to know
  only systemd, so the Windows Desktop (`DeepSeek Harness.exe`) was always judged unsupervised and the
  button could only answer `409`. Three branches now:

  | Platform / setup | `restartMode` | Restart mechanism | `portMayChange` |
  |---|---|---|---|
  | Linux + a systemd unit whose name contains `dsh` | `systemd` | `exit 75` → `Restart=on-failure` | `false` |
  | Windows Desktop (host child process) | `desktop` | detached PowerShell helper kills the whole shell, then relaunches it | `true` |
  | Hand-started `dsh web` / started by an unrelated unit | `none` | `409` | — |

- **Why the Desktop cannot use `process.exit(75)`**: it runs the web app in a host child process and
  crash-monitors it — a non-zero host exit raises the shell's “startup failed” dialog (exit / restart /
  disable third-party plugins) and **never relaunches**. So `spawnDesktopRestart()` writes an ASCII-only
  temp `.ps1` and starts `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File`
  with `detached: true` + `unref()` (it must outlive this process). The helper sleeps 900 ms so the
  `202` can flush, kills every `DeepSeek Harness.exe` by **absolute exe path**
  (`Stop-Process -Force`, covering shell + gpu/net/renderer/host), polls until none remain, then
  `Start-Process`es the shell again.
- **Desktop detection needs all of**: `process.platform === "win32"`, `ELECTRON_RUN_AS_NODE === "1"`,
  `process.send` present (the IPC channel), and `process.execPath` ending in `.exe`. A node started by
  hand with `--expose-internals` has no IPC channel and is not a shell child.
- **Fixed an existing false positive in the systemd detection**: `serviceUnit()` used to return the last
  `.service` in the cgroup, which for a hand-run `dsh web` inside an agent shell is
  `hermes-gateway.service` — that unit *started* it but never restarts it, so a `systemd` verdict would
  kill the process for good. The unit name must now contain `dsh` (`/dsh/i`); anything else is `none`.
- **`/x/headless/restart` reply extended**: `{ok,restarting,managed,mode,unit,portMayChange,log?,dryRun?}`.
  With `portMayChange=true` the callers (both Web UI buttons) **stop polling health** — the Desktop picks
  a fresh random port, so the old URL must time out; they show “桌面版正在重启，端口会变；请等桌面窗口重开后重新打开页面”
  instead.
- **New `DSH_WEB_SUBMIT_RESTART_DRYRUN=1`**: first-check switch for the Desktop — only writes the helper
  script and answers `202 {dryRun:true, restarting:false}`; nothing is killed or relaunched.
- **Probes** (local `runs/probes/`, gitignored per repo rules): `dsh-web-submit-restart-modes.mjs` (12 checks — forged
  platform/env/execPath for all three branches plus the generated script parsed by `pwsh`
  `Language.Parser`) and `dsh-web-submit-restart-endpoint.mjs` (18 checks — stub cordis ctx + real HTTP:
  `none→409`, `desktop→202{dryRun}`, `busy→409{active:2}`). Both green on this machine. **Not yet run on
  the real Windows host** (its Desktop profile still carries the older plugin).

- **Windows Desktop restarts must be owned by Task Scheduler, not spawned.** Four failure modes measured
  on the real machine:

  | Attempt | Result | Root cause |
  |---|---|---|
  | `spawn` + `detached:true` + `stdio:"ignore"` | ❌ script written but never executed (no log) | PS 5.1 refuses to start with invalid stdio handles and exits silently |
  | `spawn` + real file fds / `cmd /c start` | ❌ runs, then dies with the shell | the shell puts every descendant in one Job Object; killing it terminates the whole Job |
  | `schtasks /Create /IT` (from an SSH session) | ❌ task registered but never runs | registered for the SSH account, which has no desktop session |
  | **`Register-ScheduledTask` + own SID + `LogonType Interactive`** | ✅ survives | Task Scheduler processes live outside the Job |

  **No hard-coded user name and no reliance on the product name**: the interactive account is this
  process's own `WindowsIdentity::GetCurrent().User` (the shell spawns the host child inside the signed-in
  desktop session, so that is the right account); processes are matched by
  `Win32_Process.ExecutablePath == this process's execPath`, never by image name, so a renamed or
  re-shelled build keeps working. The helper deletes its own task when done, and answers
  `scheduled:false` when the task could not be registered so the Web UI stops reporting “已触发”.
- **Verified on the real Windows host (0.2.14)**: `POST /x/headless/restart` → `202 {scheduled:true,
  portMayChange:true}` → helper log `found=5 / stop×3 / left=0 / relaunched / task-removed / done` →
  new instance up at 21:13:09, port 53913 → **59770**, old port dead, `restartMode=desktop`.

## v0.2.13

- **New Go shim (`examples/headless-shim.go` + platform files + `Makefile`) — zero runtime
  dependency, a single static binary.**
  `headless-shim.sh` hard-depends on `bash` + `python3` (three call sites: building the JSON
  payload, parsing the response, and the polling loop). On Windows `System32\bash.exe` is only a
  WSL stub (usable only with an installed distro) and there is no python3, so that script cannot
  run there. The Go build produces a `CGO_ENABLED=0` static binary — copy it over and run.
- **Different positioning than the .sh version**: the .sh version impersonates `dsh` on `PATH` and
  passes non-headless subcommands through (the POSIX habit). On Windows the native `dsh.cmd` keeps
  working, so the Go shim does not impersonate it — it is simply a dispatch client
  (`-task` / `-prompt-file`). `-prompt-file` means a task brief need not be crammed onto the
  command line.
- **Protocol aligned with the .sh version**: submit to `/x/headless` → task runs inside the dsh web
  process → poll `/status` for `turn/end` → final assistant text on stdout; `-wait-done <seconds>`
  implements the completion-envelope protocol (an envelope hit exits 0 and keeps stdout clean; no
  envelope before the deadline exits 2 with `DONE-ENVELOPE-MISSING`); exit codes 0/1/2 match;
  `DSH_WEB_SUBMIT_URL` and `DONE_DIR` mean the same thing; the model triple and `-permission`
  validation rules are identical.
- **Windows-only addition: port auto-discovery.** The DeepSeek Harness **desktop** app picks a
  random web port (it changes on every launch — measured 56265 → 65137 → 49781), so a hardcoded
  port is useless. The shim runs `tasklist` for the Harness pid, then `netstat -ano` for that pid's
  LISTENING ports, then probes `/x/headless/health` on each, with 3080/3000/5000/5173 as a
  fallback. The Unix side reverse-maps socket inodes via `/proc`. An explicit `-base-url` or
  `DSH_WEB_SUBMIT_URL` that fails its health check also falls back to auto-discovery (with a
  one-line stderr note).
- **Pitfall worth recording**: in the `status` event stream, `data.reason` has **inconsistent
  types** — `turn/end` carries an object `{kind:"completed"}` while other events carry a plain
  string. Unmarshalling into a fixed struct fails the whole payload
  (`cannot unmarshal string into Go struct field ... reason of type struct`), and the symptom is
  "status clearly contains turn/end yet the shim waits until timeout". Fix: decode each event's
  `Data` as `json.RawMessage` and dispatch on `type`.
- Measured (Linux dsh 0.2.2-rc.5 / Windows 11 desktop 0.2.2-rc.5, plugin 0.2.11):
  (1) Linux finishes with `exit=0` and the model's final text on stdout;
  (2) Linux `-wait-done` envelope hit exits after **8.1s** with `EXIT=0`, clean stdout;
  (3) Windows without `-base-url` auto-discovers the random port and the task lands with `exit=0`;
  (4) Windows `-wait-done` envelope hit exits after **10.6s** with `EXIT=0`, clean stdout, and the
  envelope sid matching the submitted sid;
  (5) pointing `-done-dir` at the wrong directory exits **2** after a 12s timeout with
  `DONE-ENVELOPE-MISSING`;
  (6) an envelope whose `sessionId` does not match is **correctly skipped** (exit 2, no false
  completion);
  (7) a missing cwd or an empty task exits **1**.
- `make all` produces five targets: windows-amd64 (6.8M), linux-amd64/arm64, darwin-amd64/arm64 —
  32M total.
- Plugin body unchanged.

## v0.2.12

- **Shim gains the `--wait-done` completion-envelope protocol.** `turn/end` only ends the current
  round, not the delivery; on long sessions `status` also rejects the whole history
  (`session history cut ... exceeds ...`), so the event stream has no `turn/end` at all and waiting
  on it always times out.
  With `--wait-done [seconds]` the shim **scans `DONE_DIR` for `*-done.json` first on every poll**
  and claims the envelope whose `sessionId` matches this session: a hit exits 0; after
  `turn/end completed` it keeps waiting for the envelope; if none appears within the limit it exits
  **2** with `DONE-ENVELOPE-MISSING` (a protocol-violation signal).
  New `DONE_DIR` environment variable (default `~/.dsh/completions`). Without the flag, behavior is
  identical to v0.2.11.
- **`examples/headless-shim.sh` synced with the production deployment.** The deployed copy had been
  37 lines ahead of the repository version (`--wait-done` / `DONE_DIR` / `_check_done`) while the
  repo `examples/` still carried the old one — following the rule that repo `examples/` is the single
  source of truth, the deployed version was folded back into the repo and the header comments were
  completed with the missing `--wait-done`, `DONE_DIR` and exit-code 2 documentation.
- Measured (v0.2.11 plugin + dsh 0.2.2-rc.5): dispatching with `--wait-done`, the shim exited
  **18.3s** after the envelope landed with `EXIT=0`, empty stdout and the matched envelope path on
  stderr; pointing `DONE_DIR` away from the real envelope directory makes it wait until timeout and
  exit 2 (as designed). The envelope `sessionId` equals the sid returned by the POST, measured.
- Plugin `index.js` unchanged; endpoints and response fields are the same.

## v0.2.11

- **Fix `GET /x/headless/status` returning 500 unconditionally on dsh 0.2.2-rc.3.**
  Background: `readHistory()` posts `session.page { throughSeq: MAX_SEQ }` and, on rejection,
  extracts the live cursor via the old message format `past cursor <N>` to retry. 0.2.2-rc.3
  changed that error text to `session history cut <cut> exceeds <cursor>` (e.g. `exceeds 22`),
  the old regex matched nothing and the plugin threw straight up to the HTTP layer →
  500 `session history cut ... exceeds ...`.
- **Fix**: cursor extraction is now `/past cursor (\d+)/ ?? /exceeds (\d+)/`, matching both
  message formats; the retry path after a successful extract is unchanged from v0.2.10.
- No API breakage; endpoint count and response fields unchanged. Installed instances need
  `dsh plugin --profile web update dsh-web-submit` to land the fix.

## v0.2.10

- **Fix a silent failure: sessions created through this plugin never showed up in the Web UI
  sidebar workspaces.** Background: `ensureWorkspace()` used to swallow `workspace.create`
  errors and return `undefined`, so the submit path fell back to a bare-cwd session — which the
  source comments note never appears in the sidebar — with no log, no retry and no signal in the
  response.
- **Fix**: `ensureWorkspace()` now tries up to 3 times (first attempt + 2 retries) with a 200ms
  backoff. RPC errors and "no workspaceId in the response" both count as failure. Total failure
  logs one `console.warn` (with `path` and the last error message) before returning `void 0`.
  Success path and the `workspaceByPath` cache are unchanged (cache hit still costs 1 call).
- **Submit response exposes the grouping state explicitly**: on the degraded path
  `POST /x/headless` now carries an extra `"workspace": "unresolved"` field; the normal path
  returns exactly the v0.2.9 field set, no extra field. 500 failure responses unchanged.
- `POST /x/headless/adopt` reuses the same function and gets the retries for free.
- **No API breakage**: without a workspaceId the plugin still creates the session with `{ cwd }`;
  responses gain only the retry behavior. Endpoint count and field semantics unchanged.

## v0.2.9

- **New client half (Web UI)**: **Settings → General → “Headless transport”** (under “Thinking
  language”) offers `Auto (gateway first)` / `gateway (in-process)` / `api (HTTP + signed cookie)` and
  writes this plugin's `transport` entry in the profile's `cordis.patch.yml` — identical to editing
  the config by hand.
- **`transport` is now a schemastery `.volatile()` field**, so the next `pickTransport()` in the same
  process reads the new value without re-mounting the plugin (`transportPreference` changed from an
  apply-time constant to a per-call read, and `health` reports it live). The channel is still chosen
  once and fixed — switching still needs a process restart.
- **New `POST /x/headless/restart`**: exit so systemd relaunches the process. Two guards: any running
  task (`session.list` running sessions, `count > 0`) answers `409`, and a process nothing supervises
  (no `INVOCATION_ID`, or no unit in its cgroup) also answers `409`. When allowed it answers `202`
  first, then calls `process.exit(75)` to trip `Restart=on-failure`. The cgroup parse takes the
  **innermost** unit — the path also contains `user@1000.service`, and taking the first match names
  the wrong unit.
- **“重启 DSH” button in the sidebar footer with a live status dot**: a single click does **not**
  restart — the footer corner is easy to hit by accident, so the first click only arms the button (red
  “确认重启?” with a pulsing icon) and the second click within 4 s runs it; otherwise it falls back on
  its own (layout and colours follow
  [`1123762794/dsh-web-restart`](https://github.com/1123762794/dsh-web-restart), while the restart
  itself goes through this plugin's HTTP endpoint + systemd — no external script or PowerShell). The
  dot probes `GET /x/headless/health` every 5 s and the page reloads itself once the process is back.
  The settings row carries a second restart button that also asks for a second click.
- **`health` gained `restartManaged`** (this process's unit name, `null` when unsupervised).
- `package.json` gained `exports["./client"]` and `dsh.client` (`platform: web`; injects
  `dsh-client-ui-settings`, `dsh-client-ui-settings-general`, `dsh-client-ui-sidebar`,
  `dsh-client-locale`).
- **Verified (dsh 0.2.1-rc.2, the production instance on 3080)**:
  1. the settings row renders; selecting `api` writes `transport: api` into
     `~/.dsh/profiles/web/cordis.patch.yml`, `health.transportPreference` flips to `api` immediately
     while `transport` stays `gateway` (no restart yet);
  2. after a restart `health.transport` is `api` (the forced channel takes effect);
  3. clicking the sidebar button logs `restart requested over HTTP; exiting for dsh-web.service to
     relaunch` → `Main process exited, code=exited, status=75/TEMPFAIL` → systemd `Started` again and
     the page reloaded to “重启 DSH / dsh 在线”;
  4. `health.restartManaged` reports `dsh-web.service`.

## v0.2.8

- **New in-process `gateway` transport (preferred)**: when `typertGateway` exists and
  `connection.browserPeer` is available, RPCs go through
  `gateway.invoke({ peer, namespace, method, args: { request } })` — no HTTP hop, no cookie, no 401
  re-mint. Otherwise the existing `/api` + signed-cookie channel is used. **The choice is made on
  first use and then fixed** (replaying create/prompt on the other channel would run a task twice).
- **`health` gains a `transport` field** (`gateway` / `api`) so the active channel is visible.
- **Verified** (throwaway profile, dsh 0.2.1-rc.2, port 3181): POST created a session and the task
  completed; `/status` returned 23 events including `assistant/message` and `turn/end`; `/events`
  streamed frames through `turn/end` and `stream/end`; `/active` reported `count=1` while running and
  `count=0` after; `/adopt` answered 200 for an accounted session, 409 for an unaccounted one and 404
  for an unknown id — same semantics as the HTTP channel.
- **New `transport` config (`auto` / `gateway` / `api`)** plus two ops switches:
  `DSH_WEB_SUBMIT_TRANSPORT` (overrides the channel) and `DSH_WEB_SUBMIT_ALLOW_UNSUPPORTED=1`
  (accept an out-of-range host). A bad environment can be rolled back to `api` by restarting with an
  environment variable, no code change. `health` also reports `transportPreference` and `gatewayReady`.
- The `api` channel stays as the fallback; its HTTP-specific logic (endpoint spelling / envelope /
  parameter probing, cookie exchange) is untouched.
- **Full verification matrix** (dsh 0.2.1-rc.2, throwaway profile, port 3181):
  1. `auto` → `transport: gateway`: POST completed, `/status` 23 events with `assistant/message`,
     `/events` 33 frames through `stream/end`, `/active` 1 → 0;
  2. submission with `provider`/`model`: response echoes `{deepseek-official, deepseek-flash}` and the
     task completes (`session.selectModel` works over the gateway);
  3. forced `transport=api`: task completes and `credential` becomes `session-cookie` (fallback intact);
  4. `DSH_VERSION=0.3.0`: `compatible=false`, POST answers `409` with `dshVersion`/`supportedDsh`;
  5. `DSH_VERSION=0.3.0` + `DSH_WEB_SUBMIT_ALLOW_UNSUPPORTED=1`: POST `200` and the task completes;
  6. `/adopt`: `200` for an accounted session, `404` for an unknown one (`409` for unaccounted, same as
     the HTTP channel).

## v0.2.7

- **The shim now works with plugin versions that have no `/health`**: a `404` health probe is treated
  as "older plugin, may still work" and submission is attempted; the fallback to the real CLI only
  happens when the submission itself is rejected. (Without this, the shim could never engage an
  older plugin, since it has no health endpoint.)
- **Terser diagnostics**: a rejected submission is reported as one line of at most 300 characters,
  instead of dumping a whole HTML error page onto stderr.
- Verified: the 0.2.7 plugin path works; against a fake backend answering `404` on `/health` and
  `501` on POST, the shim fell back to the `dsh headless` CLI and still produced the answer.

## v0.2.6

- **dsh version is now constrained**: `dsh.engines.dsh` (and `peerDependencies`) tightened from
  `>=0.2.0-rc.2` to `>=0.2.1-alpha.4 <0.3.0`, matching what was actually tested. dsh's plugin
  loader evaluates that range at install/startup and refuses an incompatible host (pointing at
  `dsh plugin allow-version` for an exact-version exemption).
- **Runtime self-check**: `apply()` derives the host version (`DSH_VERSION` → the real path of
  `process.argv[1]` walked up to `@deepseek-ai/dsh/package.json` → one import-resolution attempt).
  Outside the range, `POST /x/headless` answers `409` with `dshVersion`/`supportedDsh`. New config
  `allowUnsupportedDsh` (default `false`) overrides; an undetectable version is reported, not blocked.
- **New `health` fields**: `dshVersion`, `supportedDsh`, `compatible` (`null` = unknown).
- **Verified**: 8 version-comparison edge cases (alpha.3 / alpha.4 / rc.2 / 0.2.0 / 0.2.9 /
  0.3.0 / garbage) behave as intended; on dsh 0.2.1-rc.2 `detectDshVersion()` returns the real version.

## v0.2.5

- **`examples/headless-shim.sh` is now in the repository**: the reference shim that turns
  `dsh headless "task"` into `POST /x/headless`, previously only on the maintainer's machine.
  It accepts task-level options `-C/--cwd`, `--preset`, `--permission`, `--provider`/`--model`,
  `--effort` and `--timeout`; `--json`/`--session-id`/`-h`/`--help`, unknown options and
  non-headless subcommands are passed through to the real CLI; a failing health check warns and
  falls back; a self-referencing `DSH_HEADLESS_CLI` is detected so the shim can never exec itself.
- **Install docs rewritten (both languages)**: the plugin and the shim are two separate things —
  `dsh plugin` installs the plugin only and cannot register a `dsh` command (it just forwards
  arguments to pnpm inside the profile); a bare `dsh headless` stays a separate, UI-invisible
  process even with the plugin installed. Adds a caller-facing quick orientation, `type -a dsh`
  verification, the pass-through/fallback table and uninstall steps.
- **Verified**: dsh `0.2.1-rc.2` + plugin 0.2.4, the shim submitted real tasks via arguments and
  via stdin, with the expected stdout contract and exit codes; `--help`/`--version` pass through.

## v0.2.4

- **`POST /x/headless` takes an optional model**: the body accepts `provider` / `model` /
  `reasoningEffort`; when any of them is present the plugin calls `session.selectModel` between
  `session/create` and `session/prompt`, so the task runs on that model, and the response gains
  `model` (`null` when unspecified). An absent `reasoningEffort` stays absent from the request, so
  the harness resolves the model's own default effort.
- **Omitting them changes nothing**: with none of the three fields present the plugin never calls
  `session.selectModel`, so there is no side effect and existing callers keep working.
- **Failures are never silent**: a failed selection answers `500` with `error` (carrying the
  harness message), `sessionId` and `cleanup`, instead of reporting a submitted task; because this
  harness has no session-delete RPC, the body states plainly that the session was created, no task was
  sent, and nothing was cleaned up.

## v0.2.3

- **`defaultPermission` config**: give a permission preset name in the plugin config and every
  session submitted through `POST /x/headless` takes it (the body's `permission` wins); empty by
  default, so behaviour is unchanged. Set once to make an unattended entry never prompt.
- **Permission docs**: the endpoint table and the new "Permissions and unattended runs" section
  spell out the `permission` semantics, the verification command, and the sandbox cost.

## v0.2.2

- **Fixed the dead `/api` path.** The plugin used to POST to `/api/<method>` with
  no credentials. Since dsh 0.2.1-alpha.4 that surface answers `401 unauthorized`
  (reproduced against a live 3080 instance), so `POST /x/headless` always failed
  with HTTP 500. The plugin now mints and replays the signed session cookie
  in-process, with one automatic re-authentication per request.
- **Adapted to the new RPC contract.** Current builds register the typert
  endpoints (`session/create`), wrap arguments as `args.request`, and page
  history through `session.page` (address plus an inclusive `throughSeq`, retried
  with the cursor the Host reports). The plugin probes and caches both the
  endpoint spelling and the envelope.
- **Added `GET /x/headless/health`** so a caller can tell whether the plugin is
  loaded and which credential mode is active.
- **Added `GET /x/headless/active`**, listing sessions whose turn is still running,
  so a restart can be deferred until nothing is in flight.
- **Sessions join the workspace**: creation first resolves `workspace/create` for
  the `cwd` and then creates the session under that `workspaceId`, so the Web UI
  sidebar lists headless sessions.
- **Clearer `/api` failures**: a non-JSON response (for example the 401 body) is
  reported as `HTTP <status>: <body>` instead of a JSON parse error.
- **Declared dependencies** (`@deepseek-ai/schemastery`, peer `@deepseek-ai/dsh`,
  Node `>=20`) instead of relying on host hoisting.
- Documentation: real install paths for Linux/macOS and Windows, config table
  completed, stale `ApiProxyService` claim removed, Chinese is now the default
  README language (this file is the English one).
- **Bilingual plugin description**: `package.json` `description` now carries the
  Chinese and English text in one line, visible in the GUI component panel and in
  plugin marketplaces.

Verified end to end on dsh 0.2.1-alpha.4: `POST /x/headless` creates the session and
queues the task, `/status` reads the full event list back, `/events` streams SSE.
The contract actually used is `session/create` (`request.cwd`,
`request.agentPreset`), `session/prompt` (`request: { requestId, sessionId,
mode: queue|steer, content }`), `session/page` (`request: { address,
throughSeq, maxMessages }`), with the
`{type: "server-response", rpcId, result: {ok, value}}` envelope.
