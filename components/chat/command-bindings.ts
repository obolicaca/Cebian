import { isolateHistory } from '@codemirror/commands';
import { StateEffect, StateField, type EditorState, type TransactionSpec } from '@codemirror/state';
import { findAttachmentTokens } from '@/lib/agent/attachment-tokens';
import { findQuoteTokens } from '@/lib/agent/quote-tokens';
import { findTabReferences } from '@/lib/agent/tab-references';
import { bindingHistory, mapBindings, promptBindings, shouldReleaseAutoBinding } from './prompt-bindings';
import { skillBindings } from './skill-bindings';
import { findSystemCommandToken, type SystemCommandName } from './system-commands';

interface SystemCommandBinding {
  name: SystemCommandName;
  from: number;
  to: number;
  /** 经 `/` 菜单显式选中的指令胶囊永不因邻接输入解绑；手打自动匹配的在续写 ASCII 词或插入 URL 前缀时释放。 */
  explicit?: boolean;
}

const setCommandEnabled = StateEffect.define<boolean>();
const commandEnabled = StateField.define<boolean>({
  create: () => false,
  update(enabled, tr) {
    return tr.effects.find(effect => effect.is(setCommandEnabled))?.value ?? enabled;
  },
});

const bindCommands = StateEffect.define<readonly SystemCommandBinding[]>({ map: mapBindings });

/** 过滤并按位置去重仍指向 `/name` 的系统指令胶囊（边界释放由 `commandBindings` 统一维护，避免 IME 组字期间被读取侧误杀）。 */
function activeCommandBindings(
  text: string,
  selected: readonly SystemCommandBinding[],
): SystemCommandBinding[] {
  const byFrom = new Map<number, SystemCommandBinding>();
  for (const token of selected) {
    if (token.from < 0 || token.to > text.length) continue;
    if (text.slice(token.from, token.to).toLowerCase() !== '/' + token.name) continue;
    const existing = byFrom.get(token.from);
    if (!existing || (token.explicit && !existing.explicit)) byFrom.set(token.from, token);
  }
  return [...byFrom.values()].sort((a, b) => a.from - b.from);
}

const commandBindings = StateField.define<readonly SystemCommandBinding[]>({
  create: () => [],
  update(tokens, tr) {
    const enabled = tr.state.field(commandEnabled, false) ?? false;
    const prevEnabled = tr.startState.field(commandEnabled, false) ?? false;
    const hasBind = tr.effects.some(effect => effect.is(bindCommands));
    if (!enabled) return tokens.length ? [] : tokens;
    if (!tr.docChanged && !hasBind && enabled === prevEnabled) return tokens;

    const next = tr.docChanged ? mapBindings(tokens, tr.changes) : [...tokens];
    for (const effect of tr.effects) if (effect.is(bindCommands)) next.push(...effect.value);
    const text = tr.newDoc.toString();
    const composing = tr.isUserEvent('input.type.compose');
    const kept = activeCommandBindings(text, next).filter(
      token => token.explicit || !shouldReleaseAutoBinding(text, token.from, token.to, { composing }),
    );

    // 手打句首内置指令并在其后键入空白分隔符（如 `/clear `）时自动绑定为胶囊，
    // 既避免输入 `/new-post` 或同名提示词时误关 `/` 菜单，也保证后续补字/换行/输入中文不再打散。
    if (!kept.length && (tr.docChanged || !prevEnabled)) {
      const prompts = tr.state.field(promptBindings, false) ?? [];
      const skills = tr.state.field(skillBindings, false) ?? [];
      const auto = findSystemCommandToken(text, {
        requireDelimiter: true,
        hasExtraContent: Boolean(
          prompts.length
          || skills.length
          || findAttachmentTokens(text).length
          || findTabReferences(text).length
          || findQuoteTokens(text).length,
        ),
      });
      if (auto) kept.push({ ...auto, explicit: false });
    }
    return !tr.docChanged && !hasBind && kept.length === tokens.length ? tokens : kept;
  },
});

const commandHistory = bindingHistory(commandBindings, bindCommands);

/** 从 `/` 菜单选中系统指令时插入 `/${name} ` 并显式绑定胶囊，同时隔离撤销历史。 */
function commandInsertion(
  state: EditorState,
  range: { from: number; to: number },
  name: SystemCommandName,
): TransactionSpec {
  const text = state.doc.toString();
  const start = Math.max(0, Math.min(range.from, text.length));
  const end = Math.max(start, Math.min(range.to, text.length));
  const lead = start > 0 && !/\s/.test(text[start - 1]) ? ' ' : '';
  const from = start + lead.length;
  const insert = `${lead}/${name} `;
  const spaces = text.slice(end).match(/^[ \t]*/)?.[0].length ?? 0;
  return {
    changes: { from: start, to: end + spaces, insert },
    selection: { anchor: start + insert.length },
    effects: bindCommands.of([{ name, from, to: from + name.length + 1, explicit: true }]),
    annotations: isolateHistory.of('full'),
  };
}

export {
  activeCommandBindings,
  bindCommands,
  commandBindings,
  commandEnabled,
  commandHistory,
  commandInsertion,
  setCommandEnabled,
};
export type { SystemCommandBinding };
