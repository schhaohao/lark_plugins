import type { Handoff } from '../collaboration/handoffs.js';
import type { BoardSnapshot } from '../memory/blackboard.js';
import type { DeliveryRecord, HubStore } from '../store.js';
import type { BotId, RoomMessage } from '../types.js';

export interface TurnRequest {
  botId: BotId;
  userMessageId: number;
  parentId?: number;
  missingParent?: boolean;
  peerIds: number[];
  handoffs?: Handoff[];
  instruction?: string;
  /** First wave of a direct multi-mention, never inherited by peer handoffs. */
  parallel?: boolean;
}

export interface TurnContext {
  request: TurnRequest;
  board?: BoardSnapshot;
  anchors: number[];
  messages: RoomMessage[];
  delivery: Omit<DeliveryRecord, 'outcome'>;
}

const WINDOW = 40;

// Only local IDs derived by the controller can be pinned. The user and all
// outstanding handoffs survive truncation, including already-scanned references.
export function buildTurnContext(store: HubStore, chatId: string, request: TurnRequest, recover = false): TurnContext {
  const { botId, userMessageId, parentId, peerIds } = request;
  const after = store.getBotCursor(chatId, botId);
  const through = store.getLatestMessageId(chatId);
  const board = store.board.snapshot(chatId);
  const anchors = store.getRequestAnchors(chatId);
  const triggerIds = [...new Set([userMessageId, ...anchors, ...peerIds, ...(request.handoffs ?? []).flatMap(x => x.parent ? [x.source,x.parent] : [x.source]), ...(parentId ? [parentId] : [])])];
  const { recent, required, total } = store.getContextCandidates(chatId, botId, after, through, triggerIds, WINDOW);
  if (required.length !== triggerIds.length) throw new Error('Missing required context');
  const selected = new Map(required.map(m => [m.id, m]));
  for (const msg of recent) {
    if (selected.size >= WINDOW) break;
    selected.set(msg.id, msg);
  }
  const recoveryIds: number[] = [];
  if (recover && board) {
    for (const msg of store.recentTaskHistory(chatId, board.taskId, after)) {
      if (selected.size >= WINDOW) break;
      if (selected.has(msg.id)) continue;
      selected.set(msg.id, msg);
      recoveryIds.push(msg.id);
    }
  }
  const messages = [...selected.values()].sort((a, b) => a.id - b.id);
  const omitted = total - messages.filter(m => m.id > after && m.senderRole !== botId).length;
  return {
    request, messages, anchors, board,
    delivery: {
      after, through, triggerIds, selectedIds: messages.map(m => m.id), omitted,
      recoveryIds, taskId: board?.taskId, boardRevision: board?.revision, boardIds: board?.items.map(x => x.id),
    },
  };
}
