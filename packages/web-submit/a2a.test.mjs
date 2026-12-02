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

console.log("");
console.log(`${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
