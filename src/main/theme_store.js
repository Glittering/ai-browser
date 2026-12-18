import fs from 'node:fs';
import path from 'node:path';

// 界面主题持久化：只记录用户显式选择的 light / dark；未选择时返回 null（跟随系统）。
// 磁盘缺失或损坏时同样视为跟随系统，不阻断启动。
export function createThemeStore(filePath) {
  let theme = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && (parsed.theme === 'light' || parsed.theme === 'dark')) theme = parsed.theme;
  } catch (_) {
    theme = null;
  }

  function save(next) {
    theme = next;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, theme }, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch (_) {
      /* 写盘失败仍保留内存态；下次变更会再试 */
    }
  }

  return {
    getTheme: () => theme,
    /** 只接受 light / dark；非法输入忽略并返回当前值。 */
    setTheme: (next) => {
      const t = String(next == null ? '' : next).trim().toLowerCase();
      if (t !== 'light' && t !== 'dark') return theme;
      if (t !== theme) save(t);
      return theme;
    },
  };
}
