/**
 * 版本号唯一来源：本包自己的 manifest。
 *
 * 不做硬编码 —— 升级只改 package.json，代码和 health 应答自动跟随。
 *
 * @author 小鱼2
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 读本包 `package.json` 的 version。
 *
 * 读失败回 `"0.0.0"` 而不是抛错：版本号是诊断信息，不该让插件挂载失败。
 *
 * @returns 版本字符串。
 */
export function pluginVersion() {
    try {
        const here = dirname(fileURLToPath(import.meta.url));
        const manifest = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
        return typeof manifest.version === 'string' ? manifest.version : '0.0.0';
    } catch {
        return '0.0.0';
    }
}
