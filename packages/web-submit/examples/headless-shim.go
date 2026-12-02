// headless-shim.go — 纯 Go 版 shim：把任务提交给正在运行的 dsh web 进程
// (POST /x/headless)，等 turn/end(或完工信封)后退出。
//
// 为什么要有它
//
//	examples/headless-shim.sh 硬依赖 bash + python3(3 处:构造 JSON、解析响应、
//	轮询循环)。Windows 上 System32\bash.exe 只是 WSL 存根(未装发行版跑不了)、
//	也没有 python3 —— 那份在 Windows 上用不了。本程序编译成**单个静态二进制**，
//	零运行时依赖，Windows / Linux / macOS 各一份，拷过去就能跑。
//
// 定位
//
//	.sh 版冒充 PATH 上的 `dsh` 并透传非 headless 子命令(那是 POSIX 习惯)。Windows
//	上原生 dsh.cmd 照常能用，所以本程序不冒充它，就是一个派工客户端。
//
// 协议(与 .sh 版对齐)
//
//	提交 POST /x/headless → 任务在 dsh web 进程内执行(Web UI 侧栏可见)
//	→ 轮询 GET /x/headless/status 等 turn/end → 最终 assistant 文本打到 stdout
//	→ 退出码 0 = 完成；1 = 失败/中止/超时/提交被拒；2 = 未见完工信封
//
// Windows 专有增量：端口自动探测
//
//	DeepSeek Harness 桌面版的 web 端口是随机的(每次启动都变)，写死不可用。
//	本程序按「Harness 进程实际监听的端口 → 再试 3080/3000/5000/5173」逐个探
//	/x/headless/health 找到它。
//
// 构建
//
//	go build -ldflags="-s -w" -o dsh-shim ./examples/headless-shim.go
//	或 make build(见仓库 Makefile)
//
// 用法
//
//	dsh-shim -task "只回复两个字：收到" -permission danger-full-access
//	dsh-shim -prompt-file I:\work\proj\docs\proj-dsh-t1-prompt.md \
//	         -cwd I:\work\proj -permission danger-full-access \
//	         -provider <your-provider> -model <your-model> -effort max \
//	         -wait-done 600 -done-dir I:\work\proj\evidence
//
// 环境变量
//
//	DSH_WEB_SUBMIT_URL  插件基地址(等价 -base-url)
//	DONE_DIR            完工信封目录(等价 -done-dir)，默认 ~/.dsh/completions
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

const version = "0.3.0"

// 退出码，与 .sh 版对齐
const (
	exitOK             = 0 // turn/end completed，或(带 -wait-done 时)见到本会话信封
	exitFail           = 1 // 失败 / 被中止 / 超时未等到 turn/end / 提交被拒
	exitEnvelopeMissed = 2 // 带 -wait-done 时超时未见本会话 done.json
)

var (
	// 探活/轮询间隔。实测 dsh 一轮任务 10~20s，2s 粒度足够且不给宿主压力。
	pollInterval = 2 * time.Second
	// 自动探测时额外尝试的端口
	fallbackPorts = []int{3080, 3000, 5000, 5173}
	httpClient    = &http.Client{Timeout: 30 * time.Second}
)

func main() {
	os.Exit(run())
}

type options struct {
	task        string
	promptFile  string
	workDir     string
	preset      string
	permission  string
	provider    string
	model       string
	effort      string
	timeout     int
	waitDone    int
	doneDir     string
	baseURL     string
	quiet       bool
	showVersion bool
}

func parseFlags() (*options, error) {
	o := &options{}
	flag.StringVar(&o.task, "task", "", "任务文本")
	flag.StringVar(&o.promptFile, "prompt-file", "", "从文件读任务文本(UTF-8)；给了这个就不用 -task")
	flag.StringVar(&o.workDir, "cwd", "", "任务工作目录(也是沙箱写边界)，默认当前目录")
	flag.StringVar(&o.preset, "preset", "", "agent 预设名，默认用 profile 默认预设")
	flag.StringVar(&o.permission, "permission", "", "权限预设：read-only|workspace-write|danger-full-access")
	flag.StringVar(&o.provider, "provider", "", "供应商 id(需与 -model 同时给)")
	flag.StringVar(&o.model, "model", "", "模型 id")
	flag.StringVar(&o.effort, "effort", "", "reasoningEffort: off|low|medium|high|max")
	flag.IntVar(&o.timeout, "timeout", 3600, "等 turn/end 的上限秒数")
	flag.IntVar(&o.waitDone, "wait-done", 0, "完工信封协议：>0 开启，并把该值当作等信封的上限秒数")
	flag.StringVar(&o.doneDir, "done-dir", "", "完工信封目录，默认 $DONE_DIR 或 ~/.dsh/completions")
	flag.StringVar(&o.baseURL, "base-url", "", "插件基地址，如 http://127.0.0.1:49781；默认 $DSH_WEB_SUBMIT_URL 或自动探测")
	flag.BoolVar(&o.quiet, "quiet", false, "不把 sessionId 打到 stderr")
	flag.BoolVar(&o.showVersion, "version", false, "打印版本后退出")
	flag.Parse()

	if o.showVersion {
		return o, nil
	}

	// 位置参数 = 任务文本(多个词用空格连接，对齐 `dsh headless "a b c"` 的写法)
	if o.task == "" && o.promptFile == "" {
		if args := flag.Args(); len(args) > 0 {
			o.task = strings.Join(args, " ")
		} else if !isStdinTerminal() {
			b, err := io.ReadAll(os.Stdin)
			if err != nil {
				return nil, fmt.Errorf("read stdin: %w", err)
			}
			o.task = string(b)
		}
	}

	if o.promptFile != "" {
		b, err := os.ReadFile(o.promptFile)
		if err != nil {
			return nil, fmt.Errorf("read prompt file: %w", err)
		}
		o.task = string(b)
	}

	if strings.TrimSpace(o.task) == "" {
		return nil, errors.New("empty task (give -task, -prompt-file, positional words, or pipe text in)")
	}

	// 模型三元组校验，与 .sh 版一致
	if o.effort != "" && (o.provider == "" || o.model == "") {
		return nil, errors.New("-effort requires -provider and -model")
	}
	if o.provider != "" && o.model == "" {
		return nil, errors.New("-provider requires -model")
	}
	if o.model != "" && o.provider == "" {
		return nil, errors.New("-model requires -provider")
	}

	if o.workDir == "" {
		wd, err := os.Getwd()
		if err != nil {
			return nil, fmt.Errorf("getwd: %w", err)
		}
		o.workDir = wd
	} else {
		abs, err := filepath.Abs(o.workDir)
		if err != nil {
			return nil, fmt.Errorf("resolve cwd: %w", err)
		}
		if st, err := os.Stat(abs); err != nil || !st.IsDir() {
			return nil, fmt.Errorf("working directory not found: %s", o.workDir)
		}
		o.workDir = abs
	}

	if o.doneDir == "" {
		if v := os.Getenv("DONE_DIR"); v != "" {
			o.doneDir = v
		} else {
			home, err := os.UserHomeDir()
			if err != nil {
				return nil, fmt.Errorf("resolve home dir: %w", err)
			}
			o.doneDir = filepath.Join(home, ".dsh", "completions")
		}
	}

	if o.baseURL == "" {
		o.baseURL = os.Getenv("DSH_WEB_SUBMIT_URL")
	}

	return o, nil
}

func isStdinTerminal() bool {
	st, err := os.Stdin.Stat()
	if err != nil {
		return true
	}
	return st.Mode()&os.ModeCharDevice != 0
}

func errf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "dsh: headless shim(go): "+format+"\n", args...)
}

func run() int {
	o, err := parseFlags()
	if err != nil {
		errf("%v", err)
		return exitFail
	}
	if o.showVersion {
		fmt.Println(version)
		return exitOK
	}

	base, err := resolveBaseURL(o.baseURL)
	if err != nil {
		// 插件不可达 → 回退真实 CLI（契约 C4），而不是直接失败。
		return fallbackOrFail(o, err)
	}

	sid, err := submit(base, o)
	if err != nil {
		// 只有传输层失败才算「插件不可用」。插件**在**但拒收这次提交（参数错、
		// 版本不匹配）不是不可用，回退会掩盖真实错误并把同一个问题带进真 CLI。
		if isSubmitRejection(err) {
			errf("%v", err)
			return exitFail
		}
		return fallbackOrFail(o, err)
	}
	if !o.quiet {
		errf("sessionId=%s (visible in the dsh Web UI)", sid)
	}

	return wait(base, sid, o)
}

// ---------------------------------------------------------------- 基地址

// pluginHealth 探活，返回三态（契约 C3）。
//
//	"ok"   —— 200 且 ok:true，明确可用
//	"old"  —— 404：旧版插件没有 health 端点，仍可能可用，交给提交判定
//	"down" —— 连接失败 / 超时 / 其它状态码：不可用
func pluginHealth(base string) string {
	resp, err := httpClient.Get(strings.TrimRight(base, "/") + "/x/headless/health")
	if err != nil {
		return "down"
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return "old"
	}
	if resp.StatusCode != http.StatusOK {
		return "down"
	}
	var h struct {
		OK bool `json:"ok"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&h); err != nil {
		return "down"
	}
	if !h.OK {
		return "down"
	}
	return "ok"
}

func pluginHealthy(base string) bool {
	return pluginHealth(base) == "ok"
}

// noDiscover 报告是否禁止自动探测（契约 C3 的 DSH_HEADLESS_NO_DISCOVER）。
func noDiscover() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("DSH_HEADLESS_NO_DISCOVER"))) {
	case "1", "true", "yes":
		return true
	}
	return false
}

// resolveBaseURL 解析插件基地址。显式值(参数/环境变量)探活失败时回落自动探测
// —— Windows 桌面版端口随机，硬编码必然过期。
//
// 旧版插件（health 404）的地址必须被接受：那是「未知」不是「不可用」，后面提交
// 会给出真正的答案（契约 C3）。
func resolveBaseURL(explicit string) (string, error) {
	if explicit != "" {
		cand := strings.TrimRight(explicit, "/")
		state := pluginHealth(cand)
		if state == "ok" || state == "old" {
			return cand, nil
		}
		if noDiscover() {
			return "", fmt.Errorf("plugin not reachable at %s (auto-detection disabled)", cand)
		}
		errf("%s has no healthy /x/headless/health; falling back to auto-detection", cand)
	} else if noDiscover() {
		return "", errors.New("plugin address not given and auto-detection is disabled")
	}

	ports := discoverHarnessPorts()
	seen := map[int]bool{}
	for _, p := range ports {
		if seen[p] {
			continue
		}
		seen[p] = true
		cand := "http://127.0.0.1:" + strconv.Itoa(p)
		if state := pluginHealth(cand); state == "ok" || state == "old" {
			return cand, nil
		}
	}
	return "", errors.New("dsh-web-submit plugin not reachable (auto-detection scanned the Harness process listening ports plus 3080/3000/5000/5173); is dsh web running with the plugin loaded?")
}

// discoverHarnessPorts 找 DeepSeek Harness 进程正在监听的 TCP 端口，再补几个常见端口。
// 用 /proc(Linux) 与 GetExtendedTcpTable 等平台 API 都要重代码，这里统一走
// 「先拿进程 pid → 再按平台列监听端口」的两步，平台差异收在 listenPortsForPIDs 里。
func discoverHarnessPorts() []int {
	var ports []int
	if len(harnessPIDs()) > 0 {
		ports = append(ports, listenPortsForPIDs(harnessPIDs())...)
	}
	ports = append(ports, fallbackPorts...)
	return ports
}

// isSubmitRejection 报告这个错误是「插件拒收」而不是「插件不可达」。
//
// 区别重要：插件在、只是不接受这次提交（参数错、版本不匹配）时回退，会把真实
// 错误掩盖成真 CLI 的「未知参数」。只有传输层失败才值得回退（契约 C4）。
func isSubmitRejection(err error) bool {
	msg := err.Error()
	return strings.HasPrefix(msg, "submit rejected") || strings.HasPrefix(msg, "parse submit response")
}

// ---------------------------------------------------------------- 回退真实 CLI

// pluginOnlyFlags 是插件专属选项，真实 CLI 不认，回退时绝不转发（契约 C4.5）。
var pluginOnlyFlags = map[string]bool{
	"-preset": true, "--preset": true,
	"-permission": true, "--permission": true,
	"-provider": true, "--provider": true,
	"-model": true, "--model": true,
	"-effort": true, "--effort": true, "-reasoning-effort": true,
	"-timeout": true, "--timeout": true,
	"-wait-done": true, "--wait-done": true,
	"-done-dir": true, "--done-dir": true,
	"-base-url": true, "--base-url": true,
	"-quiet": true, "--quiet": true,
}

// realDsh 定位真实 dsh（契约 C4）。顺序：DSH_HEADLESS_CLI → 常见安装位置 → PATH。
func realDsh() (string, error) {
	if explicit := strings.TrimSpace(os.Getenv("DSH_HEADLESS_CLI")); explicit != "" {
		if st, err := os.Stat(explicit); err != nil || st.IsDir() {
			return "", fmt.Errorf("DSH_HEADLESS_CLI is not executable: %s", explicit)
		}
		if sameAsSelf(explicit) {
			return "", fmt.Errorf("DSH_HEADLESS_CLI points at this shim itself: %s", explicit)
		}
		return explicit, nil
	}

	var candidates []string
	if runtime.GOOS == "windows" {
		candidates = append(candidates,
			`I:\dsh\resources\runtime\cli\bin\dsh.cmd`,
			filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "dsh", "dsh.cmd"),
		)
	}
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates, filepath.Join(home, ".npm-global", "bin", "dsh"))
	}
	candidates = append(candidates, "/usr/local/bin/dsh", "/opt/homebrew/bin/dsh", "/usr/bin/dsh")

	for _, cand := range candidates {
		if cand == "" {
			continue
		}
		st, err := os.Stat(cand)
		if err != nil || st.IsDir() {
			continue
		}
		if sameAsSelf(cand) {
			continue
		}
		return cand, nil
	}
	if found, err := exec.LookPath("dsh"); err == nil && !sameAsSelf(found) {
		return found, nil
	}
	return "", nil
}

func sameAsSelf(path string) bool {
	self, err := os.Executable()
	if err != nil {
		return false
	}
	a, err1 := filepath.Abs(path)
	b, err2 := filepath.Abs(self)
	if err1 != nil || err2 != nil {
		return false
	}
	return a == b
}

// filteredPassthrough 去掉 argv 里的插件专属选项（含它们的值），其余保留。
//
// 只在「没有任务文本、要原样透传」时用（契约 C4.5）：真 CLI 不认
// `-preset` / `-timeout` 这类选项，转过去会把「插件不可用」变成「未知参数」，
// 掩盖真正的原因。
func filteredPassthrough(argv []string) []string {
	out := make([]string, 0, len(argv))
	skipNext := false
	for _, arg := range argv {
		if skipNext {
			skipNext = false
			continue
		}
		name := arg
		if idx := strings.IndexByte(arg, '='); idx > 0 {
			name = arg[:idx]
		}
		if pluginOnlyFlags[name] {
			// `-name=value` 是自包含的；`-name value` 还要吃掉后面那个值。
			if !strings.ContainsRune(arg, '=') {
				skipNext = true
			}
			continue
		}
		out = append(out, arg)
	}
	return out
}

// fallbackOrFail 在插件不可用时回退真实 CLI，并 exec 它（契约 C4）。
//
// stdin 形态下任务已经被本程序读走，所以必须把 o.task 作为**位置参数**补回去 ——
// 否则真实 CLI 收到一个已读空的 stdin，只报 `a task is required`，整条降级路径
// 静默失效（`.sh` 1.0.1 修的是同一个坑）。只补 task：插件专属选项真 CLI 不认。
func fallbackOrFail(o *options, cause error) int {
	binary, err := realDsh()
	if err != nil {
		errf("%v", err)
		return exitFail
	}
	if binary == "" {
		errf("plugin unavailable (%v) and real dsh not found", cause)
		return exitFail
	}
	errf("plugin unavailable (%v); falling back to dsh headless CLI", cause)

	argv := []string{binary, "--profile", "headless"}
	if strings.TrimSpace(o.task) != "" {
		if o.workDir != "" {
			if err := os.Chdir(o.workDir); err != nil {
				errf("cannot enter %s: %v", o.workDir, err)
			}
		}
		argv = append(argv, o.task)
	} else {
		// 没有任务文本时原样透传收到的参数，但必须把插件专属选项剔掉：
		// 真 CLI 不认，转过去只会把「插件不可用」变成「未知参数」（契约 C4.5）。
		argv = append(argv, filteredPassthrough(os.Args[1:])...)
	}
	// 真 CLI 不接受 exec 之外的形态：syscall.Exec 在 Windows 上不可用，
	// 所以统一用 os/exec 起子进程并把三个标准流直接接过去。
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			return exit.ExitCode()
		}
		errf("running the real dsh failed: %v", err)
		return exitFail
	}
	return exitOK
}

// ---------------------------------------------------------------- 提交

type submitBody struct {
	Task            string `json:"task"`
	Cwd             string `json:"cwd"`
	Preset          string `json:"preset,omitempty"`
	Permission      string `json:"permission,omitempty"`
	Provider        string `json:"provider,omitempty"`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
}

type submitResp struct {
	OK        bool   `json:"ok"`
	SessionID string `json:"sessionId"`
}

func submit(base string, o *options) (string, error) {
	body := submitBody{
		Task:            o.task,
		Cwd:             o.workDir,
		Preset:          o.preset,
		Permission:      o.permission,
		Provider:        o.provider,
		Model:           o.model,
		ReasoningEffort: o.effort,
	}
	// Go 的 encoding/json 默认转义 HTML 字符(<>&)，任务文本里可能有反引号/引号/换行，
	// 关掉 HTML 转义让文本原样过去，避免 dsh 那边看到 &#34; 之类的实体。
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(body); err != nil {
		return "", fmt.Errorf("build payload: %w", err)
	}

	resp, err := httpClient.Post(base+"/x/headless", "application/json; charset=utf-8", bytes.NewReader(buf.Bytes()))
	if err != nil {
		return "", fmt.Errorf("submit failed: %w", err)
	}
	defer resp.Body.Close()

	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("submit rejected (HTTP %d): %s", resp.StatusCode, brief(string(raw)))
	}

	var r submitResp
	if err := json.Unmarshal(raw, &r); err != nil {
		return "", fmt.Errorf("parse submit response: %w (body: %s)", err, brief(string(raw)))
	}
	if !r.OK || r.SessionID == "" {
		return "", fmt.Errorf("submit rejected: %s", brief(string(raw)))
	}
	return r.SessionID, nil
}

func brief(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > 300 {
		s = s[:300]
	}
	return s
}

// ---------------------------------------------------------------- 等完工

type statusResp struct {
	OK     bool `json:"ok"`
	Events []struct {
		Type string `json:"type"`
		// Data 整体按 raw 收，再按事件类型解码 —— 各事件类型的 data 形状不同，
		// 且同名字段类型不统一(实测 turn/end 的 reason 是对象 {kind}，
		// 而其余事件的 reason 是纯字符串)，用固定结构体会 unmarshal 失败。
		Data json.RawMessage `json:"data"`
	} `json:"events"`
}

type turnEndData struct {
	Reason struct {
		Kind string `json:"kind"`
	} `json:"reason"`
}

type assistantMessageData struct {
	Message struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	} `json:"message"`
}

func wait(base, sid string, o *options) int {
	deadline := time.Now().Add(time.Duration(o.timeout) * time.Second)
	var envelopeDeadline time.Time
	if o.waitDone > 0 {
		envelopeDeadline = time.Now().Add(time.Duration(o.waitDone) * time.Second)
	}

	var lastText string
	turnEnded := false
	turnReason := ""
	emitted := false // 最终文本是否已打到 stdout（C7：只打一次）

	for time.Now().Before(deadline) {

		// 信封优先：完工事实是 done.json 落盘，不是 turn/end
		// (长会话上 status 会整段拒绝，事件流里根本没有 turn/end)
		if o.waitDone > 0 {
			if hit := findDoneEnvelope(o.doneDir, sid); hit != "" {
				// 信封命中 = 交付完成，stdout 保持干净(与 .sh 版一致)
				errf("done.json: %s", hit)
				return exitOK
			}
			if time.Now().After(envelopeDeadline) {
				errf("DONE-ENVELOPE-MISSING (no done.json for this session within %ds, looked in %s)", o.waitDone, o.doneDir)
				return exitEnvelopeMissed
			}
		}

		st, err := fetchStatus(base, sid)
		if err != nil {
			time.Sleep(pollInterval)
			continue
		}

		for _, ev := range st.Events {
			switch ev.Type {
			case "assistant/message":
				var d assistantMessageData
				if err := json.Unmarshal(ev.Data, &d); err != nil {
					continue
				}
				var sb strings.Builder
				for _, p := range d.Message.Content {
					if p.Type == "text" {
						sb.WriteString(p.Text)
					}
				}
				if strings.TrimSpace(sb.String()) != "" {
					lastText = sb.String()
				}
			case "turn/end":
				var d turnEndData
				if err := json.Unmarshal(ev.Data, &d); err != nil {
					continue
				}
				turnEnded = true
				turnReason = d.Reason.Kind
			}
		}

		if turnEnded {
			if turnReason != "completed" {
				if lastText != "" {
					fmt.Println(lastText)
				}
				errf("turn ended with reason=%s", turnReason)
				return exitFail
			}
			if o.waitDone <= 0 {
				if lastText != "" {
					fmt.Println(lastText)
				}
				return exitOK
			}
			// 带 -wait-done：turn/end 只是这一轮结束，继续等信封。
			// 但 agent 说出口的文本此刻就该打出去 —— 信封命中与否是退出码的事，
			// 不是 stdout 的事（契约 C7）；否则信封超时时整段答案被吞掉。
			// emitted 保证只打一次：status 每轮都重放同一批事件。
			if !emitted {
				emitted = true
				if lastText != "" {
					fmt.Println(lastText)
				}
			}
		}

		time.Sleep(pollInterval)
	}

	if lastText != "" {
		fmt.Println(lastText)
	}
	if o.waitDone > 0 && turnEnded {
		errf("DONE-ENVELOPE-MISSING (no done.json for this session; looked in %s)", o.doneDir)
		return exitEnvelopeMissed
	}
	errf("timeout waiting for turn/end (%ds)", o.timeout)
	return exitFail
}

func fetchStatus(base, sid string) (*statusResp, error) {
	resp, err := httpClient.Get(base + "/x/headless/status?sessionId=" + sid)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("status HTTP %d", resp.StatusCode)
	}
	var st statusResp
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		return nil, err
	}
	return &st, nil
}

// findDoneEnvelope 在 dir 下找 *-done.json，返回 sessionId 匹配 sid 的那个文件路径。
// 只读文件头部大小合理的完整 JSON；解析失败或 sessionId 不匹配一律跳过。
func findDoneEnvelope(dir, sid string) string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	type hit struct {
		path string
		mod  time.Time
	}
	var hits []hit
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), "-done.json") {
			continue
		}
		full := filepath.Join(dir, e.Name())
		info, err := e.Info()
		if err != nil {
			continue
		}
		hits = append(hits, hit{full, info.ModTime()})
	}
	// 新信封优先，与 .sh 版的 LastWriteTime 降序一致
	sort.Slice(hits, func(i, j int) bool { return hits[i].mod.After(hits[j].mod) })

	for _, h := range hits {
		b, err := os.ReadFile(h.path)
		if err != nil || len(b) > 1<<20 {
			continue
		}
		var env struct {
			SessionID string `json:"sessionId"`
		}
		if err := json.Unmarshal(b, &env); err != nil {
			continue
		}
		if env.SessionID == sid {
			return h.path
		}
	}
	return ""
}

// 编译期断言：确保 net 包被用到(平台文件里也用，但防裁剪争议)
var _ = net.IPv4len
