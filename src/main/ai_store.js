import fs from 'node:fs';
import path from 'node:path';
import aiProviders from '../shared/ai_providers.cjs';

// 默认 AI 平台持久化：内存一份、磁盘一份 JSON（写入走临时文件 + rename）。
// 磁盘缺失或损坏时退回默认 DeepSeek，不阻断启动。
export function createAiStore(filePath) {
  let defaultId = aiProviders.DEFAULT_AI_ID;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    defaultId = aiProviders.normalizeAiId(parsed && parsed.default);
  } catch (_) {
    defaultId = aiProviders.DEFAULT_AI_ID;
  }

  function save(next) {
    defaultId = next;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, default: defaultId }, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch (_) {
      /* 写盘失败仍保留内存态；下次变更会再试 */
    }
  }

  return {
    getDefault: () => defaultId,
    /** 只接受已支持的平台 id；非法输入忽略并返回当前默认。 */
    setDefault: (id) => {
      const provider = aiProviders.getAiProvider(id);
      if (!provider) return defaultId;
      if (provider.id !== defaultId) save(provider.id);
      return defaultId;
    },
  };
}
