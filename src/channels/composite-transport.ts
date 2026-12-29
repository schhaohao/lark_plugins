import type { BotId, MessageTransport, TurnStreamHandle } from '../types.js';

export interface ChannelRoute {
  name: string;
  matches(chatId: string): boolean;
  transport: MessageTransport;
}

/**
 * Routes outbound streaming & notice calls to the right IM platform gateway
 * based on namespaced chatId (e.g. `tg:...` -> TelegramGateway, default -> FeishuGateway).
 */
export class CompositeTransport implements MessageTransport {
  constructor(private readonly routes: ChannelRoute[]) {}

  private resolveTransport(chatId: string): MessageTransport {
    for (const route of this.routes) {
      if (route.matches(chatId)) return route.transport;
    }
    throw new Error(`No channel transport registered for chatId="${chatId}"`);
  }

  startTurnStream(
    chatId: string,
    botId: BotId,
    opts?: { replyToMessageId?: string; status?: string },
  ): Promise<TurnStreamHandle> {
    return this.resolveTransport(chatId).startTurnStream(chatId, botId, opts);
  }

  sendNotice(
    chatId: string,
    botId: BotId,
    text: string,
    opts?: { replyToMessageId?: string; title?: string },
  ): Promise<string | undefined> {
    return this.resolveTransport(chatId).sendNotice(chatId, botId, text, opts);
  }
}
