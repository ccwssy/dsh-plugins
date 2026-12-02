/**
 * systemd supervision facts (Linux).
 *
 * Extracted from index.js so the platform branches stop sharing one file: the
 * Linux path only ever answers "which unit will bring me back", and the Windows
 * path only ever answers "which shell executable do I belong to". Keeping them
 * in one module meant every Windows fix had to be read past the systemd code
 * and vice versa.
 *
 * @author 喵
 */
import { readFileSync } from "node:fs";

/**
 * The systemd unit this process runs under, or undefined when nothing will
 * relaunch it. The restart endpoint kills the process, so it must first know
 * that something will bring it back — a bare `dsh web` in a terminal would
 * simply be gone.
 *
 * @param options - Overridable platform/env facts; defaults to the live process.
 */
export function serviceUnit(options = {}) {
  const platform = typeof options === "string" ? options : (options.platform ?? process.platform);
  const env = typeof options === "string" ? process.env : (options.env ?? process.env);
  if (platform !== "linux") return void 0;
  if (env.INVOCATION_ID === void 0) return void 0;
  let cgroup;
  try {
    cgroup = typeof options === "string" || options.cgroup === void 0
      ? readFileSync("/proc/self/cgroup", "utf8")
      : options.cgroup;
  } catch {
    return void 0;
  }
  // The innermost unit wins: the path also names the user manager
  // (user@1000.service) and every slice in between.
  const units = [...String(cgroup).matchAll(/([\w@.\-]+\.service)/g)];
  const unit = units.length === 0 ? void 0 : units[units.length - 1][1];
  // A process merely STARTED BY some other service (an agent shell running
  // `dsh web` inside hermes-gateway.service) is not supervised: that unit
  // never relaunches it. Only a unit that is about dsh counts.
  if (unit === void 0 || !/dsh/i.test(unit)) return void 0;
  return unit;
}
