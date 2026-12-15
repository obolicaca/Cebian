import { StateEffect, StateField } from '@codemirror/state';
import { findSkillTokens, type SkillNameRef, type SkillToken } from '@/lib/ai-config/skill-tokens';

import { bindingHistory, mapBindings, promptBindings } from './prompt-bindings';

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
      const prompts = tr.state.field(promptBindings, false) ?? [];
      const names = [...index.promptNames, ...prompts.map(token => token.name)];
      const found = findSkillTokens(tr.newDoc.toString(), index.skills, names, kept);
      const occupied = new Set(kept.map(token => token.from));
      for (const token of found) if (!occupied.has(token.from)) kept.push(token);
    }
    return !tr.docChanged && kept.length === tokens.length ? tokens : kept;
  },
});

const skillHistory = bindingHistory(skillBindings, bindSkills);

export { bindSkills, skillBindings, skillHistory, skillIndex, updateSkillIndex };
