package terminal

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// embeddedSSHServer 是零外部容器依赖的纯 Go 嵌入式测试 SSH/SFTP/direct-tcpip 服务端。
type embeddedSSHServer struct {
	addr       string
	host       string
	port       int
	rootDir    string
	ln         net.Listener
	mu         sync.Mutex
	lastCols   int
	lastRows   int
	resizeCh   chan [2]int
	wg         sync.WaitGroup
	stopOnce   sync.Once
	directAddr string
}

func startEmbeddedSSHServer(t *testing.T, username, password string, authorizedPub ssh.PublicKey, directAddr string) *embeddedSSHServer {
	t.Helper()

	hostKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	hostSigner, err := ssh.NewSignerFromKey(hostKey)
	if err != nil {
		t.Fatal(err)
	}

	cfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			if c.User() == username && string(pass) == password && password != "" {
				return &ssh.Permissions{}, nil
			}
			return nil, errors.New("bad password")
		},
		PublicKeyCallback: func(c ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if authorizedPub != nil && bytes.Equal(key.Marshal(), authorizedPub.Marshal()) {
				return &ssh.Permissions{}, nil
			}
			return nil, errors.New("unauthorized key")
		},
	}
	cfg.AddHostKey(hostSigner)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	host, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(portStr)

	s := &embeddedSSHServer{
		addr:       ln.Addr().String(),
		host:       host,
		port:       port,
		rootDir:    t.TempDir(),
		ln:         ln,
		resizeCh:   make(chan [2]int, 8),
		directAddr: directAddr,
	}

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		for {
			rawConn, err := ln.Accept()
			if err != nil {
				return
			}
			s.wg.Add(1)
			go func(c net.Conn) {
				defer s.wg.Done()
				s.handleConn(c, cfg)
			}(rawConn)
		}
	}()

	t.Cleanup(func() {
		s.stopOnce.Do(func() { _ = ln.Close() })
		s.wg.Wait()
	})
	return s
}

func (s *embeddedSSHServer) handleConn(raw net.Conn, cfg *ssh.ServerConfig) {
	defer raw.Close()
	sc, chans, reqs, err := ssh.NewServerConn(raw, cfg)
	if err != nil {
		return
	}
	defer sc.Close()
	go ssh.DiscardRequests(reqs)

	for newCh := range chans {
		switch newCh.ChannelType() {
		case "session":
			ch, inReqs, err := newCh.Accept()
			if err != nil {
				continue
			}
			go s.handleSession(ch, inReqs)
		case "direct-tcpip":
			s.handleDirectTCPIP(newCh)
		default:
			_ = newCh.Reject(ssh.UnknownChannelType, "unsupported")
		}
	}
}

func (s *embeddedSSHServer) handleSession(ch ssh.Channel, inReqs <-chan *ssh.Request) {
	defer ch.Close()
	for req := range inReqs {
		switch req.Type {
		case "pty-req":
			_ = req.Reply(true, nil)
		case "window-change":
			if len(req.Payload) >= 8 {
				cols := int(binary.BigEndian.Uint32(req.Payload[0:4]))
				rows := int(binary.BigEndian.Uint32(req.Payload[4:8]))
				s.mu.Lock()
				s.lastCols, s.lastRows = cols, rows
				s.mu.Unlock()
				select {
				case s.resizeCh <- [2]int{cols, rows}:
				default:
				}
			}
			_ = req.Reply(true, nil)
		case "shell":
			_ = req.Reply(true, nil)
			go func() {
				defer ch.Close()
				_, _ = io.WriteString(ch, "WELCOME-MOCK-SSH\n")
				buf := make([]byte, 1024)
				for {
					n, err := ch.Read(buf)
					if n > 0 {
						line := string(buf[:n])
						_, _ = io.WriteString(ch, "ECHO:"+line)
						if strings.Contains(line, "exit") {
							_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
							return
						}
					}
					if err != nil {
						return
					}
				}
			}()
		case "subsystem":
			if len(req.Payload) >= 4 && string(req.Payload[4:]) == "sftp" {
				_ = req.Reply(true, nil)
				srv, err := sftp.NewServer(ch, sftp.WithServerWorkingDirectory(s.rootDir))
				if err != nil {
					return
				}
				go func() {
					_ = srv.Serve()
					_ = srv.Close()
				}()
			} else {
				_ = req.Reply(false, nil)
			}
		default:
			_ = req.Reply(false, nil)
		}
	}
}

func (s *embeddedSSHServer) handleDirectTCPIP(newCh ssh.NewChannel) {
	if s.directAddr == "" {
		_ = newCh.Reject(ssh.Prohibited, "no direct target")
		return
	}
	ch, reqs, err := newCh.Accept()
	if err != nil {
		return
	}
	go ssh.DiscardRequests(reqs)

	target, err := net.DialTimeout("tcp", s.directAddr, 5*time.Second)
	if err != nil {
		_ = ch.Close()
		return
	}
	go func() {
		defer ch.Close()
		defer target.Close()
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, _ = io.Copy(target, ch)
		}()
		go func() {
			defer wg.Done()
			_, _ = io.Copy(ch, target)
		}()
		wg.Wait()
	}()
}

func TestCleanRemotePathTraversalBlocked(t *testing.T) {
	bad := []string{
		"/etc/../shadow",
		"../secret.txt",
		"foo/../../bar",
		"/tmp/\x00evil",
		"/tmp/a\nb",
		`C:\Windows\System32`,
		`..\etc\passwd`,
	}
	for _, p := range bad {
		if got, err := CleanRemotePath(p); err == nil {
			t.Errorf("CleanRemotePath(%q) = %q, want error", p, got)
		}
	}

	good := map[string]string{
		"":              "/",
		".":             "/",
		"/":             "/",
		"home/ubuntu":   "/home/ubuntu",
		"/var//log/":    "/var/log",
		"/tmp/test.txt": "/tmp/test.txt",
	}
	for in, want := range good {
		got, err := CleanRemotePath(in)
		if err != nil || got != want {
			t.Errorf("CleanRemotePath(%q) = (%q, %v), want (%q, nil)", in, got, err, want)
		}
	}
}

func TestWebSSHBridgeInputResizeAndGracefulShutdown(t *testing.T) {
	srv := startEmbeddedSSHServer(t, "tester", "test-pass-123", nil, "")
	mgr := NewManager()

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	wsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		BridgeWebSSH(r.Context(), mgr, ws, SSHAuthConfig{
			Host:     srv.host,
			Port:     srv.port,
			Username: "tester",
			AuthType: "password",
			Secret:   "test-pass-123",
		})
	}))
	defer wsSrv.Close()

	wsURL := "ws" + strings.TrimPrefix(wsSrv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer conn.Close()

	// 1. 收到 ready 帧
	var ready ServerWSMessage
	if err := conn.ReadJSON(&ready); err != nil {
		t.Fatalf("read ready: %v", err)
	}
	if ready.Type != "ready" || ready.Host != srv.host {
		t.Fatalf("unexpected ready frame: %+v", ready)
	}
	if mgr.ActiveSshSessions() != 1 {
		t.Fatalf("ActiveSshSessions = %d, want 1", mgr.ActiveSshSessions())
	}

	// 2. 发送 input 并收到回显 output
	if err := conn.WriteJSON(ClientWSMessage{Type: "input", Data: "uname -a\n"}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	var acc strings.Builder
	for time.Now().Before(deadline) {
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		var msg ServerWSMessage
		if err := conn.ReadJSON(&msg); err != nil {
			t.Fatalf("read output: %v", err)
		}
		if msg.Type == "output" {
			acc.WriteString(msg.Data)
			if strings.Contains(acc.String(), "ECHO:uname -a") {
				break
			}
		}
	}
	if !strings.Contains(acc.String(), "ECHO:uname -a") {
		t.Fatalf("expected echoed output, got %q", acc.String())
	}

	// 3. 发送 resize 并确认嵌入式 SSH 服务端收到 window-change
	if err := conn.WriteJSON(ClientWSMessage{Type: "resize", Cols: 132, Rows: 42}); err != nil {
		t.Fatal(err)
	}
	select {
	case dim := <-srv.resizeCh:
		if dim != [2]int{132, 42} {
			t.Fatalf("resize dim = %v, want [132 42]", dim)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for SSH window-change")
	}

	// 4. ping / pong
	if err := conn.WriteJSON(ClientWSMessage{Type: "ping"}); err != nil {
		t.Fatal(err)
	}
	for {
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		var msg ServerWSMessage
		if err := conn.ReadJSON(&msg); err != nil {
			t.Fatalf("read pong: %v", err)
		}
		if msg.Type == "pong" {
			break
		}
	}

	// 5. 优雅停机：CloseAll 立即断开活跃会话并将计数清零
	mgr.CloseAll()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := conn.ReadMessage(); err == nil {
		t.Fatal("expected websocket to close after CloseAll")
	}

	waitDead := time.Now().Add(3 * time.Second)
	for mgr.ActiveSshSessions() != 0 && time.Now().Before(waitDead) {
		time.Sleep(20 * time.Millisecond)
	}
	if mgr.ActiveSshSessions() != 0 {
		t.Fatalf("ActiveSshSessions after CloseAll = %d, want 0", mgr.ActiveSshSessions())
	}
}

func TestSFTPLifecycleAndTruncation(t *testing.T) {
	srv := startEmbeddedSSHServer(t, "sftpuser", "sftp-pass-999", nil, "")
	cfg := SSHAuthConfig{
		Host:     srv.host,
		Port:     srv.port,
		Username: "sftpuser",
		AuthType: "password",
		Secret:   "sftp-pass-999",
	}
	ctx := context.Background()

	// pkg/sftp 在 Unix 上按真实绝对路径访问，使用测试隔离目录。
	workDir := filepath.ToSlash(srv.rootDir)

	// 1. 创建子目录
	subDir := workDir + "/sub"
	if _, err := SFTPMkdir(ctx, cfg, subDir); err != nil {
		t.Fatalf("SFTPMkdir: %v", err)
	}

	// 2. 写入与预览文件
	filePath := subDir + "/hello.txt"
	if _, err := SFTPWriteFile(ctx, cfg, filePath, "hello-cf-oci"); err != nil {
		t.Fatalf("SFTPWriteFile: %v", err)
	}
	prev, err := SFTPReadPreview(ctx, cfg, filePath)
	if err != nil {
		t.Fatalf("SFTPReadPreview: %v", err)
	}
	if prev.Content != "hello-cf-oci" || prev.Truncated {
		t.Fatalf("unexpected preview: %+v", prev)
	}

	// 3. 列目录
	_, items, err := SFTPListDir(ctx, cfg, subDir)
	if err != nil {
		t.Fatalf("SFTPListDir: %v", err)
	}
	if len(items) != 1 || items[0].Name != "hello.txt" {
		t.Fatalf("unexpected dir items: %+v", items)
	}

	// 4. 重命名
	renamedPath := subDir + "/renamed.txt"
	if _, _, err := SFTPRename(ctx, cfg, filePath, renamedPath); err != nil {
		t.Fatalf("SFTPRename: %v", err)
	}

	// 5. 上传与下载（验证 >512KB 文件预览截断）
	bigBytes := bytes.Repeat([]byte("A"), int(MaxSFTPPreviewBytes)+2048)
	bigPath := subDir + "/big.log"
	if _, n, err := SFTPUpload(ctx, cfg, bigPath, bytes.NewReader(bigBytes)); err != nil || n != int64(len(bigBytes)) {
		t.Fatalf("SFTPUpload: n=%d err=%v", n, err)
	}
	bigPrev, err := SFTPReadPreview(ctx, cfg, bigPath)
	if err != nil {
		t.Fatalf("SFTPReadPreview big: %v", err)
	}
	if !bigPrev.Truncated || int64(len(bigPrev.Content)) != MaxSFTPPreviewBytes {
		t.Fatalf("expected truncated=true len=%d, got truncated=%v len=%d", MaxSFTPPreviewBytes, bigPrev.Truncated, len(bigPrev.Content))
	}

	var dlBuf bytes.Buffer
	if err := SFTPDownload(ctx, cfg, renamedPath, func(_ string, _ int64) io.Writer { return &dlBuf }); err != nil {
		t.Fatalf("SFTPDownload: %v", err)
	}
	if dlBuf.String() != "hello-cf-oci" {
		t.Fatalf("downloaded = %q, want hello-cf-oci", dlBuf.String())
	}

	// 6. 删除文件与目录
	if _, err := SFTPRemove(ctx, cfg, renamedPath); err != nil {
		t.Fatalf("SFTPRemove file: %v", err)
	}
	if _, err := SFTPRemove(ctx, cfg, subDir); err != nil {
		t.Fatalf("SFTPRemove dir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(srv.rootDir, "sub")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("sub dir should be deleted, err=%v", err)
	}
}

func TestSFTPUploadNonRootDirectoryAndFullPath(t *testing.T) {
	srv := startEmbeddedSSHServer(t, "sftpuser", "sftp-pass-999", nil, "")
	cfg := SSHAuthConfig{
		Host:     srv.host,
		Port:     srv.port,
		Username: "sftpuser",
		AuthType: "password",
		Secret:   "sftp-pass-999",
	}
	ctx := context.Background()

	workDir := filepath.ToSlash(srv.rootDir)
	subDir := workDir + "/sub"
	if _, err := SFTPMkdir(ctx, cfg, subDir); err != nil {
		t.Fatalf("SFTPMkdir: %v", err)
	}

	// 1. 传入非根目录路径（无尾 /），自动识别目标为目录并拼接文件名
	gotDirPath, n1, err := SFTPUpload(ctx, cfg, subDir, bytes.NewReader([]byte("via-dir-path")), "dir-target.txt")
	if err != nil {
		t.Fatalf("SFTPUpload dir path failed: %v", err)
	}
	wantDirPath := subDir + "/dir-target.txt"
	if gotDirPath != wantDirPath || n1 != int64(len("via-dir-path")) {
		t.Fatalf("SFTPUpload dir path = (%q, %d), want (%q, %d)", gotDirPath, n1, wantDirPath, len("via-dir-path"))
	}
	prev1, err := SFTPReadPreview(ctx, cfg, wantDirPath)
	if err != nil || prev1.Content != "via-dir-path" {
		t.Fatalf("preview dir upload = (%+v, %v)", prev1, err)
	}

	// 2. 传入完整目标文件路径（/sub/a.txt）
	fullPath := subDir + "/a.txt"
	gotFullPath, n2, err := SFTPUpload(ctx, cfg, fullPath, bytes.NewReader([]byte("via-full-path")), "ignored.txt")
	if err != nil {
		t.Fatalf("SFTPUpload full path failed: %v", err)
	}
	if gotFullPath != fullPath || n2 != int64(len("via-full-path")) {
		t.Fatalf("SFTPUpload full path = (%q, %d), want (%q, %d)", gotFullPath, n2, fullPath, len("via-full-path"))
	}
	prev2, err := SFTPReadPreview(ctx, cfg, fullPath)
	if err != nil || prev2.Content != "via-full-path" {
		t.Fatalf("preview full upload = (%+v, %v)", prev2, err)
	}
}

func TestNoVNCBridgeDirectTCPIPAndShutdown(t *testing.T) {
	// 启动模拟 RFB VNC TCP 服务端
	vncLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer vncLn.Close()
	go func() {
		for {
			c, err := vncLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = conn.Write([]byte("RFB 003.008\n"))
				buf := make([]byte, 256)
				for {
					n, err := conn.Read(buf)
					if n > 0 {
						_, _ = conn.Write(append([]byte("ACK:"), buf[:n]...))
					}
					if err != nil {
						return
					}
				}
			}(c)
		}
	}()

	// 生成客户端 RSA 私钥并启动支持 direct-tcpip 的嵌入式 SSH 中继
	clientKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	pub, err := ssh.NewPublicKey(&clientKey.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	privPEM := string(pem.EncodeToMemory(&pem.Block{
		Type:  "RSA PRIVATE KEY",
		Bytes: x509.MarshalPKCS1PrivateKey(clientKey),
	}))

	sshRelay := startEmbeddedSSHServer(t, "ocid1.instanceconsoleconnection.oc1..demo", "", pub, vncLn.Addr().String())
	mgr := NewManager()

	vncConnStr := fmt.Sprintf(
		"ssh -o ProxyCommand='ssh -W %%h:%%p -p %d ocid1.instanceconsoleconnection.oc1..demo@%s' -N -L localhost:5900:127.0.0.1:5900 ocid1.instance.oc1..demo",
		sshRelay.port, sshRelay.host,
	)

	upgrader := websocket.Upgrader{
		Subprotocols: []string{"binary"},
		CheckOrigin:  func(*http.Request) bool { return true },
	}
	wsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		BridgeNoVNC(r.Context(), mgr, ws, VNCTunnelSpec{
			VncConnectionString: vncConnStr,
			PrivateKeyPEM:       privPEM,
		})
	}))
	defer wsSrv.Close()

	wsURL := "ws" + strings.TrimPrefix(wsSrv.URL, "http")
	dialer := websocket.Dialer{Subprotocols: []string{"binary"}}
	conn, _, err := dialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial vnc ws: %v", err)
	}
	defer conn.Close()

	// 收到模拟 VNC 服务端发出的 RFB 握手二进制帧
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	mt, payload, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read rfb banner: %v", err)
	}
	if mt != websocket.BinaryMessage || string(payload) != "RFB 003.008\n" {
		t.Fatalf("unexpected RFB frame: type=%d data=%q", mt, string(payload))
	}

	// 发送客户端二进制帧并验证经 direct-tcpip 往返
	if err := conn.WriteMessage(websocket.BinaryMessage, []byte("RFB 003.008\n")); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, ack, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read rfb ack: %v", err)
	}
	if string(ack) != "ACK:RFB 003.008\n" {
		t.Fatalf("unexpected RFB ack: %q", string(ack))
	}

	// 优雅停机清理 noVNC 会话
	mgr.CloseAll()
	waitDead := time.Now().Add(3 * time.Second)
	for mgr.ActiveVncSessions() != 0 && time.Now().Before(waitDead) {
		time.Sleep(20 * time.Millisecond)
	}
	if mgr.ActiveVncSessions() != 0 {
		t.Fatalf("ActiveVncSessions after CloseAll = %d, want 0", mgr.ActiveVncSessions())
	}
}
