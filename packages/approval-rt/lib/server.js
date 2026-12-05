/**
 * **0.1.0 的独立监听在这里退役。**
 *
 * 这个文件在 0.1.0 里是一个完整的 HTTP 服务端：`createServer`、Bearer
 * 校验、伪造闸、路由表、请求体读取全在里面，绑一个自选端口（README 示例
 * 19913）。用户否决了那个设计 ——「为什么要开那么多端口」—— 0.2.0 起审批面
 * 改挂 `dsh-web-submit` 的独立监听（19912）作为 `/approvals` 前缀，鉴权与
 * 伪造闸直接用那台监听已有的那一份（R1/R2）。
 *
 * 因此这里**不再有任何监听、鉴权或请求处理代码**：
 *
 *   - `createServer` / `listen` / `listenPort` / `token` 随 0.1.0 一起删除；
 *   - `authorizeRequest` / `rejectForgedRequest` / `constantTimeEqual` 也删除：
 *     它们现在只有一份实现，在 `dsh-web-submit/a2a-server.js` 里；
 *   - 「登记表 → 状态码」的翻译搬到了 {@link ./registry.js}。
 *
 * 文件本身保留为**退役 shim**（本机沙箱不允许删除仓库文件），只为让 0.1.0
 * 的 `import { statusForError } from '<pkg>/server'` 仍能解析到同一个函数。
 * 它没有任何执行路径：`createServer` 一次都不会被调用。
 *
 * @author 小鱼2
 */
export { statusForError } from './registry.js';
