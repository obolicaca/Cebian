export function MCPEmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="rounded-[10px] border border-dashed border-border bg-card p-6 text-center text-muted-foreground">
      <p className="text-sm font-medium text-foreground">{title}</p>
      {hint && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{hint}</p>}
    </div>
  );
}
