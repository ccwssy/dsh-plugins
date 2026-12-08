#!/usr/bin/env node
/**
 * LSP 强判据探活 —— 真实跑一次 `textDocument/definition`，断言返回行号
 * 等于 fixture 里写死的 TARGET_LINE。
 *
 * 为什么不用弱判据：`--version` 有输出只证明进程能 spawn，不证明 server
 * 能索引工作区。一个「能启动但索引不工作」的 server 比不挂更差 —— 模型
 * 每次调用都吃一次失败的请求/响应往返。所以验收口径是「真拿到定义位置」。
 *
 * 为什么断言行号而不是非空：server 把定义跳回引用自身那一行、或跳到同名
 * import 行，同样返回非空。只有固定行号能拦住这类假通过。
 *
 * 用法：
 *   node scripts/lsp-probe.mjs            # 跑全部语言
 *   node scripts/lsp-probe.mjs py ts      # 只跑指定语言
 *
 * 退出码：0 = 全部通过；1 = 有任一语言失败（含 server 缺失）。
 * 这是**部署期**探活，不是运行时探活：跑一次，把结果写进部署报告，
 * 会话启动时不重复跑。
 */

import { execFileSync, spawn } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const FIXTURES = join(ROOT, 'test', 'fixtures')

/**
 * Locate the `tsserver.js` the TS server should use.
 *
 * The package installs no dependencies on purpose, so there is no local
 * `typescript` for the server to find — and it refuses to start without one:
 * "Could not find a valid TypeScript installation". Resolving the global
 * install keeps the package dependency-free while still letting the probe run.
 *
 * NOTHING HERE IS HARD-CODED: `<command> -g root` is asked at run time, so the
 * probe works on any machine whose npm global prefix differs. The literal path
 * this replaced would have made the file deployment-specific, which the package
 * forbids.
 * @returns an absolute path to tsserver.js, or undefined to let the server decide.
 */
function tsserverPath() {
  for (const [command, args] of [['npm', ['root', '-g']], ['pnpm', ['root', '-g']]]) {
    try {
      const root = execFileSync(command, args, { encoding: 'utf8', timeout: 20000, shell: process.platform === 'win32' }).trim()
      if (root === '') continue
      const candidate = join(root, 'typescript', 'lib', 'tsserver.js')
      try {
        readFileSync(candidate)
        return candidate
      } catch {
        // Installed elsewhere; try the next resolver.
      }
    } catch {
      // Command absent or failed; try the next resolver.
    }
  }
  return undefined
}

/**
 * 每种语言：server 的裸命令名（不写绝对路径，交给 PATH 解析）、
 * 语言 id、fixture 文件、以及断言用的期望行号与目标列。
 *
 * 行列都是 **0-based**（LSP 协议口径），与 fixture 里注释的 1-based 相差 1。
 */
const LANGUAGES = {
  py: {
    command: 'pyright-langserver',
    args: ['--stdio'],
    languageId: 'python',
    file: join(FIXTURES, 'py', 'target.py'),
    // `return target()` 这一行（0-based），列指向 `target` 这个词的起点。
    from: { line: 22, character: 11 },
    // `def target():` 所在行（0-based）。
    expectLine: 15,
    expectName: 'target',
  },
  ts: {
    command: 'typescript-language-server',
    args: ['--stdio'],
    languageId: 'typescript',
    file: join(FIXTURES, 'ts', 'target.ts'),
    // `  return target();` 这一行（0-based），列指向 `target`。
    from: { line: 16, character: 9 },
    expectLine: 9,
    expectName: 'target',
    // tsserver resolves `typescript` from the workspace, and this package is
    // deliberately dependency-free — so no local install exists to find. Point
    // it at the global one instead of adding a dependency the package does not
    // otherwise want.
    initializationOptions: { tsserver: { path: tsserverPath() } },
  },
  go: {
    command: 'gopls',
    args: [],
    languageId: 'go',
    file: join(FIXTURES, 'go', 'target.go'),
    // `	return target()` 这一行（0-based），列指向 `target`。
    from: { line: 19, character: 9 },
    expectLine: 14,
    expectName: 'target',
  },
}

/** 一条最小的 LSP 客户端：framing + 请求/响应配对 + 通知。 */
class LspClient {
  constructor(command, args, cwd) {
    this.nextId = 1
    this.pending = new Map()
    this.buffer = Buffer.alloc(0)
    // npm 全局 bin 在 win32 上是 `.cmd` 包装脚本，Node 的 spawn 不带 shell
    // 解析不了它（ENOENT）。这是 Windows 上的既成事实，也是部署 profile 里
    // 写裸命令名时最容易踩的一步：spawn 侧必须能过 shell 或写 .cmd。
    this.process = spawn(command, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    })
    this.stderr = ''
    this.process.stdout.on('data', chunk => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      this.drain()
    })
    this.process.stderr.on('data', chunk => {
      this.stderr += chunk.toString('utf8')
    })
    this.process.on('error', error => {
      this.stderr += `spawn error: ${error.message}`
    })
  }

  /** 按 Content-Length 切帧；半包留在 buffer 里等下次。 */
  drain() {
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const header = this.buffer.subarray(0, headerEnd).toString('ascii')
      const match = /Content-Length:\s*(\d+)/i.exec(header)
      if (match === null) return
      const length = Number(match[1])
      const start = headerEnd + 4
      if (this.buffer.length < start + length) return
      const body = this.buffer.subarray(start, start + length).toString('utf8')
      this.buffer = this.buffer.subarray(start + length)
      let message
      try {
        message = JSON.parse(body)
      } catch {
        continue
      }
      this.settle(message)
    }
  }

  settle(message) {
    if (message.id === undefined) return
    const entry = this.pending.get(message.id)
    if (entry === undefined) return
    this.pending.delete(message.id)
    if (message.error !== undefined) entry.reject(new Error(JSON.stringify(message.error)))
    else entry.resolve(message.result)
  }

  write(message) {
    const body = JSON.stringify(message)
    this.process.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }

  request(method, params) {
    const id = this.nextId++
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej })
      this.write({ jsonrpc: '2.0', id, method, params })
      setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        rej(new Error(`${method} timed out`))
      }, 45000)
    })
  }

  notify(method, params) {
    this.write({ jsonrpc: '2.0', method, params })
  }

  close() {
    try {
      this.process.kill()
    } catch {
      // A dead child is not a probe failure.
    }
  }
}

/**
 * Stage one fixture set into a local temporary directory.
 *
 * WHY THIS IS NOT OPTIONAL ON WINDOWS: every LSP server here resolves its
 * workspace relative to the process working directory, and `cmd.exe` — which
 * the npm `.cmd` wrappers all go through — REFUSES a UNC working directory,
 * silently falling back to `C:\Windows`. The server then reports "no package
 * metadata" (gopls) or "could not find a valid TypeScript installation"
 * (tsserver) while the probe is working perfectly well. Copying the fixture to
 * a real local path removes the whole class of failure and makes the probe
 * behave identically from a network checkout and a local one.
 *
 * The copy is per-run and removed afterwards; nothing is written into the repo.
 * @param key - language key.
 * @returns the staged directory containing the fixture files.
 */
function stageFixture(key) {
  const source = join(FIXTURES, key)
  const target = join(mkdtempSync(join(tmpdir(), `dsh-lsp-${key}-`)), key)
  cpSync(source, target, { recursive: true })
  return target
}

/** 把一个语言跑完；返回一行人类可读的结论。 */
async function probeLanguage(key) {
  const spec = LANGUAGES[key]
  const cwd = stageFixture(key)
  const fileName = basename(spec.file)
  const localFile = join(cwd, fileName)
  const text = readFileSync(localFile, 'utf8')
  // pathToFileURL handles both the drive-letter form and a UNC share. Hand-built
  // `file:///` + backslash replacement produces `file:////server/share/...`
  // for a UNC checkout, which servers reject outright:
  // "If a URI does not contain an authority component, then the path cannot
  // begin with two slash characters".
  const uri = pathToFileURL(localFile).href
  const client = new LspClient(spec.command, spec.args, cwd)
  try {
    await client.request('initialize', {
      processId: process.pid,
      rootUri: pathToFileURL(join(cwd, '.')).href,
      capabilities: { textDocument: { definition: {} } },
      workspaceFolders: null,
      initializationOptions: spec.initializationOptions ?? {},
    })
    client.notify('initialized', {})

    // 每类 server 都要先被告知文档内容，definition 才有依据。
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: spec.languageId, version: 1, text },
    })

    // 索引是异步的：gopls / tsserver 首次可能尚未就绪，给一个短暂等待，
    // 但不无限重试（运行时探活不该反复烧时间）。
    await new Promise(r => setTimeout(r, key === 'go' ? 3000 : 1200))

    const result = await client.request('textDocument/definition', {
      textDocument: { uri },
      position: spec.from,
    })
    const locations = Array.isArray(result) ? result : result == null ? [] : [result]
    if (locations.length === 0) {
      return { ok: false, detail: 'goToDefinition 返回空（server 起来了但索引未工作）' }
    }
    const first = locations[0]
    const line = first.range?.start?.line
    if (line !== spec.expectLine) {
      return { ok: false, detail: `行号不符：期望 ${spec.expectLine}，实际 ${line}（可能是跳回引用自身）` }
    }
    return { ok: true, detail: `goToDefinition -> 第 ${line} 行` }
  } catch (error) {
    const stderr = client.stderr.trim().split(/\r?\n/).slice(-2).join(' | ')
    return { ok: false, detail: `${error.message}${stderr === '' ? '' : ` [stderr: ${stderr}]`}` }
  } finally {
    client.close()
    // A server that just lost its stdin may still hold handles on its cwd for a
    // few hundred milliseconds; deleting immediately raises EPERM on Windows.
    // Cleanup must never mask the probe result, so failure here is swallowed —
    // a leftover temp directory is a far smaller problem than a probe that
    // reports nothing.
    await new Promise(r => setTimeout(r, 400))
    try {
      rmSync(dirname(cwd), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      // Best effort: the OS temp root reclaims it later.
    }
  }
}

const requested = process.argv.slice(2).filter(arg => !arg.startsWith('-'))
const keys = requested.length === 0 ? Object.keys(LANGUAGES) : requested

let failed = 0
for (const key of keys) {
  const spec = LANGUAGES[key]
  if (spec === undefined) {
    console.log(`SKIP  ${key}（未知语言）`)
    failed += 1
    continue
  }
  const result = await probeLanguage(key)
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${key.padEnd(3)} ${spec.command.padEnd(26)} ${result.detail}`)
  if (!result.ok) failed += 1
}

console.log(`\n${keys.length - failed}/${keys.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
