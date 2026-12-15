import type { PromptMeta } from '@/lib/ai-config/scanner';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';
import { replaceTemplateVars } from '@/lib/ai-config/template';
import { parseFrontmatter } from '@/lib/content/frontmatter';
import { vfs } from '@/lib/persistence/vfs';

async function selectPrompt(
  { name, filePath }: Pick<PromptMeta, 'name' | 'filePath'>,
  gatherVars: () => Promise<Record<string, string>>,
): Promise<SlashPrompt> {
  const raw = await vfs.readFile(filePath, 'utf8');
  const content = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
  const template = parseFrontmatter(content).body.trim();
  return { name, filePath, body: replaceTemplateVars(template, await gatherVars()) };
}

export { selectPrompt };
