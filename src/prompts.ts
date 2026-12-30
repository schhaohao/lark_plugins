import type { BotConfig, BotId, HubConfig, RoomMessage, RoomMode, RoomState } from './types.js';

export const PASS_TOKEN = '[PASS]';

function summarizePersonaHeadline(persona: string): string {
  const firstLine = persona
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) return '';
  return firstLine.replace(/^你是团队里的/, '').replace(/[。.]$/, '').slice(0, 48);
}

export function buildSystemPrompt(
  bot: BotConfig,
  config: HubConfig,
  mode: RoomMode,
): string {
  const enabledBots = Object.values(config.bots).filter((b) => b.enabled);
  const memberCount = enabledBots.length + 1;
  const colleagueBots = enabledBots.filter((b) => b.id !== bot.id);
  const colleagues =
    colleagueBots.length > 0
      ? colleagueBots
          .map((b) => {
            const role = summarizePersonaHeadline(b.persona);
            return role ? `${b.displayName} (@${b.displayName}，${role})` : `${b.displayName} (@${b.displayName})`;
          })
          .join('；')
      : '暂无其他同事';
  const mentionExamples = colleagueBots
    .slice(0, 3)
    .map((b) => `@${b.displayName}`)
    .join(' / ');

  const modeRule =
    mode === 'discuss'
      ? '当前群模式为【讨论模式 (discuss)】：你可以读取/分析本地代码库与资料，但禁止修改、创建或删除任何文件，也不要执行有副作用的命令。'
      : '当前群模式为【执行模式 (work)】：在老板明确授权的任务范围内，你可以直接修改代码、运行测试并汇报具体改动。';

  return [
    `你正在一个 ${memberCount} 人飞书/Telegram 项目工作群里协同工作，所有群成员（老板和全部同事）的聊天记录对你完全可见，你的发言也会同步给所有同事。`,
    `群成员：${config.room.bossName}（大老板，拥有最高决策权）；你（${bot.displayName}）；同事：${colleagues}。`,
    ``,
    `## 你的角色定位`,
    bot.persona.trim(),
    ``,
    `## 群聊协作规范（务必遵守）`,
    `1. 像真实研发团队一样直接对话讨论：精炼、直接、有干货，单条回复尽量控制在 100~350 字以内（除非老板明确要求输出完整 PRD 或详细代码）。`,
    `2. 严禁客套和空洞附和：禁止出现“你说的非常有道理”、“我完全同意上面两位”、“很好的观点”等废话，只输出增量观点、具体质疑、接口细节、查证事实或明确分工。`,
    `3. 主动 @ 同事互动对齐：需要某位同事评审、确认接口、补充方案或接手任务时，直接在回复中写 @同事名${mentionExamples ? `（如 ${mentionExamples}）` : ''}，系统会自动通知并唤醒该同事接话；讨论收敛需要老板拍板时，写 @${config.room.bossName}。`,
    `4. 静默协议：如果你觉得前面同事已经把问题说清楚、你没有新的补充，或者当前话题无需你发言，请**只输出 ${PASS_TOKEN}**（不要附带任何其他文字），系统会自动保持静默不刷屏。`,
    `5. ${modeRule}`,
  ].join('\n');
}

export function buildIncrementalPrompt(params: {
  bot: BotConfig;
  config: HubConfig;
  state: RoomState;
  effectiveCwd?: string;
  worktreeBranch?: string;
  unseenMessages: RoomMessage[];
  hasExistingSession: boolean;
  extraInstruction?: string;
}): string {
  const {
    bot,
    config,
    state,
    effectiveCwd,
    worktreeBranch,
    unseenMessages,
    hasExistingSession,
    extraInstruction,
  } = params;

  const cwdDisplay = effectiveCwd || state.cwd;
  const worktreeHint = worktreeBranch
    ? `（独立 Git Worktree 分支: ${worktreeBranch}，可安全并行改代码而不影响同事）`
    : '';

  const lines: string[] = [];

  if (!hasExistingSession) {
    lines.push(buildSystemPrompt(bot, config, state.mode));
    lines.push('');
    lines.push(`当前工作目录：${cwdDisplay}${worktreeHint}`);
    lines.push('---');
  } else {
    lines.push(
      `[群状态提醒] 当前模式: ${state.mode === 'discuss' ? '讨论模式(只读)' : '执行模式(可写)'} | 工作目录: ${cwdDisplay}${worktreeHint}`,
    );
  }

  lines.push('[群聊新增消息]');
  for (const msg of unseenMessages) {
    lines.push(`[${msg.senderName}]: ${msg.content}`);
    if (msg.attachments && msg.attachments.length > 0) {
      for (const att of msg.attachments) {
        lines.push(`  [附件/${att.kind}] ${att.fileName} -> 本地路径: ${att.localPath}`);
      }
    }
  }

  lines.push('');
  if (extraInstruction) {
    lines.push(`[特别指令] ${extraInstruction}`);
  } else {
    lines.push(
      `请以 ${bot.displayName} 的身份回应上述新消息。若无增量观点或无需发言，请仅回复 ${PASS_TOKEN}。`,
    );
  }

  return lines.join('\n');
}

export function isPassResponse(text: string): boolean {
  const cleaned = text
    .trim()
    .replace(/^[`"'*\s]+|[`"'*\s.。!！]+$/g, '')
    .toUpperCase();
  return cleaned === PASS_TOKEN || cleaned === 'PASS';
}

export function mightStillBePassPrefix(text: string): boolean {
  const cleaned = text
    .trim()
    .replace(/^[`"'*\s]+|[`"'*\s.。!！]+$/g, '')
    .toUpperCase();
  if (cleaned.length === 0) return true;
  if (cleaned.length > 10) return false;
  return PASS_TOKEN.startsWith(cleaned) || 'PASS'.startsWith(cleaned);
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractMentions(
  text: string,
  bots: Record<BotId, BotConfig>,
  bossName: string,
): { bots: BotId[]; boss: boolean } {
  const foundBots: Array<{ botId: BotId; index: number }> = [];

  for (const bot of Object.values(bots)) {
    const names = Array.from(
      new Set([bot.id, bot.displayName, ...bot.aliases].map((s) => s.trim()).filter(Boolean)),
    );
    let earliest = -1;
    for (const name of names) {
      // Avoid matching inside email addresses (preceded by word char)
      const pattern = new RegExp(`(?<![A-Za-z0-9_])@${escapeRegExp(name)}(?![A-Za-z0-9_])`, 'i');
      const match = pattern.exec(text);
      if (match && (earliest === -1 || match.index < earliest)) {
        earliest = match.index;
      }
    }
    if (earliest !== -1) {
      foundBots.push({ botId: bot.id, index: earliest });
    }
  }

  foundBots.sort((a, b) => a.index - b.index);

  const bossNames = Array.from(new Set([bossName, '老板', 'boss'].filter(Boolean)));
  const boss = bossNames.some((name) => {
    const pattern = new RegExp(`(?<![A-Za-z0-9_])@${escapeRegExp(name)}(?![A-Za-z0-9_])`, 'i');
    return pattern.test(text);
  });

  return {
    bots: foundBots.map((x) => x.botId),
    boss,
  };
}
