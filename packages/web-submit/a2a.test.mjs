#!/usr/bin/env node
/**
 * a2a 任务快照回归测试 — 锁死「调用方能不能定位到会话」。
 *
 * 背景（2026-12-02 实测，240）：桥对每个完成任务都记 `sess=-`，
 * 因为 `taskSnapshot()` 只回 A2A 协议字段，不含 sessionId。
 * 代价有三条，且都不报错：
 *   ① 续轮无锚：调用方拿不到 sessionId，第二轮回不到同一会话；
 *   ② UI 定位不到：Web UI 里没有任何线索知道这次派工落在哪个会话；
 *   ③ 看起来像传输坏：日志 `sess=-` 与「桥接失败」同形，误判成本很高。
 *
 * 所以这里断言的不是「字段存在」，而是三条真判据：
 *   - 有 sessionId 时一定要透出；
 *   - 没有时**不许**造空串字段（空串会让调用方以为拿到了、续轮时带着空值去请求）；
 *   - cwd / turn 同理，只在有真值时才出现。
 *
 * @author 喵
 */
import assert from "node:assert/strict";
import { taskSnapshot } from "./a2a.js";
import { authorizeRequest, resolveToken } from "./a2a-server.js";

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

const base = {
  id: "task-1",
  contextId: "ctx-1",
  state: "TASK_STATE_COMPLETED",
  text: "答案",
  updatedAt: "2026-12-02T15:00:00.000Z",
};

t("有 sessionId → 顶层透出", () => {
  const snap = taskSnapshot({ ...base, sessionId: "session-abc" });
  assert.equal(snap.sessionId, "session-abc");
});

t("无 sessionId → 不产生该字段（不是空串）", () => {
  const snap = taskSnapshot({ ...base, sessionId: null });
  assert.equal("sessionId" in snap, false);
  const snap2 = taskSnapshot(base);
  assert.equal("sessionId" in snap2, false);
});

t("空串 sessionId → 同样不产生该字段", () => {
  const snap = taskSnapshot({ ...base, sessionId: "" });
  assert.equal("sessionId" in snap, false);
});

t("cwd 有值才透出", () => {
  assert.equal(taskSnapshot({ ...base, cwd: "/mnt/data" }).cwd, "/mnt/data");
  assert.equal("cwd" in taskSnapshot({ ...base, cwd: "" }), false);
  assert.equal("cwd" in taskSnapshot(base), false);
});

t("turn 只接受有限数字", () => {
  assert.equal(taskSnapshot({ ...base, turn: 3 }).turn, 3);
  assert.equal(taskSnapshot({ ...base, turn: 0 }).turn, 0);
  assert.equal("turn" in taskSnapshot({ ...base, turn: NaN }), false);
  assert.equal("turn" in taskSnapshot({ ...base, turn: "3" }), false);
  assert.equal("turn" in taskSnapshot(base), false);
});

t("A2A 协议字段不受影响", () => {
  const snap = taskSnapshot({ ...base, sessionId: "session-abc", cwd: "/x", turn: 1 });
  assert.equal(snap.id, "task-1");
  assert.equal(snap.contextId, "ctx-1");
  assert.equal(snap.status.state, "TASK_STATE_COMPLETED");
  assert.equal(snap.status.message.contextId, "ctx-1");
  assert.equal(snap.artifacts[0].parts[0].text, "答案");
});

t("失败任务仍带 reasonKind 与 error", () => {
  const snap = taskSnapshot({
    ...base,
    state: "TASK_STATE_FAILED",
    reasonKind: "timeout",
    error: "poll deadline",
  });
  assert.equal(snap.status.reasonKind, "timeout");
  assert.equal(snap.status.error, "poll deadline");
});

t("agentPreset 差异仍被标出", () => {
  const snap = taskSnapshot({ ...base, agentPreset: "ptc", requestedAgentPreset: "qingyu" });
  assert.equal(snap.status.agentPreset, "ptc");
  assert.equal(snap.status.requestedAgentPreset, "qingyu");
});

// ── A2A 鉴权：空 token 必须关闭，不能退化成空串互比 ─────────────────────
// 缺陷背景（2026-12-03 实测）：`resolveToken` 每次请求现读 env，运行期被清空
// 则返回 ""；旧代码直接 `constantTimeEqual(bearerToken(h), "")`，而两个空
// Buffer 的 timingSafeEqual 返回 true → 0.0.0.0:19912 变成无鉴权入口。
// 这三条断言锁死「未配置 = 拒绝」，而不是「未配置 = 放行」。

t("authorizeRequest：未配置 token 时，无凭据请求被拒", () => {
  assert.equal(authorizeRequest({}, ""), false);
  assert.equal(authorizeRequest({ authorization: "Bearer " }, ""), false);
});

t("authorizeRequest：未配置 token 时，哪怕带任意 token 也拒", () => {
  assert.equal(authorizeRequest({ authorization: "Bearer anything" }, ""), false);
});

t("authorizeRequest：配了 token 后行为照旧（对则过，错则拒，缺失则拒）", () => {
  const good = { authorization: "Bearer s3cret" };
  assert.equal(authorizeRequest(good, "s3cret"), true);
  assert.equal(authorizeRequest({ authorization: "Bearer wrong" }, "s3cret"), false);
  assert.equal(authorizeRequest({}, "s3cret"), false);
});

t("authorizeRequest：大小写与制表符按既有 bearerToken 规则处理", () => {
  assert.equal(authorizeRequest({ authorization: "bearer\ts3cret" }, "s3cret"), true);
  assert.equal(authorizeRequest({ authorization: "BEARER s3cret" }, "s3cret"), true);
});

t("resolveToken：config 优先于 env，空白视为未配置", () => {
  assert.equal(resolveToken({ a2aToken: "cfg" }, { DSH_A2A_TOKEN: "env" }), "cfg");
  assert.equal(resolveToken({ a2aToken: "  " }, { DSH_A2A_TOKEN: "env" }), "env");
  assert.equal(resolveToken({}, { DSH_A2A_TOKEN: "   " }), "");
  assert.equal(resolveToken({}, {}), "");
});

console.log("");
console.log(`${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);