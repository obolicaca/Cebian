import { attachmentToken, findAttachmentTokens, stripAttachmentTokens } from '@/lib/agent/attachment-tokens';
import type { Attachment } from '@/lib/agent/attachments';
import type { ComposerDisplay } from '@/lib/agent/composer-display';
import { findQuoteTokens } from '@/lib/agent/quote-tokens';
import { findPromptTokens, findSkillTokens, stripSkillTokens, tokensToSkills, type SkillNameRef } from '@/lib/ai-config/skill-tokens';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';
import { attachmentName } from './attachment-pill';

export function composeInstruction(value: string, skills: readonly SkillNameRef[], promptNames: readonly string[], prompts: SlashPrompt[]) {
  const pickedNames = prompts.map(prompt => prompt.name);
  const tokens = findSkillTokens(value, skills, [...promptNames, ...pickedNames]);
  const promptTokens = findPromptTokens(value, pickedNames);
  const ordered = new Set(promptTokens.map(token => token.name));
  const byName = new Map(prompts.map(prompt => [prompt.name, prompt]));
  return {
    text: stripAttachmentTokens(stripSkillTokens(value, [...tokens, ...promptTokens])).trim(),
    skillsToSend: tokensToSkills(tokens),
    promptsToSend: Array.from(ordered, name => byName.get(name)!),
    references: [
      ...tokens.map(({ name, from, to }) => ({ kind: 'skill' as const, name, from, to })),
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
