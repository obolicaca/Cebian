export function MCPEmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="rounded-[10px] border border-dashed border-border bg-card/60 p-6 text-center text-muted-foreground">
      <p className="text-sm font-medium text-foreground/80">{title}</p>
      {hint && <p className="mt-1 text-xs leading-relaxed">{hint}</p>}
    </div>
  );
}
