#!/usr/bin/env node
/**
 * migrate-profile.mjs 回归 —— profile 迁移工具（dsh-web-submit + dsh-approval-rt → dsh-dispatch-hub）。
 * 断言都打在真实临时目录产物上（不 mock fs）；子进程真起 CLI。
 *
 * @author 小鱼2
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "scripts", "migrate-profile.mjs");
const HUB_REF = "github:ccwssy/dsh-plugins#dsh-dispatch-hub@1.0.0&path:/packages/dispatch-hub";

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "migrate-profile-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(dir, args) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, "--profile", dir, ...args], { encoding: "utf8" });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return { status: err.status, stdout: err.stdout || "", stderr: err.stderr || "" };
  }
}

function jsonOf(res) {
  const lines = res.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "--json 必须只输出一行");
  return JSON.parse(lines[0]);
}

function nonCommentLines(text) {
  return text.split(/\r?\n/).filter((l) => !l.trimStart().startsWith("#"));
}

const WEB_PACKAGE = [
  "{",
  "  \"name\": \"dsh-profile-fixture-web\",",
  "  \"private\": true,",
  "  \"dependencies\": {",
  "    \"dsh-rtk-workbench\": \"^1.3.2\",",
  "    \"dsh-web-submit\": \"github:ccwssy/dsh-plugins#path:/packages/web-submit\",",
  "    \"dsh-approval-rt\": \"github:ccwssy/dsh-plugins#path:/packages/approval-rt\",",
  "    \"dsh-update-checker\": \"^1.8.0\"",
  "  },",
  "  \"dsh\": {",
  "    \"profile\": {",
  "      \"bundles\": [",
  "        \"@deepseek-ai/dsh-base\",",
  "        \"dsh-web-submit\",",
  "        \"dsh-approval-rt\",",
  "        \"dsh-guard-turn-complete\",",
  "        \"dsh-rtk-workbench\"",
  "      ]",
  "    }",
  "  }",
  "}",
  ""
].join("\n");

const WEB_PATCH = "# fixture: web 形态 —— 含注释、- insert 里的 dsh-approval-rt 块、独立 - id: dsh-approval-rt 块、a2aPeers\n# 模型路由（与实机一致）\n- id: agent-default-model\n  name: \"@deepseek-ai/dsh-agent-default-model\"\n  config:\n    provider: demo-provider\n    model: demo/model\n\n# web 派工插件（旧名 dsh-web-submit）\n- id: dsh-web-submit\n  name: \"dsh-web-submit\"\n  config:\n    defaultPermission: danger-full-access\n    transport: auto\n    a2aListenHost: \"127.0.0.1\"\n    a2aListenPort: 19912\n    a2aToken: \"\"\n    # a2a_call 对端表\n    a2aPeers:\n      miao:\n        url: \"http://peer-host.example:9901/\"\n        token: \"peer-miao-token\"\n      xiaoyu:\n        url: \"http://peer-host.example:9903/\"\n        token: \"peer-xiaoyu-token\"\n\n# dsh-approval-rt 审批回传（旧独立插件）\n- insert:\n    - id: dsh-approval-rt\n      name: dsh-approval-rt\n      config:\n        enabled: true\n        serviceName: webSubmitApprovals\n        timeoutMs: 120000\n        retentionMs: 600000\n        notifyUrl: ''\n\n# 独立 dsh-approval-rt 配置块（web 侧还有这一份）\n- id: dsh-approval-rt\n  name: dsh-approval-rt\n  config:\n    enabled: true\n    serviceName: webSubmitApprovals\n    timeoutMs: 120000\n    retentionMs: 600000\n    notifyUrl: ''\n\n- id: dsh-guard-turn-complete\n  name: dsh-guard-turn-complete\n  config:\n    enabled: true\n";
const DESKTOP_PACKAGE = "{\n  \"name\": \"dsh-profile-fixture-desktop\",\n  \"private\": true,\n  \"dependencies\": {\n    \"dsh-web-submit\": \"github:ccwssy/dsh-plugins#path:/packages/web-submit\",\n    \"dsh-approval-rt\": \"github:ccwssy/dsh-plugins#path:/packages/approval-rt\",\n    \"dsh-better-sidebar\": \"0.35.1\"\n  },\n  \"dsh\": {\n    \"profile\": {\n      \"bundles\": [\n        \"@deepseek-ai/dsh-base\",\n        \"dsh-better-sidebar\",\n        \"dsh-web-submit\"\n      ]\n    }\n  }\n}\n";
const DESKTOP_PATCH = "# fixture: desktop 形态 —— 只有注释块的 dsh-approval-rt insert；无独立块；有 a2aListenHost 无 a2aListenPort\n- id: dsh-web-submit\n  name: \"dsh-web-submit\"\n  config:\n    defaultPermission: danger-full-access\n    a2aListenHost: 127.0.0.1\n    transport: auto\n    a2aPeers:\n      miao:\n        url: \"http://peer-host.example:9901/\"\n        token: \"peer-miao-token\"\n\n# ══ dsh-approval-rt 审批回传（2026-12-05）═════════════════\n# 越界提权时把 approval/request 转给主控，由主控经 HTTP 回填\n# 零新增端口：审批面挂在本 profile 上方 dsh-web-submit 的监听 /approvals 前缀\n- insert:\n    - id: dsh-approval-rt\n      name: dsh-approval-rt\n      config:\n        enabled: true\n        serviceName: webSubmitApprovals\n        timeoutMs: 120000\n        retentionMs: 600000\n        notifyUrl: ''\n\n- id: dsh-guard-turn-complete\n  name: dsh-guard-turn-complete\n  config:\n    enabled: true\n";

function writeProfile(dir, pkgText, yamlText) {
  writeFileSync(join(dir, "package.json"), pkgText, "utf8");
  if (yamlText !== null) writeFileSync(join(dir, "cordis.patch.yml"), yamlText, "utf8");
}

function dirListing(dir) {
  return readdirSync(dir).sort();
}

function snapshot(dir) {
  const out = {};
  for (const f of dirListing(dir)) {
    const p = join(dir, f);
    out[f] = { text: readFileSync(p, "utf8"), mtimeMs: statSync(p).mtimeMs };
  }
  return out;
}

function assertNoDanglingInsert(text) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^- insert:\s*$/.test(lines[i])) {
      let hasEntry = false;
      for (let j = i + 1; j < lines.length; j++) {
        if (/^-\s/.test(lines[j])) break;
        if (/^ {4}- /.test(lines[j])) { hasEntry = true; break; }
      }
      assert.ok(hasEntry, "顶层 - insert: 不能只留骨架（坏 YAML）");
    }
  }
}


test("① --dry-run：输出计划（changed 非空），但不改任何文件、不建备份", (t) => {
  const dir = makeDir(t);
  writeProfile(dir, WEB_PACKAGE, WEB_PATCH);
  const before = snapshot(dir);
  const res = runCli(dir, ["--dry-run", "--json"]);
  assert.equal(res.status, 0, res.stderr);
  const out = jsonOf(res);
  assert.equal(out.ok, true);
  assert.ok(Array.isArray(out.changed) && out.changed.length > 0, "dry-run 也要给出计划");
  assert.ok(out.changed.includes("package.json:dsh.profile.bundles"));
  assert.equal(out.backupDir, undefined);
  assert.deepEqual(snapshot(dir), before, "dry-run 后文件内容与 mtime 必须不变");
  assert.deepEqual(dirListing(dir), ["cordis.patch.yml", "package.json"]);
});

test("② --apply：JSON 变换断言 + YAML 文本断言 + 备份等于原文", (t) => {
  const dir = makeDir(t);
  writeProfile(dir, WEB_PACKAGE, WEB_PATCH);
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
  const token = "tok-apply-12345";
  const res = runCli(dir, ["--apply", "--json", "--event-token", token, "--event-url", "http://127.0.0.1:9902/internal/event"]);
  assert.equal(res.status, 0, res.stderr);
  const out = jsonOf(res);

  assert.equal(out.ok, true);
  assert.ok(out.changed.length > 0);
  assert.equal(out.backupDir, dir);
  assert.ok(!res.stdout.includes(token), "stdout 不得出现 token 明文");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.equal(pkg.dependencies["dsh-web-submit"], undefined);
  assert.equal(pkg.dependencies["dsh-approval-rt"], undefined);
  assert.equal(pkg.dependencies["dsh-dispatch-hub"], HUB_REF);

  assert.equal(pkg.dependencies["dsh-rtk-workbench"], "^1.3.2");
  assert.equal(pkg.name, "dsh-profile-fixture-web");
  assert.deepEqual(pkg.dsh.profile.bundles, ["@deepseek-ai/dsh-base", "dsh-dispatch-hub", "dsh-guard-turn-complete", "dsh-rtk-workbench"]);
  const yaml = readFileSync(join(dir, "cordis.patch.yml"), "utf8");
  assert.match(yaml, /^- id: dsh-dispatch-hub$/m);
  const cfg = nonCommentLines(yaml);
  assert.ok(!cfg.some((l) => l.includes("dsh-web-submit")), "配置行不得再含 dsh-web-submit");
  assert.ok(!cfg.some((l) => l.includes("dsh-approval-rt")), "配置行不得再含 dsh-approval-rt");
  assert.ok(!/^- insert:/m.test(yaml), "insert 块删空后应整块删除");
  assertNoDanglingInsert(yaml);

  assert.match(yaml, /^    approval:$/m);
  assert.match(yaml, /^      enabled: true$/m);
  assert.match(yaml, /^      serviceName: webSubmitApprovals$/m);
  assert.match(yaml, /^      timeoutMs: 120000$/m);
  assert.match(yaml, /^      retentionMs: 600000$/m);
  assert.match(yaml, /^      notifyUrl: ''$/m);
  assert.match(yaml, /^    eventPush:$/m);
  assert.match(yaml, /^      url: "http:\/\/127\.0\.0\.1:9902\/internal\/event"$/m);
  assert.match(yaml, /^      token: tok-apply-12345$/m);

  assert.match(yaml, /token: "peer-miao-token"/);
  assert.match(yaml, /a2aListenPort: 19912/);
  assert.match(yaml, /^- id: dsh-guard-turn-complete$/m);
  const listing = dirListing(dir);
  const bakPkg = listing.filter((f) => f.startsWith("package.json.bak-dispatch-hub-"));
  const bakYaml = listing.filter((f) => f.startsWith("cordis.patch.yml.bak-dispatch-hub-"));
  const bakLock = listing.filter((f) => f.startsWith("pnpm-lock.yaml.bak-dispatch-hub-"));
  assert.equal(bakPkg.length, 1);
  assert.equal(bakYaml.length, 1);
  assert.equal(bakLock.length, 1);
  assert.equal(readFileSync(join(dir, bakPkg[0]), "utf8"), WEB_PACKAGE);

  assert.equal(readFileSync(join(dir, bakYaml[0]), "utf8"), WEB_PATCH);
  assert.equal(readFileSync(join(dir, bakLock[0]), "utf8"), "lockfileVersion: '9.0'\n");
});

test("③ 幂等：对已迁移结果再跑 --apply → changed:[]、字节不变、不新增备份", (t) => {
  const dir = makeDir(t);
  writeProfile(dir, WEB_PACKAGE, WEB_PATCH);
  const args = ["--apply", "--json", "--event-token", "tok-idem-9"];
  const first = runCli(dir, args);
  assert.equal(first.status, 0, first.stderr);
  const before = snapshot(dir);
  const listingBefore = dirListing(dir);
  const second = runCli(dir, args);
  assert.equal(second.status, 0, second.stderr);
  const out = jsonOf(second);
  assert.equal(out.ok, true);
  assert.deepEqual(out.changed, []);
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(dirListing(dir), listingBefore);
});

test("④ token：--event-token-file 读取；缺 token 时 enabled:false + warning；不打印 token 明文", (t) => {
  const dirA = makeDir(t);
  writeProfile(dirA, WEB_PACKAGE, WEB_PATCH);
  const tokenFile = join(tmpdir(), "migrate-profile-token-" + process.pid + "-" + Date.now() + ".txt");
  writeFileSync(tokenFile, "\n  tok-file-abc123  \n", "utf8");
  t.after(() => rmSync(tokenFile, { force: true }));
  const resA = runCli(dirA, ["--apply", "--json", "--event-token-file", tokenFile]);
  assert.equal(resA.status, 0, resA.stderr);
  assert.ok(!resA.stdout.includes("tok-file-abc123"), "token 不得出现在 stdout");
  const yamlA = readFileSync(join(dirA, "cordis.patch.yml"), "utf8");
  assert.match(yamlA, /^      token: tok-file-abc123$/m);
  assert.match(yamlA, /^      enabled: true$/m);

  const dirB = makeDir(t);
  writeProfile(dirB, DESKTOP_PACKAGE, DESKTOP_PATCH);
  const resB = runCli(dirB, ["--apply", "--json"]);

  assert.equal(resB.status, 0, resB.stderr);
  const outB = jsonOf(resB);
  assert.equal(outB.ok, true);
  assert.ok(outB.warnings.some((w) => w.includes("eventPush")), "缺 token 必须 warn");
  const yamlB = readFileSync(join(dirB, "cordis.patch.yml"), "utf8");
  assert.match(yamlB, /^    eventPush:$/m);
  assert.match(yamlB, /eventPush:\n      enabled: false\n/);
  assert.match(yamlB, /^      token: ''$/m);
  assert.match(yamlB, /^    approval:$/m);
  assert.match(yamlB, /a2aListenHost: 127\.0\.0\.1/);

  assert.ok(!nonCommentLines(yamlB).some((l) => l.includes("a2aListenPort")), "desktop fixture 本来没 a2aListenPort，迁移不得凭空加");
  assert.ok(!/^- insert:/m.test(yamlB), "insert 块删空");
  assertNoDanglingInsert(yamlB);
  const cfgB = nonCommentLines(yamlB);
  assert.ok(!cfgB.some((l) => l.includes("dsh-web-submit")));
  assert.ok(!cfgB.some((l) => l.includes("dsh-approval-rt")));
  assert.match(yamlB, /^- id: dsh-dispatch-hub$/m);

  const dirC = makeDir(t);
  writeProfile(dirC, WEB_PACKAGE, WEB_PATCH);
  const resC = runCli(dirC, ["--apply", "--json", "--event-url", "http://127.0.0.1:7777/event"]);
  assert.equal(resC.status, 0, resC.stderr);
  const outC = jsonOf(resC);
  assert.ok(outC.warnings.some((w) => w.includes("eventPush")), "给了 url 没 token 同样 warn");
  const yamlC = readFileSync(join(dirC, "cordis.patch.yml"), "utf8");
  assert.match(yamlC, /^      url: "http:\/\/127\.0\.0\.1:7777\/event"$/m);
  assert.match(yamlC, /eventPush:\n      enabled: false\n/);
  assert.match(yamlC, /^      token: ''$/m);
});

test("⑤ 非法 profile（无 package.json）→ 退出 1 且不写文件", (t) => {
  const dir = makeDir(t);
  const res = runCli(dir, ["--apply", "--json"]);
  assert.equal(res.status, 1);
  const out = jsonOf(res);
  assert.equal(out.ok, false);
  assert.match(out.error, /package\.json/);
  assert.deepEqual(dirListing(dir), []);
});

test("⑤b usage：未知参数 → 退出 1，--json 仍出单行 JSON，且不写文件", (t) => {
  const dir = makeDir(t);
  writeProfile(dir, WEB_PACKAGE, WEB_PATCH);
  const res = runCli(dir, ["--bogus", "--json"]);
  assert.equal(res.status, 1);
  const out = jsonOf(res);
  assert.equal(out.ok, false);
  assert.match(out.error, /未知/);
  assert.deepEqual(dirListing(dir), ["cordis.patch.yml", "package.json"]);
});

test("⑥ 缺 cordis.patch.yml：仍迁移 package.json 且 warnings 注记", (t) => {
  const dir = makeDir(t);
  writeProfile(dir, WEB_PACKAGE, null);
  const res = runCli(dir, ["--apply", "--json"]);
  assert.equal(res.status, 0, res.stderr);
  const out = jsonOf(res);
  assert.ok(out.warnings.some((w) => w.includes("cordis.patch.yml")));
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.equal(pkg.dependencies["dsh-dispatch-hub"], HUB_REF);
  assert.deepEqual(pkg.dsh.profile.bundles, ["@deepseek-ai/dsh-base", "dsh-dispatch-hub", "dsh-guard-turn-complete", "dsh-rtk-workbench"]);
  assert.equal(dirListing(dir).filter((f) => f.includes(".bak-dispatch-hub-")).length, 1);
});

test("⑦ --hub-version / --hub-ref 覆盖默认 ref", (t) => {
  const dirA = makeDir(t);
  writeProfile(dirA, WEB_PACKAGE, WEB_PATCH);
  const resA = runCli(dirA, ["--apply", "--json", "--hub-version", "1.0.1"]);
  assert.equal(resA.status, 0, resA.stderr);
  const pkgA = JSON.parse(readFileSync(join(dirA, "package.json"), "utf8"));
  assert.equal(pkgA.dependencies["dsh-dispatch-hub"], "github:ccwssy/dsh-plugins#dsh-dispatch-hub@1.0.1&path:/packages/dispatch-hub");
  const dirB = makeDir(t);
  writeProfile(dirB, WEB_PACKAGE, WEB_PATCH);
  const resB = runCli(dirB, ["--apply", "--json", "--hub-ref", "github:me/repo#path:/packages/dispatch-hub"]);
  assert.equal(resB.status, 0, resB.stderr);
  const pkgB = JSON.parse(readFileSync(join(dirB, "package.json"), "utf8"));
  assert.equal(pkgB.dependencies["dsh-dispatch-hub"], "github:me/repo#path:/packages/dispatch-hub");
});
