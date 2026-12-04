#!/usr/bin/env python3
"""prefixslim / A1 + A2 + A3 —— 从真实会话档案算「工具定义占用 ÷ 调用频次」。

口径（全部可复算，无一处手抄）：
  A1 占用：取会话档案里 `request/header.header.tools` 的裸 JSON。
           tok4 = ceil(len(JSON.stringify(tools)) / 4) + 4，即 dsh-token-meter
           的 estimateToolsTokens 口径（见 @deepseek-ai/dsh-token-meter
           lib/types/estimate.js）；单工具按同一密度摊 ceil(len/4)。
           tok3 = ceil(len/3)，即需求书那张表的口径（chars/3）。
  A2 频次：扫 ~/.dsh/sessions 全档，按首行 `session.agentPreset` 分桶；
           `tool/call` 与 `tool/ptc-dispatch` 都算一次调用（native / ptc 两种呈现）。
           「会话占比」= 至少调过一次该工具的会话数 / 有该预设的会话数。
  A3 比值：tok4 ÷ 会话占比（每会话摊到 1 次调用的定义成本）。

用法：
  python3 analyze.py --preset qingyu --surface auto --out a3.json
  --surface auto 取「最近一个 qingyu 会话的首请求工具面」作为占用基准。
"""
import argparse
import collections
import datetime
import json
import os
import subprocess
import sys

SESSIONS = os.path.expanduser(os.environ.get('DSH_HOME', os.path.expanduser('~/.dsh')) + '/sessions')


def read_events(path):
    try:
        out = subprocess.run(['zstd', '-dc', path], capture_output=True, timeout=180)
    except Exception:
        return []
    events = []
    for line in out.stdout.decode('utf-8', 'replace').splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except Exception:
            pass
    return events


def session_files():
    for cwd_dir in sorted(os.listdir(SESSIONS)):
        p = os.path.join(SESSIONS, cwd_dir)
        if not os.path.isdir(p):
            continue
        for s in sorted(os.listdir(p)):
            sp = os.path.join(p, s)
            if not os.path.isdir(sp):
                continue
            f = os.path.join(sp, 'session.v4.jsonl.zstd')
            if os.path.exists(f):
                yield f


def ceil_div(a, b):
    return -(-a // b)


# 核心工具：与 prefixslim 的 fold_rule 保持一致（永不折叠，不必靠 is_new 保护）。
NEVER_FOLD_CORE = {'bash', 'read', 'write', 'edit', 'grep', 'glob', 'tool_activate'}

# 硬保护：与 paging.mjs 的 DEFAULT_NEVER_FOLD_TOOL_PATTERNS 保持一致。
HARD_NEVER_FOLD = {'subagent', 'subagent_fork'}


def read_folded_patterns() -> list[str]:
    """读 yml 里当前的 foldedToolPatterns（折叠清单的真实来源）。"""
    import re
    # __file__ = <repo>/packages/agent-preset/scripts/tool-cost-audit.py
    #   上 4 级：scripts → agent-preset → packages → <repo>
    root = os.path.abspath(__file__)
    for _ in range(4):
        root = os.path.dirname(root)
    p = os.path.join(root, 'packages/agent-preset/presets/qingyu/agent.cordis.yml')
    if not os.path.exists(p):
        return []
    out, grab = [], False
    for line in open(p, encoding='utf-8'):
        s = line.strip()
        if s.startswith('foldedToolPatterns:'):
            grab = True
            continue
        if grab:
            m = re.match(r"^-\s*['\"]?(.+?)['\"]?$", s)
            if m:
                out.append(m.group(1))
            elif s and not s.startswith('#'):
                break
    return out


def is_folded(name: str, patterns: list[str]) -> bool:
    """工具名是否命中折叠模式。'agents@subagent' 形式取 @ 后的 pattern。"""
    for pat in patterns:
        body = pat.split('@', 1)[1] if '@' in pat else pat
        if body.endswith('*'):
            if name.startswith(body[:-1]):
                return True
        elif body == name:
            return True
    return False


def parse_ts(v):
    """createdAt 可能是毫秒时间戳或 ISO 串，两种都吃。"""
    if v is None or v == '':
        return None
    if isinstance(v, (int, float)):
        secs = v / 1000.0 if v > 1e11 else float(v)
        try:
            return datetime.datetime.fromtimestamp(secs, tz=datetime.timezone.utc)
        except Exception:
            return None
    try:
        return datetime.datetime.fromisoformat(str(v).replace('Z', '+00:00'))
    except Exception:
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--preset', default='qingyu')
    ap.add_argument('--out')
    ap.add_argument('--surface-session', default=None,
                    help='用哪个 sessionId 的首请求工具面做占用基准（缺省=最近一个）')
    ap.add_argument('--new-tool-grace-days', type=float, default=14.0,
                    help='新工具宽限期（天）：首次出现距此期间内视为新增功能，'
                         '不参与「使用率低 → 该折叠」判定。0 表示关闭该保护。')
    args = ap.parse_args()

    rows = []           # 每会话的摘要
    surfaces = {}       # sessionId -> (createdAt, tools)
    for path in session_files():
        events = read_events(path)
        if not events or events[0].get('type') != 'session':
            continue
        head = events[0]
        preset = head.get('agentPreset') or '(none)'
        calls = collections.Counter()
        dispatches = collections.Counter()
        header_tools = None
        for ev in events:
            t = ev.get('type')
            if t == 'tool/call':
                n = (ev.get('data') or {}).get('name')
                if n:
                    calls[n] += 1
            elif t == 'tool/ptc-dispatch':
                n = (ev.get('data') or {}).get('name')
                if n:
                    dispatches[n] += 1
            elif t == 'request/header' and header_tools is None:
                header_tools = (ev['data']['header'] or {}).get('tools') or []
        rows.append({
            'session': head.get('id'),
            'preset': preset,
            'cwd': head.get('cwd'),
            'createdAt': head.get('createdAt'),
            'calls': calls,
            'dispatches': dispatches,
            'tools': header_tools,
        })
        if header_tools:
            surfaces[head.get('id')] = (head.get('createdAt') or 0, header_tools)

    target = [r for r in rows if r['preset'] == args.preset]
    n_sessions = len(target)
    if n_sessions == 0:
        raise SystemExit(f'no sessions with preset {args.preset}')

    # 占用基准面
    if args.surface_session and args.surface_session in surfaces:
        base_tools = surfaces[args.surface_session][1]
        base_sid = args.surface_session
    else:
        base_sid, (_, base_tools) = max(surfaces.items(), key=lambda kv: kv[1][0])
    base_tools = sorted(base_tools, key=lambda t: t.get('name') or '')

    sizes = []
    for tool in base_tools:
        blob = json.dumps(tool, ensure_ascii=False)
        sizes.append({
            'name': tool.get('name'),
            'chars': len(blob),
            'tok4': ceil_div(len(blob), 4),
            'tok3': ceil_div(len(blob), 3),
        })
    total_blob = len(json.dumps(base_tools, ensure_ascii=False))

    # 频次（会话级）
    session_hits = collections.Counter()
    total_calls = collections.Counter()
    for r in target:
        seen = set(r['calls']) | set(r['dispatches'])
        for n in seen:
            session_hits[n] += 1
        for n, c in r['calls'].items():
            total_calls[n] += c
        for n, c in r['dispatches'].items():
            total_calls[n] += c

    table = []
    for s in sizes:
        name = s['name']
        hits = session_hits.get(name, 0)
        share = hits / n_sessions if n_sessions else 0.0
        table.append({
            'name': name,
            'chars': s['chars'],
            'tok4': s['tok4'],
            'tok3': s['tok3'],
            'sessions_with_call': hits,
            'session_share_pct': round(share * 100, 1),
            'total_calls': total_calls.get(name, 0),
            'tok4_per_session_share': round(s['tok4'] / share, 1) if share > 0 else None,
        })
    table.sort(key=lambda r: -(r['tok4'] / r['session_share_pct'] if r['session_share_pct'] else r['tok4'] * 1000))

    # ── 曝光归因（2026-12-04，修上一个版本的归因错误）────────────────
    # 旧判据的分母是「有该预设的全部会话数」，这是错的：
    # 一个工具只在它存在于工具面之后才可能被调用，把它不在场时期的会话算进分母，
    # 使用率会被系统性低估。subagent 就是这么被折错的——它 12-04 才进工具面，
    # 而 172 个青羽会话里绝大多数早于那天，于是 0 次调用 / 172 会话 = 0%。
    #
    # 正确口径：
    #   exposure = 该工具出现在 request/header.tools 里的会话数（它有机会被用的次数）
    #   usage_rate = 调用过它的会话数 / exposure
    #   exposure 太小时判据不成立（样本不足），必须保护而不是折叠。
    EXPOSURE_MIN_SESSIONS = 20

    exposure = collections.Counter()
    for r in target:
        for t in (r['tools'] or []):
            n = t.get('name')
            if n:
                exposure[n] += 1

    # ── 新增功能保护（排除新增功能，2026-12-04）──────────────────────
    # 旧判据只看「会话占比 < 10%」，但一个刚上线、此前根本不在工具面上的工具，
    # 使用率必然为 0 —— 等于用旧数据否决新功能。subagent 就是这么被折错的：
    # 它 12-04 才随青羽 0.4.2 上线，而 170 个青羽会话绝大多数早于那天。
    # 判据：首次出现距「在宽限期内」→ 标 is_new，不参与折叠判定，并写明理由。
    now = datetime.datetime.now(tz=datetime.timezone.utc)
    grace = args.new_tool_grace_days

    first_seen = {}
    for r in target:
        ts = parse_ts(r['createdAt'])
        if ts is None:
            continue
        for t in (r['tools'] or []):
            n = t.get('name')
            if not n:
                continue
            cur = first_seen.get(n)
            if cur is None or ts < cur:
                first_seen[n] = ts

    new_tools = {}
    if grace > 0:
        for name, ts in first_seen.items():
            age = (now - ts).total_seconds() / 86400.0
            if age < grace:
                new_tools[name] = {'first_seen': ts.isoformat(timespec='seconds'),
                                   'age_days': round(age, 2)}

    # 折叠状态：从 yml 的 foldedToolPatterns 读「当前谁被折着」。
    # 被折着的工具，曝光会话里它也「没机会被直接调用」——它得先 tool_activate。
    # 所以它的 0% 不能证明「不需要」，只证明「折着的时候没人去激活」。
    folded_now = read_folded_patterns()

    for row in table:
        n = row['name']
        exp = exposure.get(n, 0)
        row['exposure_sessions'] = exp
        row['exposure_share_pct'] = round(exp / n_sessions * 100, 1) if n_sessions else 0.0
        # 曝光归因下的真实使用率：只在「它有机会被用」的会话里算
        row['usage_rate_pct'] = round(row['sessions_with_call'] / exp * 100, 1) if exp else None
        row['currently_folded'] = is_folded(n, folded_now)

        prot = []
        if n in NEVER_FOLD_CORE:
            prot.append('core')
        if n in HARD_NEVER_FOLD:
            prot.append('hard_never_fold')
        if exp < EXPOSURE_MIN_SESSIONS:
            # 样本不足：不能因为它「用得少」就折叠，那可能是它刚上线
            prot.append('low_exposure')
            row['why_not_folded'] = (
                f'曝光样本不足：只在 {exp} 个会话的工具面里出现过'
                f'（阈值 {EXPOSURE_MIN_SESSIONS}）。'
                '样本太小，使用率不具统计意义；折叠它等于用未经验证的数据做决定。')
        elif n in new_tools:
            prot.append('is_new')
            row['first_seen'] = new_tools[n]['first_seen']
            row['age_days'] = new_tools[n]['age_days']
            row['why_not_folded'] = (
                f"新增功能：首次出现 {new_tools[n]['first_seen']}"
                f"（{new_tools[n]['age_days']} 天前），在 {grace:g} 天宽限期内。")
        # 已折叠的工具不能用它自己的低使用率证明「该折」——那是循环论证。
        # 数据只证明「折着的时候少人激活」，不证明「放开也没人用」。
        # 想要真判据，先放开观察一版，拿放开后的使用率再决定。
        if row['currently_folded'] and 'hard_never_fold' not in prot and 'core' not in prot:
            prot.append('currently_folded')
            if not row.get('why_not_folded'):
                row['why_not_folded'] = (
                    f'当前已折叠。它在 {row["exposure_sessions"]} 个会话的工具面里，'
                    f'但直接调用率 {row["usage_rate_pct"]}% —— 这个数不能用来证明'
                    '「不需要」，因为折叠状态下要 tool_activate 才能调用。'
                    '要用真实使用率下判断，须先放开一版观察。')

        row['protected_by'] = prot
        rate = row['usage_rate_pct']
        row['fold_candidate'] = bool(
            not prot and row['tok4'] >= 90 and rate is not None and rate < 10.0)

    out = {
        'generatedAt': __import__('datetime').datetime.now().isoformat(timespec='seconds'),
        'sample_scope': {
            'sessions_root': SESSIONS,
            'sessions_total_scanned': len(rows),
            'preset': args.preset,
            'sessions_with_preset': n_sessions,
            'surface_basis_session': base_sid,
            'surface_basis_tools': len(base_tools),
            'note': '频次统计同时计 tool/call（native 呈现）与 tool/ptc-dispatch（ptc 呈现）',
        },
        'surface_totals': {
            'tools': len(base_tools),
            'chars': total_blob,
            'tok4': ceil_div(total_blob, 4) + 4,
            'tok3': ceil_div(total_blob, 3),
            'sum_tool_tok4': sum(s['tok4'] for s in sizes),
            'sum_tool_tok3': sum(s['tok3'] for s in sizes),
        },
        'table': table,
        'surface_tool_names': [s['name'] for s in sizes],
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    if args.out:
        with open(args.out, 'w', encoding='utf-8') as fh:
            json.dump(out, fh, ensure_ascii=False, indent=2)


if __name__ == '__main__':
    main()
