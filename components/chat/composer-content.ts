import { attachmentToken, findAttachmentTokens, stripAttachmentTokens } from '@/lib/agent/attachment-tokens';
import type { Attachment } from '@/lib/agent/attachments';
import type { ComposerDisplay } from '@/lib/agent/composer-display';
import { findQuoteTokens } from '@/lib/agent/quote-tokens';
import { findPromptTokens, findSkillTokens, stripSkillTokens, tokensToSkills, type SkillNameRef, type SkillToken } from '@/lib/ai-config/skill-tokens';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';
import { attachmentName } from './attachment-pill';

export function composeInstruction(value: string, skills: readonly SkillNameRef[], promptNames: readonly string[], prompts: SlashPrompt[], bindings: readonly SkillToken[] = []) {
  const pickedNames = prompts.map(prompt => prompt.name);
  const tokens = findSkillTokens(value, skills, [...promptNames, ...pickedNames], bindings);
  const promptTokens = findPromptTokens(value, pickedNames).filter(prompt => !tokens.some(skill => skill.from === prompt.from));
  const skillsToSend = tokensToSkills(tokens);
  const ordered = new Set(promptTokens.map(token => token.name));
  const byName = new Map(prompts.map(prompt => [prompt.name, prompt]));
  return {
    text: stripAttachmentTokens(stripSkillTokens(value, [...tokens, ...promptTokens])).trim(),
    skillsToSend,
    promptsToSend: Array.from(ordered, name => byName.get(name)!),
    references: [
      ...tokens.map(({ name, filePath, from, to }) => ({
        kind: 'skill' as const, name, from, to,
        // 仅同名多路径需要额外消歧，路径仍只保存在 selectedSkills。
        ...(skillsToSend.some(skill => skill.name === name && skill.filePath !== filePath)
          ? { skillIndex: skillsToSend.findIndex(skill => skill.filePath === filePath) } : {}),
      })),
      ...promptTokens.map(({ name, from, to }) => ({ kind: 'prompt' as const, name, from, to })),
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

// 取回队列时附件标记可能被重写。先按原文偏移锁定具体出现位置，同名普通文本也参与计数。
export function restoreSkillBindings(text: string, skills: readonly SkillNameRef[] = [], display?: ComposerDisplay): SkillToken[] {
  const bindings: SkillToken[] = [];
  const byName = Map.groupBy(skills, skill => skill.name);
  for (const ref of display?.references ?? []) {
    if (ref.kind === 'skill' && !byName.has(ref.name)) byName.set(ref.name, []);
  }
  for (const [name, matches] of byName) {
    const positions = findPromptTokens(text, [name]);
    const refs = display?.references.filter(ref => ref.name === name).sort((a, b) => a.from - b.from);
    if (!refs?.length) {
      // 旧版无显示快照，调用方把所选技能按顺序补在正文末尾。
      positions.slice(-matches.length).forEach((position, index) => {
        bindings.push({ ...position, filePath: matches[index].filePath });
      });
      continue;
    }
    const original = display && display.text !== text ? findPromptTokens(display.text, [name]) : positions;
    let occurrence = 0;
    refs.forEach(ref => {
      if (ref.kind !== 'skill') return;
      const index = original.findIndex(token => token.from === ref.from && token.to === ref.to);
      if (!positions[index]) return;
      const skill = ref.skillIndex === undefined ? matches[occurrence++] ?? matches[0] : skills[ref.skillIndex];
      // 空路径保留失效引用，让预览和发送均提示重新选择，禁止退回当前同名项。
      bindings.push({ ...positions[index], filePath: skill?.name === name ? skill.filePath : '' });
    });
  }
  return bindings;
}
