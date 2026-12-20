/**
 * 后端给出的枚举值（实例状态、审计动作、任务种类等）的显示名。
 * 键与后端常量一一对应，未登记的值由调用方原样显示。
 */
const zh = {
  lifecycle: {
    RUNNING: '运行中', STOPPED: '已停止', PROVISIONING: '创建中', STARTING: '启动中',
    STOPPING: '关机中', TERMINATING: '终止中', TERMINATED: '已终止',
    CREATING_IMAGE: '制作镜像中', MOVING: '迁移中'
  },
  audit: {
    login: '登录', logout: '登出', setup: '首次设置',
    totp_verify: '两步验证', totp_enable: '启用两步验证', totp_disable: '关闭两步验证',
    change_password: '修改口令', sessions_revoke_all: '强制会话下线',
    admin_password_verify: '管理员二次验密',
    user_create: '新增用户', user_update: '更新用户', user_delete: '删除用户',
    account_create: '添加账号', account_update: '修改账号',
    account_rotate_key: '轮换密钥', account_delete: '删除账号',
    account_check_auto: '自动复查凭据',
    password_policy_update: '修改密码有效期',
    instance_start: '开机', instance_softstop: '关机', instance_stop: '强制关机',
    instance_softreset: '重启', instance_reset: '强制重启',
    instance_rename: '重命名', instance_reshape: '改配置', instance_replace_boot_volume: '替换引导卷',
    instance_attach_vnic: '添加网卡', instance_detach_vnic: '分离网卡',
    instance_terminate: '终止实例', instance_launch: '创建实例',
    instance_change_ip: '更换公网 IP', instance_enable_ipv6: '启用 IPv6', instance_add_ipv6: '添加 IPv6',
    instance_bind_reserved_ip: '绑定预留 IP', instance_switch_ephemeral_ip: '切回临时 IP', instance_unassign_ip: '取消绑定公网 IP',
    instance_create_private_ip: '添加辅助私网 IP', instance_delete_private_ip: '释放辅助私网 IP',
    instance_remove_ipv6: '移除 IPv6',
    boot_volume_update: '修改引导卷', boot_volume_detach: '分离引导卷', boot_volume_attach: '挂载引导卷',
    volume_update: '修改块存储', volume_attach: '挂载块存储', volume_detach: '分离块存储', volume_delete: '删除卷',
    reserved_ip_create: '创建预留 IP', reserved_ip_unbind: '解绑预留 IP', reserved_ip_release: '释放预留 IP',
    security_list_update: '修改安全规则', security_list_rule_add: '新增安全规则', security_list_rule_delete: '删除安全规则', network_ensure: '自动建网',
    console_create: '建立控制台连接', console_delete: '删除控制台连接',
    capacity_watch_create: '添加容量监控',
    hunt_create: '创建守候任务', hunt_delete: '删除守候任务', hunt_pause: '暂停守候任务', hunt_resume: '恢复守候任务',
    hunt_batch_create: '批量创建抢机任务',
    vcn_delete: '删除 VCN', subnet_delete: '删除子网',
    cf_config_update: '更新 Cloudflare 凭据',
    cf_dns_create: '新建 Cloudflare DNS 记录',
    cf_dns_update: '修改 Cloudflare DNS 记录',
    cf_dns_delete: '删除 Cloudflare DNS 记录',
    cf_dns_sync: '同步 Cloudflare DNS 记录',
    nlb_500m_enable: '开启 AMD 500Mbps NLB 解锁',
    nlb_500m_disable: '关闭 AMD 500Mbps NLB 解锁',
    instance_auto_rescue: '一键自动救砖 / 缩小硬盘',
    iam_user_action: '身份域用户操作',
    iam_settings_update: '更新身份域策略与告警收件人',
    automation_task_create: '创建自动化任务',
    automation_task_update: '更新自动化任务',
    automation_task_delete: '删除自动化任务',
    automation_task_run: '手动触发自动化任务',
    terminal_config_update: '修改终端总闸配置',
    ssh_conn_create: '新增 SSH 连接档案',
    ssh_conn_update: '修改 SSH 连接档案',
    ssh_conn_delete: '删除 SSH 连接档案',
    ssh_session_open: '开启 WebSSH 会话',
    sftp_write: 'SFTP 保存文件',
    sftp_mkdir: 'SFTP 新建目录',
    sftp_rename: 'SFTP 重命名文件',
    sftp_delete: 'SFTP 删除文件',
    sftp_upload: 'SFTP 上传文件',
    vnc_console_create: '新建控制台救砖连接',
    vnc_console_delete: '删除控制台救砖连接',
    vnc_session_open: '开启 noVNC 救砖会话',
    tgbot_config_update: '更新 Telegram Bot 配置',
    tgbot_daily_report: '发送 Telegram 每日播报',
    backup_export: '导出加密全量备份',
    backup_import: '执行加密备份恢复',
    settings_update: '修改设置',
    channel_create: '添加通知渠道', channel_update: '修改通知渠道', channel_delete: '删除通知渠道'
  } as Record<string, string>,
  actorKind: {
    session: '控制台会话',
    api_token: 'API Token',
    oauth: 'OAuth 授权',
    tgbot: 'Telegram Bot'
  } as Record<string, string>,
  auditDetail: {
    endpoint: '独立验密入口',
    inline: '操作内联验密',
    rate_limited: '触发频率限制',
    disabled: '账号已禁用',
    'disabled=true': '已禁用账号',
    'disabled=false': '已启用账号',
    'role=admin': '角色：管理员',
    'role=viewer': '角色：只读成员',
    'role=operator': '角色：运维成员'
  } as Record<string, string>,
  auditBulk: '批量操作'
}

export type TopicMessages = typeof zh
export { zh }
