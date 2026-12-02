# dsh-shim 构建目标 — 把 examples/headless-shim.go 编成各平台单文件二进制。
#
# 用 Go 的原因：shim 要能在 Windows 上跑，而 .sh 版硬依赖 bash + python3
# (Windows 的 System32\bash.exe 只是 WSL 存根、无 python3)。Go 编出的是静态
# 单文件，零运行时依赖，拷过去就能用。
#
# 用法：
#   make build            # 只编当前平台 → ./dist/dsh-shim
#   make all              # 编 5 个目标 → ./dist/
#   make windows          # 只编 windows-amd64
#   make clean

BINARY  := dsh-shim
DIST    := dist
# -s -w 去符号表与调试信息。-trimpath 是 go build 的独立开关，不能放进 ldflags。
LDFLAGS := -s -w
GOFLAGS := -trimpath
GOFILES := examples/headless-shim.go

# 平台相关文件按 GOOS 二选一，不靠 build tag 自动选是因为
# `go build a.go b.go` 显式列文件时会绕过 build tag 过滤。
WIN_SRC  := $(GOFILES) examples/headless-shim_windows.go
UNIX_SRC := $(GOFILES) examples/headless-shim_unix.go

current_os   := $(shell go env GOOS)
current_arch := $(shell go env GOARCH)

ifeq ($(current_os),windows)
CURRENT_SRC := $(WIN_SRC)
else
CURRENT_SRC := $(UNIX_SRC)
endif

.PHONY: build all windows linux darwin clean test

build:
	@mkdir -p $(DIST)
	CGO_ENABLED=0 go build $(GOFLAGS) -ldflags="$(LDFLAGS)" -o $(DIST)/$(BINARY)$(if $(filter windows,$(current_os)),.exe,) $(CURRENT_SRC)
	@echo "built $(DIST)/$(BINARY) for $(current_os)/$(current_arch)"

windows:
	@mkdir -p $(DIST)
	CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build $(GOFLAGS) -ldflags="$(LDFLAGS)" -o $(DIST)/$(BINARY)-windows-amd64.exe $(WIN_SRC)
	@echo "built $(DIST)/$(BINARY)-windows-amd64.exe"

linux:
	@mkdir -p $(DIST)
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build $(GOFLAGS) -ldflags="$(LDFLAGS)" -o $(DIST)/$(BINARY)-linux-amd64 $(UNIX_SRC)
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build $(GOFLAGS) -ldflags="$(LDFLAGS)" -o $(DIST)/$(BINARY)-linux-arm64 $(UNIX_SRC)
	@echo "built linux amd64 + arm64"

darwin:
	@mkdir -p $(DIST)
	CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build $(GOFLAGS) -ldflags="$(LDFLAGS)" -o $(DIST)/$(BINARY)-darwin-arm64 $(UNIX_SRC)
	CGO_ENABLED=0 GOOS=darwin GOARCH=amd64 go build $(GOFLAGS) -ldflags="$(LDFLAGS)" -o $(DIST)/$(BINARY)-darwin-amd64 $(UNIX_SRC)
	@echo "built darwin arm64 + amd64"

all: windows linux darwin
	@ls -lh $(DIST)/

# 语法/静态检查。注意显式列文件，否则会因同包内 _windows/_unix 两份
# 互斥定义而报重复符号(两份都有 harnessPIDs)。
test:
	go vet $(WIN_SRC)
	go vet $(UNIX_SRC)
	@echo "vet OK"

# 打包清单防回归：files 漏一项，插件装到别的机器就 import 失败，
# 而所有单测照样全绿（它们直连源码，不走打包产物）。
# v0.6.5 就是因为 files 缺 platform/ 出的这类事故。
packcheck:
	node packcheck.mjs

clean:
	rm -rf $(DIST)