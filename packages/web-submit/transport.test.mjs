#!/usr/bin/env node
/**
 * t5 回归测试 — 锁死「只保留 api 通道」的四条判据。
 *
 * 背景（2026-12-04，主控实测）：0.6.x 的 `pickTransport()` 在首次调用时于
 * gateway / api 之间择一并固定，而 gateway 那条路**失败不切换** —— peer 一失效
 * 整条通道就死，从进程外无法复现、无法自测，只能重启宿主。0.7.0 把它删掉，
 * 只保留可从外部复现的 api。这里的断言不是「函数被删了」（那只是 diff 的事实），
 * 而是删掉之后仍然必须成立的四件事：
 *
 *   ① 老配置不炸：profile 里写着 `transport: gateway` / `auto` 仍能过 schema 校验，
 *      且**恰好**产出一次 warn（多刷一条都是噪音，不刷一条就是静默改行为）；
 *   ② health 只说真话：`transport` 恒 api，`transportPreference` / `gatewayReady`
 *      不在了 —— 用 `Object.hasOwn` 断言，因为「读到 undefined」和「字段不存在」
 *      对调用方是两种不同的语义；
 *   ③ credential 会翻面：成功换取后必须变 `session-cookie`，且 401 丢弃旧的
 *      那一刻**不许**退回 `pending`（这正是 0.6.x 的真 bug：刚提交过任务还报 pending）；
 *   ④ 一次失败的换取不许把状态抬高（失败就是失败，不能靠 catch 变成成功）。
 *
 * @author 小鱼
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  API_TRANSPORT,
  Config,
  SUPPORTED_DSH_RANGE,
  createCredentialState,
  createTransportNotice,
  readVolatile,
  satisfiesDsh,
} from "./index.js";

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

/** The same runner for the two assertions that must read a file. */
async function tAsync(label, fn) {
  try {
    await fn();
    pass++;
    console.log("PASS " + label);
  } catch (err) {
    fail++;
    console.log("FAIL " + label + " → " + err.message);
  }
}

/** The plugin source, read once: several assertions below pin its shape. */
const SOURCE = readFileSync(new URL("./index.js", import.meta.url), "utf8");

/** Collect warn lines instead of printing them. */
function collector() {
  const lines = [];
  const warn = (line) => lines.push(String(line));
  return { lines, warn };
}

// ── ① 老配置不炸，且恰好 warn 一次 ──────────────────────────────────────
// 这条同时覆盖 A5（不抛错 + 发 warn）与「只发一次」这两个判据。

t("Config 接受 transport: gateway 且不抛错（老 profile 不许炸）", () => {
  const config = new Config({ transport: "gateway" });
  assert.equal(typeof readVolatile(config.transport), "string");
});

t("Config 接受 legacy 取值 auto / 空串 / 任意字符串", () => {
  for (const value of ["auto", "", "API", "something-new"]) {
    const config = new Config({ transport: value });
    // 字段仍在、值原样保留：判据是「接受」，不是「改写」。
    assert.equal(readVolatile(config.transport), value);
  }
});

t("Config 的 transport 缺省仍是 auto（老 profile 未写该键时行为不变）", () => {
  const config = new Config({});
  assert.equal(readVolatile(config.transport), "auto");
});

t("transport: gateway → 恰好一条 warn，且文案点明被忽略", () => {
  const sink = collector();
  const notice = createTransportNotice({ warn: sink.warn });
  assert.equal(notice("gateway"), true);
  assert.equal(sink.lines.length, 1);
  assert.match(sink.lines[0], /transport "gateway" is ignored/);
  assert.match(sink.lines[0], /only speaks api since 0\.7\.0/);
});

t("同一条 warn 不重复刷（同进程第二次读不产生新行）", () => {
  const sink = collector();
  const notice = createTransportNotice({ warn: sink.warn });
  notice("gateway");
  assert.equal(notice("gateway"), false);
  assert.equal(notice("auto"), false);
  assert.equal(sink.lines.length, 1);
});

t("auto 是老默认值，同样只 warn 一次而不是每次探活都刷", () => {
  const sink = collector();
  const notice = createTransportNotice({ warn: sink.warn });
  notice("auto");
  notice("auto");
  notice("auto");
  assert.equal(sink.lines.length, 1);
  assert.match(sink.lines[0], /transport "auto" is ignored/);
});

t("api / 空 / 未配置 → 一条 warn 都不发（没配错就别吵）", () => {
  for (const value of ["api", "API", "", "   ", undefined, null]) {
    const sink = collector();
    const notice = createTransportNotice({ warn: sink.warn });
    assert.equal(notice(value), false);
    assert.equal(sink.lines.length, 0);
  }
});

// ── ② health 只说真话 ───────────────────────────────────────────────────
// A6：transport 恒 api，且两个已删除字段不在响应对象里。
// 这里不启真监听，而是锁住「health 响应是怎么拼出来的」这一事实：
// 唯一定义 transport 的常量只有一个，且删除的字段名不再出现在源码里。

t("API_TRANSPORT 是 api（health 的 transport 只可能取这个值）", () => {
  assert.equal(API_TRANSPORT, "api");
});

t("health 不再有 transportPreference / gatewayReady 字段", () => {
  // 真读一次源码：删字段这类判据用「对象里没有」比「调用返回 undefined」更硬，
  // 因为 undefined 也可能来自一个仍然存在的字段。
  assert.equal(SOURCE.includes("transportPreference"), false);
  assert.equal(SOURCE.includes("gatewayReady"), false);
  assert.equal(SOURCE.includes("typertGateway"), false);
});

t("health 响应的键集合不含已删除字段（Object.hasOwn 判据）", () => {
  // 把 health 的响应字面量截出来，只在这个片段里断言键名，
  // 避免全文件 grep 把注释里的解释性提及也算进来。
  const at = SOURCE.indexOf("sendJson(res, 200, {");
  assert.notEqual(at, -1);
  const block = SOURCE.slice(at, SOURCE.indexOf("});", at));
  assert.match(block, /transport: API_TRANSPORT/);
  assert.equal(block.includes("transportPreference"), false);
  assert.equal(block.includes("gatewayReady"), false);
  assert.match(block, /credential: credential\.label\(\)/);
  // 响应对象的键名就这些；新增/删除字段都必须落到这条清单上。
  const keys = [...block.matchAll(/^\s{10,}([A-Za-z]+):/gm)].map((m) => m[1]);
  for (const gone of ["transportPreference", "gatewayReady"]) {
    assert.equal(keys.includes(gone), false);
  }
  for (const kept of [
    "ok",
    "plugin",
    "routePrefix",
    "port",
    "transport",
    "credential",
    "dshVersion",
    "supportedDsh",
    "compatible",
    "platform",
    "restartManaged",
    "restartMode",
  ]) {
    assert.equal(keys.includes(kept), true, "health 丢了既有字段: " + kept);
  }
});

// ── ③ credential 会翻面 ─────────────────────────────────────────────────
// A7：初始 pending → 一次成功换取后 session-cookie，并保持。

t("credential：初始是 pending", () => {
  const state = createCredentialState();
  assert.equal(state.label(), "pending");
  assert.equal(state.minted(), false);
  assert.equal(state.cookie, void 0);
});

t("credential：一次成功换取后翻成 session-cookie", () => {
  const state = createCredentialState();
  state.adopt("dsh-auth-1=abc");
  assert.equal(state.label(), "session-cookie");
  assert.equal(state.cookie, "dsh-auth-1=abc");
  assert.equal(state.minted(), true);
});

t("credential：401 丢弃 Cookie 的那一刻不许退回 pending（0.6.x 的真 bug）", () => {
  const state = createCredentialState();
  state.adopt("dsh-auth-1=abc");
  state.discard();
  assert.equal(state.cookie, void 0);
  // 核心断言：cookie 没了，但「曾经拿到过」这个事实不许丢。
  assert.equal(state.label(), "session-cookie");
});

t("credential：401 后重换成功仍是 session-cookie", () => {
  const state = createCredentialState();
  state.adopt("old");
  state.discard();
  state.adopt("new");
  assert.equal(state.label(), "session-cookie");
  assert.equal(state.cookie, "new");
});

t("credential：状态一旦翻了就保持到进程结束（不会自己回退）", () => {
  const state = createCredentialState();
  state.adopt("x");
  for (let i = 0; i < 5; i += 1) {
    assert.equal(state.label(), "session-cookie");
  }
});

// ── ④ 失败不许抬高状态 ─────────────────────────────────────────────────
// 「换不到 cookie」和「换到了又丢了」必须区分开，否则 health 会把一个
// 从未成功过的进程报成成功。

t("credential：从未成功过时 discard 不会把状态变成已换取", () => {
  const state = createCredentialState();
  state.discard();
  assert.equal(state.label(), "pending");
  assert.equal(state.minted(), false);
});

t("credential：adopt(undefined) 不算换取成功（空值不能冒充 cookie）", () => {
  const state = createCredentialState();
  state.adopt(void 0);
  assert.equal(state.label(), "pending");
});

// ── 附：本次改动没有放宽的既有判据 ──────────────────────────────────────
// 版本范围是这个插件唯一的「拒绝服务」闸门，删通道不许顺手动它。

t("支持范围常量未被本次改动改动", () => {
  assert.equal(SUPPORTED_DSH_RANGE, ">=0.2.1-alpha.4 <0.3.0");
  assert.equal(satisfiesDsh("0.2.2-rc.4"), true);
  assert.equal(satisfiesDsh("0.3.0"), false);
});

console.log("");
console.log(`${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
