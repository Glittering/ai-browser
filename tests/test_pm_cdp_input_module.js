// tests/test_pm_cdp_input_module.js — S3b：从 page_manager 拆出的 CDP 受信输入协作者
import { describe, it, expect } from 'vitest';
import { cdpInputMethods } from '../src/main/pm_cdp_input.js';

describe('S3b pm_cdp_input', () => {
  it('_canCdp：只有 debugger 已 attach 才为 true；未 attach/异常一律 false', () => {
    const ctx = {};
    expect(cdpInputMethods._canCdp.call(ctx, { webContents: { debugger: { isAttached: () => true } } })).toBe(true);
    expect(cdpInputMethods._canCdp.call(ctx, { webContents: { debugger: { isAttached: () => false } } })).toBe(false);
    expect(cdpInputMethods._canCdp.call(ctx, null)).toBe(false);
    expect(cdpInputMethods._canCdp.call(ctx, { webContents: { debugger: { isAttached: () => { throw new Error('x'); } } } })).toBe(false);
  });

  it('_typeChars：ASCII 逐字符 rawKeyDown→char→keyUp 且带真实 code/vk；非键盘字符退回 Input.insertText', async () => {
    const events = [];
    const send = async (method, params) => { events.push({ method, params }); };
    await cdpInputMethods._typeChars.call({}, send, 'A😀1');
    expect(events.map((e) => (e.method === 'Input.insertText' ? 'insert:' + e.params.text : e.params.type))).toEqual([
      'rawKeyDown', 'char', 'keyUp',
      'insert:😀',
      'rawKeyDown', 'char', 'keyUp',
    ]);
    expect(events[0].params).toMatchObject({ key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 8 });
    expect(events[2].params.type).toBe('keyUp');
    expect(events[4].params).toMatchObject({ key: '1', code: 'Digit1', windowsVirtualKeyCode: 49 });
  });

  it('_cdpKey：activate=true 的 Enter 走带 text 的 keyDown（产生默认动作），否则 rawKeyDown+char+keyUp', async () => {
    // keySpec('Enter') 的形状：不带 text 字段；activate=true 时由 keyDispatchPlan 补 '\r'
    const enter = { vk: 13, code: 'Enter', key: 'Enter', mod: 0 };
    const act = [];
    await cdpInputMethods._cdpKey.call({}, async (m, p) => act.push(p), enter, { activate: true });
    expect(act.map((p) => p.type)).toEqual(['keyDown', 'keyUp']);
    expect(act[0].text).toBe('\r');

    // 非激活路径：rawKeyDown（不带 text）+ keyUp；带字符的键（type 里的换行）才补一个 char
    const plain = [];
    await cdpInputMethods._cdpKey.call({}, async (m, p) => plain.push(p), enter, {});
    expect(plain.map((p) => p.type)).toEqual(['rawKeyDown', 'keyUp']);

    const withText = [];
    await cdpInputMethods._cdpKey.call({}, async (m, p) => withText.push(p), { ...enter, text: '\r' }, {});
    expect(withText.map((p) => p.type)).toEqual(['rawKeyDown', 'char', 'keyUp']);
    expect(withText[1].text).toBe('\r');
  });
});
