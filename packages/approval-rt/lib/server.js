/**
 * dsh-approval-rt 的远程回填通道（独立 HTTP 监听）。
 *
 * 为什么另开监听，而不挂在 `ctx.webServer` 上：宿主那个 server 只绑回环
 * （桌面版绑 127.0.0.1 且端口随机），跨机的主控根本打不进来。这与
 * `dsh-web-submit` 的 `a2a-server.js` 是同一个理由，做法也保持一致。
 *
 * 只暴露 `/approvals` 前缀，其余路径一律 404 —— 这个端口上不存在 Web UI，
 * 也不存在 `/x` 家族。
 *
 * 鉴权：Bearer token。因为授权靠 token 而不是 Host 头，所以这里不做
 * `isLoopbackHost` 判断。另加一道 {@link rejectForgedRequest}：token 挡得住
 * 未授权调用方，但挡不住浏览器从任意网页发起的跨站简单请求。
 *
 * @author 小鱼2
 */
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import {
    DECISION_OUTCOMES,
    PendingError,
    describeRequest,
    describeSettled,
} from './pending.js';
import { pluginVersion } from './version.js';

/** 挂在路径前缀下的固定段。 */
export const APPROVALS_PREFIX = '/approvals';

/** 请求体上限：回填请求只有几个短字段，64 KiB 足够且不留放大口子。 */
const MAX_BODY_BYTES = 65_536;

/**
 * 常数时间字符串比较。
 *
 * 直接 `===` 会在首个不同字节短路，用回环延迟差可以逐字节猜 token。
 *
 * @param left - 收到的值。
 * @param right - 期望值。
 * @returns 是否相等（长度不同也不提前返回信息）。
 */
export function constantTimeEqual(left, right) {
    const a = Buffer.from(String(left));
    const b = Buffer.from(String(right));
    if (a.length !== b.length) {
        // 仍走一次比较，避免长度差异在时间上完全免费。
        timingSafeEqual(a, a);
        return false;
    }
    return timingSafeEqual(a, b);
}

/**
 * 从 `Authorization` 头取 Bearer token。
 * @param headers - 请求头。
 * @returns token 原文，缺失或格式不对时为空串。
 */
export function bearerToken(headers) {
    const raw = headers?.authorization;
    if (typeof raw !== 'string') return '';
    const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
    return match === null ? '' : match[1].trim();
}

/**
 * 校验一次请求的凭据。
 *
 * `expected` 为空一律拒绝 —— 运行期 token 被清空时这个面必须关掉，不能变成敞开。
 *
 * @param headers - 请求头。
 * @param expected - 进程当前持有的 token。
 * @returns 是否放行。
 */
export function authorizeRequest(headers, expected) {
    if (typeof expected !== 'string' || expected === '') return false;
    const provided = bearerToken(headers);
    if (provided === '') return false;
    return constantTimeEqual(provided, expected);
}

/**
 * 拒绝浏览器伪造的写请求。
 *
 * 浏览器跨站发一个 `text/plain` 的 POST 属于 CORS 简单请求：没有预检、
 * 也带不上 token。所以这里要求 JSON content-type，并对 `Origin` /
 * `Sec-Fetch-Site` 做身份判断。
 *
 * @param req - 传入请求。
 * @returns 允许时返回 undefined，否则返回要发的状态码与文案。
 */
export function rejectForgedRequest(req) {
    const method = String(req.method ?? '').toUpperCase();
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin !== '') {
        let host = '';
        try {
            host = new URL(origin).host;
        } catch {
            return { status: 403, error: 'cross-origin request refused' };
        }
        // 监听面按设计对外可达，跨源写一律拒绝：合法调用方是服务端程序，
        // 不会带 Origin。放行 "null" 等于放行沙箱 iframe 与 file:// 页面。
        if (host === '' || host === 'null') return { status: 403, error: 'cross-origin request refused' };
    }
    const site = req.headers['sec-fetch-site'];
    if (typeof site === 'string' && site !== '' && site !== 'same-origin' && site !== 'none') {
        return { status: 403, error: 'cross-site request refused' };
    }
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        const type = String(req.headers['content-type'] ?? '').toLowerCase();
        if (!type.includes('application/json')) {
            return { status: 415, error: 'content-type must be application/json' };
        }
    }
    return undefined;
}

/** 读一个 JSON 请求体，超限即断开。 */
export function readBody(req, maxBytes = MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
                reject(new Error('body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
            } catch (error) {
                reject(error);
            }
        });
        req.on('error', reject);
    });
}

/** 统一的 JSON 应答。 */
export function sendJson(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
}

/**
 * 把回填结果/失败翻译成 HTTP 应答。
 *
 * 404 = 未知请求；409 = 已收尾（含超时）；400 = outcome 非法。
 * 主控靠状态码 + `error.code` 判读，不依赖文案。
 */
export function statusForError(error) {
    if (!(error instanceof PendingError)) return 500;
    switch (error.code) {
        case 'approval-unknown':
            return 404;
        case 'approval-settled':
            return 409;
        case 'approval-invalid-outcome':
            return 400;
        default:
            return 500;
    }
}

/**
 * 起一个只服务审批面的监听。
 *
 * @param options.prefix - 路径前缀，默认 {@link APPROVALS_PREFIX}。
 * @param options.host - 绑定地址。
 * @param options.port - 绑定端口（0 = 让系统分配）。
 * @param options.token - `() => string`，每次请求时读当前 token（支持轮换）。
 * @param options.pending - {@link PendingApprovals} 实例。
 * @param options.logger - 日志接收者。
 * @returns 句柄：`{ prefix, host, port, close(), server }`。
 */
export function startApprovalServer(options = {}) {
    const prefix = normalizePrefix(options.prefix ?? APPROVALS_PREFIX);
    const host = typeof options.host === 'string' ? options.host : '0.0.0.0';
    const port = Number.isInteger(options.port) ? options.port : 0;
    const pending = options.pending;
    const logger = options.logger ?? console;
    if (pending === undefined || pending === null) throw new Error('startApprovalServer needs a pending registry');
    const readToken = typeof options.token === 'function' ? options.token : () => '';

    const warn = (message) => {
        try {
            logger?.warn?.('dsh-approval-rt: ' + message);
        } catch {
            // 日志不能影响请求处理
        }
    };

    /**
     * 路由表。每条 = `{ method, suffix, handle(payload) }`。
     * 新增接口只往这里加一行，鉴权与路径判定共用同一段代码。
     */
    const routes = [
        {
            method: 'GET',
            suffix: '',
            handle: async () => ({ status: 200, body: { ok: true, pending: pending.listPending(), ...pending.stats() } }),
        },
        {
            method: 'POST',
            suffix: '/decide',
            handle: async (payload) => {
                const id = typeof payload?.id === 'string' ? payload.id.trim() : '';
                if (id === '') return { status: 400, body: { ok: false, error: { code: 'approval-missing-id', message: 'body.id is required' } } };
                const outcome = payload?.outcome;
                try {
                    const record = pending.decide(id, outcome);
                    return { status: 200, body: { ok: true, approval: describeSettled(record) } };
                } catch (error) {
                    return {
                        status: statusForError(error),
                        body: {
                            ok: false,
                            error: {
                                code: error instanceof PendingError ? error.code : 'approval-internal',
                                message: String(error?.message ?? error),
                                outcome: error?.outcome ?? null,
                                decidedBy: error?.decidedBy ?? null,
                            },
                        },
                    };
                }
            },
        },
        {
            method: 'GET',
            suffix: '/health',
            handle: async () => ({
                status: 200,
                body: {
                    ok: true,
                    plugin: 'dsh-approval-rt',
                    listen: { host, port: server.address()?.port ?? port },
                    prefix,
                    outcomes: DECISION_OUTCOMES,
                    version: pluginVersion(),
                },
            }),
        },
    ];

    function matchRoute(method, path) {
        for (const route of routes) {
            if (route.method !== method) continue;
            if (path === prefix + route.suffix) return route;
        }
        return undefined;
    }

    const server = createServer((req, res) => {
        let path;
        try {
            path = new URL(req.url ?? '/', 'http://localhost').pathname;
        } catch {
            sendJson(res, 404, { ok: false, error: 'not found' });
            return;
        }
        // 健康检查先于鉴权：它只回进程活性与端口，不含任何会话/审批内容，
        // 监控必须能在没有密钥的情况下问「监听活着吗」。
        if (req.method === 'GET' && path === prefix + '/health') {
            Promise.resolve(routes[2].handle({})).then(({ status, body }) => sendJson(res, status, body));
            return;
        }
        const insidePrefix = path === prefix || path.startsWith(prefix + '/');
        if (!insidePrefix) {
            sendJson(res, 404, { ok: false, error: 'not found' });
            return;
        }
        let authorized = false;
        try {
            authorized = authorizeRequest(req.headers, readToken());
        } catch {
            authorized = false;
        }
        if (!authorized) {
            sendJson(res, 401, { ok: false, error: 'unauthorized' });
            return;
        }
        // 伪造闸放在鉴权之后：授权是更强的闸，先回 415/403 等于告诉
        // 未授权者什么样的头能过。
        const forged = rejectForgedRequest(req);
        if (forged !== undefined) {
            sendJson(res, forged.status, { ok: false, error: forged.error });
            return;
        }
        const route = matchRoute(req.method, path);
        if (route === undefined) {
            sendJson(res, 404, { ok: false, error: 'not found' });
            return;
        }
        const run = req.method === 'GET'
            ? Promise.resolve(route.handle({}))
            : readBody(req).then((payload) => route.handle(payload));
        run.then(({ status, body }) => sendJson(res, status, body)).catch((error) => {
            warn('route ' + path + ' failed: ' + String(error?.message ?? error));
            try {
                if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' });
                else if (!res.writableEnded) res.end();
            } catch {
                // 连接已经没了
            }
        });
    });

    let listenError = null;
    server.on('error', (error) => {
        listenError = error;
        warn('listener error on ' + host + ':' + port + ': ' + String(error?.message ?? error));
    });
    server.listen(port, host);

    return {
        prefix,
        host,
        get port() {
            return server.address()?.port ?? port;
        },
        get error() {
            return listenError;
        },
        close() {
            return new Promise((resolve) => {
                try {
                    server.close(() => resolve());
                    if (listenError !== null) resolve();
                } catch {
                    resolve();
                }
            });
        },
        server,
    };
}

/** 前缀写法收敛：必须以单个 `/` 开头，且不带尾斜杠。 */
export function normalizePrefix(prefix) {
    const trimmed = typeof prefix === 'string' ? prefix.trim() : '';
    const withSlash = trimmed === '' ? APPROVALS_PREFIX : trimmed.startsWith('/') ? trimmed : '/' + trimmed;
    return withSlash.replace(/\/+$/, '');
}

/** 供外部（如 web-submit 的 /x 面）复用的待决快照格式。 */
export function snapshotPending(pending) {
    return pending.listPending().map((item) => describeRequest(item));
}
