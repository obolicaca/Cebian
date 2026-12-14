import { invertedEffects } from '@codemirror/commands';
import { StateEffect, StateField, type ChangeDesc } from '@codemirror/state';
import { findSkillTokens, type SkillNameRef, type SkillToken } from '@/lib/ai-config/skill-tokens';

// 两端插入的文字不属于引用，替换内部文字则解除绑定。
function mapBindings(tokens: readonly SkillToken[], changes: ChangeDesc) {
  return tokens.flatMap(token => {
    if (changes.touchesRange(token.from, token.to) === 'cover') return [];
    const from = changes.mapPos(token.from, 1);
    const to = changes.mapPos(token.to, -1);
    return to - from === token.to - token.from ? [{ ...token, from, to }] : [];
  });
}

interface SkillIndex {
  skills: readonly SkillNameRef[];
  promptNames: readonly string[];
}

const updateSkillIndex = StateEffect.define<SkillIndex>();
const skillIndex = StateField.define<SkillIndex>({
  create: () => ({ skills: [], promptNames: [] }),
  update(index, tr) {
    return tr.effects.find(effect => effect.is(updateSkillIndex))?.value ?? index;
  },
});

const bindSkills = StateEffect.define<readonly SkillToken[]>({ map: mapBindings });
const skillBindings = StateField.define<readonly SkillToken[]>({
  create: () => [],
  update(tokens, tr) {
    const index = tr.state.field(skillIndex, false);
    if (!tr.docChanged && index === tr.startState.field(skillIndex, false)) return tokens;
    const next = tr.docChanged ? mapBindings(tokens, tr.changes) : [...tokens];
    for (const effect of tr.effects) if (effect.is(bindSkills)) next.push(...effect.value);
    const kept = next.filter(token => tr.newDoc.sliceString(token.from, token.to) === '/' + token.name);
    // 手打命令首次匹配时即绑定，之后刷新索引只能补充新引用。
    if (index?.skills.length) {
      const found = findSkillTokens(tr.newDoc.toString(), index.skills, index.promptNames, kept);
      const occupied = new Set(kept.map(token => token.from));
      for (const token of found) if (!occupied.has(token.from)) kept.push(token);
    }
    return !tr.docChanged && kept.length === tokens.length ? tokens : kept;
  },
});

// 历史只需记住本次编辑移除的绑定，其他引用随 CodeMirror 文档一起映射。
const skillHistory = invertedEffects.of(tr => {
  if (!tr.docChanged) return [];
  const removed = tr.startState.field(skillBindings).filter(token => {
    const [mapped] = mapBindings([token], tr.changes);
    return !mapped || tr.newDoc.sliceString(mapped.from, mapped.to) !== '/' + token.name;
  });
  return removed.length ? [bindSkills.of(removed)] : [];
});

export { bindSkills, skillBindings, skillHistory, skillIndex, updateSkillIndex };
