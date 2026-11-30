//go:build !windows

// headless-shim 的 Unix 部分：找 dsh 进程及其监听端口。
//
// Linux/macOS 上 dsh web 通常由 systemd/launchd 固定端口(3080)启动，自动探测主要
// 是兜底。读 /proc 拿 pid+fd 在 Linux 上直接可用；macOS 没有 /proc，退化为只试
// 常见端口(函数返回 nil)，由主流程的 fallbackPorts 覆盖。
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// harnessPIDs 返回候选 dsh 进程 pid。桌面版只在 Windows 存在；Unix 上匹配
// 命令行里含 @deepseek-ai/dsh 或 dsh-web 的进程，供下方端口探测使用。
func harnessPIDs() []int {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil // macOS 或受限环境
	}
	var pids []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 0 {
			continue
		}
		cmdline, err := os.ReadFile(filepath.Join("/proc", e.Name(), "cmdline"))
		if err != nil {
			continue
		}
		// cmdline 是 NUL 分隔的 argv
		s := strings.ReplaceAll(string(cmdline), "\x00", " ")
		if strings.Contains(s, "@deepseek-ai/dsh") || strings.Contains(s, "dsh-web") || strings.Contains(s, "dsh web") {
			pids = append(pids, pid)
		}
	}
	return pids
}

// listenPortsForPIDs 读 /proc/<pid>/fd/* 反查 socket inode，再与 /proc/net/tcp 对上，
// 得到该进程 LISTENING 的本地端口。
func listenPortsForPIDs(pids []int) []int {
	if len(pids) == 0 {
		return nil
	}

	// 1. pid → listening socket inode 集合
	wantInode := map[string]bool{}
	for _, pid := range pids {
		fdDir := filepath.Join("/proc", strconv.Itoa(pid), "fd")
		fds, err := os.ReadDir(fdDir)
		if err != nil {
			continue
		}
		for _, fd := range fds {
			link, err := os.Readlink(filepath.Join(fdDir, fd.Name()))
			if err != nil || !strings.HasPrefix(link, "socket:[") {
				continue
			}
			inode := strings.TrimSuffix(strings.TrimPrefix(link, "socket:["), "]")
			wantInode[inode] = true
		}
	}
	if len(wantInode) == 0 {
		return nil
	}

	// 2. /proc/net/tcp{,6} → inode → 端口(仅 LISTEN 状态 0A)
	seen := map[int]bool{}
	var ports []int
	for _, f := range []string{"/proc/net/tcp", "/proc/net/tcp6"} {
		b, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		for i, line := range strings.Split(string(b), "\n") {
			if i == 0 || strings.TrimSpace(line) == "" {
				continue
			}
			fields := strings.Fields(line)
			if len(fields) < 10 {
				continue
			}
			if fields[3] != "0A" { // TCP_LISTEN
				continue
			}
			if !wantInode[fields[9]] {
				continue
			}
			local := fields[1] // HEXIP:HEXPORT
			idx := strings.LastIndex(local, ":")
			if idx < 0 {
				continue
			}
			port64, err := strconv.ParseInt(local[idx+1:], 16, 32)
			if err != nil || seen[int(port64)] {
				continue
			}
			seen[int(port64)] = true
			ports = append(ports, int(port64))
		}
	}
	if len(ports) > 0 {
		fmt.Fprintf(os.Stderr, "")
	}
	return ports
}
