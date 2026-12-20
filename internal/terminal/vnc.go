package terminal

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
)

// VNCRelayTarget 描述通过 SSH direct-tcpip 连接 OCI 串口/VNC 中继的解析参数。
type VNCRelayTarget struct {
	RelayUser  string
	RelayHost  string
	RelayPort  int
	TargetHost string
	TargetPort int
}

var (
	reRelayUserHost = regexp.MustCompile(`([^\s'"]+)@([A-Za-z0-9.\-:]+)`)
	reSSHPort       = regexp.MustCompile(`-p\s+(\d+)`)
	reForwardL      = regexp.MustCompile(`-L\s+(?:[^:\s]+:)?\d+:([^:\s'"]+):(\d+)`)
)

// ParseVNCTarget 从 OCI 返回的 vncConnectionString（或测试用简化 SSH 转发命令）解析中继与目标端口。
//
// 典型 OCI vncConnectionString：
//
//	ssh -o ProxyCommand='ssh -W %h:%p -p 443 ocid1.instanceconsoleconnection...@instance-console.ap-tokyo-1.oci.oraclecloud.com' -N -L localhost:5900:ocid1.instance...:5900 ocid1.instance...
func ParseVNCTarget(vncConnStr, fallbackConnID, fallbackInstanceID, fallbackRegion string) (VNCRelayTarget, error) {
	raw := strings.TrimSpace(vncConnStr)
	target := VNCRelayTarget{
		RelayUser:  strings.TrimSpace(fallbackConnID),
		RelayPort:  443,
		TargetHost: strings.TrimSpace(fallbackInstanceID),
		TargetPort: 5900,
	}
	if fallbackRegion != "" {
		target.RelayHost = fmt.Sprintf("instance-console.%s.oci.oraclecloud.com", strings.TrimSpace(fallbackRegion))
	}

	if raw != "" {
		if m := reRelayUserHost.FindStringSubmatch(raw); len(m) == 3 {
			target.RelayUser = m[1]
			hostPart := m[2]
			if h, pStr, err := net.SplitHostPort(hostPart); err == nil {
				target.RelayHost = h
				if p, err := strconv.Atoi(pStr); err == nil && p > 0 && p <= 65535 {
					target.RelayPort = p
				}
			} else {
				target.RelayHost = hostPart
			}
		}
		if m := reSSHPort.FindStringSubmatch(raw); len(m) == 2 {
			if p, err := strconv.Atoi(m[1]); err == nil && p > 0 && p <= 65535 {
				target.RelayPort = p
			}
		}
		if m := reForwardL.FindStringSubmatch(raw); len(m) == 3 {
			target.TargetHost = m[1]
			if p, err := strconv.Atoi(m[2]); err == nil && p > 0 && p <= 65535 {
				target.TargetPort = p
			}
		}
	}

	if target.RelayUser == "" || target.RelayHost == "" || target.TargetHost == "" {
		return VNCRelayTarget{}, errors.New("terminal: 无法解析 VNC 中继地址或实例目标，请检查 consoleConnection 参数")
	}
	if target.RelayPort <= 0 || target.RelayPort > 65535 {
		target.RelayPort = 443
	}
	if target.TargetPort <= 0 || target.TargetPort > 65535 {
		target.TargetPort = 5900
	}
	return target, nil
}

// BridgeNoVNC 通过 x/crypto/ssh 拨号 OCI 控制台 SSH 中继，建立 direct-tcpip 通道至目标 VNC 端口，
// 并将原始 RFB 字节流以 WebSocket 二进制帧双向透传给前端 noVNC。
func BridgeNoVNC(ctx context.Context, mgr *Manager, ws *websocket.Conn, spec VNCTunnelSpec) {
	sessCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var (
		closeOnce sync.Once
		muRes     sync.Mutex
		sshClient *ssh.Client
		tcpConn   net.Conn
	)
	shutdownAll := func() {
		closeOnce.Do(func() {
			cancel()
			muRes.Lock()
			t := tcpConn
			c := sshClient
			muRes.Unlock()
			if t != nil {
				_ = t.Close()
			}
			if c != nil {
				_ = c.Close()
			}
			_ = ws.Close()
		})
	}
	defer shutdownAll()

	unregister := mgr.RegisterVNCSession(shutdownAll)
	defer unregister()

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

	target, err := ParseVNCTarget(spec.VncConnectionString, spec.ConnectionID, spec.InstanceID, spec.Region)
	if err != nil {
		_ = ws.WriteControl(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.ClosePolicyViolation, err.Error()),
			time.Now().Add(3*time.Second))
		return
	}

	dialCtx, dialCancel := context.WithTimeout(sessCtx, SSHDialTimeout)
	client, err := DialSSH(dialCtx, SSHAuthConfig{
		Host:       target.RelayHost,
		Port:       target.RelayPort,
		Username:   target.RelayUser,
		AuthType:   "key",
		Secret:     spec.PrivateKeyPEM,
		Passphrase: spec.Passphrase,
	})
	dialCancel()
	if err != nil {
		_ = ws.WriteControl(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseInternalServerErr, "SSH 中继连接失败"),
			time.Now().Add(3*time.Second))
		return
	}
	muRes.Lock()
	sshClient = client
	muRes.Unlock()

	fwdAddr := net.JoinHostPort(target.TargetHost, strconv.Itoa(target.TargetPort))
	remote, err := client.Dial("tcp", fwdAddr)
	if err != nil {
		_ = ws.WriteControl(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseInternalServerErr, "VNC 隧道建立失败"),
			time.Now().Add(3*time.Second))
		return
	}
	muRes.Lock()
	tcpConn = remote
	muRes.Unlock()

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer shutdownAll()
		buf := make([]byte, 32*1024)
		for {
			n, err := remote.Read(buf)
			if n > 0 {
				_ = ws.SetWriteDeadline(time.Now().Add(15 * time.Second))
				if wErr := ws.WriteMessage(websocket.BinaryMessage, buf[:n]); wErr != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()

	for {
		msgType, data, err := ws.ReadMessage()
		if err != nil {
			break
		}
		if msgType != websocket.BinaryMessage && msgType != websocket.TextMessage {
			continue
		}
		if len(data) == 0 {
			continue
		}
		if _, err := remote.Write(data); err != nil {
			if !errors.Is(err, io.EOF) {
				break
			}
			break
		}
	}

	shutdownAll()
	wg.Wait()
}
