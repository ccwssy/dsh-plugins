/**
 * dsh-dispatch-hub — Agent Card、任务快照与提示词日志行。
 *
 * 0.9.3 从 a2a.js 原样搬出。这里全部是「给定任务记录，产出 A2A 对象」的纯
 * 映射；taskSnapshot 被 a2a.test.mjs 直接断言，所以 a2a.js 必须继续 re-export。
 *
 * @author 小鱼2
 */
import { createHash } from "node:crypto";

/** The Agent Card advertised at .well-known/agent-card.json. */
export function buildAgentCard(options) {
  return {
    name: "dsh",
    description: "DeepSeek Harness agent reachable over A2A inside the dsh web process.",
    url: options.url,
    version: options.version,
    capabilities: {
      streaming: true,
      pushNotifications: true,
      stateTransitionHistory: false,
      extendedAgentCard: false,
    },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [],
  };
}

/** One A2A Task object for a stored task record. */
export function taskSnapshot(task) {
  const text = typeof task.text === "string" ? task.text : "";
  const parts = [{ text, mediaType: "text/plain" }];
  const snapshot = {
    id: task.id,
    contextId: task.contextId,
    status: {
      state: task.state,
      timestamp: task.updatedAt,
      message: {
        role: "ROLE_AGENT",
        parts,
        messageId: task.id + "-status",
        contextId: task.contextId,
      },
    },
    artifacts: [{ artifactId: task.id + "-artifact", parts }],
  };
  attachLocation(snapshot, task);
  attachDiagnostics(snapshot, task);
  return snapshot;
}

/**
 * Which session actually runs this task, in which directory, at which turn.
 *
 * The one field a caller needs to follow the conversation in the Web UI or to
 * continue it next turn. Without it the whole UI-visibility story collapses in a
 * way that looks like a transport problem rather than a reporting gap: the bridge
 * logged `sess=-` for every finished task (measured 2026-12-02 on 240), so a
 * second turn could not be attached to the first. Reported at the top level next
 * to `contextId` because a session id is this deployment's vocabulary, not an A2A
 * protocol field.
 */
function attachLocation(snapshot, task) {
  if (typeof task.sessionId === "string" && task.sessionId !== "") {
    snapshot.sessionId = task.sessionId;
  }
  // The directory the turn actually ran in. Sticky-cwd means a follow-up
  // request may omit `cwd`; echoing the resolved value lets the caller see
  // (and the UI display) where the session lives instead of guessing.
  if (typeof task.cwd === "string" && task.cwd !== "") {
    snapshot.cwd = task.cwd;
  }
  // Turn number of the answer, so a caller can tell "this turn" from "the
  // previous turn's tail" when several requests share one session.
  if (typeof task.turn === "number" && Number.isFinite(task.turn)) {
    snapshot.turn = task.turn;
  }
}

/**
 * Why a task failed, and which preset it actually ran under.
 *
 * `state: TASK_STATE_FAILED` alone is indistinguishable between "the turn was
 * cancelled", "the poll timed out" and "history could not be read at all" — the
 * last one is a transport bug the caller can do nothing about, so it has to be
 * visible. The preset is reported next to it because the interesting case is
 * precisely when it differs from what the caller asked for: a reused session
 * keeps its original preset (the harness cannot re-compose a started session).
 */
function attachDiagnostics(snapshot, task) {
  if (task.reasonKind !== void 0 && task.reasonKind !== null) {
    snapshot.status.reasonKind = task.reasonKind;
  }
  if (typeof task.error === "string" && task.error !== "") {
    snapshot.status.error = task.error;
  }
  if (typeof task.agentPreset === "string" && task.agentPreset !== "") {
    snapshot.status.agentPreset = task.agentPreset;
  }
  if (
    typeof task.requestedAgentPreset === "string" &&
    task.requestedAgentPreset !== "" &&
    task.requestedAgentPreset !== task.agentPreset
  ) {
    snapshot.status.requestedAgentPreset = task.requestedAgentPreset;
  }
}

/** Prompt log line: length + a short digest, never the text itself. */
export function describePrompt(text) {
  const value = String(text ?? "");
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 8);
  return "chars=" + value.length + " sha256:" + digest;
}
