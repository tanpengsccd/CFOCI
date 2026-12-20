package terminal

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/pkg/sftp"
)

const (
	// MaxSFTPTransferBytes 限制 SFTP 单次上传/下载体积上限（20 MB）。
	MaxSFTPTransferBytes int64 = 20 << 20
	// MaxSFTPPreviewBytes 限制 SFTP 在线文本预览上限（512 KB）。
	MaxSFTPPreviewBytes int64 = 512 << 10
)

var (
	// ErrInvalidRemotePath 表示远端路径非法（含空字节、路径穿越 ..、控制字符或反斜杠）。
	ErrInvalidRemotePath = errors.New("terminal: 非法远端路径（禁止空字节、控制字符或路径穿越）")
	// ErrFileTooLarge 表示上传或下载文件超过 20MB 安全上限。
	ErrFileTooLarge = errors.New("terminal: 文件体积超过 20MB 限制")
)

// SFTPFileItem 表示 SFTP 目录列表中的单个条目。
type SFTPFileItem struct {
	Name    string    `json:"name"`
	Path    string    `json:"path"`
	IsDir   bool      `json:"isDir"`
	Size    int64     `json:"size"`
	Mode    string    `json:"mode"`
	ModTime time.Time `json:"modTime"`
}

// SFTPPreviewResult 表示文本文件预览结果。
type SFTPPreviewResult struct {
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	Content   string `json:"content"`
	Truncated bool   `json:"truncated"`
}

// CleanRemotePath 对 SFTP 远端路径执行严格安全规范化，拦截空字节、控制字符、反斜杠与任意 `..` 路径穿越段。
func CleanRemotePath(raw string) (string, error) {
	if strings.ContainsAny(raw, "\x00\r\n\\") {
		return "", ErrInvalidRemotePath
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "." {
		return "/", nil
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == ".." {
			return "", ErrInvalidRemotePath
		}
	}
	if !strings.HasPrefix(trimmed, "/") {
		trimmed = "/" + trimmed
	}
	cleaned := path.Clean(trimmed)
	if !strings.HasPrefix(cleaned, "/") || strings.Contains(cleaned, "..") {
		return "", ErrInvalidRemotePath
	}
	return cleaned, nil
}

func withSFTP(ctx context.Context, cfg SSHAuthConfig, fn func(*sftp.Client) error) error {
	sshClient, err := DialSSH(ctx, cfg)
	if err != nil {
		return err
	}
	defer sshClient.Close()

	client, err := sftp.NewClient(sshClient)
	if err != nil {
		return fmt.Errorf("terminal: 初始化 SFTP 客户端失败: %w", err)
	}
	defer client.Close()

	return fn(client)
}

// SFTPListDir 列出远端目录内容，按目录优先 + 名称升序排列。
func SFTPListDir(ctx context.Context, cfg SSHAuthConfig, rawPath string) (string, []SFTPFileItem, error) {
	clean, err := CleanRemotePath(rawPath)
	if err != nil {
		return "", nil, err
	}
	var items []SFTPFileItem
	err = withSFTP(ctx, cfg, func(sc *sftp.Client) error {
		entries, err := sc.ReadDir(clean)
		if err != nil {
			return fmt.Errorf("terminal: 读取目录失败: %w", err)
		}
		items = make([]SFTPFileItem, 0, len(entries))
		for _, ent := range entries {
			itemPath := path.Join(clean, ent.Name())
			items = append(items, SFTPFileItem{
				Name:    ent.Name(),
				Path:    itemPath,
				IsDir:   ent.IsDir(),
				Size:    ent.Size(),
				Mode:    ent.Mode().String(),
				ModTime: ent.ModTime().UTC(),
			})
		}
		sort.Slice(items, func(i, j int) bool {
			if items[i].IsDir != items[j].IsDir {
				return items[i].IsDir
			}
			return items[i].Name < items[j].Name
		})
		return nil
	})
	return clean, items, err
}

// SFTPReadPreview 读取远端文本文件内容（最多 512KB，超出自动截断并标记 truncated=true）。
func SFTPReadPreview(ctx context.Context, cfg SSHAuthConfig, rawPath string) (*SFTPPreviewResult, error) {
	clean, err := CleanRemotePath(rawPath)
	if err != nil {
		return nil, err
	}
	var res *SFTPPreviewResult
	err = withSFTP(ctx, cfg, func(sc *sftp.Client) error {
		info, err := sc.Stat(clean)
		if err != nil {
			return fmt.Errorf("terminal: 读取文件信息失败: %w", err)
		}
		if info.IsDir() {
			return errors.New("terminal: 目标路径是目录，无法按文件预览")
		}
		f, err := sc.Open(clean)
		if err != nil {
			return fmt.Errorf("terminal: 打开文件失败: %w", err)
		}
		defer f.Close()

		limited := io.LimitReader(f, MaxSFTPPreviewBytes+1)
		data, err := io.ReadAll(limited)
		if err != nil {
			return fmt.Errorf("terminal: 读取文件失败: %w", err)
		}
		truncated := int64(len(data)) > MaxSFTPPreviewBytes
		if truncated {
			data = data[:MaxSFTPPreviewBytes]
			// 避免把末尾多字节 UTF-8 字符截成乱码。
			for len(data) > 0 && !utf8.Valid(data) {
				data = data[:len(data)-1]
			}
		}
		res = &SFTPPreviewResult{
			Path:      clean,
			Size:      info.Size(),
			Content:   string(data),
			Truncated: truncated,
		}
		return nil
	})
	return res, err
}

// SFTPWriteFile 写入文本文件内容（上限 20MB）。
func SFTPWriteFile(ctx context.Context, cfg SSHAuthConfig, rawPath, content string) (string, error) {
	clean, err := CleanRemotePath(rawPath)
	if err != nil {
		return "", err
	}
	if clean == "/" {
		return "", ErrInvalidRemotePath
	}
	if int64(len(content)) > MaxSFTPTransferBytes {
		return "", ErrFileTooLarge
	}
	err = withSFTP(ctx, cfg, func(sc *sftp.Client) error {
		f, err := sc.OpenFile(clean, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
		if err != nil {
			return fmt.Errorf("terminal: 打开写入文件失败: %w", err)
		}
		if _, err := io.WriteString(f, content); err != nil {
			_ = f.Close()
			return fmt.Errorf("terminal: 写入文件失败: %w", err)
		}
		return f.Close()
	})
	return clean, err
}

// SFTPMkdir 在远端创建目录（支持逐级创建）。
func SFTPMkdir(ctx context.Context, cfg SSHAuthConfig, rawPath string) (string, error) {
	clean, err := CleanRemotePath(rawPath)
	if err != nil {
		return "", err
	}
	if clean == "/" {
		return "", ErrInvalidRemotePath
	}
	err = withSFTP(ctx, cfg, func(sc *sftp.Client) error {
		if err := sc.MkdirAll(clean); err != nil {
			return fmt.Errorf("terminal: 创建目录失败: %w", err)
		}
		return nil
	})
	return clean, err
}

// SFTPRename 重命名或移动远端文件/目录。
func SFTPRename(ctx context.Context, cfg SSHAuthConfig, rawOld, rawNew string) (string, string, error) {
	oldClean, err := CleanRemotePath(rawOld)
	if err != nil {
		return "", "", err
	}
	newClean, err := CleanRemotePath(rawNew)
	if err != nil {
		return "", "", err
	}
	if oldClean == "/" || newClean == "/" {
		return "", "", ErrInvalidRemotePath
	}
	err = withSFTP(ctx, cfg, func(sc *sftp.Client) error {
		if err := sc.Rename(oldClean, newClean); err != nil {
			return fmt.Errorf("terminal: 重命名失败: %w", err)
		}
		return nil
	})
	return oldClean, newClean, err
}

// SFTPRemove 删除远端文件或目录（禁止删除根目录 /）。
func SFTPRemove(ctx context.Context, cfg SSHAuthConfig, rawPath string) (string, error) {
	clean, err := CleanRemotePath(rawPath)
	if err != nil {
		return "", err
	}
	if clean == "/" {
		return "", ErrInvalidRemotePath
	}
	err = withSFTP(ctx, cfg, func(sc *sftp.Client) error {
		info, err := sc.Stat(clean)
		if err != nil {
			return fmt.Errorf("terminal: 目标不存在或无法读取: %w", err)
		}
		if info.IsDir() {
			if err := sc.RemoveAll(clean); err != nil {
				return fmt.Errorf("terminal: 删除目录失败: %w", err)
			}
			return nil
		}
		if err := sc.Remove(clean); err != nil {
			return fmt.Errorf("terminal: 删除文件失败: %w", err)
		}
		return nil
	})
	return clean, err
}

func sanitizeUploadFilename(raw string) (string, bool) {
	if strings.ContainsAny(raw, "\x00\r\n") {
		return "", false
	}
	base := path.Base(strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/"))
	if base == "" || base == "." || base == ".." || base == "/" {
		return "", false
	}
	return base, true
}

// SFTPUpload 流式上传单个文件到远端指定路径（单文件严格限制 20MB）。
// 兼容传入完整文件路径或已存在的远端目录路径（当目标已是目录时，自动拼接 fallbackNames 中的文件名）。
func SFTPUpload(ctx context.Context, cfg SSHAuthConfig, rawPath string, src io.Reader, fallbackNames ...string) (string, int64, error) {
	clean, err := CleanRemotePath(rawPath)
	if err != nil {
		return "", 0, err
	}
	var fallbackBase string
	for _, candidate := range fallbackNames {
		if base, ok := sanitizeUploadFilename(candidate); ok {
			fallbackBase = base
			break
		}
	}
	if clean == "/" {
		if fallbackBase == "" {
			return "", 0, ErrInvalidRemotePath
		}
		clean, err = CleanRemotePath(path.Join("/", fallbackBase))
		if err != nil {
			return "", 0, err
		}
	}

	var written int64
	err = withSFTP(ctx, cfg, func(sc *sftp.Client) error {
		if info, statErr := sc.Stat(clean); statErr == nil && info.IsDir() {
			if fallbackBase == "" {
				return ErrInvalidRemotePath
			}
			joined, joinErr := CleanRemotePath(path.Join(clean, fallbackBase))
			if joinErr != nil {
				return joinErr
			}
			clean = joined
		}

		f, err := sc.OpenFile(clean, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
		if err != nil {
			return fmt.Errorf("terminal: 打开上传目标文件失败: %w", err)
		}
		n, copyErr := io.Copy(f, io.LimitReader(src, MaxSFTPTransferBytes+1))
		closeErr := f.Close()
		if copyErr != nil {
			_ = sc.Remove(clean)
			return fmt.Errorf("terminal: 写入上传文件失败: %w", copyErr)
		}
		if n > MaxSFTPTransferBytes {
			_ = sc.Remove(clean)
			return ErrFileTooLarge
		}
		if closeErr != nil {
			return closeErr
		}
		written = n
		return nil
	})
	return clean, written, err
}

// SFTPDownload 流式下载远端文件到 dst（校验单文件不超过 20MB）。
func SFTPDownload(ctx context.Context, cfg SSHAuthConfig, rawPath string, onMeta func(name string, size int64) io.Writer) error {
	clean, err := CleanRemotePath(rawPath)
	if err != nil {
		return err
	}
	if clean == "/" {
		return ErrInvalidRemotePath
	}
	return withSFTP(ctx, cfg, func(sc *sftp.Client) error {
		info, err := sc.Stat(clean)
		if err != nil {
			return fmt.Errorf("terminal: 读取下载文件信息失败: %w", err)
		}
		if info.IsDir() {
			return errors.New("terminal: 不支持直接下载目录")
		}
		if info.Size() > MaxSFTPTransferBytes {
			return ErrFileTooLarge
		}
		f, err := sc.Open(clean)
		if err != nil {
			return fmt.Errorf("terminal: 打开下载文件失败: %w", err)
		}
		defer f.Close()

		dst := onMeta(path.Base(clean), info.Size())
		if dst == nil {
			return nil
		}
		_, err = io.Copy(dst, io.LimitReader(f, MaxSFTPTransferBytes))
		return err
	})
}
