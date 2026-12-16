#!/usr/bin/env node
/**
 * 安全面回归测试 — 锁死三条已实测的缺陷，防止回退。
 *
 * 三个缺陷都是「静默」类：不报错、单测全绿、Linux 开发机上功能正常，
 * 只有真机复现（浏览器跨站、Ctrl-C 断流、运行期 env 被清）时才暴露。
 * 所以这里断言的不是「函数存在」，而是三条判据本身。
 *
 * 背景（2026-12-03，PC106 桌面版 + 本机 Linux 双端实测）：
 *   ① A2A 请求期 fail-open：`resolveToken` 为空时 `constantTimeEqual("","")`
 *      返回 true → 0.0.0.0:19912 无鉴权可达，而该端点等价本机 RCE。
 *   ② SSE 断连不退出：循环只判 `res.writableEnded`，客户端 abort 后该值恒
 *      false，于是每个 Ctrl-C 留一个永久轮询 + 只增不减的 seen 集。
 *   ③ 无 content-type / Origin 校验：浏览器简单请求（text/plain）不触发
 *      preflight，任意网页即可向 127.0.0.1 提交 danger-full-access 任务。
 *
 * @author 喵
 * @author 小鱼
 */
import assert from "node:assert/strict";
import { isLoopbackHost, rejectForeignRequest } from "../index.js";
import {
  isLoopbackHost as a2aIsLoopbackHost,
  rejectForgedRequest,
} from "../a2a-server.js";
import { createRunner } from "../helpers.mjs";

const { t, finish } = createRunner();

/** Minimal request stand-in; only the fields the gate reads. */
function req(fields = {}) {
  return { method: fields.method ?? "POST", headers: fields.headers ?? {} };
}

// ── ③ CSRF：跨站简单请求必须被挡住 ───────────────────────────────────────
// 判据来自缺陷本身：text/plain 是 CORS「简单请求」，浏览器不预检直接放行。

t("CSRF：text/plain 的跨站 POST 被拒（415，非 JSON 类型）", () => {
  const verdict = rejectForeignRequest(req({ headers: { "content-type": "text/plain" } }));
  assert.equal(verdict?.status, 415);
});

t("CSRF：text/plain 且带外站 Origin 被拒（403）", () => {
  const verdict = rejectForeignRequest(
    req({ headers: { "content-type": "text/plain", origin: "https://evil.example" } }),
  );
  assert.equal(verdict?.status, 403);
});

t("CSRF：JSON 但带外站 Origin 仍被拒（403）", () => {
  const verdict = rejectForeignRequest(
    req({ headers: { "content-type": "application/json", origin: "https://evil.example" } }),
  );
  assert.equal(verdict?.status, 403);
});

t("CSRF：Origin 为字面量 null（沙箱 iframe / file://）被拒", () => {
  const verdict = rejectForeignRequest(
    req({ headers: { "content-type": "application/json", origin: "null" } }),
  );
  assert.equal(verdict?.status, 403);
});

t("CSRF：Sec-Fetch-Site: cross-site 被拒，即使类型正确", () => {
  const verdict = rejectForeignRequest(
    req({ headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" } }),
  );
  assert.equal(verdict?.status, 403);
});

t("CSRF：本机 CLI 的正常请求放行（JSON，无 Origin）", () => {
  assert.equal(rejectForeignRequest(req({ headers: { "content-type": "application/json" } })), undefined);
});

t("CSRF：回环 Origin + same-origin 放行（Web UI 自身）", () => {
  assert.equal(
    rejectForeignRequest(
      req({
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1:3080",
          "sec-fetch-site": "same-origin",
        },
      }),
    ),
    undefined,
  );
});

t("CSRF：charset 变体仍算 JSON", () => {
  assert.equal(
    rejectForeignRequest(req({ headers: { "content-type": "application/json; charset=utf-8" } })),
    undefined,
  );
});

t("CSRF：GET 不要求 content-type（查询端点不该被挡）", () => {
  assert.equal(rejectForeignRequest(req({ method: "GET" })), undefined);
});

// ── 回环判定：IPv6 曾因方括号被误判 ─────────────────────────────────────
// `new URL("http://[::1]:3080").hostname` 是 "[::1]"，与 "::1" 永不相等。

t("回环：四种合法写法都认（IPv4 / localhost / IPv6 / IPv4-mapped）", () => {
  for (const host of ["127.0.0.1:3080", "localhost:3080", "[::1]:3080", "[::ffff:127.0.0.1]:3080"]) {
    assert.equal(isLoopbackHost(host), true, host + " 应判为回环");
  }
});

t("回环：非回环地址与伪造域名一律拒绝", () => {
  for (const host of ["evil.com", "[::2]:3080", "127.0.0.1.evil.com", "192.0.2.7:3080", ""]) {
    assert.equal(isLoopbackHost(host), false, host + " 不应判为回环");
  }
});

// ── ③b CSRF：独立 A2A 监听（0.0.0.0:19912）也必须挡住 ───────────────────
// 缺陷背景（2026-12-03 主控实测）：0.6.8 的 CSRF 修复只落在 /x 路由上，
// 插件自己开的 A2A 监听一行校验都没有。实测 text/plain 与 evil Origin
// 都返回 200，即该端点的 JSON-RPC 面照单全收。
//
// 这两组断言与上面 ③ 的期望值刻意写成同一张表：两个监听的安全语义必须
// 一致，任何一边单独退化都该红。

t("A2A 监听 CSRF：text/plain 被拒（415）", () => {
  const verdict = rejectForgedRequest(req({ headers: { "content-type": "text/plain" } }));
  assert.equal(verdict?.status, 415);
});

t("A2A 监听 CSRF：没有 content-type 头也被拒（415，不是放行）", () => {
  // 主控实测第 3 条：`-H 'Content-Type:'` 当前返回 200。缺头与错类型同属
  // 「不是 JSON」，不能因为「没声明」就当成合法。
  const verdict = rejectForgedRequest(req({ headers: {} }));
  assert.equal(verdict?.status, 415);
});

t("A2A 监听 CSRF：外站 Origin 被拒（403）", () => {
  const verdict = rejectForgedRequest(
    req({ headers: { "content-type": "application/json", origin: "https://evil.example" } }),
  );
  assert.equal(verdict?.status, 403);
});

t("A2A 监听 CSRF：Origin 为字面量 null（沙箱 iframe / file://）被拒", () => {
  const verdict = rejectForgedRequest(
    req({ headers: { "content-type": "application/json", origin: "null" } }),
  );
  assert.equal(verdict?.status, 403);
});

t("A2A 监听 CSRF：Sec-Fetch-Site 非 same-origin/none 被拒（403）", () => {
  const verdict = rejectForgedRequest(
    req({ headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" } }),
  );
  assert.equal(verdict?.status, 403);
});

// 「无 Origin 不拒」单独成条，不并入下面那条兼容性断言。
// 它挡的不是漏判，而是**过度**判定：Origin 校验若写成「必须有回环 Origin」，
// 跨机的 curl / Go 桥（不发明细）会被一起 403，240 ↔ 4 的 A2A 当场断。
// 所以这条边界必须有独立的红/绿信号，不能靠别的断言顺带覆盖。
t("A2A 监听：完全没有 Origin 头 → 放行（跨机服务端调用方的唯一形态）", () => {
  const verdict = rejectForgedRequest(req({ headers: { "content-type": "application/json" } }));
  assert.equal(verdict, undefined, "无 Origin 被拒 = 跨机调用全断");
});

t("A2A 监听：四种回环 Origin 全部放行（§3.2 表，逐种断言）", () => {
  // 只断言 127.0.0.1 会让 IPv6 / localhost 两种写法悄悄退化 —— 上一轮
  // 的缺陷 ⑥ 正是 IPv6 方括号导致回环被自己挡掉。四种都单列。
  for (const origin of [
    "http://127.0.0.1:3080",
    "http://localhost:3080",
    "http://[::1]:3080",
    "http://[::ffff:127.0.0.1]:3080",
  ]) {
    assert.equal(
      rejectForgedRequest(req({ headers: { "content-type": "application/json", origin } })),
      undefined,
      origin + " 是回环，不应被拒",
    );
  }
});

t("A2A 监听：Sec-Fetch-Site: none 放行（地址栏直接访问 / 非浏览器代理）", () => {
  // A-3 的口径是「存在且不是 same-origin/none 才拒」。漏掉 none 会把
  // 「用户在地址栏敲 URL」「隐私代理置为 none」这两类正常来源一起挡掉。
  assert.equal(
    rejectForgedRequest(
      req({ headers: { "content-type": "application/json", "sec-fetch-site": "none" } }),
    ),
    undefined,
  );
});

t("A2A 监听：Sec-Fetch-Site: same-site 被拒（不等于 same-origin）", () => {
  assert.equal(
    rejectForgedRequest(
      req({ headers: { "content-type": "application/json", "sec-fetch-site": "same-site" } }),
    )?.status,
    403,
  );
});

t("A2A 监听 CSRF：content-type 的 essence 是简单类型就拒（参数里塞 json 不算）", () => {
  // 2026-12-04 实测：旧的 `type.includes("application/json")` 对下面三种拼法
  // 全部放行，而浏览器的 CORS 判定只取第一个分号之前的 media type ——
  // 这三种 essence 都是**简单请求**，不发预检。也就是说攻击者可以在参数值里
  // 写 application/json 让子串判据满意，请求仍然免预检抵达。
  for (const type of [
    'text/plain; charset="application/json"',
    'text/plain; name="application/json"',
    'application/x-www-form-urlencoded; x="application/json"',
  ]) {
    assert.equal(
      rejectForgedRequest(req({ headers: { "content-type": type } }))?.status,
      415,
      type + " 的 essence 是简单类型，必须 415",
    );
  }
});

t("A2A 监听 CSRF：只认 application/json 本身（+json 后缀也拒，与需求 A-1 字面一致）", () => {
  // 判据收紧后不能把正常调用方一起挡掉：仓内所有出站调用（a2a.js:742、
  // a2a-tool.js:111、ask-peer.sh、examples/usage.mjs）发的都是
  // 纯 application/json，charset 参数照旧放行。
  assert.equal(
    rejectForgedRequest(req({ headers: { "content-type": "application/json" } })),
    undefined,
  );
  assert.equal(
    rejectForgedRequest(req({ headers: { "content-type": "APPLICATION/JSON" } })),
    undefined,
  );
  // 后缀类型是合法 JSON，但需求单 A-1 的字面是「不是 application/json → 415」，
  // 且多认一种拼法就多一处与 /x 漂移的机会，故取最保守读法。
  assert.equal(
    rejectForgedRequest(req({ headers: { "content-type": "application/json-patch+json" } }))?.status,
    415,
  );
});

t("A2A 监听：非浏览器调用方（JSON、无 Origin）放行 —— 兼容性硬约束", () => {
  // curl / Go 桥 / a2a_call 都长这样。校验若把它们挡了，
  // 9902→19912 的整条派工链路当场断。
  assert.equal(rejectForgedRequest(req({ headers: { "content-type": "application/json" } })), undefined);
  assert.equal(
    rejectForgedRequest(req({ headers: { "content-type": "application/json; charset=utf-8" } })),
    undefined,
  );
  assert.equal(
    rejectForgedRequest(
      req({
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1:19912",
          "sec-fetch-site": "same-origin",
        },
      }),
    ),
    undefined,
  );
  // 跨机调用方的 Host 不是回环，但这不归这道闸判 —— 授权靠 token。
  // 若这里改成「Origin 必须回环且 Host 必须回环」，所有跨机对端会一起挂。
  // （地址用 RFC 5737 的 TEST-NET-1，纯文档保留段，不代表任何真实主机。）
  assert.equal(
    rejectForgedRequest(
      req({ headers: { "content-type": "application/json", origin: "http://192.0.2.10:9912" } }),
    )?.status,
    403,
  );
});

t("A2A 监听 CSRF：GET 不要求 content-type（health / agent-card 不能被挡）", () => {
  assert.equal(rejectForgedRequest(req({ method: "GET" })), undefined);
  assert.equal(rejectForgedRequest({ method: "GET", headers: {} }), undefined);
});

t("A2A 监听：缺 headers 字段不抛（畸形请求只能被拒，不能让进程崩）", () => {
  assert.equal(rejectForgedRequest({ method: "POST" }).status, 415);
  // 没有 method 的对象不是写请求，与 GET 同路径放行；关键是它不能抛。
  assert.equal(rejectForgedRequest({}), undefined);
});

// ── 两份实现必须同判：环依赖导致不能共用，改由断言钉住 ───────────────────
// a2a-server.js 不能 import index.js（index.js 已 import 它），所以规则是
// 复制的。复制就会漂 —— 除非有断言逐例比对。

t("一致性：/x 与 A2A 监听对同一批请求给出同样的判决", () => {
  const cases = [
    { headers: { "content-type": "text/plain" } },
    { headers: {} },
    { headers: { "content-type": "application/json" } },
    { headers: { "content-type": "application/json; charset=utf-8" } },
    { headers: { "content-type": "application/json", origin: "https://evil.example" } },
    { headers: { "content-type": "application/json", origin: "null" } },
    { headers: { "content-type": "application/json", origin: "http://127.0.0.1:3080" } },
    { headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" } },
    { headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" } },
    { headers: { "content-type": "application/json", "sec-fetch-site": "none" } },
    { headers: { "content-type": "application/json", "sec-fetch-site": "same-site" } },
    { headers: { "content-type": "application/json", origin: "http://localhost:3080" } },
    { headers: { "content-type": "application/json", origin: "http://[::1]:3080" } },
    { headers: { "content-type": "application/json", origin: "null" } },
    { method: "GET", headers: {} },
    { method: "PUT", headers: { "content-type": "text/plain" } },
    { method: "PATCH", headers: { "content-type": "application/json" } },
  ];
  for (const fields of cases) {
    const a = rejectForeignRequest(req(fields));
    const b = rejectForgedRequest(req(fields));
    assert.equal(a?.status ?? "allow", b?.status ?? "allow", JSON.stringify(fields));
  }
});

// 0.9.2 安全修复（R1）：/x 侧的 content-type 判据原先读**原始头**
// （`String(...).toLowerCase().includes("application/json")`），而浏览器判
// CORS「简单请求」只看第一个分号之前的 essence。于是
// `content-type: text/plain; x="application/json"` 在浏览器眼里是 text/plain
// （免预检，跨站页面直接发得出去），在旧代码眼里却是 JSON（放行）。
// `POST /x/headless` 配 `permission: danger-full-access` 就是本机代码执行。
// 这条断言要求**两条守卫**给出同一个 415，口径统一才算修好。
t("CSRF 回归：参数里塞 application/json 的伪装类型，两条守卫都判非 JSON（415）", () => {
  for (const type of [
    'text/plain; x="application/json"',
    'text/plain; charset="application/json"',
    'application/x-www-form-urlencoded; x="application/json"',
  ]) {
    const fields = { headers: { "content-type": type } };
    assert.equal(rejectForeignRequest(req(fields))?.status, 415, "/x 守卫必须拒：" + type);
    assert.equal(rejectForgedRequest(req(fields))?.status, 415, "A2A 守卫必须拒：" + type);
  }
});

// 这一族曾经是**刻意保留的差异**（a2a 按 essence 判、/x 仍按子串判），
// 0.9.2 把 /x 修到同口径后差异消失，断言随之改成「同判」。
// 判据没有放宽：这条从「a2a 更严」收紧成「两边都拒」。
t("两处同判：参数里塞 application/json 时都拒（0.9.2 起没有已知差异）", () => {
  const fields = { headers: { "content-type": 'text/plain; charset="application/json"' } };
  assert.equal(rejectForeignRequest(req(fields))?.status, 415, "/x 侧必须拒");
  assert.equal(rejectForgedRequest(req(fields))?.status, 415, "a2a 侧必须拒");
});

t("一致性：两处回环判定同判（同一批 host 字符串）", () => {
  const hosts = ["127.0.0.1:3080", "localhost:3080", "[::1]:3080", "[::ffff:127.0.0.1]:3080", "evil.com", "[::2]:3080", "127.0.0.1.evil.com", ""];
  for (const host of hosts) {
    assert.equal(a2aIsLoopbackHost(host), isLoopbackHost(host), host);
  }
});

finish();
