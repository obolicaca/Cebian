import { EditorState, type Transaction, type TransactionSpec } from '@codemirror/state';
import { history, isolateHistory, redo, undo } from '@codemirror/commands';
import { describe, expect, it } from 'vitest';
import {
  activeCommandBindings,
  commandBindings,
  commandEnabled,
  commandHistory,
  commandInsertion,
  setCommandEnabled,
} from './command-bindings';

function createEditor(enabled = true) {
  let state = EditorState.create({
    extensions: [history(), commandEnabled.init(() => enabled), commandBindings, commandHistory],
  });
  return {
    get state() { return state; },
    dispatch(tr: Transaction) { state = tr.state; },
    update(...specs: readonly TransactionSpec[]) {
      state = state.update(...specs).state;
      return state;
    },
  };
}

describe('commandBindings', () => {
  it('从菜单选中 clear 后追加中文、换行、前置文字或紧贴输入都不会打散胶囊', () => {
    const editor = createEditor(true);
    editor.update({ changes: { from: 0, insert: '/cl' } });
    editor.update(commandInsertion(editor.state, { from: 0, to: 3 }, 'clear'));
    expect(editor.state.doc.toString()).toBe('/clear ');
    expect(editor.state.field(commandBindings)).toEqual([
      { name: 'clear', from: 0, to: 6, explicit: true },
    ]);

    // 复现用户截图场景：在 /clear 后输入中文
    editor.update({ changes: { from: 7, insert: '你快快快' } });
    expect(editor.state.doc.toString()).toBe('/clear 你快快快');
    expect(activeCommandBindings(editor.state.doc.toString(), editor.state.field(commandBindings))).toEqual([
      { name: 'clear', from: 0, to: 6, explicit: true },
    ]);

    // 换行与删除空格后紧贴中文仍保持胶囊稳固
    editor.update({ changes: { from: 6, to: 7, insert: '\n' } });
    expect(activeCommandBindings(editor.state.doc.toString(), editor.state.field(commandBindings))).toEqual([
      { name: 'clear', from: 0, to: 6, explicit: true },
    ]);
    editor.update({ changes: { from: 6, to: 7, insert: '' } });
    expect(editor.state.doc.toString()).toBe('/clear你快快快');
    expect(activeCommandBindings(editor.state.doc.toString(), editor.state.field(commandBindings))).toEqual([
      { name: 'clear', from: 0, to: 6, explicit: true },
    ]);

    // 在胶囊前方插入文字，偏移自动跟随
    editor.update({ changes: { from: 0, insert: '先执行 ' } });
    expect(activeCommandBindings(editor.state.doc.toString(), editor.state.field(commandBindings))).toEqual([
      { name: 'clear', from: 4, to: 10, explicit: true },
    ]);
  });

  it('手打指令需空白分隔符才自动绑定（不抢关 `/` 菜单），后续追加中文保留，续写 ASCII 或插入 URL 前缀则平滑释放且可撤销恢复', () => {
    const editor = createEditor(true);
    // 裸敲 `/new` 时不抢先自动绑定，避免拦截 `/new-post` 或同名提示词
    editor.update({ changes: { from: 0, insert: '/new' } });
    expect(editor.state.field(commandBindings)).toEqual([]);

    // 键入空格 `/new ` 后自动绑定为胶囊，再追写中文不打散
    editor.update({ changes: { from: 4, insert: ' ' } });
    expect(editor.state.field(commandBindings)).toEqual([
      { name: 'new', from: 0, to: 4, explicit: false },
    ]);
    editor.update({ changes: { from: 5, insert: '测试' } });
    expect(editor.state.field(commandBindings)).toEqual([
      { name: 'new', from: 0, to: 4, explicit: false },
    ]);

    // 紧接胶囊右侧插入 ASCII 字母（`/news 测试`）释放，Undo 后应完整恢复胶囊
    editor.update({ changes: { from: 4, to: 5, insert: 's ' }, annotations: isolateHistory.of('full') });
    expect(editor.state.field(commandBindings)).toEqual([]);
    expect(undo(editor)).toBe(true);
    expect(editor.state.doc.toString()).toBe('/new 测试');
    expect(editor.state.field(commandBindings)).toEqual([
      { name: 'new', from: 0, to: 4, explicit: false },
    ]);

    // 左侧插入 URL 前缀（`https://example.com/new 测试`）释放自动绑定
    editor.update({ changes: { from: 0, insert: 'https://example.com' } });
    expect(editor.state.field(commandBindings)).toEqual([]);
  });

  it('手打自动绑定胶囊紧邻 IME 拼音组字期间不崩溃，确认中文后持续稳固', () => {
    const editor = createEditor(true);
    editor.update({ changes: { from: 0, insert: '/clear ' } });
    editor.update({ changes: { from: 6, to: 7, insert: '' } });
    expect(editor.state.field(commandBindings)).toEqual([
      { name: 'clear', from: 0, to: 6, explicit: false },
    ]);
    // 拼音组字中间态输入 ASCII `n`，携带 input.type.compose 时字段与读取侧 activeCommandBindings 都不打散胶囊
    editor.update({ changes: { from: 6, insert: 'n' }, userEvent: 'input.type.compose' });
    expect(editor.state.field(commandBindings)).toEqual([
      { name: 'clear', from: 0, to: 6, explicit: false },
    ]);
    expect(activeCommandBindings(editor.state.doc.toString(), editor.state.field(commandBindings))).toEqual([
      { name: 'clear', from: 0, to: 6, explicit: false },
    ]);
    editor.update({ changes: { from: 6, to: 7, insert: '你' } });
    expect(editor.state.field(commandBindings)).toEqual([
      { name: 'clear', from: 0, to: 6, explicit: false },
    ]);
  });

  it('一次性粘贴非命令普通文本不会误绑定，禁用系统指令时自动清空绑定', () => {
    const editor = createEditor(true);
    editor.update({ changes: { from: 0, insert: '/new feature request' } });
    expect(editor.state.field(commandBindings)).toEqual([]);

    editor.update({ changes: { from: 0, to: editor.state.doc.length, insert: '/clear ' } });
    expect(editor.state.field(commandBindings)).toHaveLength(1);
    editor.update({ effects: setCommandEnabled.of(false) });
    expect(editor.state.field(commandBindings)).toEqual([]);
  });

  it('撤销与重做可对称恢复大小写指令胶囊，且隔离后续输入的撤销步', () => {
    const editor = createEditor(true);
    editor.update(commandInsertion(editor.state, { from: 0, to: 0 }, 'compact'));
    editor.update({ changes: { from: 9, insert: '保留重点' } });
    expect(editor.state.doc.toString()).toBe('/compact 保留重点');

    // 一次 undo 只撤回「保留重点」，胶囊本身不受影响
    expect(undo(editor)).toBe(true);
    expect(editor.state.doc.toString()).toBe('/compact ');
    expect(editor.state.field(commandBindings)).toEqual([
      { name: 'compact', from: 0, to: 8, explicit: true },
    ]);

    // 再 undo 撤回胶囊，redo 完整恢复
    expect(undo(editor)).toBe(true);
    expect(editor.state.field(commandBindings)).toEqual([]);
    expect(redo(editor)).toBe(true);
    expect(editor.state.field(commandBindings)).toEqual([
      { name: 'compact', from: 0, to: 8, explicit: true },
    ]);
  });
});
