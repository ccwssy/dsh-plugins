/**
 * dsh-dispatch-hub — contextId → {sessionId, cwd} 表（磁盘 + 内存）。
 *
 * 0.9.3 从 a2a.js 原样搬出。表落在 ~/.dsh/a2a-contexts.json（运行时解析，
 * 从不写死绝对路径）；写入走「同级临时文件 + rename」，崩在中间也不会把整张
 * 表截断。
 *
 * @author 小鱼2
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** ~/.dsh/a2a-contexts.json — resolved at runtime, never hard-coded. */
export function contextFilePath(home) {
  return join(home ?? homedir(), ".dsh", "a2a-contexts.json");
}

/**
 * Read the context table. A missing or unreadable file reads as empty: the
 * table is a cache of conversations, never a source of truth worth failing on.
 */
export function readContextTable(file, io = {}) {
  const read = io.readFileSync ?? readFileSync;
  try {
    const parsed = JSON.parse(read(file, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    return {};
  } catch {
    return {};
  }
}

/**
 * Persist the context table atomically: write a sibling temp file, then
 * rename() it over the target.
 *
 * A direct write truncates the target before the new bytes exist, so a crash
 * (or a full disk) mid-write loses every context id the caller has. The
 * rename is atomic on every platform Node supports, so a reader sees either
 * the old table or the new one.
 *
 * Failures are reported, never thrown: losing the table only costs context
 * continuity, and the request being served must still succeed.
 */
export function writeContextTable(file, table, io = {}) {
  const write = io.writeFileSync ?? writeFileSync;
  const rename = io.renameSync ?? renameSync;
  const makeDir = io.mkdirSync ?? mkdirSync;
  const remove = io.rmSync ?? rmSync;
  const warn = io.warn ?? ((message) => console.warn("dsh-dispatch-hub: " + message));
  const temporary = file + ".tmp-" + process.pid + "-" + randomUUID().slice(0, 8);
  try {
    makeDir(dirname(file), { recursive: true });
    write(temporary, JSON.stringify(table, null, 2) + "\n", "utf8");
    rename(temporary, file);
    return { ok: true };
  } catch (error) {
    try {
      remove(temporary, { force: true });
    } catch {
      // the temp file is best-effort cleanup only
    }
    warn("cannot persist " + file + ": " + String((error && error.message) || error));
    return { ok: false, error };
  }
}

/**
 * In-memory view of the contextId -> {sessionId, cwd} table with a disk write
 * on every mutation.
 *
 * The table is what makes contextId mean "this conversation": a mapped and
 * live session is continued, a missing one starts fresh, and cwd sticks to the
 * context so a follow-up request without a cwd does not silently move the
 * conversation to whatever directory this process happens to run in.
 */
export function createContextStore(options = {}) {
  const file = options.file ?? contextFilePath();
  const io = options.io ?? {};
  const table = readContextTable(file, io);
  return {
    file,
    size() {
      return Object.keys(table).length;
    },
    get(contextId) {
      const entry = table[String(contextId)];
      return entry !== null && typeof entry === "object" ? entry : void 0;
    },
    set(contextId, entry) {
      const key = String(contextId);
      table[key] = { ...entry, updatedAt: new Date().toISOString() };
      writeContextTable(file, table, io);
      return table[key];
    },
    snapshot() {
      return { ...table };
    },
  };
}

/**
 * Which cwd a request actually runs in.
 *
 * An explicit cwd wins; otherwise the directory this context was created in
 * wins; only a brand-new context falls back to the process default. Without
 * the middle rule a follow-up request that omits cwd silently moves the same
 * conversation into whatever directory the web process was launched from.
 */
export function stickyCwd(entry, requestedCwd, fallback) {
  const asked = typeof requestedCwd === "string" ? requestedCwd.trim() : "";
  if (asked !== "") return asked;
  const remembered = entry && typeof entry.cwd === "string" ? entry.cwd.trim() : "";
  if (remembered !== "") return remembered;
  return String(fallback ?? "");
}
