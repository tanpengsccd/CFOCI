package httpapi

import (
	"errors"
	"fmt"
	"net/http"
	"strings"

	"ocicore/internal/backupsvc"
	"ocicore/internal/store"
)

const maxBackupBodyBytes int64 = 16 << 20 // 16 MiB

type backupExportRequest struct {
	Passphrase         string `json:"passphrase"`
	IncludeAuditLogs   bool   `json:"includeAuditLogs"`
	AdminPassword      string `json:"admin_password"`
	AdminPasswordCamel string `json:"adminPassword"`
}

func (r backupExportRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

// POST /api/backup/export（Tier 2 验密）
func (s *Server) handleBackupExport(w http.ResponseWriter, r *http.Request) {
	var req backupExportRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}
	env, err := backupsvc.Export(r.Context(), s.st, req.Passphrase, Version, req.IncludeAuditLogs)
	if err != nil {
		if errors.Is(err, backupsvc.ErrWeakPassphrase) {
			writeError(w, http.StatusUnprocessableEntity, "weak_backup_passphrase", err.Error())
			return
		}
		writeStoreError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "backup_export",
		Target:    backupsvc.BackupFormatV1,
		Detail: fmt.Sprintf("accounts=%d proxies=%d ssh=%d includeAudit=%v",
			env.Meta.Counts.Accounts, env.Meta.Counts.Proxies, env.Meta.Counts.SshConnections, req.IncludeAuditLogs),
		IP: s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, env)
}

type backupDryRunRequest struct {
	Backup     *backupsvc.EncryptedBackup `json:"backup"`
	Passphrase string                     `json:"passphrase"`
	Mode       string                     `json:"mode"`
}

// POST /api/backup/import/dry-run（只读校验，绝不修改数据库）
func (s *Server) handleBackupImportDryRun(w http.ResponseWriter, r *http.Request) {
	var req backupDryRunRequest
	if !decodeJSONLimit(w, r, &req, maxBackupBodyBytes) {
		return
	}
	res, err := backupsvc.DryRun(r.Context(), s.st, req.Backup, req.Passphrase, req.Mode)
	if err != nil {
		switch {
		case errors.Is(err, backupsvc.ErrInvalidBackup):
			writeError(w, http.StatusUnprocessableEntity, "invalid_backup_passphrase", backupsvc.ErrInvalidBackup.Error())
		case errors.Is(err, backupsvc.ErrInvalidMode):
			writeError(w, http.StatusUnprocessableEntity, "invalid_restore_mode", err.Error())
		default:
			writeStoreError(w, err)
		}
		return
	}
	writeJSON(w, http.StatusOK, res)
}

type backupImportRequest struct {
	Backup             *backupsvc.EncryptedBackup `json:"backup"`
	Passphrase         string                     `json:"passphrase"`
	Mode               string                     `json:"mode"`
	ConfirmPhrase      string                     `json:"confirmPhrase"`
	AdminPassword      string                     `json:"admin_password"`
	AdminPasswordCamel string                     `json:"adminPassword"`
}

func (r backupImportRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

// POST /api/backup/import（Tier 2 验密 + 输名确认 "RESTORE" + 单事务原子恢复 + Tier 0 永不破坏管理员会话）
func (s *Server) handleBackupImport(w http.ResponseWriter, r *http.Request) {
	var req backupImportRequest
	if !decodeJSONLimit(w, r, &req, maxBackupBodyBytes) {
		return
	}
	if strings.TrimSpace(req.ConfirmPhrase) != "RESTORE" {
		writeError(w, http.StatusUnprocessableEntity, "confirm_phrase_mismatch", "请输入确认词 RESTORE 以执行备份恢复")
		return
	}
	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}

	restored, err := backupsvc.Import(r.Context(), s.st, req.Backup, req.Passphrase, req.Mode)
	if err != nil {
		switch {
		case errors.Is(err, backupsvc.ErrInvalidBackup):
			writeError(w, http.StatusUnprocessableEntity, "invalid_backup_passphrase", backupsvc.ErrInvalidBackup.Error())
		case errors.Is(err, backupsvc.ErrInvalidMode):
			writeError(w, http.StatusUnprocessableEntity, "invalid_restore_mode", err.Error())
		default:
			writeStoreError(w, err)
		}
		return
	}

	// 恢复可能变更了 tgbot 配置，触发引擎热重载。
	if s.tgbot != nil {
		s.tgbot.Reload()
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "backup_import",
		Target:    req.Mode,
		Detail: fmt.Sprintf("accounts=%d proxies=%d ssh=%d settings=%d",
			restored.Accounts, restored.Proxies, restored.SshConnections, restored.Settings),
		IP: s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"restored": restored,
	})
}
