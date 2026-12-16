/**
 * dsh-dispatch-hub — Client 半（Web）
 *
 * 0.7.0 起插件只走 api 通道（进程内 `/api` + 由启动令牌换来的签名 Cookie），
 * 所以「设置 → 通用设置」里不再有「headless 通道」选择行。原因是那一行存在
 * 的唯一意义就是三档择一：只剩一档还能点，用户点了也不会改变任何行为，比没有
 * 这一行更糟。重启动作本身仍然需要，已由侧边栏底部的「重启 DSH」按钮承担。
 *
 * 约束：本文件是宿主直接装载的零构建产物（window.__ModuleLoader__.load），只
 * require 平台表内的 'react'；不 require 任何 Harness Client 包，控件按插件
 * 开发规范的 UI 规则自绘，颜色/圆角只用 `--dsw-alias-*` token。
 */
window.__ModuleLoader__.load({
  id: 'dsh-dispatch-hub',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const STYLE_ID = 'dsh-dispatch-hub-settings-css'

    /** 桌面版（Windows 壳）整壳重启后的提示：端口随机，旧页面无法自行回来。 */
    const DESKTOP_RESTART_NOTE = '桌面版正在重启，端口会变；请等桌面窗口重开后重新打开页面'

    /** 复刻相邻控件的样式（只保留 --dsw-alias-* token）。 */
    const CSS = [
      // ── 侧边栏底部「重启 DSH」按钮（参考 dsh-web-restart 的 UX）──
      '.dws-rb{flex:none;align-items:center;width:100%;height:49px;color:var(--dsw-alias-label-primary);cursor:pointer;background:transparent;border:none;border-radius:12px;gap:8px;padding:0 8px 0 6px;font-family:inherit;font-size:14px;display:inline-flex;overflow:hidden;position:relative}',
      '.dws-rb:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.dws-rb--armed{color:var(--dsw-alias-state-error-primary)}',
      '.dws-rb--armed .dws-rb__icon{animation:dws-rb-pulse .55s ease-in-out infinite alternate}',
      '@keyframes dws-rb-pulse{from{opacity:.35}to{opacity:1}}',
      '.dws-rb--armed:hover{background:var(--dsw-alias-state-error-primary);color:#fff}',
      '.dws-rb--rail{width:36px;height:36px;border-radius:50%;justify-content:center;gap:0;padding:0}',
      '.dws-rb__label{text-overflow:ellipsis;white-space:nowrap;min-width:0;overflow:hidden}',
      '.dws-dot{flex:none;width:8px;height:8px;border-radius:50%;display:inline-block;background:var(--dsw-alias-label-tertiary)}',
      '.dws-dot--ok{background:#22c55e;box-shadow:0 0 4px rgba(34,197,94,.6)}',
      '.dws-dot--down{background:#ef4444;box-shadow:0 0 4px rgba(239,68,68,.6)}',
      '.dws-dot--unknown{background:var(--dsw-alias-label-tertiary)}',
      '.dws-rb--rail .dws-dot{position:absolute;top:2px;right:2px;width:7px;height:7px}',
      '.dws-rb__status{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:16px;white-space:nowrap}',
    ].join('')

    /** 注入行样式（幂等：同一标签只插一次）。 */
    function ensureStyles() {
      if (typeof document === 'undefined') return
      if (document.querySelector('style[data-plugin-css="' + STYLE_ID + '"]') !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-dispatch-hub'
      tag.dataset.pluginCss = STYLE_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    /** 等重启后的实例回来：轮询 health 直到 200，超时返回 false。 */
    async function waitForHealth() {
      const deadline = Date.now() + 60000
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1200))
        try {
          const res = await fetch('/x/headless/health', { cache: 'no-store' })
          if (res.ok) return true
        } catch {
          // 进程退出期间连接会被拒，继续等。
        }
      }
      return false
    }

    /**
     * 提交重启请求。
     * @returns `{ error }` 非空即失败；成功时带回 host 侧的重启模式。
     */
    async function postRestart() {
      try {
        const res = await fetch('/x/headless/restart', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
        const body = await res.json().catch(() => ({}))
        if (res.status === 202) {
          return {
            error: null,
            mode: typeof body?.mode === 'string' ? body.mode : 'systemd',
            // Windows 桌面版的 web 端口每次启动随机，重启后旧 URL 不再应答。
            portMayChange: body?.portMayChange === true,
            // 助手没排上计划任务 = 什么都不会发生，必须当失败处理。
            scheduled: body?.scheduled !== false,
          }
        }
        return { error: body?.error || '重启被拒绝（HTTP ' + res.status + '）', mode: null, portMayChange: false, scheduled: false }
      } catch {
        return { error: '重启请求发送失败', mode: null, portMayChange: false, scheduled: false }
      }
    }

    /** 重启图标（refresh-cw，path 取自参考实现 dsh-web-restart）。 */
    function refreshIcon() {
      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          className: 'dws-rb__icon',
        },
        h('path', { d: 'M23 4v6h-6' }),
        h('path', { d: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' }),
      )
    }

    /** 相位 → 按钮文字；未列出的相位（idle）走默认文案。 */
    const PHASE_LABEL = { sending: '重启中…', done: '已触发', error: '失败', arming: '确认重启？' }
    /** 探活结果 → 状态文案／状态点修饰类。 */
    const HEALTH_TEXT = { ok: 'dsh 在线', down: 'dsh 离线' }
    const HEALTH_DOT = { ok: ' dws-dot--ok', down: ' dws-dot--down' }
    /** 需要高亮成「武装态」的相位。 */
    const ARMED_PHASES = new Set(['arming', 'sending', 'done'])

    /** 按钮文字：按相位查表，未知相位用默认文案。 */
    function phaseLabel(phase) {
      return PHASE_LABEL[phase] ?? '重启 DSH'
    }

    /** 悬停提示：执行中的 message 优先，否则按相位。 */
    function phaseTitle(message, phase) {
      if (message !== '') return message
      return phase === 'arming'
        ? '再点一次确认重启（4 秒内）'
        : '点击后需再点一次确认；进程退出由托管方拉起（Linux systemd / Windows 桌面版整壳重启，端口会变）'
    }

    /**
     * 侧边栏底部「重启 DSH」按钮：单击即触发（host 侧拒绝「有任务在跑」与「非 systemd 托管」），
     * 右侧一个 5 秒轮询的在线状态点。
     * @param props - slot props（`wide` 决定展开态还是收起态）。
     */
    function SidebarRestartButton({ wide }) {
      const [phase, setPhase] = useState('idle')
      const [message, setMessage] = useState('')
      const [health, setHealth] = useState('checking')
      /** 二次确认的武装计时器：4 秒内没有再点就回落到 idle。 */
      const armTimer = useRef(null)

      // 卸载时清掉武装计时器，避免组件销毁后仍 setState。
      useEffect(() => () => {
        if (armTimer.current !== null) clearTimeout(armTimer.current)
      }, [])

      // 每 5 秒探一次 /x/headless/health：fetch 失败或非 200 视为离线。
      useEffect(() => {
        let alive = true
        const check = () => {
          fetch('/x/headless/health', { cache: 'no-store' })
            .then((res) => {
              if (alive) setHealth(res.ok ? 'ok' : 'down')
            })
            .catch(() => {
              if (alive) setHealth('down')
            })
        }
        check()
        const timer = setInterval(check, 5000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])

      const click = async () => {
        if (phase === 'sending' || phase === 'done') return
        // 左下角极易误触：第一下只武装，4 秒内第二下才真正重启。
        if (phase !== 'arming') {
          setPhase('arming')
          setMessage('')
          armTimer.current = setTimeout(() => setPhase('idle'), 4000)
          return
        }
        if (armTimer.current !== null) clearTimeout(armTimer.current)
        setPhase('sending')
        setMessage('')
        const outcome = await postRestart()
        if (outcome.error !== null) {
          setPhase('error')
          setMessage(outcome.error)
          return
        }
        if (!outcome.scheduled) {
          setPhase('error')
          setMessage('重启未能启动（助手计划任务没排上），本进程没被动过')
          return
        }
        if (outcome.portMayChange) {
          // 桌面版整壳重启、端口随机：旧页面轮询必然超时，直接给人工提示。
          setPhase('done')
          setMessage(DESKTOP_RESTART_NOTE)
          return
        }
        setPhase('done')
        setMessage('重启中，页面会自动刷新')
        if (await waitForHealth()) window.location.reload()
        else {
          setPhase('error')
          setMessage('60 秒内没回来，请手动刷新页面')
        }
      }

      const label = phaseLabel(phase)
      const title = phaseTitle(message, phase)
      const statusText = HEALTH_TEXT[health] ?? '检测中…'
      const dotClass = 'dws-dot' + (HEALTH_DOT[health] ?? ' dws-dot--unknown')
      const className =
        'dws-rb' +
        (wide === true ? '' : ' dws-rb--rail') +
        (ARMED_PHASES.has(phase) ? ' dws-rb--armed' : '')

      return h(
        'button',
        {
          type: 'button',
          className,
          title,
          'aria-label': '重启 dsh web',
          disabled: phase === 'sending',
          onClick: () => void click(),
        },
        refreshIcon(),
        wide === true ? h('span', { className: 'dws-rb__label' }, label) : null,
        wide === true ? h('span', { className: 'dws-rb__status' }, statusText) : null,
        h('span', { className: dotClass, title: statusText, 'aria-label': statusText }),
      )
    }

    return {
      inject: ['slots'],
      /**
       * 注册侧边栏重启按钮与样式。
       * @param ctx - client cordis 上下文。
       */
      apply(ctx) {
        ctx.effect(() => {
          ensureStyles()
          return () => {
            if (typeof document === 'undefined') return
            document.querySelector('style[data-plugin-css="' + STYLE_ID + '"]')?.remove()
          }
        }, 'dsh-dispatch-hub: sidebar styles')
        // 侧边栏底部：一键重启（UX 参考 1123762794/dsh-web-restart，重启动作走本插件的
        // /x/headless/restart + systemd，不依赖外部脚本）。
        //
        // 「设置 → 通用设置」不再有通道行：0.7.0 只走 api，单档选择器点了也不会
        // 改变行为，留着就是死 UI。
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            { name: 'sidebar.footer.action', id: 'headless-restart', order: -100, label: () => '重启 DSH' },
            SidebarRestartButton,
          ),
        )
      },
      /** 纯逻辑导出面：供单测锁定样式幂等。 */
      _internals: { ensureStyles },
    }
  },
})
