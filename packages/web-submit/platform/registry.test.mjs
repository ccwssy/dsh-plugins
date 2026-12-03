#!/usr/bin/env node
/**
 * registry 回归测试 — 锁死「实例发现」的四条真判据。
 *
 * 背景（2026-12-02 实测）：宿主端口可能由 OS 分配、每次重启都变。外部调用方
 * 无从得知，只能扫端口猜；猜不中就报「插件坏了」，而插件一直好好的。
 *
 * 这里的断言全部用注入的假 fs / 假 now / 假 isAlive，**不碰真磁盘、不测
 * registryDir 能不能 mkdir** —— 那种测法只能证明「Node 的 fs 能用」。
 * 要咬住的是判定逻辑：
 *
 *   ① DSH_HOME 优先，缺失回落 ~/.dsh，两者都拿不到就**返回 undefined**
 *      （猜一个路径去写，等于让外部永远读不到）；
 *   ② 心跳新 → live；心跳旧 → 不 live（进程被 kill 没有清理机会）；
 *   ③ 心跳旧但 pid 还在 → live:false + pidAlive:true（挂起/SIGSTOP 也不该被
 *      当成死，由调用方自己决定是否探测）；
 *   ④ 写失败必须返回 false 且不抛（发现机制不能拖垮宿主）。
 *
 * @author 喵
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  REGISTRY_DIRNAME,
  STALE_AFTER_MS,
  HEARTBEAT_MS,
  registryDir,
  instanceRecord,
  entryFileName,
  publishInstance,
  withdrawInstance,
  readInstances,
  pickInstance,
  pruneDeadInstances,
} from "./registry.js";

let pass = 0;
let fail = 0;
function t(label, fn) {
  try {
    fn();
    pass++;
    console.log("PASS " + label);
  } catch (err) {
    fail++;
    console.log("FAIL " + label + " → " + err.message);
  }
}

/** A fake fs that keeps files in a Map keyed by full path. */
function fakeFs(seed = {}) {
  const files = new Map(Object.entries(seed));
  const dirs = new Set();
  return {
    files,
    mkdirSync(dir) {
      dirs.add(dir);
    },
    writeFileSync(path, content) {
      files.set(path, content);
    },
    renameSync(from, to) {
      if (!files.has(from)) throw new Error("rename: missing " + from);
      files.set(to, files.get(from));
      files.delete(from);
    },
    rmSync(path) {
      files.delete(path);
    },
    readdirSync(dir) {
      const prefix = dir.endsWith("/") ? dir : dir + "/";
      const names = [];
      for (const key of files.keys()) {
        if (key.startsWith(prefix)) {
          const rest = key.slice(prefix.length);
          if (!rest.includes("/")) names.push(rest);
        }
      }
      return names;
    },
    readFileSync(path) {
      if (!files.has(path)) throw new Error("ENOENT " + path);
      return files.get(path);
    },
  };
}

// ── ① 路径解析 ─────────────────────────────────────────────────
t("DSH_HOME 优先于 home", () => {
  assert.equal(registryDir({ env: { DSH_HOME: "/data/.dsh" }, home: "/fixture/userdir" }), "/data/.dsh/" + REGISTRY_DIRNAME);
});

t("无 DSH_HOME 回落 ~/.dsh", () => {
  assert.equal(registryDir({ env: {}, home: "/fixture/userdir" }), "/fixture/userdir/.dsh/" + REGISTRY_DIRNAME);
});

t("DSH_HOME 是空白串 → 仍走回落（不能被空白骗）", () => {
  assert.equal(registryDir({ env: { DSH_HOME: "   " }, home: "/fixture/userdir" }), "/fixture/userdir/.dsh/" + REGISTRY_DIRNAME);
});

t("两者都拿不到 → undefined，不猜路径", () => {
  assert.equal(registryDir({ env: {}, home: "" }), void 0);
});

t("Windows 反斜杠路径不做转换（交给 node:path 的可移植性）", () => {
  const dir = registryDir({ env: { DSH_HOME: "I:\\dsh-data\\.dsh" }, home: "/fixture/userdir" });
  assert.ok(dir.endsWith(REGISTRY_DIRNAME));
  assert.ok(dir.includes("I:\\dsh-data\\.dsh"));
});

// ── ② 记录与文件名 ─────────────────────────────────────────────
t("记录带齐定位字段，protocol 归一化出冒号", () => {
  const rec = instanceRecord({ version: "0.6.7", port: 3080, protocol: "http", shell: "systemd" });
  assert.equal(rec.version, "0.6.7");
  assert.equal(rec.port, 3080);
  assert.equal(rec.protocol, "http:");
  assert.equal(rec.host, "127.0.0.1");
  assert.equal(rec.shell, "systemd");
  assert.equal(typeof rec.pid, "number");
  assert.equal(typeof rec.updatedAt, "number");
});

t("文件名按 pid+port，pid 被复用也不会覆盖别人的条目", () => {
  assert.equal(entryFileName({ pid: 100, port: 3080 }), "instance-100-3080.json");
  assert.notEqual(entryFileName({ pid: 100, port: 3081 }), entryFileName({ pid: 100, port: 3080 }));
});

// ── ③ 发布 / 撤销 ──────────────────────────────────────────────
t("发布写入成功，内容可解析", () => {
  const fs = fakeFs();
  const rec = instanceRecord({ version: "1.0.0", port: 4000 });
  assert.equal(publishInstance(rec, { dir: "/reg", fs }), true);
  const written = fs.files.get("/reg/" + entryFileName(rec));
  assert.equal(JSON.parse(written).port, 4000);
});

t("发布失败返回 false，绝不抛（不能拖垮宿主）", () => {
  const fs = fakeFs();
  fs.mkdirSync = () => {
    throw new Error("EACCES");
  };
  const rec = instanceRecord({ port: 4000 });
  assert.equal(publishInstance(rec, { dir: "/reg", fs }), false);
});

t("拿不到 registryDir 时发布直接 false，不炸", () => {
  const rec = instanceRecord({ port: 4000 });
  assert.equal(publishInstance(rec, { env: {}, home: "", dir: void 0 }), false);
});

t("撤销删掉自己的条目", () => {
  const fs = fakeFs();
  const rec = instanceRecord({ version: "1.0.0", port: 4001 });
  publishInstance(rec, { dir: "/reg", fs });
  assert.equal(withdrawInstance(rec, { dir: "/reg", fs }), true);
  assert.equal(fs.files.has("/reg/" + entryFileName(rec)), false);
});

// ── ④ 判活（核心）────────────────────────────────────────────────
const NOW = 1_800_000_000_000;

t("心跳新 + pid 在 → live", () => {
  const fs = fakeFs();
  const rec = instanceRecord({ port: 5000, now: () => NOW });
  publishInstance(rec, { dir: "/reg", fs });
  const list = readInstances({ dir: "/reg", fs, now: () => NOW + 1000, isAlive: () => true });
  assert.equal(list.length, 1);
  assert.equal(list[0].live, true);
  assert.equal(list[0].pidAlive, true);
});

t("心跳过期 → 不 live（进程被 kill 没有清理机会）", () => {
  const fs = fakeFs();
  const rec = instanceRecord({ port: 5000, now: () => NOW });
  publishInstance(rec, { dir: "/reg", fs });
  const list = readInstances({ dir: "/reg", fs, now: () => NOW + STALE_AFTER_MS + 1, isAlive: () => true });
  assert.equal(list[0].live, false);
});

t("心跳过期但 pid 还活着 → live:false + pidAlive:true（挂起不该被当死）", () => {
  const fs = fakeFs();
  const rec = instanceRecord({ port: 5000, now: () => NOW });
  publishInstance(rec, { dir: "/reg", fs });
  const list = readInstances({ dir: "/reg", fs, now: () => NOW + STALE_AFTER_MS + 1, isAlive: () => true });
  assert.equal(list[0].live, false);
  assert.equal(list[0].pidAlive, true);
});

t("心跳新但 pid 没了 → 不 live", () => {
  const fs = fakeFs();
  const rec = instanceRecord({ port: 5000, now: () => NOW });
  publishInstance(rec, { dir: "/reg", fs });
  const list = readInstances({ dir: "/reg", fs, now: () => NOW + 1000, isAlive: () => false });
  assert.equal(list[0].live, false);
});

t("目录不存在 → 空数组，不抛", () => {
  const fs = fakeFs();
  fs.readdirSync = () => {
    const e = new Error("ENOENT");
    e.code = "ENOENT";
    throw e;
  };
  assert.deepEqual(readInstances({ dir: "/nope", fs, now: () => NOW }), []);
});

t("半写/损坏的 JSON 被跳过，不影响其他条目", () => {
  const fs = fakeFs({
    "/reg/instance-1-1000.json": "{not json",
    "/reg/instance-2-2000.json": JSON.stringify(instanceRecord({ pid: 2, port: 2000, now: () => NOW })),
  });
  const list = readInstances({ dir: "/reg", fs, now: () => NOW, isAlive: () => true });
  assert.equal(list.length, 1);
  assert.equal(list[0].port, 2000);
});

t("非 instance- 前缀的文件被忽略", () => {
  const fs = fakeFs({
    "/reg/readme.json": "{}",
    "/reg/instance-1-1.json.bak": "{}",
  });
  assert.deepEqual(readInstances({ dir: "/reg", fs, now: () => NOW, isAlive: () => true }), []);
});

t("多个实例按 updatedAt 倒序", () => {
  const fs = fakeFs();
  publishInstance(instanceRecord({ pid: 1, port: 1001, now: () => NOW }), { dir: "/reg", fs });
  publishInstance(instanceRecord({ pid: 2, port: 1002, now: () => NOW + 5000 }), { dir: "/reg", fs });
  const list = readInstances({ dir: "/reg", fs, now: () => NOW + 6000, isAlive: () => true });
  assert.equal(list.length, 2);
  assert.equal(list[0].port, 1002);
});

// ── ⑤ 挑选 ─────────────────────────────────────────────────────
t("pickInstance 取最新的活实例", () => {
  const fs = fakeFs();
  publishInstance(instanceRecord({ pid: 1, port: 1001, now: () => NOW }), { dir: "/reg", fs });
  publishInstance(instanceRecord({ pid: 2, port: 1002, now: () => NOW + 5000 }), { dir: "/reg", fs });
  const picked = pickInstance({ dir: "/reg", fs, now: () => NOW + 6000, isAlive: () => true });
  assert.equal(picked.port, 1002);
});

t("pickInstance 跳过没有端口的条目（拿不到端口等于不可达）", () => {
  const fs = fakeFs();
  publishInstance(instanceRecord({ pid: 1, port: null, now: () => NOW + 9000 }), { dir: "/reg", fs });
  publishInstance(instanceRecord({ pid: 2, port: 1002, now: () => NOW }), { dir: "/reg", fs });
  const picked = pickInstance({ dir: "/reg", fs, now: () => NOW + 9500, isAlive: () => true });
  assert.equal(picked.port, 1002);
});

t("没有活实例 → undefined", () => {
  const fs = fakeFs();
  publishInstance(instanceRecord({ port: 1, now: () => NOW }), { dir: "/reg", fs });
  assert.equal(pickInstance({ dir: "/reg", fs, now: () => NOW + STALE_AFTER_MS + 1, isAlive: () => false }), void 0);
});

t("STALE_AFTER_MS 至少留三个心跳的余量", () => {
  assert.ok(STALE_AFTER_MS >= HEARTBEAT_MS * 3);
});

// ── 死条目清理（2026-12-03 主控验收时提出）─────────────────────────────
// 背景：被杀掉的进程没机会删自己的文件，条目会堆积。PC106 实测 3 个文件只有
// 1 个 pid 活着。读者侧已正确标 pidAlive:false，但「直接读文件」的调用方会连到
// 死端口，所以启动时主动清一次。

/** Seed a registry dir with one entry per record, through the fake fs. */
function seed(dir, records) {
  const fs = fakeFs();
  for (const record of records) {
    const full = instanceRecord({ now: () => record.updatedAt ?? 1000, ...record });
    fs.writeFileSync(join(dir, entryFileName(full)), JSON.stringify(full));
  }
  return fs;
}

t("pruneDeadInstances 删掉 pid 已死的条目，留下活着的", () => {
  const dir = "/reg";
  const fs = seed(dir, [
    { pid: 111, port: 5000, updatedAt: 1000 },
    { pid: 222, port: 5001, updatedAt: 2000 },
  ]);
  const removed = pruneDeadInstances({ dir, fs, isAlive: (pid) => pid === 222, selfPid: 999 });
  assert.deepEqual(removed, [entryFileName({ pid: 111, port: 5000 })]);
  assert.equal(fs.readdirSync(dir).length, 1);
});

t("pruneDeadInstances 绝不动自己那条，哪怕探活说它死了", () => {
  const dir = "/reg";
  const fs = seed(dir, [{ pid: 555, port: 6000, updatedAt: 1000 }]);
  const removed = pruneDeadInstances({ dir, fs, isAlive: () => false, selfPid: 555 });
  assert.deepEqual(removed, []);
  assert.equal(fs.readdirSync(dir).length, 1, "自己的条目必须留着");
});

t("pruneDeadInstances 不动没有 pid 的条目（不能猜）", () => {
  const dir = "/reg";
  const fs = fakeFs();
  fs.writeFileSync(join(dir, "instance-0-7000.json"), JSON.stringify({ port: 7000, updatedAt: 1000 }));
  const removed = pruneDeadInstances({ dir, fs, isAlive: () => false, selfPid: 1 });
  assert.deepEqual(removed, []);
});

t("pruneDeadInstances 跳过损坏文件而不是删掉它", () => {
  const dir = "/reg";
  const fs = fakeFs();
  const name = entryFileName({ pid: 333, port: 8000 });
  fs.writeFileSync(join(dir, name), "{ not json");
  const removed = pruneDeadInstances({ dir, fs, isAlive: () => false, selfPid: 1 });
  assert.deepEqual(removed, []);
  assert.equal(fs.readdirSync(dir).length, 1, "损坏文件应留给人看");
});

t("pruneDeadInstances 拿不到目录时返回空数组而不抛", () => {
  assert.deepEqual(pruneDeadInstances({ env: {}, home: "" }), []);
});

console.log("");
console.log(`${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
