/**
 * Provider errors may contain credentials, URLs, private paths or prompt text.
 * Only fixed, actionable descriptions (and strictly validated reset times)
 * may be copied into a shared chat or persisted with a context delivery.
 */
export interface AgentFailure {
  code: 'usage_limit' | 'rate_limit' | 'auth' | 'model' | 'network' | 'unknown';
  summary: string;
}

export function describeAgentFailure(message: string): AgentFailure {
  if (/usage[_ ]limit[_ ]exceeded|hit your usage limit|usage limit|insufficient[_ ]quota|quota (?:hit|exceeded|exhausted)|out of credits|insufficient credits/i.test(message)) {
    // Codex commonly reports a local clock time such as "try again at 5:18 PM".
    const reset = /\btry again at ((?:0?[1-9]|1[0-2]):[0-5]\d\s?(?:AM|PM))\b/i.exec(message)?.[1];
    return {
      code: 'usage_limit',
      summary: '模型服务额度已用尽。' + (reset ? `服务端提示可在 ${reset.toUpperCase()} 后重试（以服务端时间为准）。` : '') +
        '请检查账号额度或等待额度恢复。',
    };
  }
  if (/rate[_ ]limit|too many requests|\b429\b/i.test(message)) {
    return { code: 'rate_limit', summary: '模型服务触发请求频率限制。请稍后重试。' };
  }
  if (/\b401\b|\b403\b|unauthorized|invalid[_ ]api[_ ]key|authentication failed|not logged in|token expired/i.test(message)) {
    return { code: 'auth', summary: '模型服务认证或访问权限异常。请检查 CLI 登录状态、API Key 和账号权限。' };
  }
  if (/model[_ ]not[_ ]found|model.{0,80}(?:not supported|not available|does not exist)|unsupported model/i.test(message)) {
    return { code: 'model', summary: '所选模型不可用。请核对当前驱动支持的模型和 /model 配置。' };
  }
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|network error|connection (?:refused|reset)|fetch failed/i.test(message)) {
    return { code: 'network', summary: '连接模型服务失败。请检查网络、代理和服务状态。' };
  }
  return { code: 'unknown', summary: 'Agent 执行失败。请查看 Hub 终端日志或对应 CLI 的会话日志定位原因。' };
}
