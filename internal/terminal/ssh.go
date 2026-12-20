package terminal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
)

// SSHDialTimeout 是 SSH TCP 拨号与握手超时时间。
const SSHDialTimeout = 15 * time.Second

// SSHAuthConfig 描述一次 SSH 建连所需的目标地址与认证凭据。
type SSHAuthConfig struct {
	Host       string
	Port       int
	Username   string
	AuthType   string // "password" | "key"
	Secret     string
	Passphrase string
}

// BuildSSHClientConfig 构造 golang.org/x/crypto/ssh 客户端配置。
func BuildSSHClientConfig(cfg SSHAuthConfig) (*ssh.ClientConfig, error) {
	user := strings.TrimSpace(cfg.Username)
	if user == "" {
		user = "root"
	}
	var authMethods []ssh.AuthMethod
	switch strings.TrimSpace(cfg.AuthType) {
	case "password":
		if cfg.Secret == "" {
			return nil, errors.New("terminal: SSH 密码为空")
		}
		authMethods = append(authMethods, ssh.Password(cfg.Secret))
	case "key", "":
		if strings.TrimSpace(cfg.Secret) == "" {
			return nil, errors.New("terminal: SSH 私钥为空")
		}
		var (
			signer ssh.Signer
			err    error
		)
		if cfg.Passphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(cfg.Secret), []byte(cfg.Passphrase))
		} else {
			signer, err = ssh.ParsePrivateKey([]byte(cfg.Secret))
		}
		if err != nil {
			return nil, fmt.Errorf("terminal: 解析 SSH 私钥失败: %w", err)
		}
		authMethods = append(authMethods, ssh.PublicKeys(signer))
	default:
		return nil, fmt.Errorf("terminal: 不支持的 SSH 认证类型 %q", cfg.AuthType)
	}

	return &ssh.ClientConfig{
		User:            user,
		Auth:            authMethods,
		HostKeyCallback: ssh.InsecureIgnoreHostKey(), //nolint:gosec // 云主机 IP/主机密钥动态变更，WebSSH 按目标档案直连
		Timeout:         SSHDialTimeout,
	}, nil
}

// DialSSH 按给定配置建立纯 Go SSH 客户端连接，支持上下文取消。
func DialSSH(ctx context.Context, cfg SSHAuthConfig) (*ssh.Client, error) {
	sshCfg, err := BuildSSHClientConfig(cfg)
	if err != nil {
		return nil, err
	}
	port := cfg.Port
	if port <= 0 {
		port = 22
	}
	addr := net.JoinHostPort(strings.TrimSpace(cfg.Host), strconv.Itoa(port))

	dialer := &net.Dialer{Timeout: SSHDialTimeout, KeepAlive: 30 * time.Second}
	conn, err := dialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("terminal: 连接 SSH 主机 %s 失败: %w", addr, err)
	}

	// 若在握手期间 ctx 取消，立即关闭底层 TCP 连接解除阻塞。
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.Close()
		case <-done:
		}
	}()

	c, chans, reqs, err := ssh.NewClientConn(conn, addr, sshCfg)
	close(done)
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("terminal: SSH 认证或握手失败: %w", err)
	}
	return ssh.NewClient(c, chans, reqs), nil
}

// ClientWSMessage 是浏览器端发往 WebSSH 服务端的 JSON 帧。
type ClientWSMessage struct {
	Type string `json:"type"`
	Data string `json:"data,omitempty"`
	Cols int    `json:"cols,omitempty"`
	Rows int    `json:"rows,omitempty"`
}

// ServerWSMessage 是 WebSSH 服务端发往浏览器端的 JSON 帧。
type ServerWSMessage struct {
	Type    string `json:"type"`
	Host    string `json:"host,omitempty"`
	Data    string `json:"data,omitempty"`
	Message string `json:"message,omitempty"`
}

// BridgeWebSSH 建立 SSH 交互式 PTY Shell 并将之与 WebSocket 双向桥接。
// 任一端断开或 Manager 触发优雅停机时，全部资源与协程同步回收，确保零泄露。
func BridgeWebSSH(ctx context.Context, mgr *Manager, ws *websocket.Conn, cfg SSHAuthConfig) {
	sessCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var writeMu sync.Mutex
	sendJSON := func(msg ServerWSMessage) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = ws.SetWriteDeadline(time.Now().Add(15 * time.Second))
		return ws.WriteJSON(msg)
	}

	var closeOnce sync.Once
	var (
		sshClient *ssh.Client
		sshSess   *ssh.Session
		muRes     sync.Mutex
	)
	shutdownAll := func() {
		closeOnce.Do(func() {
			cancel()
			muRes.Lock()
			s := sshSess
			c := sshClient
			muRes.Unlock()
			if s != nil {
				_ = s.Close()
			}
			if c != nil {
				_ = c.Close()
			}
			_ = ws.Close()
		})
	}
	defer shutdownAll()

	unregister := mgr.RegisterSSHSession(shutdownAll)
	defer unregister()

	// 监听全局 Manager 优雅停机。
	mgrStop := make(chan struct{})
	go func() {
		select {
		case <-mgr.Context().Done():
			shutdownAll()
		case <-sessCtx.Done():
		case <-mgrStop:
		}
	}()
	defer close(mgrStop)

	dialCtx, dialCancel := context.WithTimeout(sessCtx, SSHDialTimeout)
	client, err := DialSSH(dialCtx, cfg)
	dialCancel()
	if err != nil {
		_ = sendJSON(ServerWSMessage{Type: "error", Message: err.Error()})
		return
	}
	muRes.Lock()
	sshClient = client
	muRes.Unlock()

	session, err := client.NewSession()
	if err != nil {
		_ = sendJSON(ServerWSMessage{Type: "error", Message: "创建 SSH 会话失败: " + err.Error()})
		return
	}
	muRes.Lock()
	sshSess = session
	muRes.Unlock()

	modes := ssh.TerminalModes{
		ssh.ECHO:          1,
		ssh.TTY_OP_ISPEED: 14400,
		ssh.TTY_OP_OSPEED: 14400,
	}
	if err := session.RequestPty("xterm-256color", 36, 120, modes); err != nil {
		_ = sendJSON(ServerWSMessage{Type: "error", Message: "申请 PTY 失败: " + err.Error()})
		return
	}

	stdin, err := session.StdinPipe()
	if err != nil {
		_ = sendJSON(ServerWSMessage{Type: "error", Message: "绑定标准输入失败: " + err.Error()})
		return
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		_ = sendJSON(ServerWSMessage{Type: "error", Message: "绑定标准输出失败: " + err.Error()})
		return
	}
	stderr, err := session.StderrPipe()
	if err != nil {
		_ = sendJSON(ServerWSMessage{Type: "error", Message: "绑定标准错误失败: " + err.Error()})
		return
	}
	if err := session.Shell(); err != nil {
		_ = sendJSON(ServerWSMessage{Type: "error", Message: "启动远端 Shell 失败: " + err.Error()})
		return
	}

	if err := sendJSON(ServerWSMessage{Type: "ready", Host: cfg.Host}); err != nil {
		return
	}

	var wg sync.WaitGroup
	pumpOut := func(r io.Reader) {
		defer wg.Done()
		buf := make([]byte, 8192)
		for {
			n, err := r.Read(buf)
			if n > 0 {
				if wErr := sendJSON(ServerWSMessage{Type: "output", Data: string(buf[:n])}); wErr != nil {
					shutdownAll()
					return
				}
			}
			if err != nil {
				return
			}
		}
	}

	wg.Add(2)
	go pumpOut(stdout)
	go pumpOut(stderr)

	// 等待远端 Shell 自然结束，推送 closed 帧并唤醒读循环退出。
	waitDone := make(chan struct{})
	go func() {
		defer close(waitDone)
		_ = session.Wait()
		wg.Wait()
		_ = sendJSON(ServerWSMessage{Type: "closed"})
		shutdownAll()
	}()

	// 客户端 WS 读循环。
	for {
		msgType, raw, err := ws.ReadMessage()
		if err != nil {
			break
		}
		if msgType != websocket.TextMessage && msgType != websocket.BinaryMessage {
			continue
		}
		var msg ClientWSMessage
		if err := json.Unmarshal(raw, &msg); err != nil {
			continue
		}
		switch msg.Type {
		case "input":
			if msg.Data != "" {
				if _, err := io.WriteString(stdin, msg.Data); err != nil {
					shutdownAll()
					<-waitDone
					return
				}
			}
		case "resize":
			cols, rows := msg.Cols, msg.Rows
			if cols < 1 {
				cols = 80
			}
			if rows < 1 {
				rows = 24
			}
			if cols > 1000 {
				cols = 1000
			}
			if rows > 1000 {
				rows = 1000
			}
			_ = session.WindowChange(rows, cols)
		case "ping":
			_ = sendJSON(ServerWSMessage{Type: "pong"})
		}
	}

	_ = stdin.Close()
	shutdownAll()
	<-waitDone
}
