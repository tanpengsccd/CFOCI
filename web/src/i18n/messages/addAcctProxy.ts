/** 添加账号抽屉文案。 */
const zh = {
  add: {
    passphraseTitle: '该私钥带有口令',
    passphraseBody: '本工具不支持带口令的私钥，请先解密：\nopenssl rsa -in oci_api_key.pem -out oci_api_key_plain.pem',
    parsed: (n: number) => `已解析 ${n} 个字段`,
    stillMissing: (list: string) => `仍缺少：${list}`,
    listSep: '、',
    parseFailed: '解析失败',
    checking: '校验中…',
    clickTest: '点击「测试连接」逐项校验凭据与权限',
    connected: (alias: string) => `${alias} 已接入`,
    connectedBody: (code: string) => `身份色与短代号 ${code} 已绑定，正在同步实例列表`,
    saveFailed: '保存账号失败',
    title: '添加 Oracle 账号',
    pasteTitle: '粘贴 OCI config（一次性解析）',
    pasteNote: '解析并填充后将自动清空输入框，并重置下方旧凭据、私钥与校验状态',
    parseFill: '解析并填充',
    resetForm: '重置表单',
    parsedClearedBanner: (n: number, missing: string) =>
      missing
        ? `已解析 ${n} 项并清空粘贴框，已清除旧私钥与校验状态；仍缺少：${missing}，请补全并上传对应私钥`
        : `已解析全部 ${n} 项并清空粘贴框，已清除旧私钥与校验状态；请上传对应私钥以完成连接校验`,
    keyFileHint: (path: string) => `原配置中的 key_file 路径：${path}（请在下方上传该 .pem 私钥文件）`,
    parseEmptyError: '未识别到有效的 OCI config 配置段（需包含 user / tenancy / fingerprint / region 等键值对），请检查格式后重试',
    credTitle: '凭据字段',
    credNote: '已识别项高亮',
    tenancy: '租户 OCID',
    user: '用户 OCID',
    fingerprint: '密钥指纹',
    region: '默认区域',
    recognized: '✔ 已识别',
    identityTitle: '账号身份',
    identityNote: '别名 + 短代号 + 身份色',
    alias: '别名',
    aliasPlaceholder: '例如：东京主号',
    code: '短代号',
    codeTaken: '该短代号已被占用，请换一个（代号必须唯一）',
    codeLength: '请输入 2–4 位大写字母或数字',
    color: '身份色 · 已自动分配未被占用的一色',
    colorN: (n: number, taken: boolean) => `身份色 ${n}${taken ? '（已被占用）' : ''}`,
    unnamedAccount: '未命名账号',
    previewHint: '列表中的样子',
    testTitle: '连接校验',
    testNote: '逐项亮起',
    retest: '重新测试',
    test: '测试连接',
    keyNote: '私钥以 AES-256-GCM 加密后写入数据库，界面永不回显',
    saveAccount: '保存账号'
  }
}

export type TopicMessages = typeof zh
export { zh }
