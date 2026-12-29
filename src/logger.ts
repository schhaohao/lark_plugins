type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const configuredLevel = (process.env.LOG_LEVEL?.toLowerCase() as LogLevel) || 'info';
const minPriority = LEVEL_PRIORITY[configuredLevel] ?? LEVEL_PRIORITY.info;

function formatMeta(meta?: Record<string, unknown>): string {
  if (!meta || Object.keys(meta).length === 0) return '';
  try {
    return ` ${JSON.stringify(meta)}`;
  } catch {
    return '';
  }
}

function log(level: LogLevel, scope: string, message: string, meta?: Record<string, unknown>): void {
  if (LEVEL_PRIORITY[level] < minPriority) return;
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level.toUpperCase()}] [${scope}] ${message}${formatMeta(meta)}`;
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function createLogger(scope: string) {
  return {
    debug: (msg: string, meta?: Record<string, unknown>) => log('debug', scope, msg, meta),
    info: (msg: string, meta?: Record<string, unknown>) => log('info', scope, msg, meta),
    warn: (msg: string, meta?: Record<string, unknown>) => log('warn', scope, msg, meta),
    error: (msg: string, meta?: Record<string, unknown>) => log('error', scope, msg, meta),
  };
}
