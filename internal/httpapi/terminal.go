package httpapi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"

	"ocicore/internal/ociclient"
	"ocicore/internal/store"
	"ocicore/internal/terminal"
)

func checkSameOrigin(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		// 非浏览器客户端（单测、CLI）不带 Origin 时放行（仍强依赖一次性随机 ticket 鉴权）。
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	return strings.EqualFold(u.Host, r.Host)
}

var (
	sshWSUpgrader = websocket.Upgrader{
		ReadBufferSize:  8192,
		WriteBufferSize: 8192,
		CheckOrigin:     checkSameOrigin,
	}
	vncWSUpgrader = websocket.Upgrader{
		ReadBufferSize:  32 * 1024,
		WriteBufferSize: 32 * 1024,
		Subprotocols:    []string{"binary"},
		CheckOrigin:     checkSameOrigin,
	}
)

// GET /api/terminal/status
func (s *Server) handleTerminalStatus(w http.ResponseWriter, r *http.Request) {
	enabled, err := s.st.WebSSHEnabled(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"websshEnabled":     enabled,
		"activeSshSessions": s.term.ActiveSshSessions(),
		"activeVncSessions": s.term.ActiveVncSessions(),
	})
}

type terminalConfigRequest struct {
	WebSSHEnabled      *bool  `json:"websshEnabled"`
	AdminPassword      string `json:"admin_password"`
	AdminPasswordCamel string `json:"adminPassword"`
}

func (r terminalConfigRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

// PUT /api/terminal/config（Tier 2 验密）
func (s *Server) handleUpdateTerminalConfig(w http.ResponseWriter, r *http.Request) {
	var req terminalConfigRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.WebSSHEnabled == nil {
		writeError(w, http.StatusUnprocessableEntity, "invalid_input", "缺少 websshEnabled 参数")
		return
	}
	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}
	if err := s.st.SetWebSSHEnabled(r.Context(), *req.WebSSHEnabled); err != nil {
		writeStoreError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "terminal_config_update",
		Target:    "webssh",
		Detail:    fmt.Sprintf("websshEnabled=%v", *req.WebSSHEnabled),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"websshEnabled": *req.WebSSHEnabled,
	})
}

func (s *Server) requireWebSSHEnabled(w http.ResponseWriter, r *http.Request) bool {
	enabled, err := s.st.WebSSHEnabled(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return false
	}
	if !enabled {
		writeError(w, http.StatusForbidden, "terminal_disabled", "WebSSH 终端总闸已关闭，请先在设置中启用")
		return false
	}
	return true
}

// ---- SSH 连接档案 CRUD ----

// GET /api/ssh/connections
func (s *Server) handleListSshConnections(w http.ResponseWriter, r *http.Request) {
	items, err := s.st.ListSshConnections(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

type createSshConnectionRequest struct {
	Name       string `json:"name"`
	AccountID  string `json:"accountId"`
	InstanceID string `json:"instanceId"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Username   string `json:"username"`
	AuthType   string `json:"authType"`
	Secret     string `json:"secret"`
	Passphrase string `json:"passphrase"`
	SortOrder  int    `json:"sortOrder"`
}

// POST /api/ssh/connections
func (s *Server) handleCreateSshConnection(w http.ResponseWriter, r *http.Request) {
	var req createSshConnectionRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	item, err := s.st.CreateSshConnection(r.Context(), store.NewSshConnection{
		Name:       req.Name,
		AccountID:  req.AccountID,
		InstanceID: req.InstanceID,
		Host:       req.Host,
		Port:       req.Port,
		Username:   req.Username,
		AuthType:   req.AuthType,
		Secret:     req.Secret,
		Passphrase: req.Passphrase,
		SortOrder:  req.SortOrder,
	})
	if err != nil {
		if errors.Is(err, store.ErrInvalidSSHConnection) {
			writeError(w, http.StatusUnprocessableEntity, "invalid_ssh_connection", err.Error())
			return
		}
		writeStoreError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "ssh_conn_create",
		AccountID: item.AccountID,
		Target:    item.Name,
		Detail:    fmt.Sprintf("host=%s port=%d user=%s auth=%s", item.Host, item.Port, item.Username, item.AuthType),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusCreated, map[string]any{"item": item})
}

type updateSshConnectionRequest struct {
	Name       *string `json:"name"`
	AccountID  *string `json:"accountId"`
	InstanceID *string `json:"instanceId"`
	Host       *string `json:"host"`
	Port       *int    `json:"port"`
	Username   *string `json:"username"`
	AuthType   *string `json:"authType"`
	Secret     string  `json:"secret"`
	Passphrase string  `json:"passphrase"`
	ClearPass  bool    `json:"clearPassphrase"`
	SortOrder  *int    `json:"sortOrder"`
}

// PUT /api/ssh/connections/{id}
func (s *Server) handleUpdateSshConnection(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var req updateSshConnectionRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	item, err := s.st.UpdateSshConnection(r.Context(), id, store.SshConnectionUpdate{
		Name:       req.Name,
		AccountID:  req.AccountID,
		InstanceID: req.InstanceID,
		Host:       req.Host,
		Port:       req.Port,
		Username:   req.Username,
		AuthType:   req.AuthType,
		Secret:     req.Secret,
		Passphrase: req.Passphrase,
		ClearPass:  req.ClearPass,
		SortOrder:  req.SortOrder,
	})
	if err != nil {
		if errors.Is(err, store.ErrInvalidSSHConnection) {
			writeError(w, http.StatusUnprocessableEntity, "invalid_ssh_connection", err.Error())
			return
		}
		writeStoreError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "ssh_conn_update",
		AccountID: item.AccountID,
		Target:    item.Name,
		Detail:    fmt.Sprintf("id=%s host=%s port=%d", item.ID, item.Host, item.Port),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"item": item})
}

// DELETE /api/ssh/connections/{id}
func (s *Server) handleDeleteSshConnection(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	existing, err := s.st.GetSshConnection(r.Context(), id)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if err := s.st.DeleteSshConnection(r.Context(), id); err != nil {
		writeStoreError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "ssh_conn_delete",
		AccountID: existing.AccountID,
		Target:    existing.Name,
		Detail:    fmt.Sprintf("id=%s host=%s", existing.ID, existing.Host),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type reorderSshConnectionsRequest struct {
	IDs []string `json:"ids"`
}

// POST /api/ssh/connections/reorder
func (s *Server) handleReorderSshConnections(w http.ResponseWriter, r *http.Request) {
	var req reorderSshConnectionsRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if err := s.st.ReorderSshConnections(r.Context(), req.IDs); err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---- WebSSH 会话签发与 WebSocket 终端 ----

// POST /api/ssh/connections/{id}/session
func (s *Server) handleCreateSshSession(w http.ResponseWriter, r *http.Request) {
	if !s.requireWebSSHEnabled(w, r) {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	conn, err := s.st.GetSshConnection(r.Context(), id)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	user := userFrom(r.Context())
	ticket, expiresAt, err := s.term.IssueSSHTicket(conn.ID, user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "ticket_issue_failed", err.Error())
		return
	}
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "ssh_session_open",
		AccountID: conn.AccountID,
		Target:    conn.Name,
		Detail:    fmt.Sprintf("connectionId=%s host=%s port=%d", conn.ID, conn.Host, conn.Port),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ticket":       ticket,
		"expiresAt":    expiresAt.UTC().Format(time.RFC3339),
		"connectionId": conn.ID,
	})
}

// GET /api/ssh/ws?ticket=...
func (s *Server) handleSshWebSocket(w http.ResponseWriter, r *http.Request) {
	if !checkSameOrigin(r) {
		writeError(w, http.StatusForbidden, "origin_not_allowed", "跨源 WebSocket 连接已拒绝")
		return
	}
	if !s.requireWebSSHEnabled(w, r) {
		return
	}
	ticket := strings.TrimSpace(r.URL.Query().Get("ticket"))
	t, ok := s.term.ConsumeSSHTicket(ticket)
	if !ok {
		writeError(w, http.StatusUnauthorized, "invalid_ticket", "WebSSH 会话票据无效或已过期")
		return
	}

	sec, err := s.st.GetSshConnectionSecret(r.Context(), t.ConnectionID)
	if err != nil {
		writeStoreError(w, err)
		return
	}

	// 清除 http.Server 默认 WriteTimeout 避免长连接被截断。
	_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
	_ = http.NewResponseController(w).SetReadDeadline(time.Time{})

	ws, err := sshWSUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()

	terminal.BridgeWebSSH(r.Context(), s.term, ws, terminal.SSHAuthConfig{
		Host:       sec.Host,
		Port:       sec.Port,
		Username:   sec.Username,
		AuthType:   sec.AuthType,
		Secret:     sec.Secret,
		Passphrase: sec.Passphrase,
	})
}

// ---- SFTP 文件管理 ----

func (s *Server) loadSSHAuthConfig(w http.ResponseWriter, r *http.Request) (*store.SshConnectionSecret, terminal.SSHAuthConfig, bool) {
	if !s.requireWebSSHEnabled(w, r) {
		return nil, terminal.SSHAuthConfig{}, false
	}
	id := strings.TrimSpace(r.PathValue("id"))
	sec, err := s.st.GetSshConnectionSecret(r.Context(), id)
	if err != nil {
		writeStoreError(w, err)
		return nil, terminal.SSHAuthConfig{}, false
	}
	cfg := terminal.SSHAuthConfig{
		Host:       sec.Host,
		Port:       sec.Port,
		Username:   sec.Username,
		AuthType:   sec.AuthType,
		Secret:     sec.Secret,
		Passphrase: sec.Passphrase,
	}
	return sec, cfg, true
}

func writeSFTPError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, terminal.ErrInvalidRemotePath):
		writeError(w, http.StatusUnprocessableEntity, "invalid_path", err.Error())
	case errors.Is(err, terminal.ErrFileTooLarge):
		writeError(w, http.StatusRequestEntityTooLarge, "file_too_large", err.Error())
	default:
		writeError(w, http.StatusBadGateway, "sftp_error", err.Error())
	}
}

// GET /api/ssh/connections/{id}/files?path=/
func (s *Server) handleSftpList(w http.ResponseWriter, r *http.Request) {
	_, cfg, ok := s.loadSSHAuthConfig(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	clean, items, err := terminal.SFTPListDir(ctx, cfg, r.URL.Query().Get("path"))
	if err != nil {
		writeSFTPError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":  clean,
		"items": items,
	})
}

// GET /api/ssh/connections/{id}/files/view?path=...
func (s *Server) handleSftpView(w http.ResponseWriter, r *http.Request) {
	_, cfg, ok := s.loadSSHAuthConfig(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	res, err := terminal.SFTPReadPreview(ctx, cfg, r.URL.Query().Get("path"))
	if err != nil {
		writeSFTPError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

type sftpWriteRequest struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

// PUT /api/ssh/connections/{id}/files/write
func (s *Server) handleSftpWrite(w http.ResponseWriter, r *http.Request) {
	sec, cfg, ok := s.loadSSHAuthConfig(w, r)
	if !ok {
		return
	}
	var req sftpWriteRequest
	if !decodeJSONLimit(w, r, &req, terminal.MaxSFTPTransferBytes+64*1024) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	clean, err := terminal.SFTPWriteFile(ctx, cfg, req.Path, req.Content)
	if err != nil {
		writeSFTPError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "sftp_write",
		AccountID: sec.AccountID,
		Target:    sec.Name,
		Detail:    fmt.Sprintf("path=%s bytes=%d", clean, len(req.Content)),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type sftpMkdirRequest struct {
	Path string `json:"path"`
}

// POST /api/ssh/connections/{id}/files/mkdir
func (s *Server) handleSftpMkdir(w http.ResponseWriter, r *http.Request) {
	sec, cfg, ok := s.loadSSHAuthConfig(w, r)
	if !ok {
		return
	}
	var req sftpMkdirRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	clean, err := terminal.SFTPMkdir(ctx, cfg, req.Path)
	if err != nil {
		writeSFTPError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "sftp_mkdir",
		AccountID: sec.AccountID,
		Target:    sec.Name,
		Detail:    "path=" + clean,
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type sftpRenameRequest struct {
	OldPath string `json:"oldPath"`
	NewPath string `json:"newPath"`
}

// POST /api/ssh/connections/{id}/files/rename
func (s *Server) handleSftpRename(w http.ResponseWriter, r *http.Request) {
	sec, cfg, ok := s.loadSSHAuthConfig(w, r)
	if !ok {
		return
	}
	var req sftpRenameRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	oldClean, newClean, err := terminal.SFTPRename(ctx, cfg, req.OldPath, req.NewPath)
	if err != nil {
		writeSFTPError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "sftp_rename",
		AccountID: sec.AccountID,
		Target:    sec.Name,
		Detail:    fmt.Sprintf("old=%s new=%s", oldClean, newClean),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// DELETE /api/ssh/connections/{id}/files?path=...
func (s *Server) handleSftpDelete(w http.ResponseWriter, r *http.Request) {
	sec, cfg, ok := s.loadSSHAuthConfig(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	clean, err := terminal.SFTPRemove(ctx, cfg, r.URL.Query().Get("path"))
	if err != nil {
		writeSFTPError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "sftp_delete",
		AccountID: sec.AccountID,
		Target:    sec.Name,
		Detail:    "path=" + clean,
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// POST /api/ssh/connections/{id}/files/upload（multipart file + path）
func (s *Server) handleSftpUpload(w http.ResponseWriter, r *http.Request) {
	sec, cfg, ok := s.loadSSHAuthConfig(w, r)
	if !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, terminal.MaxSFTPTransferBytes+1<<20)
	if err := r.ParseMultipartForm(4 << 20); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "file_too_large", terminal.ErrFileTooLarge.Error())
			return
		}
		writeError(w, http.StatusBadRequest, "bad_multipart", "无法解析上传表单: "+err.Error())
		return
	}
	file, hdr, err := r.FormFile("file")
	if err != nil {
		writeError(w, http.StatusBadRequest, "missing_file", "缺少上传文件字段 file")
		return
	}
	defer file.Close()

	rawPath := strings.TrimSpace(r.FormValue("path"))
	if rawPath == "" {
		rawPath = strings.TrimSpace(r.URL.Query().Get("path"))
	}
	baseName := path.Base(strings.ReplaceAll(strings.TrimSpace(hdr.Filename), "\\", "/"))
	if rawPath == "" || strings.HasSuffix(rawPath, "/") {
		if baseName == "." || baseName == ".." || baseName == "/" || baseName == "" {
			writeError(w, http.StatusUnprocessableEntity, "invalid_path", terminal.ErrInvalidRemotePath.Error())
			return
		}
		rawPath = path.Join(rawPath, baseName)
	}

	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	clean, size, err := terminal.SFTPUpload(ctx, cfg, rawPath, file, baseName)
	if err != nil {
		writeSFTPError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "sftp_upload",
		AccountID: sec.AccountID,
		Target:    sec.Name,
		Detail:    fmt.Sprintf("path=%s size=%d", clean, size),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":   true,
		"path": clean,
		"size": size,
	})
}

// GET /api/ssh/connections/{id}/files/download?path=...
func (s *Server) handleSftpDownload(w http.ResponseWriter, r *http.Request) {
	_, cfg, ok := s.loadSSHAuthConfig(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()

	headerWritten := false
	err := terminal.SFTPDownload(ctx, cfg, r.URL.Query().Get("path"), func(name string, size int64) io.Writer {
		safeName := strings.NewReplacer(`"`, "", "\r", "", "\n", "").Replace(name)
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, safeName))
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
		w.WriteHeader(http.StatusOK)
		headerWritten = true
		return w
	})
	if err != nil && !headerWritten {
		writeSFTPError(w, err)
	}
}

// ---- OCI Console Connection + noVNC 隧道 + Cloud Shell 深链 ----

func cloudShellURLFor(region string) string {
	r := ociclient.NormalizeRegion(region)
	if r == "" {
		return "https://cloud.oracle.com/"
	}
	return "https://cloud.oracle.com/?region=" + url.QueryEscape(r)
}

// GET /api/accounts/{id}/instances/{instanceId}/console-connections?region=...
func (s *Server) handleListConsoleConnections(w http.ResponseWriter, r *http.Request) {
	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), "")
	if !ok {
		return
	}
	instanceID := strings.TrimSpace(r.PathValue("instanceId"))
	if instanceID == "" {
		writeError(w, http.StatusBadRequest, "missing_instance", "缺少 instanceId")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	items, err := client.ListConsoleConnections(ctx, region, acc.CompartmentOCID, instanceID)
	if err != nil {
		writeOCIError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items":         items,
		"cloudShellUrl": cloudShellURLFor(region),
	})
}

type createConsoleConnRequest struct {
	Region       string `json:"region"`
	SSHPublicKey string `json:"sshPublicKey"`
}

// POST /api/accounts/{id}/instances/{instanceId}/console-connections
func (s *Server) handleCreateAccountConsoleConnection(w http.ResponseWriter, r *http.Request) {
	var req createConsoleConnRequest
	if !decodeOptionalJSON(w, r, &req) {
		return
	}
	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), req.Region)
	if !ok {
		return
	}
	instanceID := strings.TrimSpace(r.PathValue("instanceId"))
	if instanceID == "" {
		writeError(w, http.StatusBadRequest, "missing_instance", "缺少 instanceId")
		return
	}

	pubKey := strings.TrimSpace(req.SSHPublicKey)
	vncSessionID := ""
	if pubKey == "" {
		var err error
		vncSessionID, pubKey, err = s.term.GenerateEphemeralRSAKey()
		if err != nil {
			writeError(w, http.StatusInternalServerError, "keygen_failed", err.Error())
			return
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	item, err := client.CreateConsoleConnection(ctx, region, acc.CompartmentOCID, instanceID, pubKey)
	if err != nil {
		writeOCIError(w, err)
		return
	}
	if s.resources != nil {
		s.resources.invalidate(acc.ID)
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "vnc_console_create",
		AccountID: acc.ID,
		Target:    instanceID,
		Detail:    fmt.Sprintf("region=%s connId=%s ephemeralKey=%v", region, item.ID, vncSessionID != ""),
		IP:        s.clientIP(r),
	})

	resp := map[string]any{
		"item":          item,
		"cloudShellUrl": cloudShellURLFor(region),
	}
	if vncSessionID != "" {
		resp["vncSessionId"] = vncSessionID
	}
	writeJSON(w, http.StatusCreated, resp)
}

// DELETE /api/accounts/{id}/instances/{instanceId}/console-connections/{connId}?region=...
func (s *Server) handleDeleteAccountConsoleConnection(w http.ResponseWriter, r *http.Request) {
	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), "")
	if !ok {
		return
	}
	instanceID := strings.TrimSpace(r.PathValue("instanceId"))
	connID := strings.TrimSpace(r.PathValue("connId"))
	if connID == "" {
		writeError(w, http.StatusBadRequest, "missing_conn_id", "缺少 connId")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	if err := client.DeleteConsoleConnection(ctx, region, connID); err != nil {
		writeOCIError(w, err)
		return
	}
	if s.resources != nil {
		s.resources.invalidate(acc.ID)
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "vnc_console_delete",
		AccountID: acc.ID,
		Target:    connID,
		Detail:    fmt.Sprintf("region=%s instanceId=%s", region, instanceID),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type vncStartRequest struct {
	AccountID           string `json:"accountId"`
	Region              string `json:"region"`
	InstanceID          string `json:"instanceId"`
	ConnectionID        string `json:"connectionId"`
	VncConnectionString string `json:"vncConnectionString"`
	VncSessionID        string `json:"vncSessionId"`
	PrivateKey          string `json:"privateKey"`
	Passphrase          string `json:"passphrase"`
}

// POST /api/vnc/start
func (s *Server) handleStartVncSession(w http.ResponseWriter, r *http.Request) {
	if !s.requireWebSSHEnabled(w, r) {
		return
	}
	var req vncStartRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	privKey := strings.TrimSpace(req.PrivateKey)
	if privKey == "" && strings.TrimSpace(req.VncSessionID) != "" {
		var ok bool
		privKey, ok = s.term.LookupEphemeralKey(strings.TrimSpace(req.VncSessionID))
		if !ok {
			writeError(w, http.StatusUnprocessableEntity, "ephemeral_key_expired", "临时 VNC 私钥已过期，请重新创建控制台连接或手动提供私钥")
			return
		}
	}
	if privKey == "" {
		writeError(w, http.StatusUnprocessableEntity, "missing_private_key", "缺少 VNC 控制台 SSH 私钥或 vncSessionId")
		return
	}

	vncConnStr := strings.TrimSpace(req.VncConnectionString)
	connID := strings.TrimSpace(req.ConnectionID)
	region := ociclient.NormalizeRegion(req.Region)
	instanceID := strings.TrimSpace(req.InstanceID)

	// 若未直接提供 vncConnectionString 但指定了 accountId + instanceId，尝试从 OCI 拉取现役 ConsoleConnection。
	if vncConnStr == "" && strings.TrimSpace(req.AccountID) != "" && instanceID != "" {
		client, acc, resolvedRegion, ok := s.resolveAccountClient(w, r, req.AccountID, region)
		if !ok {
			return
		}
		region = resolvedRegion
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		conns, err := client.ListConsoleConnections(ctx, region, acc.CompartmentOCID, instanceID)
		cancel()
		if err == nil {
			for _, c := range conns {
				if connID != "" && c.ID != connID {
					continue
				}
				if c.LifecycleState == "ACTIVE" && c.VncConnectionString != "" {
					connID = c.ID
					vncConnStr = c.VncConnectionString
					break
				}
			}
		}
	}

	if _, err := terminal.ParseVNCTarget(vncConnStr, connID, instanceID, region); err != nil {
		writeError(w, http.StatusUnprocessableEntity, "invalid_vnc_target", err.Error())
		return
	}

	user := userFrom(r.Context())
	ticket, expiresAt, err := s.term.IssueVNCTicket(terminal.VNCTunnelSpec{
		AccountID:           strings.TrimSpace(req.AccountID),
		Region:              region,
		InstanceID:          instanceID,
		ConnectionID:        connID,
		VncConnectionString: vncConnStr,
		PrivateKeyPEM:       privKey,
		Passphrase:          req.Passphrase,
		UserID:              user.ID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "ticket_issue_failed", err.Error())
		return
	}

	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "vnc_session_open",
		AccountID: strings.TrimSpace(req.AccountID),
		Target:    instanceID,
		Detail:    fmt.Sprintf("region=%s connId=%s", region, connID),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ticket":    ticket,
		"expiresAt": expiresAt.UTC().Format(time.RFC3339),
	})
}

// GET /api/vnc/ws?ticket=...
func (s *Server) handleVncWebSocket(w http.ResponseWriter, r *http.Request) {
	if !checkSameOrigin(r) {
		writeError(w, http.StatusForbidden, "origin_not_allowed", "跨源 WebSocket 连接已拒绝")
		return
	}
	if !s.requireWebSSHEnabled(w, r) {
		return
	}
	ticket := strings.TrimSpace(r.URL.Query().Get("ticket"))
	t, ok := s.term.ConsumeVNCTicket(ticket)
	if !ok {
		writeError(w, http.StatusUnauthorized, "invalid_ticket", "noVNC 会话票据无效或已过期")
		return
	}

	_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
	_ = http.NewResponseController(w).SetReadDeadline(time.Time{})

	ws, err := vncWSUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()

	terminal.BridgeNoVNC(r.Context(), s.term, ws, t.Spec)
}
