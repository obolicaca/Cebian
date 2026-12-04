import { describeAttachmentTokens } from './attachment-tokens';
import type { ComposerDisplay } from './composer-display';
import { displayQuotedText } from './quote-tokens';
import { describeTabReferences } from './tab-references';

/** 将编辑器快照或旧版指令转成只读展示文本，保留换行和素材在正文中的位置。 */
export function composerPreview(instruction: string, display?: ComposerDisplay): string {
  const names = new Map(display?.attachments?.map(({ id, name }) => [id, name]));
  const text = describeTabReferences(display?.text ?? instruction);
  return displayQuotedText(describeAttachmentTokens(text, names));
}
