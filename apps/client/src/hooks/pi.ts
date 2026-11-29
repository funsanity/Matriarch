import { afterEditAdapter } from './after-edit';

/** Pi：由 .pi/extensions/matriarch.ts 把 pi 的事件转成 Claude 形状调用 `matriarch hook pi <事件>`；改文件召回在工具完成后。 */
export const { canInject, normalize, toInternal, contextOutput, stopOutput } = afterEditAdapter({
  edit: ['edit', 'write'],
  shell: ['bash'],
});
