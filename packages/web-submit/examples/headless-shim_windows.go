//go:build windows

// headless-shim 的 Windows 专有部分：找 DeepSeek Harness 进程及其监听端口。
//
// 为什么需要这份
//
//	桌面版(DeepSeek Harness.exe)每次启动的 web 端口都是随机的(实测 56265 →
//	65137 → 49781)，写死端口必然过期。两条路都不引 cgo：用 Windows 自带命令。
//
// 实现选择
//
//	不调 iphlpapi.dll 的 GetExtendedTcpTable —— 要走 syscall + 结构体布局，
//	跨 Windows 版本易错。改用 tasklist / netstat，两者是所有 Windows 都有的。
package main

import (
	"os/exec"
	"strconv"
	"strings"
)

const harnessImageName = "DeepSeek Harness.exe"

// harnessPIDs 返回所有 DeepSeek Harness 进程的 pid。
// 用 tasklist 的 CSV 输出： "DeepSeek Harness.exe","12345","Console","1","1,234 K"
func harnessPIDs() []int {
	out, err := exec.Command("tasklist", "/FI", "IMAGENAME eq "+harnessImageName, "/FO", "CSV", "/NH").Output()
	if err != nil {
		return nil
	}
	var pids []int
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "INFO:") || !strings.Contains(line, ",") {
			continue
		}
		fields := strings.Split(line, ",")
		if len(fields) < 2 {
			continue
		}
		pidStr := strings.Trim(fields[1], `" `)
		if pid, err := strconv.Atoi(pidStr); err == nil && pid > 0 {
			pids = append(pids, pid)
		}
	}
	return pids
}

// listenPortsForPIDs 从 netstat -ano 里挑出这些 pid 正在 LISTENING 的本地端口。
// 行格式： TCP    127.0.0.1:49781    0.0.0.0:0    LISTENING    21108
func listenPortsForPIDs(pids []int) []int {
	if len(pids) == 0 {
		return nil
	}
	want := make(map[int]bool, len(pids))
	for _, p := range pids {
		want[p] = true
	}

	out, err := exec.Command("netstat", "-ano", "-p", "TCP").Output()
	if err != nil {
		return nil
	}

	seen := map[int]bool{}
	var ports []int
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 || !strings.EqualFold(fields[len(fields)-2], "LISTENING") {
			continue
		}
		pid, err := strconv.Atoi(fields[len(fields)-1])
		if err != nil || !want[pid] {
			continue
		}
		local := fields[1]
		idx := strings.LastIndex(local, ":")
		if idx < 0 {
			continue
		}
		port, err := strconv.Atoi(local[idx+1:])
		if err != nil || seen[port] {
			continue
		}
		seen[port] = true
		ports = append(ports, port)
	}
	return ports
}
