/**
 * Host discovery — how an outside process finds the dispatch-hub instances that
 * are running on this machine, without scanning ports or hard-coding any.
 *
 * The problem this solves (measured 2026-12-02, PC106/Windows):
 *
 *   - `dsh web --port 0` (the Desktop shell does exactly this) gets an
 *     OS-assigned port that **changes on every restart**. A caller that cached
 *     a port is wrong after the next launch, and the failure looks like the
 *     plugin being broken.
 *   - Scanning "listening ports + probe /x/headless/health" works, but it is
 *     heuristic: range guesses miss ephemeral ports, per-port timeouts make it
 *     slow, and a busy machine scans hundreds of ports to find one.
 *   - The plugin itself is the only party that *knows* its port and its
 *     `$DSH_HOME`, so it is the party that should publish them.
 *
 * So each running instance writes one entry to a registry file and refreshes
 * its heartbeat; readers pick the live entries. No platform branches here —
 * the file path comes from `$DSH_HOME`, which dsh already sets per platform
 * (`~/.dsh` on POSIX, `%DSH_HOME%` on Windows), and the write is plain JSON.
 *
 * Design constraints that came out of the measured failures:
 *
 *   - **Never throw into the host.** A plugin that cannot write its registry
 *     entry must still serve `/x`; discovery is an optimisation, not a
 *     prerequisite.
 *   - **Stale entries are expected.** A killed process cannot clean up, so
 *     entries carry `pid` + `updatedAt` and readers verify liveness instead of
 *     trusting the file.
 *   - **One file per (instance) key, not one shared file.** Two instances
 *     rewriting one JSON file race on Windows (rename-over-open-file fails),
 *     so each instance owns a file and readers glob the directory.
 *
 * @author 喵
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Registry directory name under `$DSH_HOME`. */
export const REGISTRY_DIRNAME = "dispatch-hub-instances";

/** How often a live instance refreshes its entry. */
export const HEARTBEAT_MS = 30_000;

/**
 * A reader ignores entries older than this. Three heartbeats of slack absorbs
 * a paused event loop (a long model turn blocks the timer) without letting a
 * dead entry linger long enough to be picked.
 */
export const STALE_AFTER_MS = HEARTBEAT_MS * 3;

/**
 * Resolve `$DSH_HOME` the way dsh itself does.
 *
 * `DSH_HOME` wins when set; otherwise `~/.dsh` on POSIX. Windows dsh sets the
 * variable (verified: `DSH_HOME=I:\dsh-data\.dsh`), so the fallback only has
 * to be right for POSIX. Returning a *guessed* path is worse than returning
 * undefined: the writer would create a registry nobody reads, and the reader
 * would report "no instances" for a machine that has them.
 *
 * @param options - Overridable environment/home for tests.
 * @returns Absolute registry directory, or undefined when it cannot be derived.
 */
export function registryDir(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const raw = typeof env.DSH_HOME === "string" ? env.DSH_HOME.trim() : "";
  const base = raw !== "" ? raw : home === "" ? "" : join(home, ".dsh");
  if (base === "") return void 0;
  return join(base, REGISTRY_DIRNAME);
}

/**
 * One instance's published facts.
 *
 * `port` is the only field a caller strictly needs; the rest exist so a failed
 * lookup can explain itself ("found an entry but it is stale", "found a live
 * entry for another home") instead of returning a bare "not found".
 */
export function instanceRecord(input) {
  const now = typeof input.now === "function" ? input.now() : Date.now();
  return {
    // Which plugin version published this — a version mismatch between the
    // caller and the host is a real failure mode (0.6.5 could not even import
    // its own platform/ directory).
    version: String(input.version ?? ""),
    pid: typeof input.pid === "number" ? input.pid : process.pid,
    port: typeof input.port === "number" ? input.port : null,
    protocol: String(input.protocol ?? "http:").replace(/:?$/, ":"),
    host: String(input.host ?? "127.0.0.1"),
    // The dsh version of the host process, so a caller can decide whether to
    // trust the endpoints before making a request.
    dshVersion: typeof input.dshVersion === "string" ? input.dshVersion : null,
    // Desktop shell vs standalone `dsh web`: the two have different restart
    // semantics (dynamic port vs fixed), and a caller that needs to restart
    // must know which one it is talking to.
    shell: String(input.shell ?? "none"),
    // Where this process was started from. Not used for routing, but it is the
    // only cheap way to tell two instances apart when both publish on loopback.
    cwd: typeof input.cwd === "string" ? input.cwd : null,
    updatedAt: now,
  };
}

/**
 * A stable filename per (pid, port). Port is part of the name because a pid can
 * be recycled by the OS after a crash; including it means a recycled pid cannot
 * overwrite a still-live entry.
 */
export function entryFileName(record) {
  const pid = typeof record.pid === "number" ? record.pid : 0;
  const port = typeof record.port === "number" ? record.port : 0;
  return "instance-" + pid + "-" + port + ".json";
}

/**
 * Write (or refresh) this instance's entry.
 *
 * Write-then-rename so a reader never observes a half-written JSON: on Windows
 * `renameSync` over an existing file succeeds, and on POSIX it is atomic.
 * Every failure is swallowed and reported as `false` — see the module comment.
 *
 * @returns True when the entry landed on disk.
 */
export function publishInstance(record, options = {}) {
  const dir = options.dir ?? registryDir(options);
  if (dir === void 0) return false;
  const fs = options.fs ?? { mkdirSync, writeFileSync, renameSync };
  try {
    fs.mkdirSync(dir, { recursive: true });
    const target = join(dir, entryFileName(record));
    const temp = target + ".tmp-" + String(record.pid);
    fs.writeFileSync(temp, JSON.stringify(record), "utf8");
    fs.renameSync(temp, target);
    return true;
  } catch {
    return false;
  }
}

/** Remove this instance's entry (best effort; a kill leaves it behind). */
export function withdrawInstance(record, options = {}) {
  const dir = options.dir ?? registryDir(options);
  if (dir === void 0) return false;
  const fs = options.fs ?? { rmSync };
  try {
    fs.rmSync(join(dir, entryFileName(record)), { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read every published entry, annotated with liveness.
 *
 * Liveness uses two independent signals, because either one alone lies:
 *
 *   - `updatedAt` age catches a process that died without cleanup.
 *   - `pid` existence catches a process that was suspended or SIGSTOPped: its
 *     heartbeat never refreshes, but neither does its port go away, and a
 *     caller that skips it would fail to find a working instance.
 *
 * An entry is `live` when it is fresh. A stale entry whose pid is still alive
 * is reported with `live: false, pidAlive: true` so the caller can decide to
 * probe it anyway rather than silently dropping a usable instance.
 *
 * @param options.now / options.fs / options.isAlive for tests.
 * @returns Array of `{...record, live, pidAlive, ageMs}`, newest first.
 */
export function readInstances(options = {}) {
  const now = typeof options.now === "function" ? options.now() : Date.now();
  const dir = options.dir ?? registryDir(options);
  if (dir === void 0) return [];
  const fs = options.fs ?? { readdirSync, readFileSync };
  const isAlive = options.isAlive ?? defaultPidAlive;

  const out = scanEntries(fs, dir).map(({ record }) => annotateEntry(record, now, isAlive));
  // Newest first: a caller that only wants one instance gets the most recently
  // active one, which is what "the dsh I am looking at" means in practice.
  out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return out;
}

/**
 * Read every instance file the directory holds.
 *
 * A registry read must never throw: unreadable, half-written or hand-edited
 * files are skipped one by one, and non-object JSON is ignored. The file name
 * travels with the record because pruning needs it back.
 *
 * @returns Array of {name, record}, in directory order.
 */
function scanEntries(fs, dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }

  const out = [];
  for (const name of names) {
    if (!name.startsWith("instance-") || !name.endsWith(".json")) continue;
    try {
      const record = JSON.parse(fs.readFileSync(join(dir, name), "utf8"));
      if (record === null || typeof record !== "object") continue;
      out.push({ name, record });
    } catch {
      // Half-written or hand-edited file: skip it, never fail the whole read.
      continue;
    }
  }
  return out;
}

/** One entry plus its liveness flags; readInstances documents what they mean. */
function annotateEntry(record, now, isAlive) {
  const updatedAt = typeof record.updatedAt === "number" ? record.updatedAt : 0;
  const ageMs = now - updatedAt;
  const pidAlive = isAlive(record.pid);
  return {
    ...record,
    ageMs,
    pidAlive,
    live: ageMs <= STALE_AFTER_MS && (record.pid === undefined || pidAlive),
  };
}

/**
 * The one instance a caller most likely wants: newest live entry.
 *
 * @returns The record, or undefined when nothing is live.
 */
export function pickInstance(options = {}) {
  const instances = readInstances(options);
  const live = instances.filter((item) => item.live === true);
  if (live.length === 0) return void 0;
  // Prefer an entry that also reports a port; a portless entry cannot be reached.
  return live.find((item) => typeof item.port === "number" && item.port > 0) ?? live[0];
}

/**
 * Delete entries whose process is gone.
 *
 * A killed process cannot remove its own file, so dead entries accumulate
 * (measured 2026-12-03 on PC106: three files, only one pid alive). Reading
 * already marks them `pidAlive:false`, which is why this is housekeeping rather
 * than correctness.
 *
 * WHO this protects: readers ON THE SAME MACHINE — a human running `cat`, another
 * agent, a diagnostic script. Reinstalls and crashes pile stale entries up on one
 * host, and a reader that trusts the directory concludes "the plugin is still
 * running". Do NOT justify this by a cross-machine story: the `/x` port binds
 * loopback only (`127.0.0.1`) and this registry is a local path, so a remote
 * caller can neither read these files nor reach those ports. The A2A surface is
 * the only cross-machine path, and it does not consult this registry.
 *
 * ⚠️ THE `/x` AND A2A LISTENERS ARE THE SAME PROCESS — two listeners with
 * different bind addresses inside one host object (measured: one pid owning both
 * a `127.0.0.1` socket and a `0.0.0.0` socket). So "the `/x` surface is loopback
 * only" is a per-listener configuration difference, NOT process isolation. The
 * cheapest way to widen the A2A surface is to add another `0.0.0.0` listener to
 * this process — and the shortest wrong version of that change points an
 * exposed listener at the dispatch-hub router, publishing `/x` to the network.
 * Before widening any listen address here, verify the new listener cannot reach
 * the `/x` router (see the prefix check in index.js). This is more dangerous
 * than an external forwarder such as socat, because nothing about the code
 * change looks like "exposing the web UI".
 *
 * Two safety rules:
 *   - only delete when the recorded pid is POSITIVELY gone (`pidAlive === false`
 *     and the pid is a number); a record with no pid is left alone;
 *   - never delete this process's own entry, even if the liveness probe is
 *     unreliable, so a false negative cannot make an instance disappear from
 *     its own registry.
 *
 * @returns the names that were removed (empty when nothing qualified).
 */
export function pruneDeadInstances(options = {}) {
  const now = typeof options.now === "function" ? options.now() : Date.now();
  const dir = options.dir ?? registryDir(options);
  if (dir === void 0) return [];
  const fs = { readdirSync, readFileSync, rmSync, ...(options.fs ?? {}) };
  const isAlive = options.isAlive ?? defaultPidAlive;
  const self = typeof options.selfPid === "number" ? options.selfPid : process.pid;
  // Touch now so a caller-supplied clock stays part of the documented API even
  // though pruning does not need an age threshold.
  void now;
  return removeDead(scanEntries(fs, dir), { fs, dir, isAlive, self });
}

/**
 * Delete the entries whose recorded pid is positively gone.
 *
 * Two safety rules from the doc above, kept in one place: only a numeric pid
 * qualifies, and this process own entry is never touched.
 *
 * @returns the names that were removed, in directory order.
 */
function removeDead(entries, { fs, dir, isAlive, self }) {
  const removed = [];
  for (const { name, record } of entries) {
    const pid = record.pid;
    if (typeof pid !== "number" || pid <= 0) continue;
    if (pid === self) continue;
    if (isAlive(pid)) continue;
    try {
      fs.rmSync(join(dir, name), { force: true });
      removed.push(name);
    } catch {
      // Discovery is an optimisation; a failed prune must never throw upward.
    }
  }
  return removed;
}

/**
 * Is this pid running? `kill(pid, 0)` is the portable probe: it throws ESRCH
 * when the process is gone and EPERM when it exists but belongs to someone
 * else — and "exists but not mine" still counts as alive.
 */
function defaultPidAlive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error !== null && typeof error === "object" && error.code === "EPERM";
  }
}
