/**
 * dsh-web-submit — the `a2a_call` agent tool.
 *
 * Replaces the retired shell/python clients (`ask-peer.sh`, `ask-peer.py`,
 * `dsh-to-hermes.sh`, `~/.dsh/ask-hermes.sh`). Those all did the same thing:
 * POST a JSON-RPC `message/send` at a peer's A2A endpoint and print the text
 * out of the answer. An agent can now do that directly, in-process, without a
 * shell hop and without a script holding a token on disk.
 *
 * Peer table (config, never code):
 *
 *   a2aPeers:
 *     miao:    { url: "http://…:9901/a2a", tokenFile: "…" }
 *     xiaoyu2: { url: "http://…:19912/a2a", token: "…" }
 *
 * A peer's `token` wins over its `tokenFile`; both are read on every call, so a
 * rotated token file is picked up without remounting the plugin.
 *
 * @author 小鱼2
 */
import { readFileSync } from "node:fs";

/** Tool name as the model sees it. */
export const A2A_CALL_TOOL = "a2a_call";

/** Default per-call ceiling: an agent turn can legitimately run for minutes. */
export const DEFAULT_PEER_TIMEOUT_MS = 600_000;

/** How much of a failing response body travels into the error message. */
const ERROR_BODY_CHARS = 400;

/**
 * One peer's endpoint + credential, resolved at call time.
 *
 * @returns {{url: string, token: string}}
 * @throws When the peer is unknown or its entry has no usable url.
 */
export function resolvePeer(config, peer, io = {}) {
  const read = io.readFileSync ?? readFileSync;
  const table = config && typeof config.a2aPeers === "object" && config.a2aPeers !== null
    ? config.a2aPeers
    : {};
  const entry = table[peer];
  if (entry === null || typeof entry !== "object") {
    const known = Object.keys(table).sort();
    throw new Error(
      'unknown A2A peer "' + String(peer) + '"; configured peers: ' +
        (known.length === 0 ? "(none — set a2aPeers in the plugin config)" : known.join(", ")),
    );
  }
  const url = typeof entry.url === "string" ? entry.url.trim() : "";
  if (url === "") throw new Error('A2A peer "' + String(peer) + '" has no url');
  let token = typeof entry.token === "string" ? entry.token.trim() : "";
  if (token === "") {
    const file = typeof entry.tokenFile === "string" ? entry.tokenFile.trim() : "";
    if (file !== "") {
      // A missing token file is a configuration error, not an empty token:
      // sending an empty Bearer would turn a fixable setup mistake into a 401
      // that looks like the peer rejecting us.
      token = String(read(file, "utf8")).trim();
      if (token === "") throw new Error('A2A peer "' + String(peer) + '" tokenFile is empty: ' + file);
    }
  }
  return { url, token };
}

/** Join the text parts of one A2A artifact. */
function artifactText(artifacts) {
  const texts = [];
  for (const artifact of Array.isArray(artifacts) ? artifacts : []) {
    const parts = artifact && Array.isArray(artifact.parts) ? artifact.parts : [];
    for (const part of parts) {
      if (part !== null && typeof part === "object" && typeof part.text === "string") {
        texts.push(part.text);
      }
    }
  }
  return texts.join("").trim();
}

/**
 * Send one `message/send` to a peer and return its answer.
 *
 * Exported (and dependency-injectable) so the assertion table can exercise the
 * real HTTP round trip without a live dsh host.
 *
 * @param options.peer      Peer name from `config.a2aPeers`.
 * @param options.message   Prompt text.
 * @param options.contextId Optional A2A context; the peer keeps the same
 *   conversation across calls that share it.
 * @param options.cwd       Optional working directory on the peer.
 * @param options.signal    Caller cancellation, forwarded through fetch.
 * @returns {{text: string, state: string, taskId: string, contextId: string}}
 * @throws On an unknown peer, a non-2xx answer, a JSON-RPC error, or a timeout.
 *   The message always carries the HTTP status and the first 400 characters of
 *   the body, because "fetch failed" alone cannot be triaged.
 */
export async function callPeer(options) {
  const { config, logger } = options;
  const timeoutMs = Number(config?.a2aPeerTimeoutMs ?? DEFAULT_PEER_TIMEOUT_MS) || DEFAULT_PEER_TIMEOUT_MS;
  const target = resolvePeer(config, options.peer, options.io);

  const requestId = "a2a-call-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const message = { role: "ROLE_USER", parts: [{ text: options.message }], messageId: requestId };
  if (typeof options.contextId === "string" && options.contextId !== "") {
    message.contextId = options.contextId;
  }
  const params = { message };
  if (typeof options.cwd === "string" && options.cwd.trim() !== "") params.cwd = options.cwd.trim();

  const headers = { "content-type": "application/json" };
  if (target.token !== "") headers.authorization = "Bearer " + target.token;

  // Two deadlines compose: this call's own timeout and the caller's signal.
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (options.signal !== undefined) signals.push(options.signal);
  const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

  let response;
  let body;
  try {
    response = await fetch(target.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method: "message/send", params }),
      signal,
    });
    body = await response.text();
  } catch (error) {
    const message = String((error && error.message) || error);
    const timedOut = error && (error.name === "TimeoutError" || message.toLowerCase().includes("timeout"));
    throw new Error(
      'A2A peer "' + options.peer + '" at ' + target.url + " " +
        (timedOut ? "timed out after " + String(timeoutMs) + " ms" : "could not be reached") +
        ": " + message,
    );
  }

  if (!response.ok) {
    throw new Error(
      'A2A peer "' + options.peer + '" answered HTTP ' + String(response.status) + ": " +
        String(body ?? "").slice(0, ERROR_BODY_CHARS),
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error(
      'A2A peer "' + options.peer + '" returned a non-JSON body: ' +
        String(body ?? "").slice(0, ERROR_BODY_CHARS),
    );
  }

  if (parsed && parsed.error !== void 0 && parsed.error !== null) {
    const error = parsed.error;
    throw new Error(
      'A2A peer "' + options.peer + '" returned JSON-RPC error ' + String(error.code) + ": " +
        String(error.message ?? JSON.stringify(error)).slice(0, ERROR_BODY_CHARS),
    );
  }

  const result = parsed && parsed.result ? parsed.result : {};
  const status = result.status && typeof result.status === "object" ? result.status : {};
  const state = typeof status.state === "string" ? status.state : "";
  const text = artifactText(result.artifacts);
  const contextId = typeof result.contextId === "string" ? result.contextId : (message.contextId ?? "");

  // `sessionId`/`cwd`/`turn` are the peer's own additions on top of the A2A
  // protocol (0.6.6 put them on `result` so a caller could locate the session
  // and continue it). Dropping them here made that fix unreachable from the one
  // consumer that matters — the agent tool. Absent stays absent: never invent an
  // empty string, because a caller would then "continue" a nonexistent session.
  const located = {};
  if (typeof result.sessionId === "string" && result.sessionId !== "") located.sessionId = result.sessionId;
  if (typeof result.cwd === "string" && result.cwd !== "") located.cwd = result.cwd;
  if (typeof result.turn === "number" && Number.isFinite(result.turn)) located.turn = result.turn;

  if (typeof logger?.log === "function") {
    logger.log(
      "dsh-web-submit a2a_call: peer=" + options.peer + " task=" + String(result.id ?? "(none)") +
        " state=" + (state || "(none)") + " chars=" + String(text.length) +
        " sess=" + String(located.sessionId ?? "-"),
    );
  }
  return {
    text,
    state,
    taskId: typeof result.id === "string" ? result.id : "",
    contextId,
    ...located,
  };
}

/** The registration definition handed to `ctx.tools.register`. */
export function a2aCallDefinition(options) {
  return {
    name: A2A_CALL_TOOL,
    description: [
      "Send one message to another dsh/Hermes agent over A2A and return its answer.",
      "Use this instead of shelling out to ask-peer.py / ask-peer.sh: it talks to the peer directly and",
      "reuses the plugin's own A2A credential. Pass the same contextId to continue one conversation.",
      "The peer must exist in the plugin config (`a2aPeers`); an unknown name fails with the known names.",
    ].join(" "),
    parameters: {
      peer: {
        type: "string",
        required: true,
        description: 'Peer name from `a2aPeers`, for example "miao" or "xiaoyu2".',
      },
      message: {
        type: "string",
        required: true,
        description: "Message text to deliver to that peer.",
      },
      contextId: {
        type: "string",
        description: "Optional A2A context id; reuse one to continue the same conversation on the peer.",
      },
      cwd: {
        type: "string",
        description: "Optional working directory the peer should run in.",
      },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          text: { type: "string" },
          state: { type: "string" },
          taskId: { type: "string" },
          contextId: { type: "string" },
          // Echoed from the peer when it reports them, so a caller can locate
          // the session it just created and continue it. Optional: not every
          // peer implements the extension.
          sessionId: { type: "string" },
          cwd: { type: "string" },
          turn: { type: "number" },
        },
        required: ["text", "state"],
        additionalProperties: false,
      },
      render: (_args, value) => [
        { type: "text", text: "[" + String(value.state) + "] " + String(value.text) },
      ],
    },
    // Distinct peers are independent HTTP calls; the same peer is serialized by
    // that peer, not by us, so overlap here cannot corrupt local state.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = args !== null && typeof args === "object" ? args : {};
      const peer = typeof input.peer === "string" ? input.peer.trim() : "";
      const text = typeof input.message === "string" ? input.message : "";
      if (peer === "") throw new Error('a2a_call needs a non-empty "peer"');
      if (text.trim() === "") throw new Error('a2a_call needs a non-empty "message"');
      return callPeer({
        config: options.config,
        logger: options.logger,
        io: options.io,
        peer,
        message: text,
        contextId: typeof input.contextId === "string" ? input.contextId : void 0,
        cwd: typeof input.cwd === "string" ? input.cwd : void 0,
        signal: exec?.signal,
      });
    },
  };
}

/**
 * Register `a2a_call` against the LIVE host tool registry.
 *
 * Reads the registry with `ctx.get("tools")` rather than `ctx.tools`: cordis
 * refuses a plugin that touches a service it did not declare in `inject`, and
 * adding `tools` to this plugin's `inject` would change its load order for a
 * feature that is optional. `ctx.get()` is the same access pattern index.js
 * already uses for `sessions` / `permissionPresets` / `connection`.
 *
 * @returns {() => void} the disposer that unregisters the tool.
 * @throws When the host has no tool registry (the caller warns and keeps /x).
 */
export function registerA2ATool(options = {}) {
  const ctx = options.ctx;
  const tools = ctx?.get?.("tools") ?? ctx?.root?.get?.("tools");
  if (tools === void 0 || typeof tools.register !== "function") {
    throw new Error("this host exposes no tool registry (ctx.tools); a2a_call was not registered");
  }
  const peers = options.config?.a2aPeers;
  if (peers === void 0 || peers === null || Object.keys(peers).length === 0) {
    // Not fatal: the tool is still useful once a peer is added through a
    // settings write, and refusing to register hides the real misconfiguration.
    try {
      options.logger?.warn?.(
        "dsh-web-submit: a2a_call is registered but a2aPeers is empty — every call will fail until a peer is configured",
      );
    } catch {
      // logging must never break registration
    }
  }
  const dispose = tools.register(
    a2aCallDefinition({ config: options.config, logger: options.logger, io: options.io }),
  );
  if (typeof dispose !== "function") {
    throw new Error("the tool registry did not return a disposer for a2a_call");
  }
  return dispose;
}
