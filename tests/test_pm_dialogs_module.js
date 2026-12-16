// tests/test_pm_dialogs_module.js — S3a：从 page_manager 拆出的对话框协作者
import { describe, it, expect, afterEach } from 'vitest';
import { dialogMethods } from '../src/main/pm_dialogs.js';

describe('S3a pm_dialogs', () => {
  afterEach(() => { delete process.env.AI_BROWSER_DIALOG_ARM_MS; });

  it('_dialogSince：只有本次动作之后处理过的对话框才出现在回执里，且不带内部时间戳', () => {
    const ctx = { _lastDialog: new Map([[1, { type: 'alert', message: 'hi', accept: true, auto: true, at: 1000 }]]) };
    expect(dialogMethods._dialogSince.call(ctx, 1, 900)).toEqual({ type: 'alert', message: 'hi', accept: true, auto: true });
    expect(dialogMethods._dialogSince.call(ctx, 1, 1001)).toBeNull();
    expect(dialogMethods._dialogSince.call(ctx, 2, 0)).toBeNull();
  });

  it('_dialogArmBudgetMs：默认 1500ms；env 合法值覆盖；非法/过小值回退默认', () => {
    const ctx = {};
    expect(dialogMethods._dialogArmBudgetMs.call(ctx)).toBe(1500);
    process.env.AI_BROWSER_DIALOG_ARM_MS = '50';
    expect(dialogMethods._dialogArmBudgetMs.call(ctx)).toBe(50);
    process.env.AI_BROWSER_DIALOG_ARM_MS = '10';
    expect(dialogMethods._dialogArmBudgetMs.call(ctx)).toBe(1500);
    process.env.AI_BROWSER_DIALOG_ARM_MS = 'abc';
    expect(dialogMethods._dialogArmBudgetMs.call(ctx)).toBe(1500);
  });

  it('_dialogPolicyNow：实例字段优先于 env', () => {
    process.env.AI_BROWSER_DIALOG_POLICY = 'dismiss';
    expect(dialogMethods._dialogPolicyNow.call({})).toBe('dismiss');
    expect(dialogMethods._dialogPolicyNow.call({ dialogPolicy: 'accept' })).toBe('accept');
    delete process.env.AI_BROWSER_DIALOG_POLICY;
  });
});
