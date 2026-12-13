export function validGroups(input: unknown, n: number) {
  const used = new Set<number>(),
    groups: { name: string; indices: number[] }[] = [];
  if (!Array.isArray(input)) throw Error();
  for (const item of input) {
    if (typeof item?.name !== 'string' || !item.name.trim() || !Array.isArray(item.indices)) continue;
    const indices = [...new Set<number>(item.indices)].filter(
      (i) => Number.isInteger(i) && i >= 0 && i < n && !used.has(i),
    );
    if (indices.length < 2) continue;
    indices.forEach((i) => used.add(i));
    groups.push({ name: item.name.trim().slice(0, 40), indices });
  }
  return groups;
}
type Position = { id?: number; index: number };
export function unchanged(before: Position[], now: Position[]) {
  return before.length === now.length && before.every((t, i) => t.id === now[i].id && t.index === now[i].index);
}
