// Package terminal 提供 Go 原生 WebSSH、SFTP 文件管理与 OCI Console noVNC 隧道能力。
//
// 所有会话票据均为 60 秒一次性随机令牌（消费即焚）；临时生成的 OCI Console RSA 私钥
// 仅在进程内存中短效缓存 10 分钟，绝不落明文磁盘；优雅停机时同步关闭全部活跃会话。
package terminal

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

const (
	ticketTTL       = 60 * time.Second
	ephemeralKeyTTL = 10 * time.Minute
	maxTickets      = 1024
	maxEphemeralKey = 256
)

// SSHTicket 是一次性 WebSSH 建连票据。
type SSHTicket struct {
	ConnectionID string
	UserID       string
	ExpiresAt    time.Time
}

// VNCTunnelSpec 描述一次 noVNC SSH direct-tcpip 隧道目标与认证材料。
type VNCTunnelSpec struct {
	AccountID           string
	Region              string
	InstanceID          string
	ConnectionID        string
	VncConnectionString string
	PrivateKeyPEM       string
	Passphrase          string
	UserID              string
}

// VNCTicket 是一次性 noVNC 建连票据。
type VNCTicket struct {
	Spec      VNCTunnelSpec
	ExpiresAt time.Time
}

type ephemeralKeyEntry struct {
	privateKeyPEM string
	expiresAt     time.Time
}

// Manager 统一管理 WebSSH/noVNC 票据、临时内存密钥和活跃会话生命周期。
type Manager struct {
	mu           sync.Mutex
	sshTickets   map[string]SSHTicket
	vncTickets   map[string]VNCTicket
	ephemeralKey map[string]ephemeralKeyEntry

	sshSessions map[uint64]func()
	vncSessions map[uint64]func()
	nextSeq     uint64

	baseCtx    context.Context
	baseCancel context.CancelFunc
}

// NewManager 创建终端会话管理器。
func NewManager() *Manager {
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{
		sshTickets:   make(map[string]SSHTicket),
		vncTickets:   make(map[string]VNCTicket),
		ephemeralKey: make(map[string]ephemeralKeyEntry),
		sshSessions:  make(map[uint64]func()),
		vncSessions:  make(map[uint64]func()),
		baseCtx:      ctx,
		baseCancel:   cancel,
	}
}

// Context 返回受管理器优雅停机控制的基础上下文。
func (m *Manager) Context() context.Context {
	return m.baseCtx
}

// CloseAll 优雅停机时立刻取消所有活跃 SSH/VNC 会话并清空内存中的票据与临时私钥。
func (m *Manager) CloseAll() {
	m.baseCancel()

	m.mu.Lock()
	cancels := make([]func(), 0, len(m.sshSessions)+len(m.vncSessions))
	for _, fn := range m.sshSessions {
		if fn != nil {
			cancels = append(cancels, fn)
		}
	}
	for _, fn := range m.vncSessions {
		if fn != nil {
			cancels = append(cancels, fn)
		}
	}
	clear(m.sshTickets)
	clear(m.vncTickets)
	clear(m.ephemeralKey)
	m.mu.Unlock()

	for _, fn := range cancels {
		fn()
	}
}

// ActiveSshSessions 返回当前活跃的 WebSSH 会话数。
func (m *Manager) ActiveSshSessions() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.sshSessions)
}

// ActiveVncSessions 返回当前活跃的 noVNC 会话数。
func (m *Manager) ActiveVncSessions() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.vncSessions)
}

// RegisterSSHSession 登记一条活跃 WebSSH 会话，返回反注册函数。
func (m *Manager) RegisterSSHSession(cancel func()) func() {
	m.mu.Lock()
	m.nextSeq++
	id := m.nextSeq
	m.sshSessions[id] = cancel
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		delete(m.sshSessions, id)
		m.mu.Unlock()
	}
}

// RegisterVNCSession 登记一条活跃 noVNC 会话，返回反注册函数。
func (m *Manager) RegisterVNCSession(cancel func()) func() {
	m.mu.Lock()
	m.nextSeq++
	id := m.nextSeq
	m.vncSessions[id] = cancel
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		delete(m.vncSessions, id)
		m.mu.Unlock()
	}
}

func randomHex(nBytes int) (string, error) {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("terminal: 生成随机令牌失败: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

// IssueSSHTicket 签发 60 秒一次性 WebSSH 票据。
func (m *Manager) IssueSSHTicket(connectionID, userID string) (string, time.Time, error) {
	tok, err := randomHex(24)
	if err != nil {
		return "", time.Time{}, err
	}
	now := time.Now()
	exp := now.Add(ticketTTL)

	m.mu.Lock()
	defer m.mu.Unlock()
	m.pruneLocked(now)
	m.sshTickets[tok] = SSHTicket{
		ConnectionID: connectionID,
		UserID:       userID,
		ExpiresAt:    exp,
	}
	return tok, exp, nil
}

// ConsumeSSHTicket 单次消费 WebSSH 票据（消费即焚）。
func (m *Manager) ConsumeSSHTicket(ticket string) (SSHTicket, bool) {
	if ticket == "" {
		return SSHTicket{}, false
	}
	now := time.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.sshTickets[ticket]
	if !ok {
		return SSHTicket{}, false
	}
	delete(m.sshTickets, ticket)
	if now.After(t.ExpiresAt) {
		return SSHTicket{}, false
	}
	return t, true
}

// IssueVNCTicket 签发 60 秒一次性 noVNC 票据。
func (m *Manager) IssueVNCTicket(spec VNCTunnelSpec) (string, time.Time, error) {
	tok, err := randomHex(24)
	if err != nil {
		return "", time.Time{}, err
	}
	now := time.Now()
	exp := now.Add(ticketTTL)

	m.mu.Lock()
	defer m.mu.Unlock()
	m.pruneLocked(now)
	m.vncTickets[tok] = VNCTicket{
		Spec:      spec,
		ExpiresAt: exp,
	}
	return tok, exp, nil
}

// ConsumeVNCTicket 单次消费 noVNC 票据（消费即焚）。
func (m *Manager) ConsumeVNCTicket(ticket string) (VNCTicket, bool) {
	if ticket == "" {
		return VNCTicket{}, false
	}
	now := time.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.vncTickets[ticket]
	if !ok {
		return VNCTicket{}, false
	}
	delete(m.vncTickets, ticket)
	if now.After(t.ExpiresAt) {
		return VNCTicket{}, false
	}
	return t, true
}

// GenerateEphemeralRSAKey 为 OCI Console Connection 生成临时 RSA-2048 密钥对，
// 私钥仅在内存缓存 10 分钟（不落明文磁盘），返回 vncSessionId 与 OpenSSH 公钥串。
func (m *Manager) GenerateEphemeralRSAKey() (vncSessionID, publicKey string, err error) {
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return "", "", fmt.Errorf("terminal: 生成临时 RSA 密钥失败: %w", err)
	}
	pub, err := ssh.NewPublicKey(&priv.PublicKey)
	if err != nil {
		return "", "", fmt.Errorf("terminal: 编码 SSH 公钥失败: %w", err)
	}
	privPEM := pem.EncodeToMemory(&pem.Block{
		Type:  "RSA PRIVATE KEY",
		Bytes: x509.MarshalPKCS1PrivateKey(priv),
	})
	sid, err := randomHex(16)
	if err != nil {
		return "", "", err
	}

	now := time.Now()
	m.mu.Lock()
	m.pruneLocked(now)
	m.ephemeralKey[sid] = ephemeralKeyEntry{
		privateKeyPEM: string(privPEM),
		expiresAt:     now.Add(ephemeralKeyTTL),
	}
	m.mu.Unlock()

	return sid, string(ssh.MarshalAuthorizedKey(pub)), nil
}

// LookupEphemeralKey 读取尚未过期的临时内存私钥。
func (m *Manager) LookupEphemeralKey(vncSessionID string) (string, bool) {
	if vncSessionID == "" {
		return "", false
	}
	now := time.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	ent, ok := m.ephemeralKey[vncSessionID]
	if !ok {
		return "", false
	}
	if now.After(ent.expiresAt) {
		delete(m.ephemeralKey, vncSessionID)
		return "", false
	}
	return ent.privateKeyPEM, true
}

func (m *Manager) pruneLocked(now time.Time) {
	for k, v := range m.sshTickets {
		if now.After(v.ExpiresAt) {
			delete(m.sshTickets, k)
		}
	}
	for k, v := range m.vncTickets {
		if now.After(v.ExpiresAt) {
			delete(m.vncTickets, k)
		}
	}
	for k, v := range m.ephemeralKey {
		if now.After(v.expiresAt) {
			delete(m.ephemeralKey, k)
		}
	}
	if len(m.sshTickets) >= maxTickets {
		clear(m.sshTickets)
	}
	if len(m.vncTickets) >= maxTickets {
		clear(m.vncTickets)
	}
	if len(m.ephemeralKey) >= maxEphemeralKey {
		clear(m.ephemeralKey)
	}
}
