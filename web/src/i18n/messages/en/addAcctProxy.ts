import type { TopicMessages } from '../addAcctProxy'

export const en: TopicMessages = {
  add: {
    passphraseTitle: 'This private key has a passphrase',
    passphraseBody: 'Passphrase-protected keys aren\'t supported. Decrypt it first:\nopenssl rsa -in oci_api_key.pem -out oci_api_key_plain.pem',
    parsed: (n: number) => `Parsed ${n} ${n === 1 ? 'field' : 'fields'}`,
    stillMissing: (list: string) => `Still missing: ${list}`,
    listSep: ', ',
    parseFailed: 'Couldn\'t parse',
    checking: 'Checking…',
    clickTest: 'Click "Test connection" to check credentials and permissions step by step',
    connected: (alias: string) => `${alias} connected`,
    connectedBody: (code: string) => `Identity color and short code ${code} assigned. Syncing instances…`,
    saveFailed: 'Couldn\'t save account',
    title: 'Add Oracle account',
    pasteTitle: 'Paste OCI config (one-time parser)',
    pasteNote: 'Clears this box automatically after parsing and resets all previous fields, private key and checks',
    parseFill: 'Parse and fill',
    resetForm: 'Reset form',
    parsedClearedBanner: (n: number, missing: string) =>
      missing
        ? `Parsed ${n} fields, cleared the parser box and reset previous key/checks. Missing: ${missing} — fill them and upload the matching private key.`
        : `Parsed all ${n} fields, cleared the parser box and reset previous key/checks. Upload the matching private key to test connectivity.`,
    keyFileHint: (path: string) => `Config key_file hint: ${path} (upload that .pem private key below)`,
    parseEmptyError: 'No valid OCI config profile detected (expected key=value lines like user, tenancy, fingerprint, region). Check the format and try again.',
    credTitle: 'Credentials',
    credNote: 'Recognized fields are highlighted',
    tenancy: 'Tenancy OCID',
    user: 'User OCID',
    fingerprint: 'Key fingerprint',
    region: 'Default region',
    recognized: '✔ recognized',
    identityTitle: 'Account identity',
    identityNote: 'Alias + short code + identity color',
    alias: 'Alias',
    aliasPlaceholder: 'e.g. Tokyo main',
    code: 'Short code',
    codeTaken: 'This short code is taken — pick another (codes must be unique)',
    codeLength: 'Use 2–4 uppercase letters or digits',
    color: 'Identity color · a free one was picked automatically',
    colorN: (n: number, taken: boolean) => `Identity color ${n}${taken ? ' (taken)' : ''}`,
    unnamedAccount: 'Unnamed account',
    previewHint: 'How it looks in lists',
    testTitle: 'Connection check',
    testNote: 'Lights up step by step',
    retest: 'Test again',
    test: 'Test connection',
    keyNote: 'The private key is encrypted with AES-256-GCM in the database and never shown again',
    saveAccount: 'Save account'
  }
}
