import { attachmentToken, findAttachmentTokens, stripAttachmentTokens } from '@/lib/agent/attachment-tokens';
import type { Attachment } from '@/lib/agent/attachments';
import type { ComposerDisplay } from '@/lib/agent/composer-display';
import { findQuoteTokens } from '@/lib/agent/quote-tokens';
import { findPromptTokens, findSkillTokens, stripSkillTokens, tokensToSkills, type SkillNameRef, type SkillToken } from '@/lib/ai-config/skill-tokens';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';
import type { PromptBinding } from './prompt-bindings';
import { attachmentName } from './attachment-pill';

export function activePromptBindings(value: string, selected: readonly PromptBinding[]) {
  return selected.filter(({ from, to, name, prompt }) =>
    prompt.name === name && value.slice(from, to) === '/' + name).sort((a, b) => a.from - b.from);
}

export function composeInstruction(
  value: string, skills: readonly SkillNameRef[], promptNames: readonly string[], prompts: readonly SlashPrompt[],
  bindings: readonly SkillToken[] = [], selected?: readonly PromptBinding[],
) {
  const pickedNames = selected?.map(token => token.name) ?? prompts.map(prompt => prompt.name);
  const active = selected && activePromptBindings(value, selected);
  const tokens = findSkillTokens(value, skills, [...promptNames, ...pickedNames], bindings)
    .filter(skill => !active?.some(prompt => prompt.from < skill.to && prompt.to > skill.from));
  const byName = new Map(prompts.map(prompt => [prompt.name, prompt]));
  const picked = active ?? findPromptTokens(value, pickedNames).map(token => ({ ...token, prompt: byName.get(token.name)! }));
  const skillsToSend = tokensToSkills(tokens);
  const promptsToSend: SlashPrompt[] = [];
  const promptTokens = picked.filter(token => !tokens.some(skill => skill.from === token.from)).map(token => {
    const { prompt } = token;
    const index = promptsToSend.findIndex(item => item.name === prompt.name && item.filePath === prompt.filePath && item.body === prompt.body);
    const promptIndex = index >= 0 ? index : promptsToSend.push(prompt) - 1;
    return { ...token, promptIndex };
  });
  return {
    text: stripAttachmentTokens(stripSkillTokens(value, [...tokens, ...promptTokens])).trim(),
    skillsToSend,
    promptsToSend,
    references: [
      ...tokens.map(({ name, filePath, from, to }) => ({
        kind: 'skill' as const, name, from, to,
        // 仅同名多路径需要额外消歧，路径仍只保存在 selectedSkills。
        ...(skillsToSend.some(skill => skill.name === name && skill.filePath !== filePath)
          ? { skillIndex: skillsToSend.findIndex(skill => skill.filePath === filePath) } : {}),
      })),
      ...promptTokens.map(({ name, from, to, promptIndex }) => ({
        kind: 'prompt' as const, name, from, to,
        ...(promptsToSend.some((other, index) => other.name === name && index !== promptIndex)
          ? { promptIndex } : {}),
      })),
    ],
  };
}

export function composerSnapshot(value: string, references: ComposerDisplay['references'], attachments: Attachment[], ids: WeakMap<Attachment, string>): ComposerDisplay | undefined {
  const positioned = new Set(findAttachmentTokens(value).map(token => token.id));
  const missing: string[] = [];
  const materials = attachments.map(att => {
    const id = ids.get(att) ?? crypto.randomUUID();
    ids.set(att, id);
    if (!positioned.has(id)) missing.push(attachmentToken(id));
    const name = att.type === 'element' ? att.selector : att.type === 'recording' || att.type === 'folder' ? att.name : attachmentName(att);
    return { id, type: att.type, name };
  });
  if (references.length || materials.length || findQuoteTokens(value).some(token => token.title !== undefined)) {
    return { text: [value, ...missing].filter(Boolean).join(' '), references, attachments: materials };
  }
}

// 队列重写附件标记后，按原文中相同字面量的出现位置恢复，允许别名含空格、两侧紧贴正文。
function promptPositions(text: string, name: string) {
  const literal = '/' + name;
  const positions: number[] = [];
  for (let from = text.indexOf(literal); from >= 0; from = text.indexOf(literal, from + literal.length)) {
    positions.push(from);
  }
  return positions;
}

export function restorePromptBindings(text: string, prompts: readonly SlashPrompt[] = [], display?: ComposerDisplay): PromptBinding[] {
  const bindings: PromptBinding[] = [];
  for (const [name, matches] of Map.groupBy(prompts, prompt => prompt.name)) {
    const positions = promptPositions(text, name);
    const refs = display?.references.filter(ref => ref.kind === 'prompt' && ref.name === name);
    if (!refs?.length) {
      // 无显示快照的旧草稿把提示词补在末尾。
      positions.slice(-matches.length).forEach((from, index) => {
        bindings.push({ from, to: from + name.length + 1, name, prompt: matches[index] });
      });
      continue;
    }
    const original = display && display.text !== text ? promptPositions(display.text, name) : positions;
    for (const ref of refs) {
      const from = positions[original.indexOf(ref.from)];
      const prompt = ref.promptIndex === undefined ? matches[0] : prompts[ref.promptIndex];
      if (from !== undefined && prompt?.name === name && ref.to === ref.from + name.length + 1) {
        bindings.push({ from, to: from + name.length + 1, name, prompt });
      }
    }
  }
  return bindings;
}

// 取回队列时附件标记可能被重写。先按原文偏移锁定具体出现位置，同名普通文本也参与计数。
export function restoreSkillBindings(text: string, skills: readonly SkillNameRef[] = [], display?: ComposerDisplay): SkillToken[] {
  const bindings: SkillToken[] = [];
  const byName = Map.groupBy(skills, skill => skill.name);
  for (const ref of display?.references ?? []) {
    if (ref.kind === 'skill' && !byName.has(ref.name)) byName.set(ref.name, []);
  }
  for (const [name, matches] of byName) {
    const refs = display?.references.filter(ref => ref.name === name).sort((a, b) => a.from - b.from);
    if (!refs?.length) {
      // 旧版无显示快照，调用方把所选技能按顺序补在正文末尾。
      const positions = findPromptTokens(text, [name]);
      positions.slice(-matches.length).forEach((position, index) => {
        bindings.push({ ...position, filePath: matches[index].filePath, explicit: true });
      });
      continue;
    }
    // 带显示快照时按原文精确字面位置恢复，兼容紧贴中文或标点的显式 Skill 胶囊。
    const positions = promptPositions(text, name);
    const original = display && display.text !== text ? promptPositions(display.text, name) : positions;
    let occurrence = 0;
    refs.forEach(ref => {
      if (ref.kind !== 'skill') return;
      const from = positions[original.indexOf(ref.from)];
      if (from === undefined || ref.to !== ref.from + name.length + 1) return;
      const skill = ref.skillIndex === undefined ? matches[occurrence++] ?? matches[0] : skills[ref.skillIndex];
      // 空路径保留失效引用，让预览和发送均提示重新选择，禁止退回当前同名项。
      bindings.push({
        from,
        to: from + name.length + 1,
        name,
        filePath: skill?.name === name ? skill.filePath : '',
        explicit: true,
      });
    });
  }
  return bindings;
}
