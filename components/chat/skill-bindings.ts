import { StateEffect, StateField } from '@codemirror/state';
import { findSkillTokens, type SkillNameRef, type SkillToken } from '@/lib/ai-config/skill-tokens';

import { bindingHistory, mapBindings, promptBindings, shouldReleaseAutoBinding } from './prompt-bindings';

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
    const hasBind = tr.effects.some(effect => effect.is(bindSkills));
    if (!tr.docChanged && !hasBind && index === tr.startState.field(skillIndex, false)) return tokens;
    const next = tr.docChanged ? mapBindings(tokens, tr.changes) : [...tokens];
    for (const effect of tr.effects) if (effect.is(bindSkills)) next.push(...effect.value);
    const text = tr.newDoc.toString();
    const composing = tr.isUserEvent('input.type.compose');
    const byFrom = new Map<number, SkillToken>();
    for (const token of next) {
      if (text.slice(token.from, token.to) !== '/' + token.name) continue;
      // 手打自动匹配的 Skill 若紧接 ASCII 词字符续写或插入 URL 前缀则平滑释放；
      // 显式选中的胶囊（explicit: true）或紧贴中文/标点、IME 组字中则稳固保留。
      if (!token.explicit && shouldReleaseAutoBinding(text, token.from, token.to, { composing })) continue;
      const existing = byFrom.get(token.from);
      if (!existing || (token.explicit && !existing.explicit)) byFrom.set(token.from, token);
    }
    const kept = [...byFrom.values()].sort((a, b) => a.from - b.from);
    // 手打命令首次匹配时即绑定，之后刷新索引只能补充新引用。
    if (index?.skills.length) {
      const prompts = tr.state.field(promptBindings, false) ?? [];
      const names = [...index.promptNames, ...prompts.map(token => token.name)];
      const found = findSkillTokens(text, index.skills, names, kept);
      const occupied = new Set(kept.map(token => token.from));
      for (const token of found) if (!occupied.has(token.from)) kept.push(token);
    }
    return !tr.docChanged && !hasBind && kept.length === tokens.length ? tokens : kept;
  },
});

const skillHistory = bindingHistory(skillBindings, bindSkills);

export { bindSkills, skillBindings, skillHistory, skillIndex, updateSkillIndex };
