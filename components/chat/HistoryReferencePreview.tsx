import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import { t } from '@/lib/i18n';

function previewTurns(transcript: string) {
  const turns: { role?: 'User' | 'Assistant'; lines: string[] }[] = [];
  let turn: (typeof turns)[number] = { lines: [] };
  let fence: string | undefined;
  let previousLine = '';
  for (const line of transcript.split('\n')) {
    const marker = !fence && !previousLine.trim() ? /^(User|Assistant): (.*)$/.exec(line) : null;
    if (marker) {
      if (turn.lines.some((text) => text.trim())) turns.push(turn);
      turn = { role: marker[1] === 'User' ? 'User' : 'Assistant', lines: [] };
    }
    const text = marker ? marker[2] : line;
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = undefined;
    }
    turn.lines.push(text);
    previousLine = line;
  }
  if (turn.lines.some((text) => text.trim())) turns.push(turn);
  return turns;
}

export function HistoryReferencePreview({ transcript }: { transcript: string }) {
  return (
    <div className="divide-y divide-border/60">
      {previewTurns(transcript).map(({ role, lines }, index) => (
        <section key={index} className="px-3.5 py-2.5">
          {role && <div className="mb-1.5 font-semibold text-muted-foreground">
            {t(role === 'User' ? 'chat.composer.historyPreviewUser' : 'chat.composer.historyPreviewAssistant')}
          </div>}
          <div className="prose prose-sm dark:prose-invert max-w-none wrap-break-word text-xs leading-relaxed text-popover-foreground prose-headings:my-2 prose-p:my-1.5 prose-pre:overflow-x-auto prose-ul:my-1.5 prose-ol:my-1.5 [&>:first-child]:mt-0 [&>:last-child]:mb-0">
            <Markdown skipHtml remarkPlugins={[remarkGfm, remarkCjkFriendly]} components={{
              img: ({ alt }) => <span>{alt}</span>,
              a: ({ children }) => <span>{children}</span>,
              table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
            }}>{lines.join('\n').trim()}</Markdown>
          </div>
        </section>
      ))}
    </div>
  );
}
