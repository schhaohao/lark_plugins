import { Socket } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, openSync, constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { historyTools, type QueryService } from '../context/query-service.js';

// A separate private pipe per execution. No knowledge of the database or
// credentials is needed in the stdio child. No persistent CLI config is edited.
const bridge = `const fs=require('node:fs'),{Socket}=require('node:net'),base=process.argv[1];
const input=new Socket({fd:fs.openSync(base+'/in','w'),readable:false,writable:true});
const output=new Socket({fd:fs.openSync(base+'/out','r'),readable:true,writable:false});
output.on('end',()=>process.exit());process.stdin.on('end',()=>process.exit());
process.stdin.pipe(input);output.pipe(process.stdout);`;

export function rpc(service: QueryService, req: Record<string, unknown>) {
  const { id, method } = req;
  if (id === undefined) return;
  const response = { jsonrpc: '2.0', id };
  if (method === 'initialize') return { ...response, result: {
    protocolVersion: '2025-03-26', capabilities: { tools: {} },
    serverInfo: { name: 'lark_history', version: '1.0.0' },
  } };
  if (method === 'ping') return { ...response, result: {} };
  if (method === 'tools/list') return { ...response, result: { tools: historyTools } };
  if (method === 'tools/call') {
    const p = req.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
    const text = service.call(p?.name ?? '', p?.arguments ?? {});
    return { ...response, result: { content: [{ type: 'text', text }], isError: !text.startsWith('[') } };
  }
  return { ...response, error: { code: -32601, message: 'Unknown method' } };
}

export async function openBridge(service: QueryService) {
  const dir = mkdtempSync(join(tmpdir(), 'lh-'));
  // Private POSIX FIFOs keep history off disk and require no listening port.
  // The Hub opens each end read/write so startup never waits for the CLI.
  const channels: Socket[] = [];
  const close = () => {
    for (const stream of channels) stream.destroy();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const paths = ['in', 'out'].map(name => join(dir,name));
    execFileSync('mkfifo', ['-m', '600', ...paths], {timeout: 2000});
    for (const path of paths) {
      const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
      const stream = new Socket({ fd, readable: path === paths[0], writable: path === paths[1] });
      channels.push(stream);
      stream.on('error', () => stream.destroy());
    }
    const [input,output] = channels;
    let pending = '';
    input.setEncoding('utf8');
    input.on('data', chunk => {
      pending += chunk;
      if (pending.length > 65536) return input.destroy();
      const lines = pending.split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        try {
          const res = rpc(service, JSON.parse(line));
          if (res) output.write(JSON.stringify(res) + '\n');
        } catch {
          output.write(JSON.stringify({jsonrpc:'2.0', id:null, error:{code:-32600,message:'Invalid request'}}) + '\n');
        }
      }
    });
  } catch (err) {
    close();
    throw err;
  }
  return { config: { command: process.execPath, args: ['-e', bridge, dir] }, close };
}
