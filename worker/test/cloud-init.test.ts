import { expect, it } from 'vitest';
import { utf8ToBase64 } from '../src/crypto';

it.each([
  ['中文', '# 初始化系统'],
  ['Emoji', '🚀🌏'],
  ['多行 YAML', '#cloud-config\nruncmd:\n  - echo "欢迎 🚀"\n'],
  ['长脚本', '# 初始化系统 🚀\n'.repeat(10000)],
])('cloud-init UTF-8 往返解码：%s', (_, script) => {
  expect(Buffer.from(utf8ToBase64(script), 'base64').toString('utf8')).toBe(script);
});
