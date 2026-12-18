import { invertedEffects, isolateHistory } from '@codemirror/commands';
import { StateEffect, StateField, type ChangeDesc, type EditorState, type StateEffectType, type TransactionSpec } from '@codemirror/state';
import type { PromptToken } from '@/lib/ai-config/skill-tokens';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';

interface PromptBinding extends PromptToken {
  prompt: SlashPrompt;
}

// 两端插入的文字不属于引用，替换内部文字则解除绑定。
function mapBindings<T extends PromptToken>(tokens: readonly T[], changes: ChangeDesc): T[] {
  return tokens.flatMap(token => {
    if (changes.touchesRange(token.from, token.to) === 'cover') return [];
    const from = changes.mapPos(token.from, 1);
    const to = changes.mapPos(token.to, -1);
    return to - from === token.to - token.from ? [{ ...token, from, to }] : [];
  });
}

/** 手打自动匹配胶囊的边界判定：右侧紧接 ASCII 词字符续写（如 `/new` → `/news`）或左侧插入 URL/路径前缀时释放。 */
const AUTO_BINDING_RIGHT_RELEASE_RE = /[a-zA-Z0-9_-]/;
const AUTO_BINDING_LEFT_RELEASE_RE = /[a-zA-Z0-9_.:/-]/;

function shouldReleaseAutoBinding(
  text: string,
  from: number,
  to: number,
  options?: { composing?: boolean },
): boolean {
  if (!options?.composing && AUTO_BINDING_RIGHT_RELEASE_RE.test(text[to] ?? '')) return true;
  if (from > 0 && AUTO_BINDING_LEFT_RELEASE_RE.test(text[from - 1])) return true;
  return false;
}

// 历史只需记住本次编辑移除的绑定，其他引用随 CodeMirror 文档一起映射。
function bindingHistory<T extends PromptToken>(field: StateField<readonly T[]>, bind: StateEffectType<readonly T[]>) {
  return invertedEffects.of(tr => {
    if (!tr.docChanged) return [];
    const surviving = tr.state.field(field);
    const removed = tr.startState.field(field).filter(token => {
      const [mapped] = mapBindings([token], tr.changes);
      return !mapped || !surviving.some(next => next.from === mapped.from && next.to === mapped.to && next.name === token.name);
    });
    return removed.length ? [bind.of(removed)] : [];
  });
}

const bindPrompts = StateEffect.define<readonly PromptBinding[]>({ map: mapBindings });
const promptBindings = StateField.define<readonly PromptBinding[]>({
  create: () => [],
  update(tokens, tr) {
    if (!tr.docChanged) return tokens;
    const next = mapBindings(tokens, tr.changes);
    for (const effect of tr.effects) if (effect.is(bindPrompts)) next.push(...effect.value);
    return next.filter(token => tr.newDoc.sliceString(token.from, token.to) === '/' + token.name);
  },
});
const promptHistory = bindingHistory(promptBindings, bindPrompts);

function promptInsertion(
  state: EditorState, original: string, range: { from: number; to: number }, prompt: SlashPrompt,
): TransactionSpec {
  const text = state.doc.toString();
  // 采集变量期间用户仍可编辑。筛选词被改写时保留新文字，改为在末尾插入。
  const unchanged = text.startsWith(original.slice(0, range.to));
  const start = unchanged ? range.from : text.length;
  const end = unchanged ? range.to : text.length;
  const lead = start && !/\s/.test(text[start - 1]) ? ' ' : '';
  const from = start + lead.length;
  const insert = `${lead}/${prompt.name} `;
  const spaces = text.slice(end).match(/^[ \t]*/)?.[0].length ?? 0;
  const changes = state.changes({ from: start, to: end + spaces, insert });
  const atQuery = text === original && state.selection.main.head === range.to;
  return {
    changes,
    selection: atQuery ? { anchor: start + insert.length } : state.selection.map(changes, 1),
    effects: bindPrompts.of([{ name: prompt.name, prompt, from, to: from + prompt.name.length + 1 }]),
    annotations: isolateHistory.of('full'),
  };
}

export { bindingHistory, mapBindings, shouldReleaseAutoBinding, bindPrompts, promptBindings, promptHistory, promptInsertion };
export type { PromptBinding };
