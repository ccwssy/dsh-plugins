#!/usr/bin/env node
/**
 * migrate-profile.mjs —— dsh profile 迁移工具：dsh-web-submit + dsh-approval-rt → dsh-dispatch-hub。
 *
 * 只改 profile 的 package.json 与 cordis.patch.yml（--apply 时另把三份文件各备一份）；
 * 不动 node_modules/、.plugin-manager/，不调 pnpm，不重启宿主。默认是 --dry-run 哨兵，
 * 加 --apply 才写盘。幂等：对已迁移的 profile 再跑一次 → changed:[]、文件字节不变。
 *
 * 用法：
 *   node packages/dispatch-hub/scripts/migrate-profile.mjs --profile <dir> [--dry-run|--apply]
 *     [--hub-ref <ref>] [--hub-version <x.y.z>] [--event-url <url>]
 *     [--event-token <tok> | --event-token-file <file>] [--json]
 *
 * 退出码：成功 0；usage / 文件非法 1。--json 时 stdout 只有一行 {ok, changed, warnings, backupDir?, error?}。
 *
 * @author 小鱼2
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

const HUB_ID = "dsh-dispatch-hub";
const OLD_SUBMIT_ID = "dsh-web-submit";
const OLD_APPROVAL_ID = "dsh-approval-rt";
const LEGACY_NAMES = [OLD_SUBMIT_ID, OLD_APPROVAL_ID];
const DEFAULT_HUB_VERSION = "1.0.0";
const hubRefFor = (version) => `github:ccwssy/dsh-plugins#${HUB_ID}@${version}&path:/packages/dispatch-hub`;
const DEFAULT_EVENT_URL = "http://127.0.0.1:9902/internal/event";
const DEFAULT_APPROVAL = {
  enabled: true,
  serviceName: "webSubmitApprovals",
  timeoutMs: 120000,
  retentionMs: 600000,
  notifyUrl: "",
};
const BACKUP_TAG = ".bak-dispatch-hub-";

const USAGE = [
  "用法: node migrate-profile.mjs --profile <dir> [--dry-run|--apply] [--hub-ref <ref>] [--hub-version <x.y.z>]",
  "       [--event-url <url>] [--event-token <tok>|--event-token-file <file>] [--json]",
  "  默认 --dry-run（不写任何文件）；--apply 才写盘并备份。",
].join("\n");

class CliError extends Error {}
class ProfileError extends Error {}

function parseArgs(argv) {
  const opts = {
    profile: null, hubRef: null, hubVersion: null, eventUrl: null, eventToken: null,
    eventTokenFile: null, json: false, help: false, mode: "dry-run",
  };
  let sawDry = false;
  let sawApply = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new CliError(`选项 ${a} 缺少参数`);
      return argv[++i];
    };
    switch (a) {
      case "--profile": opts.profile = next(); break;
      case "--dry-run": sawDry = true; break;
      case "--apply": sawApply = true; break;
      case "--hub-ref": opts.hubRef = next(); break;
      case "--hub-version": opts.hubVersion = next(); break;
      case "--event-url": opts.eventUrl = next(); break;
      case "--event-token": opts.eventToken = next(); break;
      case "--event-token-file": opts.eventTokenFile = next(); break;
      case "--json": opts.json = true; break;
      case "-h": case "--help": opts.help = true; break;
      default: throw new CliError(`未知参数: ${a}`);
    }
  }
  if (sawDry && sawApply) throw new CliError("--dry-run 与 --apply 互斥");
  opts.mode = sawApply ? "apply" : "dry-run";
  if (opts.hubRef && opts.hubVersion) throw new CliError("--hub-ref 与 --hub-version 互斥");
  if (!opts.help && !opts.profile) throw new CliError("缺少 --profile <dir>");
  return opts;
}

// ── YAML 行级小工具（文本级编辑，保留注释与结构；零第三方依赖）───────────

function indentOf(line) {
  let n = 0;
  while (n < line.length && line[n] === " ") n++;
  return n;
}
const isBlank = (line) => line.trim() === "";
const isComment = (line) => line.trimStart().startsWith("#");

function unquote(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1);
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === "") return undefined;
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1);
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s === "null" || s === "~") return null;
  return s;
}

function formatScalar(value) {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  const s = String(value);
  if (s === "") return "''";
  if (/^[A-Za-z0-9_./-]+$/.test(s) && !/^(true|false|null|~)$/.test(s)) return s;
  return JSON.stringify(s);
}

function requote(rawValue, value) {
  const t = rawValue.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return `"${value}"`;
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return `'${value}'`;
  return value;
}

function topLevelBlocks(lines) {
  const blocks = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    if (/^-\s/.test(lines[i])) {
      if (cur) { cur.end = i; blocks.push(cur); }
      cur = { start: i, end: lines.length, id: null, insert: false };
      const m = lines[i].match(/^-\s+id:\s*(.+)$/);
      if (m) cur.id = unquote(m[1]);
      else if (/^-\s+insert:\s*$/.test(lines[i])) cur.insert = true;
    }
  }
  if (cur) { cur.end = lines.length; blocks.push(cur); }
  return blocks;
}

function insertEntries(lines, block) {
  const entries = [];
  let cur = null;
  for (let i = block.start + 1; i < block.end; i++) {
    if (/^ {4}- /.test(lines[i])) {
      if (cur) { cur.end = i; entries.push(cur); }
      cur = { start: i, end: block.end, id: null };
      const m = lines[i].match(/^\s*-\s*id:\s*(.+)$/);
      if (m) cur.id = unquote(m[1]);
    }
  }
  if (cur) { cur.end = block.end; entries.push(cur); }
  return entries;
}

/** 一个条目（顶层块或 insert 条目）的 config: 段范围；没有 config 返回 null。 */
function configRange(lines, start, end) {
  let head = -1;
  for (let i = start; i < end; i++) {
    if (/^\s*config:\s*$/.test(lines[i])) { head = i; break; }
  }
  if (head === -1) return null;
  const base = indentOf(lines[head]);
  let last = head;
  for (let i = head + 1; i < end; i++) {
    if (isBlank(lines[i]) || isComment(lines[i])) continue;
    if (indentOf(lines[i]) <= base) break;
    last = i;
  }
  return { head, base, last };
}

function subBlockRange(lines, cfg, key) {
  const re = new RegExp(`^\\s*${key}\\s*:`);
  for (let i = cfg.head + 1; i <= cfg.last; i++) {
    if (isBlank(lines[i]) || isComment(lines[i])) continue;
    if (indentOf(lines[i]) !== cfg.base + 2) continue;
    if (!re.test(lines[i])) continue;
    let end = i;
    for (let j = i + 1; j <= cfg.last; j++) {
      if (isBlank(lines[j]) || isComment(lines[j])) continue;
      if (indentOf(lines[j]) <= cfg.base + 2) break;
      end = j;
    }
    return { head: i, end, childIndent: cfg.base + 4 };
  }
  return null;
}

/** config 下 key 子块的直接子标量（只取一级，不钻嵌套 mapping/列表）。 */
function subScalars(lines, cfg, key) {
  const range = subBlockRange(lines, cfg, key);
  const out = {};
  if (!range) return out;
  for (let i = range.head + 1; i <= range.end; i++) {
    if (isBlank(lines[i]) || isComment(lines[i])) continue;
    if (indentOf(lines[i]) !== range.childIndent) continue;
    const m = lines[i].match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const v = parseScalar(m[2]);
    if (v !== undefined) out[m[1]] = v;
  }
  return out;
}

/** config 里的全部直接标量（旧 approval-rt 块的值来源）。 */
function configScalars(lines, start, end) {
  const cfg = configRange(lines, start, end);
  if (!cfg) return {};
  const out = {};
  for (let i = cfg.head + 1; i <= cfg.last; i++) {
    if (isBlank(lines[i]) || isComment(lines[i])) continue;
    if (indentOf(lines[i]) !== cfg.base + 2) continue;
    const m = lines[i].match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const v = parseScalar(m[2]);
    if (v !== undefined) out[m[1]] = v;
  }
  return out;
}

/** config 下把 key 子块 upsert 成 values；已有键按值比对，等值不动 → 幂等。 */
function upsertSubBlock(lines, cfg, key, values) {
  const range = subBlockRange(lines, cfg, key);
  if (!range) {
    const headLine = `${' '.repeat(cfg.base + 2)}${key}:`;
    const body = [];
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) continue;
      body.push(`${' '.repeat(cfg.base + 4)}${k}: ${formatScalar(v)}`);
    }
    lines.splice(cfg.last + 1, 0, headLine, ...body);
    return true;
  }
  let changed = false;
  const additions = [];
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) continue;
    let found = -1;
    for (let i = range.head + 1; i <= range.end; i++) {
      if (isBlank(lines[i]) || isComment(lines[i])) continue;
      if (indentOf(lines[i]) !== range.childIndent) continue;
      const m = lines[i].match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.*)$/);
      if (m && m[1] === k) { found = i; break; }
    }
    if (found >= 0) {
      const m = lines[found].match(/^\s*[A-Za-z0-9_]+\s*:\s*(.*)$/);
      if (parseScalar(m ? m[1] : "") !== v) {
        lines[found] = `${' '.repeat(range.childIndent)}${k}: ${formatScalar(v)}`;
        changed = true;
      }
    } else {
      additions.push(`${' '.repeat(range.childIndent)}${k}: ${formatScalar(v)}`);
    }
  }
  if (additions.length) {
    lines.splice(range.end + 1, 0, ...additions);
    changed = true;
  }
  return changed;
}

function lastContentLine(lines, start, end) {
  let last = start;
  for (let i = start; i < end; i++) if (!isBlank(lines[i])) last = i;
  return last;
}

/** 块上方紧邻的注释块若提到旧名，归还起点（连注释一起删）；否则原样返回。 */
function commentBlockStart(lines, start) {
  let i = start - 1;
  while (i >= 0 && (isBlank(lines[i]) || isComment(lines[i]))) i--;
  const cs = i + 1;
  const text = lines.slice(cs, start).join("\n");
  return LEGACY_NAMES.some((n) => text.includes(n)) ? cs : start;
}

// ── package.json 变换 ────────────────────────────────────────────────

function migratePackageJson(pkg, hubRef) {
  const changed = [];
  if (pkg.dependencies === undefined) pkg.dependencies = {};
  if (pkg.dependencies === null || typeof pkg.dependencies !== "object" || Array.isArray(pkg.dependencies)) {
    throw new ProfileError("package.json: dependencies 不是对象");
  }
  const deps = pkg.dependencies;
  for (const name of LEGACY_NAMES) {
    if (Object.hasOwn(deps, name)) { delete deps[name]; changed.push(`package.json:dependencies.${name}`); }
  }
  if (deps[HUB_ID] !== hubRef) { deps[HUB_ID] = hubRef; changed.push(`package.json:dependencies.${HUB_ID}`); }

  const bundles = pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles;
  if (Array.isArray(bundles)) {
    const next = [];
    let sawLegacy = false;
    for (const b of bundles) {
      if (b === OLD_SUBMIT_ID) { sawLegacy = true; if (!next.includes(HUB_ID)) next.push(HUB_ID); }
      else if (b === OLD_APPROVAL_ID) { sawLegacy = true; }
      else next.push(b);
    }
    if (sawLegacy && !next.includes(HUB_ID)) next.push(HUB_ID);
    const same = next.length === bundles.length && next.every((b, i) => b === bundles[i]);
    if (!same) { pkg.dsh.profile.bundles = next; changed.push("package.json:dsh.profile.bundles"); }
  }
  return changed;
}

// ── cordis.patch.yml 变换 ───────────────────────────────────────────

function migrateCordis(source, ctx, warnings) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const trailing = source.endsWith("\n");
  const lines = source.split(/\r?\n/);
  if (trailing) lines.pop();
  const commit = [];

  const blocks0 = topLevelBlocks(lines);
  const target0 = blocks0.find((b) => b.id === OLD_SUBMIT_ID) || blocks0.find((b) => b.id === HUB_ID);

  // 旧 approval 值：insert 内条目 + 独立块（先收集，后面会把它们删掉）
  const oldApproval = {};
  for (const b of blocks0) {
    if (b.id === OLD_APPROVAL_ID) Object.assign(oldApproval, configScalars(lines, b.start, b.end));
    if (b.insert) {
      for (const e of insertEntries(lines, b)) {
        if (e.id === OLD_APPROVAL_ID) Object.assign(oldApproval, configScalars(lines, e.start, e.end));
      }
    }
  }

  if (target0) {
    if (target0.id === OLD_SUBMIT_ID) {
      const idMatch = lines[target0.start].match(/^(-\s*id:\s*)(.*)$/);
      if (idMatch) lines[target0.start] = `${idMatch[1]}${requote(idMatch[2], HUB_ID)}`;
      for (let i = target0.start + 1; i < target0.end; i++) {
        const nm = lines[i].match(/^(\s{2}name:\s*)(.*)$/);
        if (nm) { lines[i] = `${nm[1]}${requote(nm[2], HUB_ID)}`; break; }
      }
      commit.push("cordis.patch.yml:id");
    }
    const block = topLevelBlocks(lines).find((b) => b.id === HUB_ID);
    const cfg0 = block ? configRange(lines, block.start, block.end) : null;
    if (!cfg0) {
      warnings.push("cordis.patch.yml: dsh-dispatch-hub 条目没有 config 段，跳过 approval/eventPush 合并");
    } else {
      const existingApproval = subScalars(lines, cfg0, "approval");
      const existingEvent = subScalars(lines, cfg0, "eventPush");
      const approval = { ...DEFAULT_APPROVAL };
      for (const [k, v] of Object.entries(existingApproval)) approval[k] = v;
      for (const [k, v] of Object.entries(oldApproval)) approval[k] = v;

      const given = (ctx.token || "").trim();
      const existed = typeof existingEvent.token === "string" ? existingEvent.token.trim() : "";
      const token = given || existed;
      const url = ctx.eventUrl || (typeof existingEvent.url === "string" && existingEvent.url.trim()) || DEFAULT_EVENT_URL;
      if (!token) warnings.push("eventPush: 未提供 token（--event-token/--event-token-file 与既有 eventPush.token 都为空）→ enabled:false");
      const eventValues = { enabled: Boolean(token), url, token };

      const reapply = (key, values) => {
        const b2 = topLevelBlocks(lines).find((b) => b.id === HUB_ID);
        const cfg2 = b2 ? configRange(lines, b2.start, b2.end) : null;
        return cfg2 ? upsertSubBlock(lines, cfg2, key, values) : false;
      };
      if (reapply("approval", approval)) commit.push("cordis.patch.yml:config.approval");
      if (reapply("eventPush", eventValues)) commit.push("cordis.patch.yml:config.eventPush");
    }
  } else {
    warnings.push("cordis.patch.yml: 未找到 dsh-web-submit / dsh-dispatch-hub 条目，跳过配置合并");
  }

  // 删除旧 approval-rt：insert 内条目与独立块
  let removedInsert = false;
  let removedStandalone = false;
  for (;;) {
    const blocks = topLevelBlocks(lines);
    let acted = false;
    for (const b of blocks) {
      if (b.insert) {
        const legacy = insertEntries(lines, b).find((e) => e.id === OLD_APPROVAL_ID);
        if (!legacy) continue;
        const end = lastContentLine(lines, legacy.start, legacy.end) + 1;
        lines.splice(legacy.start, end - legacy.start);
        removedInsert = true;
        acted = true;
        break;
      }
      if (b.id === OLD_APPROVAL_ID) {
        const end = lastContentLine(lines, b.start, b.end) + 1;
        const start = commentBlockStart(lines, b.start);
        lines.splice(start, end - start);
        removedStandalone = true;
        acted = true;
        break;
      }
    }
    if (!acted) break;
  }
  // 删空的 insert 块（只剩 - insert: 顶层行）整块清掉
  for (;;) {
    const block = topLevelBlocks(lines).find((b) => b.insert && insertEntries(lines, b).length === 0);
    if (!block) break;
    const end = lastContentLine(lines, block.start, block.end) + 1;
    const start = commentBlockStart(lines, block.start);
    lines.splice(start, end - start);
  }
  if (removedInsert) commit.push(`cordis.patch.yml:insert.${OLD_APPROVAL_ID}`);
  if (removedStandalone) commit.push(`cordis.patch.yml:id.${OLD_APPROVAL_ID}`);

  if (!commit.length) return { text: source, changed: [] };
  const out = lines.join(eol) + (trailing ? eol : "");
  return { text: out, changed: commit };
}

// ── 主流程 ──────────────────────────────────────────────────────────

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}T${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function backupName(file) {
  const base = `${file}${BACKUP_TAG}${stamp()}`;
  if (!existsSync(base)) return base;
  for (let n = 1; ; n++) {
    const candidate = `${base}-${n}`;
    if (!existsSync(candidate)) return candidate;
  }
}

function run(opts) {
  const warnings = [];
  const changed = [];
  const profileDir = resolve(opts.profile);
  const pkgPath = join(profileDir, "package.json");
  if (!existsSync(pkgPath)) throw new ProfileError(`profile 缺 package.json: ${profileDir}`);
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (err) {
    throw new ProfileError(`package.json 解析失败: ${err.message}`);
  }
  if (pkg === null || typeof pkg !== "object" || Array.isArray(pkg)) {
    throw new ProfileError("package.json 顶层不是对象");
  }

  let token = "";
  if (opts.eventTokenFile) {
    if (!existsSync(opts.eventTokenFile)) throw new CliError(`--event-token-file 不存在: ${opts.eventTokenFile}`);
    token = readFileSync(opts.eventTokenFile, "utf8").trim();
  } else if (opts.eventToken) {
    token = String(opts.eventToken).trim();
  }
  const hubRef = opts.hubRef || hubRefFor(opts.hubVersion || DEFAULT_HUB_VERSION);

  const pkgChanges = migratePackageJson(pkg, hubRef);
  changed.push(...pkgChanges);

  const cordisPath = join(profileDir, "cordis.patch.yml");
  const hasCordis = existsSync(cordisPath);
  let cordisText = null;
  let cordisChanges = [];
  if (hasCordis) {
    const source = readFileSync(cordisPath, "utf8");
    const res = migrateCordis(source, { token, eventUrl: opts.eventUrl }, warnings);
    cordisText = res.text;
    cordisChanges = res.changed;
    changed.push(...cordisChanges);
  } else {
    warnings.push("profile 缺 cordis.patch.yml：只迁移 package.json");
  }

  let backupDir;
  if (opts.mode === "apply" && changed.length) {
    const lockPath = join(profileDir, "pnpm-lock.yaml");
    const toBackup = [pkgPath];
    if (hasCordis) toBackup.push(cordisPath);
    if (existsSync(lockPath)) toBackup.push(lockPath);
    for (const file of toBackup) copyFileSync(file, backupName(file));
    backupDir = profileDir;
    if (pkgChanges.length) writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
    if (cordisChanges.length) writeFileSync(cordisPath, cordisText, "utf8");
  }

  const result = { ok: true, changed, warnings };
  if (backupDir) result.backupDir = backupDir;
  return result;
}

function emitHuman(result, opts) {
  const out = [];
  out.push(`profile 迁移 [${opts.mode}] -> ${opts.profile}`);
  if (result.changed.length) {
    out.push("changed:");
    for (const c of result.changed) out.push(`  - ${c}`);
  } else {
    out.push("changed: [] (已是目标状态, no-op)");
  }
  for (const w of result.warnings) out.push(`warning: ${w}`);
  if (result.backupDir) out.push(`backup: ${result.backupDir}`);
  if (opts.mode === "dry-run") out.push("(dry-run: 未写任何文件; 加 --apply 才落盘)");
  process.stdout.write(out.join("\n") + "\n");
}

function main(argv) {
  const wantJson = argv.includes("--json");
  try {
    const opts = parseArgs(argv);
    if (opts.help) { process.stdout.write(USAGE + "\n"); return 0; }
    const result = run(opts);
    if (opts.json) process.stdout.write(JSON.stringify(result) + "\n");
    else emitHuman(result, opts);
    return 0;
  } catch (err) {
    if (wantJson) process.stdout.write(JSON.stringify({ ok: false, changed: [], warnings: [], error: err.message }) + "\n");
    else process.stderr.write(`error: ${err.message}\n`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
