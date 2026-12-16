/**
 * dsh-dispatch-hub — 宿主 dsh 版本探测。
 *
 * 0.9.3 从 index.js 原样搬出。为什么需要别名清单：打包版 Desktop 根本没有
 * `@deepseek-ai/dsh` 这个包，CLI 以别的名字塞在 `app.asar` 里，从入口点向上
 * 走只会遇到这些名字。没有它们，`detectDshVersion()` 在 Desktop 上返回
 * undefined，`health.dshVersion`/`compatible` 变 null，运行时版本门静默失效。
 *
 * index.js 仍然 re-export 这些名字，外部导入路径（含单测）不变。
 *
 * 注意：`import.meta.resolve` 现在以本文件（lib/）为基准向上找 node_modules，
 * 与原先以包根为基准是同一条目录链（lib/ 的父目录就是包根），解析结果一致。
 *
 * @author 小鱼2
 */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseVersion } from "./compare.js";

function readManifest(file) {
  try {
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    return typeof manifest.version === "string" ? manifest : void 0;
  } catch {
    return void 0;
  }
}

/**
 * Package names that ship the same dsh release as `@deepseek-ai/dsh`.
 *
 * A packaged Desktop build has no `@deepseek-ai/dsh` package at all: the CLI is
 * vendored into `app.asar` under other names. Measured on PC106 (0.2.2-rc.5),
 * walking up from the host entry point finds exactly these, all stamped with
 * the CLI version:
 *
 *   .../app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/package.json
 *   .../app.asar/dsh/package.json          -> @deepseek-ai/dsh-desktop-runtime
 *   .../app.asar/package.json              -> @deepseek-ai/dsh-desktop
 *
 * Without them `detectDshVersion()` returns undefined on Desktop, which makes
 * `health.dshVersion`/`compatible` null and silently disables the runtime
 * version gate — the plugin looks fine while the supported-range check never
 * runs.
 */
export const DSH_ALIAS_PACKAGES = Object.freeze([
  "@deepseek-ai/dsh",
  "@deepseek-ai/dsh-desktop-runtime",
  "@deepseek-ai/dsh-desktop",
  "@deepseek-ai/dsh-desktop-host",
]);

/** Does this manifest belong to the dsh distribution (CLI or Desktop wrapper)? */
export function isDshManifest(manifest) {
  return manifest !== void 0 && DSH_ALIAS_PACKAGES.includes(manifest.name);
}

/**
 * Best-effort host dsh version. `DSH_VERSION` wins (containers, Desktop);
 * otherwise walk up from the launching entry point (the npm/pnpm `dsh` shim
 * resolves into `<...>/@deepseek-ai/dsh/lib/bin.js`), then try package
 * resolution. undefined means unknown — callers must not block on it.
 *
 * A packaged Desktop is the case that needs the alias list: its entry point is
 * inside `app.asar` and no `@deepseek-ai/dsh` exists to be found.
 */
export function detectDshVersion() {
  const fromEnv = process.env.DSH_VERSION;
  if (typeof fromEnv === "string" && parseVersion(fromEnv) !== void 0) return fromEnv.trim();

  const starts = [];
  const entry = process.argv[1];
  if (typeof entry === "string" && entry !== "") {
    try {
      starts.push(realpathSync(entry));
    } catch {
      starts.push(entry);
    }
  }
  for (const start of starts) {
    const found = walkUpFrom(start);
    if (found !== void 0) return found;
  }
  return resolveFromPackages();
}

/** Walk up at most 8 parents from one entry point looking for a dsh manifest. */
function walkUpFrom(start) {
  let dir = dirname(start);
  for (let depth = 0; depth < 8; depth += 1) {
    const manifest = readManifest(join(dir, "package.json"));
    // Desktop puts `dsh-desktop-runtime` four levels up, so the walk is one
    // step deeper than the CLI-only case used to need.
    if (isDshManifest(manifest) && parseVersion(manifest.version) !== void 0) return manifest.version;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return void 0;
}

/** Package-resolution fallback: a profile install need not sit above the entry point. */
function resolveFromPackages() {
  for (const specifier of ["@deepseek-ai/dsh/package.json", "@deepseek-ai/dsh-desktop-runtime/package.json"]) {
    try {
      const resolved = import.meta.resolve?.(specifier);
      if (typeof resolved === "string" && resolved.startsWith("file:")) {
        const manifest = readManifest(decodeURIComponent(new URL(resolved).pathname));
        if (isDshManifest(manifest) && parseVersion(manifest.version) !== void 0) return manifest.version;
      }
    } catch {
      // not resolvable from a profile install — try the next candidate
    }
  }
  return void 0;
}
