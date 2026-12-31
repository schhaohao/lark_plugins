import type { TurnContext } from './context-builder.js';

// Conservative estimate for mixed CJK prose, code and JSON. The provider's
// native session and tool results have a separate, unknown token cost.
export function estimate(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 3 + (text.length - ascii) * 1.5);
}

export function fitContext(ctx: TurnContext, render: () => string, budget: number, overhead = '') {
  const d = ctx.delivery;
  const fixed = new Set(d.triggerIds);
  const recovery = new Set(d.recoveryIds);
  d.budget = budget;
  d.droppedIds ??= [];
  const overheadCost = estimate(overhead);
  // Prefer context with lexical overlap, including Chinese bigrams. Keep the
  // final presentation ordered by message ID, independent of ranking.
  const terms = (value: string) => {
    const text = value.slice(0, 4096).toLowerCase();
    const words = text.match(/[a-z0-9_]{3,}/g) ?? [];
    return new Set([...words, ...Array.from(text.matchAll(/(?=([\p{Script=Han}]{2}))/gu), m => m[1])]);
  };
  const query = terms(ctx.messages.filter(m => m.id === ctx.request.userMessageId || ctx.request.peerIds.includes(m.id))
    .map(m => m.content).join(' '));
  const score = (msg: TurnContext['messages'][number]) =>
    [...terms(msg.content)].filter(term => query.has(term)).length + (recovery.has(msg.id) ? 0 : 1);
  const removals = ctx.messages.filter(m => !fixed.has(m.id))
    .map(m => ({id:m.id, score:score(m)})).sort((a,b) => a.score-b.score || a.id-b.id);
  for (;;) {
    const prompt = render();
    d.tokens = estimate(prompt) + overheadCost;
    if (d.tokens <= budget && Buffer.byteLength(prompt) <= 96000) return prompt;
    const next = removals.shift();
    const index = ctx.messages.findIndex(m => m.id === next?.id);
    if (index !== -1) {
      const [msg] = ctx.messages.splice(index, 1);
      d.droppedIds.push(msg.id);
      d.selectedIds = d.selectedIds.filter(id => id !== msg.id);
      if (recovery.has(msg.id)) d.recoveryIds = d.recoveryIds?.filter(id => id !== msg.id);
      else d.omitted++;
      continue;
    }
    const board = ctx.board;
    const optional = board?.items.findIndex(x => x.source !== null) ?? -1;
    if (!board || optional < 0) return undefined;
    board.items.splice(optional, 1);
    board.omitted++;
    d.boardIds = board.items.map(x => x.id);
  }
}
