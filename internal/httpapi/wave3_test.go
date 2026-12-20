package httpapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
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

	"ocicore/internal/backupsvc"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
	"ocicore/internal/terminal"
	"ocicore/internal/tgbot"
)

// w3SSHServer 是 httpapi 集成测试用的嵌入式纯 Go SSH/SFTP/direct-tcpip 服务端。
type w3SSHServer struct {
	host       string
	port       int
	rootDir    string
	directAddr string
}

func startW3SSHServer(t *testing.T, username, password string, pubKeyChecker func(ssh.PublicKey) bool, directAddr string) *w3SSHServer {
	t.Helper()
	hostKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(hostKey)
	if err != nil {
		t.Fatal(err)
	}

	cfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			if c.User() == username && string(pass) == password && password != "" {
				return &ssh.Permissions{}, nil
			}
			return nil, errors.New("denied")
		},
		PublicKeyCallback: func(_ ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if pubKeyChecker != nil && pubKeyChecker(key) {
				return &ssh.Permissions{}, nil
			}
			return nil, errors.New("denied")
		},
	}
	cfg.AddHostKey(signer)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	host, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(portStr)
	s := &w3SSHServer{host: host, port: port, rootDir: t.TempDir(), directAddr: directAddr}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			raw, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func(c net.Conn) {
				defer wg.Done()
				defer c.Close()
				sc, chans, reqs, err := ssh.NewServerConn(c, cfg)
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
						go func() {
							defer ch.Close()
							for req := range inReqs {
								switch req.Type {
								case "pty-req", "window-change":
									_ = req.Reply(true, nil)
								case "shell":
									_ = req.Reply(true, nil)
									go func() {
										defer ch.Close()
										_, _ = io.WriteString(ch, "READY-SHELL\n")
										buf := make([]byte, 512)
										for {
											n, err := ch.Read(buf)
											if n > 0 {
												_, _ = io.WriteString(ch, "OUT:"+string(buf[:n]))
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
										if err == nil {
											go func() {
												_ = srv.Serve()
												_ = srv.Close()
											}()
										}
									} else {
										_ = req.Reply(false, nil)
									}
								default:
									_ = req.Reply(false, nil)
								}
							}
						}()
					case "direct-tcpip":
						if s.directAddr == "" {
							_ = newCh.Reject(ssh.Prohibited, "no direct")
							continue
						}
						ch, rqs, err := newCh.Accept()
						if err != nil {
							continue
						}
						go ssh.DiscardRequests(rqs)
						go func() {
							defer ch.Close()
							dst, err := net.DialTimeout("tcp", s.directAddr, 3*time.Second)
							if err != nil {
								return
							}
							defer dst.Close()
							var cwg sync.WaitGroup
							cwg.Add(2)
							go func() { defer cwg.Done(); _, _ = io.Copy(dst, ch) }()
							go func() { defer cwg.Done(); _, _ = io.Copy(ch, dst) }()
							cwg.Wait()
						}()
					default:
						_ = newCh.Reject(ssh.UnknownChannelType, "unsupported")
					}
				}
			}(raw)
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		wg.Wait()
	})
	return s
}

func TestWave3TerminalWebSSHAndSFTP(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()
	sshSrv := startW3SSHServer(t, "ops", "secret-ssh-pass", nil, "")

	// 1. 初始终端状态
	resp := h.get("/api/terminal/status")
	expectStatus(t, resp, http.StatusOK)
	st := decode[struct {
		WebSSHEnabled     bool `json:"websshEnabled"`
		ActiveSshSessions int  `json:"activeSshSessions"`
		ActiveVncSessions int  `json:"activeVncSessions"`
	}](t, resp)
	if !st.WebSSHEnabled || st.ActiveSshSessions != 0 || st.ActiveVncSessions != 0 {
		t.Fatalf("unexpected initial terminal status: %+v", st)
	}

	// 2. 创建 SSH 连接档案并确认 DTO 零密文/明文回显
	resp = h.post("/api/ssh/connections", map[string]any{
		"name":     "local-ssh",
		"host":     sshSrv.host,
		"port":     sshSrv.port,
		"username": "ops",
		"authType": "password",
		"secret":   "secret-ssh-pass",
	})
	expectStatus(t, resp, http.StatusCreated)
	rawCreate, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if strings.Contains(string(rawCreate), "secret-ssh-pass") {
		t.Fatalf("SSH connection DTO leaked secret: %s", string(rawCreate))
	}
	var created struct {
		Item store.SshConnection `json:"item"`
	}
	if err := json.Unmarshal(rawCreate, &created); err != nil {
		t.Fatal(err)
	}
	connID := created.Item.ID
	if !created.Item.HasSecret || created.Item.HasPassphrase {
		t.Fatalf("unexpected SSH connection flags: %+v", created.Item)
	}

	// PUT 空 secret 保留原密文
	resp = h.do(http.MethodPut, "/api/ssh/connections/"+connID, map[string]any{
		"name": "local-ssh-renamed",
	}, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	// Reorder
	resp = h.post("/api/ssh/connections/reorder", map[string]any{"ids": []string{connID}})
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	// 3. 签发一次性 WebSSH 票据并通过 WebSocket 交互
	resp = h.post("/api/ssh/connections/"+connID+"/session", nil)
	expectStatus(t, resp, http.StatusOK)
	sessOut := decode[struct {
		Ticket       string `json:"ticket"`
		ExpiresAt    string `json:"expiresAt"`
		ConnectionID string `json:"connectionId"`
	}](t, resp)
	if sessOut.Ticket == "" || sessOut.ConnectionID != connID {
		t.Fatalf("unexpected session ticket: %+v", sessOut)
	}

	// 跨源 Origin 必须被拒绝 (403)
	wsURL := "ws" + strings.TrimPrefix(h.srv.URL, "http") + "/api/ssh/ws?ticket=" + url.QueryEscape(sessOut.Ticket)
	_, badResp, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": []string{"https://evil.example.com"}})
	if err == nil || badResp == nil || badResp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin WS should be rejected with 403, err=%v resp=%v", err, badResp)
	}

	// 同源建连成功
	wsConn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": []string{h.srv.URL}})
	if err != nil {
		t.Fatalf("dial ssh ws: %v", err)
	}
	var ready terminal.ServerWSMessage
	if err := wsConn.ReadJSON(&ready); err != nil || ready.Type != "ready" {
		t.Fatalf("ready frame = %+v err=%v", ready, err)
	}
	if err := wsConn.WriteJSON(terminal.ClientWSMessage{Type: "input", Data: "whoami\n"}); err != nil {
		t.Fatal(err)
	}
	if err := wsConn.WriteJSON(terminal.ClientWSMessage{Type: "resize", Cols: 120, Rows: 36}); err != nil {
		t.Fatal(err)
	}
	gotOut := false
	for i := 0; i < 6; i++ {
		_ = wsConn.SetReadDeadline(time.Now().Add(2 * time.Second))
		var m terminal.ServerWSMessage
		if err := wsConn.ReadJSON(&m); err != nil {
			t.Fatalf("read ws output: %v", err)
		}
		if m.Type == "output" && strings.Contains(m.Data, "OUT:whoami") {
			gotOut = true
			break
		}
	}
	if !gotOut {
		t.Fatal("did not receive echoed WebSSH output")
	}
	wsConn.Close()

	// 票据单次消费即焚：重放同一票据必须返回 401
	_, replayResp, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": []string{h.srv.URL}})
	if err == nil || replayResp == nil || replayResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed ticket should fail with 401, err=%v resp=%v", err, replayResp)
	}

	// 4. SFTP 全链路 + 路径穿越攻击拦截
	workDir := filepath.ToSlash(sshSrv.rootDir)
	resp = h.get("/api/ssh/connections/" + connID + "/files?path=" + url.QueryEscape("/etc/../passwd"))
	expectErrorCode(t, resp, http.StatusUnprocessableEntity, "invalid_path")

	resp = h.post("/api/ssh/connections/"+connID+"/files/mkdir", map[string]any{"path": workDir + "/dir1"})
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	resp = h.do(http.MethodPut, "/api/ssh/connections/"+connID+"/files/write", map[string]any{
		"path": workDir + "/dir1/a.txt", "content": "wave3-sftp-content",
	}, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	resp = h.get("/api/ssh/connections/" + connID + "/files/view?path=" + url.QueryEscape(workDir+"/dir1/a.txt"))
	expectStatus(t, resp, http.StatusOK)
	viewOut := decode[terminal.SFTPPreviewResult](t, resp)
	if viewOut.Content != "wave3-sftp-content" || viewOut.Truncated {
		t.Fatalf("unexpected sftp view: %+v", viewOut)
	}

	// Upload multipart（完整目标文件路径）
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	_ = mw.WriteField("path", workDir+"/dir1/up.bin")
	fw, _ := mw.CreateFormFile("file", "up.bin")
	_, _ = fw.Write([]byte("uploaded-binary-payload"))
	mw.Close()
	upReq, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/api/ssh/connections/"+connID+"/files/upload", &mp)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upReq.Header.Set(csrfHeader, csrfValue)
	upResp, err := h.client.Do(upReq)
	if err != nil {
		t.Fatal(err)
	}
	expectStatus(t, upResp, http.StatusOK)
	upResp.Body.Close()

	// Upload multipart（非根目录路径无尾 / 兼容，自动拼接文件名）
	var mpDir bytes.Buffer
	mwDir := multipart.NewWriter(&mpDir)
	_ = mwDir.WriteField("path", workDir+"/dir1")
	fwDir, _ := mwDir.CreateFormFile("file", "from-dir.bin")
	_, _ = fwDir.Write([]byte("uploaded-via-dir-path"))
	mwDir.Close()
	upDirReq, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/api/ssh/connections/"+connID+"/files/upload", &mpDir)
	upDirReq.Header.Set("Content-Type", mwDir.FormDataContentType())
	upDirReq.Header.Set(csrfHeader, csrfValue)
	upDirResp, err := h.client.Do(upDirReq)
	if err != nil {
		t.Fatal(err)
	}
	expectStatus(t, upDirResp, http.StatusOK)
	upDirOut := decode[struct {
		OK   bool   `json:"ok"`
		Path string `json:"path"`
		Size int64  `json:"size"`
	}](t, upDirResp)
	if !upDirOut.OK || upDirOut.Path != workDir+"/dir1/from-dir.bin" || upDirOut.Size != int64(len("uploaded-via-dir-path")) {
		t.Fatalf("unexpected dir upload response: %+v", upDirOut)
	}

	// Download
	dlResp := h.get("/api/ssh/connections/" + connID + "/files/download?path=" + url.QueryEscape(workDir+"/dir1/up.bin"))
	expectStatus(t, dlResp, http.StatusOK)
	dlBytes, _ := io.ReadAll(dlResp.Body)
	dlResp.Body.Close()
	if string(dlBytes) != "uploaded-binary-payload" {
		t.Fatalf("downloaded = %q", string(dlBytes))
	}

	// Rename + List + Delete
	resp = h.post("/api/ssh/connections/"+connID+"/files/rename", map[string]any{
		"oldPath": workDir + "/dir1/a.txt", "newPath": workDir + "/dir1/b.txt",
	})
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	resp = h.get("/api/ssh/connections/" + connID + "/files?path=" + url.QueryEscape(workDir+"/dir1"))
	expectStatus(t, resp, http.StatusOK)
	listOut := decode[struct {
		Path  string                  `json:"path"`
		Items []terminal.SFTPFileItem `json:"items"`
	}](t, resp)
	if len(listOut.Items) != 3 {
		t.Fatalf("expected 3 items in dir1, got %+v", listOut.Items)
	}

	resp = h.do(http.MethodDelete, "/api/ssh/connections/"+connID+"/files?path="+url.QueryEscape(workDir+"/dir1/b.txt"), nil, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	// 5. Tier 2 关闭 websshEnabled=false 后，WebSSH 与 SFTP 全部返回 403 terminal_disabled
	resp = h.do(http.MethodPut, "/api/terminal/config", map[string]any{"websshEnabled": false}, true)
	expectErrorCode(t, resp, http.StatusForbidden, "admin_password_required")

	resp = h.do(http.MethodPut, "/api/terminal/config", map[string]any{
		"websshEnabled":  false,
		"admin_password": "a-very-long-password",
	}, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	resp = h.post("/api/ssh/connections/"+connID+"/session", nil)
	expectErrorCode(t, resp, http.StatusForbidden, "terminal_disabled")

	resp = h.get("/api/ssh/connections/" + connID + "/files?path=/")
	expectErrorCode(t, resp, http.StatusForbidden, "terminal_disabled")

	// 删除 SSH 连接档案
	resp = h.do(http.MethodDelete, "/api/ssh/connections/"+connID, nil, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()
}

func TestWave3ConsoleConnectionsAndNoVNC(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	// 模拟 VNC TCP 服务端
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
				buf := make([]byte, 128)
				n, _ := conn.Read(buf)
				if n > 0 {
					_, _ = conn.Write(append([]byte("VNC-OK:"), buf[:n]...))
				}
			}(c)
		}
	}()

	// 允许测试期间创建的任意 RSA 临时公钥登录模拟中继
	var (
		keyMu      sync.Mutex
		registered ssh.PublicKey
	)
	sshRelay := startW3SSHServer(t, "", "", func(k ssh.PublicKey) bool {
		keyMu.Lock()
		defer keyMu.Unlock()
		return registered != nil && bytes.Equal(registered.Marshal(), k.Marshal())
	}, vncLn.Addr().String())

	vncConnStr := fmt.Sprintf(
		"ssh -o ProxyCommand='ssh -W %%h:%%p -p %d ocid1.instanceconsoleconnection.oc1..c1@%s' -N -L localhost:5900:127.0.0.1:5900 ocid1.instance.oc1..i1",
		sshRelay.port, sshRelay.host,
	)

	var deletedConnID string
	acc := attachMockOCI(t, h, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/instanceConsoleConnections"):
			_ = json.NewEncoder(w).Encode([]ociclient.InstanceConsoleConnection{{
				ID:                  "ocid1.instanceconsoleconnection.oc1..c1",
				InstanceID:          "ocid1.instance.oc1..i1",
				LifecycleState:      "ACTIVE",
				VncConnectionString: vncConnStr,
			}})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/instanceConsoleConnections"):
			var body struct {
				PublicKey string `json:"publicKey"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			pub, _, _, _, err := ssh.ParseAuthorizedKey([]byte(body.PublicKey))
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			keyMu.Lock()
			registered = pub
			keyMu.Unlock()
			_ = json.NewEncoder(w).Encode(ociclient.InstanceConsoleConnection{
				ID:                  "ocid1.instanceconsoleconnection.oc1..c1",
				InstanceID:          "ocid1.instance.oc1..i1",
				LifecycleState:      "ACTIVE",
				VncConnectionString: vncConnStr,
			})
		case r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/instanceConsoleConnections/"):
			deletedConnID = filepath.Base(r.URL.Path)
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	})

	// 1. 查询 Console Connections 与 Cloud Shell 深链
	resp := h.get("/api/accounts/" + acc.ID + "/instances/ocid1.instance.oc1..i1/console-connections?region=ap-tokyo-1")
	expectStatus(t, resp, http.StatusOK)
	listRes := decode[struct {
		Items         []ociclient.InstanceConsoleConnection `json:"items"`
		CloudShellURL string                                `json:"cloudShellUrl"`
	}](t, resp)
	if len(listRes.Items) != 1 || listRes.CloudShellURL != "https://cloud.oracle.com/?region=ap-tokyo-1" {
		t.Fatalf("unexpected console connections response: %+v", listRes)
	}

	// 2. 留空 sshPublicKey 自动生成临时 RSA 密钥并返回 vncSessionId
	resp = h.post("/api/accounts/"+acc.ID+"/instances/ocid1.instance.oc1..i1/console-connections", map[string]any{
		"region": "ap-tokyo-1",
	})
	expectStatus(t, resp, http.StatusCreated)
	created := decode[struct {
		Item         ociclient.InstanceConsoleConnection `json:"item"`
		VncSessionID string                              `json:"vncSessionId"`
	}](t, resp)
	if created.VncSessionID == "" || created.Item.ID == "" {
		t.Fatalf("expected ephemeral vncSessionId, got %+v", created)
	}

	// 3. POST /api/vnc/start 换取一次性票据 + GET /api/vnc/ws 二进制透传
	resp = h.post("/api/vnc/start", map[string]any{
		"accountId":    acc.ID,
		"region":       "ap-tokyo-1",
		"instanceId":   "ocid1.instance.oc1..i1",
		"vncSessionId": created.VncSessionID,
	})
	expectStatus(t, resp, http.StatusOK)
	vncStart := decode[struct {
		Ticket    string `json:"ticket"`
		ExpiresAt string `json:"expiresAt"`
	}](t, resp)
	if vncStart.Ticket == "" {
		t.Fatal("missing vnc ticket")
	}

	wsURL := "ws" + strings.TrimPrefix(h.srv.URL, "http") + "/api/vnc/ws?ticket=" + url.QueryEscape(vncStart.Ticket)
	dialer := websocket.Dialer{Subprotocols: []string{"binary"}}
	wsConn, _, err := dialer.Dial(wsURL, http.Header{"Origin": []string{h.srv.URL}})
	if err != nil {
		t.Fatalf("dial vnc ws: %v", err)
	}
	_ = wsConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	mt, banner, err := wsConn.ReadMessage()
	if err != nil || mt != websocket.BinaryMessage || string(banner) != "RFB 003.008\n" {
		t.Fatalf("vnc banner = (%d, %q, %v)", mt, string(banner), err)
	}
	_ = wsConn.WriteMessage(websocket.BinaryMessage, []byte("PING"))
	_ = wsConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, ack, err := wsConn.ReadMessage()
	if err != nil || string(ack) != "VNC-OK:PING" {
		t.Fatalf("vnc ack = (%q, %v)", string(ack), err)
	}
	wsConn.Close()

	// 4. DELETE console connection
	resp = h.do(http.MethodDelete, "/api/accounts/"+acc.ID+"/instances/ocid1.instance.oc1..i1/console-connections/ocid1.instanceconsoleconnection.oc1..c1?region=ap-tokyo-1", nil, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()
	if deletedConnID != "ocid1.instanceconsoleconnection.oc1..c1" {
		t.Fatalf("deletedConnID = %q", deletedConnID)
	}
}

func TestWave3TrafficSeriesAndSummary(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	baseTS := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	acc := attachMockOCI(t, h, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/vnicAttachments"):
			_ = json.NewEncoder(w).Encode([]ociclient.VnicAttachment{{
				ID:             "att-1",
				InstanceID:     "ocid1.instance.oc1..t1",
				VnicID:         "ocid1.vnic.oc1..v1",
				LifecycleState: "ATTACHED",
			}})
		case strings.HasSuffix(r.URL.Path, "/metrics/actions/summarizeMetricsData"):
			var body struct {
				Query string `json:"query"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			val := 6000.0 // out
			if strings.HasPrefix(body.Query, ociclient.MetricVnicFromNetworkBytes) {
				val = 12000.0 // in
			}
			_ = json.NewEncoder(w).Encode([]ociclient.MetricSeries{{
				Namespace: ociclient.NamespaceVCN,
				AggregatedDatapoints: []ociclient.Datapoint{
					{Timestamp: baseTS, Value: val},
					{Timestamp: baseTS.Add(5 * time.Minute), Value: val * 2},
				},
			}})
		default:
			http.NotFound(w, r)
		}
	})

	if err := h.store.UpsertInstance(context.Background(), store.Instance{
		ID: "ocid1.instance.oc1..t1", AccountID: acc.ID, Region: "ap-tokyo-1",
		CompartmentID: acc.TenancyOCID, DisplayName: "traffic-vm",
		LifecycleState: "RUNNING", VnicID: "ocid1.vnic.oc1..v1",
	}); err != nil {
		t.Fatal(err)
	}

	// 非法粒度/时间窗返回 422
	resp := h.get("/api/traffic/series?accountId=" + acc.ID + "&region=ap-tokyo-1&instanceId=ocid1.instance.oc1..t1&granularity=2m&window=24h")
	expectErrorCode(t, resp, http.StatusUnprocessableEntity, "invalid_granularity")

	resp = h.get("/api/traffic/series?accountId=" + acc.ID + "&region=ap-tokyo-1&instanceId=ocid1.instance.oc1..t1&granularity=1m&window=99d")
	expectErrorCode(t, resp, http.StatusUnprocessableEntity, "invalid_window")

	// 遍历全部合法粒度 1m / 5m / 1h / 1d
	for _, g := range []string{"1m", "5m", "1h", "1d"} {
		resp = h.get("/api/traffic/series?accountId=" + acc.ID + "&region=ap-tokyo-1&instanceId=ocid1.instance.oc1..t1&granularity=" + g + "&window=24h")
		expectStatus(t, resp, http.StatusOK)
		out := decode[struct {
			Granularity   string               `json:"granularity"`
			Window        string               `json:"window"`
			Points        []trafficSeriesPoint `json:"points"`
			TotalInBytes  float64              `json:"totalInBytes"`
			TotalOutBytes float64              `json:"totalOutBytes"`
			PeakInBps     float64              `json:"peakInBps"`
			PeakOutBps    float64              `json:"peakOutBps"`
		}](t, resp)
		if out.Granularity != g || len(out.Points) != 2 || out.TotalInBytes != 36000 || out.TotalOutBytes != 18000 || out.PeakInBps <= 0 {
			t.Fatalf("granularity %s unexpected output: %+v", g, out)
		}
	}

	// 汇总接口
	resp = h.get("/api/traffic/summary?accountId=" + acc.ID + "&window=30d")
	expectStatus(t, resp, http.StatusOK)
	sum := decode[struct {
		Window         string               `json:"window"`
		TotalInBytes   float64              `json:"totalInBytes"`
		TotalOutBytes  float64              `json:"totalOutBytes"`
		FreeQuotaBytes int64                `json:"freeQuotaBytes"`
		Items          []trafficSummaryItem `json:"items"`
	}](t, resp)
	if sum.FreeQuotaBytes != 10995116277760 || len(sum.Items) != 1 || sum.TotalInBytes != 36000 || sum.TotalOutBytes != 18000 {
		t.Fatalf("unexpected traffic summary: %+v", sum)
	}
}

func TestWave3TrafficSeriesAggregateEmptyAndMultiInstance(t *testing.T) {
	// 1. 空库（无账号/无活跃实例）请求空 instanceId 应返回 200 与合法空点集
	emptyH := newHarness(t)
	emptyH.setupAndLogin()

	resp := emptyH.get("/api/traffic/series?granularity=1h&window=24h")
	expectStatus(t, resp, http.StatusOK)
	emptyOut := decode[struct {
		AccountID     string               `json:"accountId"`
		Region        string               `json:"region"`
		InstanceID    string               `json:"instanceId"`
		Granularity   string               `json:"granularity"`
		Window        string               `json:"window"`
		Points        []trafficSeriesPoint `json:"points"`
		TotalInBytes  float64              `json:"totalInBytes"`
		TotalOutBytes float64              `json:"totalOutBytes"`
		PeakInBps     float64              `json:"peakInBps"`
		PeakOutBps    float64              `json:"peakOutBps"`
	}](t, resp)
	if emptyOut.InstanceID != "" || emptyOut.Granularity != "1h" || emptyOut.Window != "24h" ||
		emptyOut.Points == nil || len(emptyOut.Points) != 0 ||
		emptyOut.TotalInBytes != 0 || emptyOut.TotalOutBytes != 0 ||
		emptyOut.PeakInBps != 0 || emptyOut.PeakOutBps != 0 {
		t.Fatalf("unexpected empty aggregate series: %+v", emptyOut)
	}

	// 2. 多实例聚合返回 200 汇总曲线
	h := newHarness(t)
	h.setupAndLogin()

	baseTS := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	acc := attachMockOCI(t, h, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/metrics/actions/summarizeMetricsData"):
			var body struct {
				Query string `json:"query"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			isV2 := strings.Contains(body.Query, "ocid1.vnic.oc1..v2")
			isIn := strings.HasPrefix(body.Query, ociclient.MetricVnicFromNetworkBytes)
			val := 1000.0
			if isV2 {
				val = 2000.0
			}
			if isIn {
				val *= 3
			}
			_ = json.NewEncoder(w).Encode([]ociclient.MetricSeries{{
				Namespace: ociclient.NamespaceVCN,
				AggregatedDatapoints: []ociclient.Datapoint{
					{Timestamp: baseTS, Value: val},
					{Timestamp: baseTS.Add(5 * time.Minute), Value: val * 2},
				},
			}})
		default:
			http.NotFound(w, r)
		}
	})

	for _, inst := range []store.Instance{
		{
			ID: "ocid1.instance.oc1..agg1", AccountID: acc.ID, Region: "ap-tokyo-1",
			CompartmentID: acc.TenancyOCID, DisplayName: "vm-agg-1",
			LifecycleState: "RUNNING", VnicID: "ocid1.vnic.oc1..v1",
		},
		{
			ID: "ocid1.instance.oc1..agg2", AccountID: acc.ID, Region: "ap-osaka-1",
			CompartmentID: acc.TenancyOCID, DisplayName: "vm-agg-2",
			LifecycleState: "RUNNING", VnicID: "ocid1.vnic.oc1..v2",
		},
	} {
		if err := h.store.UpsertInstance(context.Background(), inst); err != nil {
			t.Fatal(err)
		}
	}

	// 全量聚合：v1(out=1000+2000=3000, in=9000) + v2(out=2000+4000=6000, in=18000) => out=9000, in=27000
	resp = h.get("/api/traffic/series?granularity=5m&window=24h")
	expectStatus(t, resp, http.StatusOK)
	aggAll := decode[struct {
		InstanceID    string               `json:"instanceId"`
		Points        []trafficSeriesPoint `json:"points"`
		TotalInBytes  float64              `json:"totalInBytes"`
		TotalOutBytes float64              `json:"totalOutBytes"`
		PeakInBps     float64              `json:"peakInBps"`
		PeakOutBps    float64              `json:"peakOutBps"`
	}](t, resp)
	if aggAll.InstanceID != "" || len(aggAll.Points) != 2 || aggAll.TotalOutBytes != 9000 || aggAll.TotalInBytes != 27000 || aggAll.PeakInBps <= 0 || aggAll.PeakOutBps <= 0 {
		t.Fatalf("unexpected full aggregate series: %+v", aggAll)
	}

	// 按 accountId + region 过滤聚合（仅 ap-tokyo-1 => v1: out=3000, in=9000）
	resp = h.get("/api/traffic/series?accountId=" + acc.ID + "&region=ap-tokyo-1&granularity=5m&window=24h")
	expectStatus(t, resp, http.StatusOK)
	aggRegion := decode[struct {
		AccountID     string               `json:"accountId"`
		Region        string               `json:"region"`
		InstanceID    string               `json:"instanceId"`
		Points        []trafficSeriesPoint `json:"points"`
		TotalInBytes  float64              `json:"totalInBytes"`
		TotalOutBytes float64              `json:"totalOutBytes"`
	}](t, resp)
	if aggRegion.AccountID != acc.ID || aggRegion.Region != "ap-tokyo-1" || aggRegion.InstanceID != "" ||
		len(aggRegion.Points) != 2 || aggRegion.TotalOutBytes != 3000 || aggRegion.TotalInBytes != 9000 {
		t.Fatalf("unexpected region-filtered aggregate series: %+v", aggRegion)
	}
}

func TestWave3TGBotEndpoints(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	var sentCount int
	tgMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/getMe"):
			_, _ = w.Write([]byte(`{"ok":true,"result":{"id":1,"username":"oci_test_bot"}}`))
		case strings.HasSuffix(r.URL.Path, "/sendMessage"):
			sentCount++
			_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":1}}`))
		default:
			_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
		}
	}))
	defer tgMock.Close()

	// 注入测试用 Telegram mock 服务器
	h.api.tgbot = tgbot.New(tgbot.Deps{
		Store:      h.store,
		APIBaseURL: tgMock.URL,
		HTTPClient: tgMock.Client(),
	})

	// 1. 未启用时 webhook 返回 404
	whReq, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/api/tgbot/webhook", strings.NewReader(`{"update_id":1}`))
	whResp, err := h.client.Do(whReq)
	if err != nil {
		t.Fatal(err)
	}
	expectStatus(t, whResp, http.StatusNotFound)
	whResp.Body.Close()

	// 2. PUT /api/tgbot/config 无 Tier 2 密码返 403
	resp := h.do(http.MethodPut, "/api/tgbot/config", map[string]any{
		"enabled": true, "mode": "webhook",
	}, true)
	expectErrorCode(t, resp, http.StatusForbidden, "admin_password_required")

	// 3. 保存配置（带 Tier 2 密码）
	resp = h.do(http.MethodPut, "/api/tgbot/config", map[string]any{
		"enabled":             true,
		"mode":                "webhook",
		"botToken":            "99999:token-abc-123",
		"webhookUrl":          "https://example.com/api/tgbot/webhook",
		"webhookSecret":       "secret-header-token",
		"chatIds":             []string{"778899"},
		"dailyReportEnabled":  true,
		"dailyReportHour":     8,
		"dailyReportTimezone": "Asia/Shanghai",
		"admin_password":      "a-very-long-password",
	}, true)
	expectStatus(t, resp, http.StatusOK)
	cfgOut := decode[struct {
		Config tgbot.ConfigDTO `json:"config"`
	}](t, resp)
	if !cfgOut.Config.Enabled || !cfgOut.Config.HasBotToken || !cfgOut.Config.HasWebhookSecret {
		t.Fatalf("unexpected tgbot config response: %+v", cfgOut.Config)
	}

	// 4. GET /api/tgbot/config 脱敏回显
	resp = h.get("/api/tgbot/config")
	expectStatus(t, resp, http.StatusOK)
	rawCfg, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if strings.Contains(string(rawCfg), "token-abc-123") || strings.Contains(string(rawCfg), "secret-header-token") {
		t.Fatalf("tgbot config leaked secret: %s", string(rawCfg))
	}

	// 5. POST /api/tgbot/test 与 POST /api/tgbot/daily-report/run
	resp = h.post("/api/tgbot/test", map[string]any{})
	expectStatus(t, resp, http.StatusOK)
	testRes := decode[tgbot.TestResult](t, resp)
	if !testRes.OK || testRes.Sent != 1 || testRes.BotUsername != "oci_test_bot" {
		t.Fatalf("unexpected tgbot test result: %+v", testRes)
	}

	resp = h.post("/api/tgbot/daily-report/run", nil)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	// 6. Webhook 错 secret -> 403；正确 secret -> 200
	whBad, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/api/tgbot/webhook",
		strings.NewReader(`{"update_id":10,"message":{"chat":{"id":778899},"text":"/status"}}`))
	whBad.Header.Set(tgWebhookSecretHeader, "bad-secret")
	rBad, _ := h.client.Do(whBad)
	expectStatus(t, rBad, http.StatusForbidden)
	rBad.Body.Close()

	whGood, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/api/tgbot/webhook",
		strings.NewReader(`{"update_id":11,"message":{"chat":{"id":778899},"text":"/status","extra_field":true}}`))
	whGood.Header.Set(tgWebhookSecretHeader, "secret-header-token")
	rGood, _ := h.client.Do(whGood)
	expectStatus(t, rGood, http.StatusOK)
	rGood.Body.Close()

	if sentCount < 3 {
		t.Fatalf("expected >= 3 sent messages (test + daily + webhook /status), got %d", sentCount)
	}
}

func TestWave3EncryptedBackupEndpoints(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	// 写入一条 SSH 连接用于验证导出与恢复
	resp := h.post("/api/ssh/connections", map[string]any{
		"name": "backup-vm", "host": "198.51.100.33", "port": 22,
		"username": "root", "authType": "password", "secret": "vm-secret-for-backup",
	})
	expectStatus(t, resp, http.StatusCreated)
	resp.Body.Close()

	// 1. 导出缺少 Tier 2 密码返 403
	resp = h.post("/api/backup/export", map[string]any{
		"passphrase": "ExportPassphrase#2026",
	})
	expectErrorCode(t, resp, http.StatusForbidden, "admin_password_required")

	// 2. 导出成功且外层 JSON 无明文
	resp = h.post("/api/backup/export", map[string]any{
		"passphrase":     "ExportPassphrase#2026",
		"admin_password": "a-very-long-password",
	})
	expectStatus(t, resp, http.StatusOK)
	rawExport, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if strings.Contains(string(rawExport), "vm-secret-for-backup") {
		t.Fatal("backup export JSON leaked SSH secret")
	}
	var backupEnv backupsvc.EncryptedBackup
	if err := json.Unmarshal(rawExport, &backupEnv); err != nil {
		t.Fatal(err)
	}

	// 3. 删除 SSH 连接，然后测试 dry-run（错口令 422、篡改 422、正确口令 200 且不写库）
	listResp := h.get("/api/ssh/connections")
	listData := decode[struct {
		Items []store.SshConnection `json:"items"`
	}](t, listResp)
	for _, it := range listData.Items {
		dResp := h.do(http.MethodDelete, "/api/ssh/connections/"+it.ID, nil, true)
		expectStatus(t, dResp, http.StatusOK)
		dResp.Body.Close()
	}

	resp = h.post("/api/backup/import/dry-run", map[string]any{
		"backup": backupEnv, "passphrase": "WrongPassphrase#2026", "mode": "replace",
	})
	expectErrorCode(t, resp, http.StatusUnprocessableEntity, "invalid_backup_passphrase")

	tampered := backupEnv
	ct, _ := base64.StdEncoding.DecodeString(backupEnv.Ciphertext)
	ct[0] ^= 0x80
	tampered.Ciphertext = base64.StdEncoding.EncodeToString(ct)
	resp = h.post("/api/backup/import/dry-run", map[string]any{
		"backup": tampered, "passphrase": "ExportPassphrase#2026", "mode": "replace",
	})
	expectErrorCode(t, resp, http.StatusUnprocessableEntity, "invalid_backup_passphrase")

	resp = h.post("/api/backup/import/dry-run", map[string]any{
		"backup": backupEnv, "passphrase": "ExportPassphrase#2026", "mode": "replace",
	})
	expectStatus(t, resp, http.StatusOK)
	dryOut := decode[backupsvc.DryRunResult](t, resp)
	if !dryOut.OK || dryOut.Counts.SshConnections != 1 {
		t.Fatalf("unexpected dry-run result: %+v", dryOut)
	}
	// dry-run 必须零落库
	if items, _ := h.store.ListSshConnections(context.Background()); len(items) != 0 {
		t.Fatalf("dry-run wrote to DB: %+v", items)
	}

	// 4. Import 确认词不对返 422 confirm_phrase_mismatch
	resp = h.post("/api/backup/import", map[string]any{
		"backup": backupEnv, "passphrase": "ExportPassphrase#2026", "mode": "replace",
		"confirmPhrase": "WRONG", "admin_password": "a-very-long-password",
	})
	expectErrorCode(t, resp, http.StatusUnprocessableEntity, "confirm_phrase_mismatch")

	// 5. 正式原子恢复成功，且当前管理员会话依然有效（Tier 0）
	resp = h.post("/api/backup/import", map[string]any{
		"backup": backupEnv, "passphrase": "ExportPassphrase#2026", "mode": "replace",
		"confirmPhrase": "RESTORE", "admin_password": "a-very-long-password",
	})
	expectStatus(t, resp, http.StatusOK)
	impOut := decode[struct {
		OK       bool               `json:"ok"`
		Restored store.BackupCounts `json:"restored"`
	}](t, resp)
	if !impOut.OK || impOut.Restored.SshConnections != 1 {
		t.Fatalf("unexpected import output: %+v", impOut)
	}

	// 验证当前管理员 Cookie 会话依然正常访问 /api/auth/me，且恢复的数据可读
	meResp := h.get("/api/auth/me")
	expectStatus(t, meResp, http.StatusOK)
	meResp.Body.Close()

	afterList := decode[struct {
		Items []store.SshConnection `json:"items"`
	}](t, h.get("/api/ssh/connections"))
	if len(afterList.Items) != 1 || afterList.Items[0].Name != "backup-vm" {
		t.Fatalf("restored SSH connection missing: %+v", afterList.Items)
	}
}

// TestRealOCIWave3ReadOnlySmoke 是默认跳过的 Wave 3 真实 OCI 账号纯只读烟测。
//
// 仅当显式设置 CFOCI_REAL_OCI_CONFIG（例如 ~/.oci/config）时运行；
// 严格只调用只读接口（ListInstances、ListVnicAttachments、分钟级 SummarizeMetrics、ListConsoleConnections），
// 绝不创建或修改任何云资源，且日志严格脱敏（不输出任何 OCID、密钥、IP、邮箱或租户名）。
func TestRealOCIWave3ReadOnlySmoke(t *testing.T) {
	cfgPath := strings.TrimSpace(os.Getenv("CFOCI_REAL_OCI_CONFIG"))
	if cfgPath == "" {
		t.Skip("CFOCI_REAL_OCI_CONFIG not set; skipping real read-only Wave 3 OCI smoke test")
	}

	expanded := expandHomePathW3(cfgPath)
	raw, err := os.ReadFile(expanded)
	if err != nil {
		t.Fatalf("read OCI config failed: %v", err)
	}
	profiles := ociclient.ParseConfigFile(string(raw))
	var chosen *ociclient.ConfigProfile
	for i := range profiles {
		if strings.EqualFold(profiles[i].Name, "DEFAULT") && profiles[i].Complete() {
			chosen = &profiles[i]
			break
		}
	}
	if chosen == nil {
		for i := range profiles {
			if profiles[i].Complete() {
				chosen = &profiles[i]
				break
			}
		}
	}
	if chosen == nil || strings.TrimSpace(chosen.KeyFile) == "" {
		t.Fatal("no complete OCI profile with key_file found")
	}

	keyPath := expandHomePathW3(chosen.KeyFile)
	if !filepath.IsAbs(keyPath) {
		keyPath = filepath.Join(filepath.Dir(expanded), keyPath)
	}
	keyPEM, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal("read private key failed (path redacted)")
	}
	privKey, err := ociclient.ParsePrivateKey(keyPEM)
	if err != nil {
		t.Fatal("parse private key failed")
	}

	client, err := ociclient.New(&ociclient.Credentials{
		TenancyOCID: chosen.Tenancy,
		UserOCID:    chosen.User,
		Fingerprint: chosen.Fingerprint,
		Region:      chosen.Region,
		PrivateKey:  privKey,
	})
	if err != nil {
		t.Fatal("build OCI client failed")
	}
	defer client.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	insts, err := client.ListInstances(ctx, ociclient.ListInstancesOptions{
		CompartmentID: chosen.Tenancy,
		Region:        chosen.Region,
		Limit:         10,
	})
	if err != nil {
		t.Fatalf("ListInstances read-only failed: %s", redactW3Err(err))
	}

	var target *ociclient.Instance
	for i := range insts {
		if insts[i].LifecycleState != ociclient.LifecycleTerminated && insts[i].LifecycleState != ociclient.LifecycleTerminating {
			target = &insts[i]
			break
		}
	}

	if target == nil {
		t.Logf("Wave 3 真实账号只读烟测完成（区域 %s）：活跃实例数=0，跳过分钟级流量与 Console Connections 探测", chosen.Region)
		return
	}

	// 1. 只读拉取 Console Connections
	consoleConns, err := client.ListConsoleConnections(ctx, chosen.Region, chosen.Tenancy, target.ID)
	if err != nil {
		t.Fatalf("ListConsoleConnections read-only failed: %s", redactW3Err(err))
	}

	// 2. 只读拉取 VNIC 并验证 1m / 5m 粒度 MQL 流量查询
	atts, err := client.ListVnicAttachments(ctx, chosen.Region, chosen.Tenancy, target.ID)
	if err != nil {
		t.Fatalf("ListVnicAttachments read-only failed: %s", redactW3Err(err))
	}
	var vnicID string
	for _, att := range atts {
		if att.VnicID != "" && att.LifecycleState == "ATTACHED" {
			vnicID = att.VnicID
			break
		}
	}

	points1m, points5m := 0, 0
	if vnicID != "" {
		now := time.Now().UTC()
		out1m, in1m, firstErr, failed, total := queryVnicMetrics(ctx, client, chosen.Region, chosen.Tenancy, []string{vnicID}, "1m", now.Add(-1*time.Hour), now)
		if total > 0 && failed == total {
			t.Fatalf("1m MQL query failed: %s", firstErr)
		}
		pts, _, _, _, _ := buildTrafficSeries(in1m, out1m, 60)
		points1m = len(pts)

		out5m, in5m, firstErr, failed, total := queryVnicMetrics(ctx, client, chosen.Region, chosen.Tenancy, []string{vnicID}, "5m", now.Add(-6*time.Hour), now)
		if total > 0 && failed == total {
			t.Fatalf("5m MQL query failed: %s", firstErr)
		}
		pts5, _, _, _, _ := buildTrafficSeries(in5m, out5m, 300)
		points5m = len(pts5)
	}

	t.Logf("Wave 3 真实账号只读烟测完成（区域 %s）：activeInstances>=1 consoleConnections=%d traffic1mPoints=%d traffic5mPoints=%d",
		chosen.Region, len(consoleConns), points1m, points5m)
}

func expandHomePathW3(p string) string {
	p = strings.TrimSpace(p)
	if p == "~" || strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if p == "~" {
				return home
			}
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

func redactW3Err(err error) string {
	if apiErr, ok := ociclient.AsAPIError(err); ok {
		return fmt.Sprintf("HTTP %d code=%s class=%v", apiErr.StatusCode, apiErr.Code, apiErr.Class)
	}
	return "network_or_client_error"
}
