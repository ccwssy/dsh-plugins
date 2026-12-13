#!/usr/bin/env node
/**
 * 按 `packages/<pkg>/package.json` 的 `name@version` 创建并推送 tag。
 *
 * WHY: tag 是部署面的事实源——`github:` 依赖装的是 commit，不打 tag 就分不清某台机器
 * 装的是哪一版，也无法按版本回退（回退靠 `#<tag>&path:…` 钉 ref）。人工发版会漏，
 * 所以 push 到 main 后由 CI 自动补。
 *
 * 行为：
 *   - 只处理「远端还没有」的 tag；本地/远端已存在一律跳过（**绝不移动已发布的 tag**）。
 *   - `package.json` 的 `version` 必须与 `VERSION` 同值，否则直接失败（先修再发）。
 *   - 默认 dry-run；`--apply` 才真打真推。
 *   - 只能给当前 HEAD 的版本打 tag；跳过的中间版本由人工补（README「版本与发布」有命令）。
 *
 * 用法：
 *   node scripts/auto-tag.mjs            # 预览
 *   node scripts/auto-tag.mjs --apply    # 创建并逐个 push
 *
 * @author 喵
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const APPLY = process.argv.includes('--apply')
const REMOTE = process.env.AUTO_TAG_REMOTE || 'origin'
const root = dirname(dirname(fileURLToPath(import.meta.url)))

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function gitQuiet(args) {
  try {
    return git(args)
  } catch {
    return ''
  }
}

const packagesDir = join(root, 'packages')
const pkgs = readdirSync(packagesDir)
  .map(dir => ({ dir, manifest: join(packagesDir, dir, 'package.json') }))
  .filter(({ manifest }) => existsSync(manifest))
  .map(({ dir, manifest }) => {
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    if (!pkg.name || !pkg.version) {
      throw new Error(`${manifest} 缺 name 或 version`)
    }
    const versionFile = join(packagesDir, dir, 'VERSION')
    if (!existsSync(versionFile)) {
      throw new Error(`${dir} 缺 VERSION 文件`)
    }
    const fileVersion = readFileSync(versionFile, 'utf8').trim()
    if (fileVersion !== pkg.version) {
      throw new Error(`${dir}: package.json version=${pkg.version} 与 VERSION=${fileVersion} 不一致`)
    }
    if (/^v\d/.test(pkg.version)) {
      throw new Error(`${dir}: 版本号不得带 v 前缀（${pkg.version}）`)
    }
    return { dir, name: pkg.name, version: pkg.version, tag: `${pkg.name}@${pkg.version}` }
  })

const remoteTags = new Set(
  gitQuiet(['ls-remote', '--tags', REMOTE])
    .split('\n')
    .map(line => line.split('refs/tags/')[1])
    .filter(Boolean)
    .map(tag => tag.replace(/\^\{\}$/, '')),
)

const plan = pkgs.map(pkg => ({ ...pkg, exists: remoteTags.has(pkg.tag) }))
for (const pkg of plan) {
  console.log(`${pkg.exists ? '已存在' : '待创建'}  ${pkg.tag}`)
}

const todo = plan.filter(pkg => !pkg.exists)
if (todo.length === 0) {
  console.log('没有需要打 tag 的新版本')
  process.exit(0)
}
if (!APPLY) {
  console.log(`dry-run：${todo.length} 个 tag 未创建，加 --apply 执行`)
  process.exit(0)
}

const head = git(['rev-parse', 'HEAD'])
for (const pkg of todo) {
  if (gitQuiet(['rev-parse', '-q', '--verify', `refs/tags/${pkg.tag}`])) {
    console.log(`跳过（本地已存在，未推送）：${pkg.tag}`)
  } else {
    git(['tag', '-a', pkg.tag, '-m', `${pkg.name} ${pkg.version}`, head])
    console.log(`已创建：${pkg.tag} -> ${head.slice(0, 8)}`)
  }
  git(['push', REMOTE, `refs/tags/${pkg.tag}`])
  console.log(`已推送：${REMOTE} ${pkg.tag}`)
}
