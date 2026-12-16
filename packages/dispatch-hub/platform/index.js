/**
 * Supervision facts — the single entry point index.js talks to.
 *
 * Two questions decide whether the restart endpoint can work at all:
 *   - Linux: is this process inside a systemd unit that will relaunch it?
 *   - Windows: is this process the Desktop shell's own host child?
 *
 * Both live in their own module; this file only combines them, so callers never
 * have to know which platform they are on.
 *
 * @author 喵
 */
import { desktopShellExe } from "./windows.js";
import { serviceUnit } from "./systemd.js";

/**
 * How a restart of this process is carried out:
 * - `systemd`  — Linux service unit; exit 75 trips `Restart=on-failure`.
 * - `desktop`  — Desktop shell child; a detached helper kills the whole shell
 *                and relaunches it (the only path that does not pop the
 *                shell's fatal-error dialog).
 * - `none`     — nothing supervises this process; restarting it by hand is the
 *                only option.
 *
 * @param options - Platform facts forwarded to {@link serviceUnit} and
 *   {@link desktopShellExe}; omit for the live process.
 */
export function restartSupervision(options = {}) {
  // 完整转交：serviceUnit 支持 cgroup / env 注入（测试要靠它模拟不同 cgroup），
  // 早前只传了 platform 字符串，把 cgroup 和 env 全丢了 —— 结果这个函数的
  // @param 文档在撒谎，测试也无法在不碰真 /proc 的前提下验证 systemd 判定。
  const unit = serviceUnit(options);
  if (unit !== void 0) return { mode: "systemd", unit };
  const exe = desktopShellExe(options);
  if (exe !== void 0) return { mode: "desktop", unit: "desktop", exe };
  return { mode: "none", unit: void 0 };
}

export { desktopShellExe, restartSpawnOptions, spawnDesktopRestart } from "./windows.js";
export { serviceUnit } from "./systemd.js";
export {
  REGISTRY_DIRNAME,
  HEARTBEAT_MS,
  STALE_AFTER_MS,
  registryDir,
  instanceRecord,
  entryFileName,
  publishInstance,
  withdrawInstance,
  readInstances,
  pickInstance,
  pruneDeadInstances,
} from "./registry.js";
