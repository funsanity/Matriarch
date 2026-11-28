// 仅 UI 测试使用。每个 UI 测试文件顶层调用 setupDom()：注册 happy-dom 全局对象，文件结束时注销并恢复
// 原有全局（fetch、Response 等），不影响同进程的其他测试文件。
// 不用 @testing-library 的全局 screen（它在首次导入时绑定 document），改用 screen() 每次取当前 document.body。
import { afterAll, afterEach } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { cleanup, within } from '@testing-library/react';

export function setupDom(): void {
  if (typeof document === 'undefined') {
    GlobalRegistrator.register({ url: 'http://localhost/' });
    afterAll(() => GlobalRegistrator.unregister());
  }
  afterEach(() => cleanup());
}

export const screen = () => within(document.body);
