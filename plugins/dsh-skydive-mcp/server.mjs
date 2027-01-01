import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const ps = path.join(here, 'desktop.ps1');

function run(action, args = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps, '-Action', action, '-ArgsJson', JSON.stringify(args)], { windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) reject(new Error(err || `PowerShell exited ${code}`));
      else { try { resolve(JSON.parse(out)); } catch { reject(new Error(out || err || 'Invalid desktop response')); } }
    });
  });
}

const tools = [
  { name: 'desktop_screenshot', description: 'Capture the current Windows desktop as a PNG image.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'window_list', description: 'List visible top-level Windows windows with titles and bounds.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'mouse_click', description: 'Move the mouse and click at screen coordinates.', inputSchema: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, button: { type: 'string', enum: ['left','right','middle'], default: 'left' }, clicks: { type: 'integer', minimum: 1, maximum: 3, default: 1 } }, required: ['x','y'], additionalProperties: false } },
  { name: 'keyboard_type', description: 'Type text into the currently focused Windows window.', inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 4000 } }, required: ['text'], additionalProperties: false } },
  { name: 'keyboard_key', description: 'Press a key or key combination, such as ENTER, CTRL+L, or ESC.', inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } },
  { name: 'window_focus', description: 'Focus a window by a unique substring of its title.', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false } }
];

function reply(id, result, isError = false) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: isError ? { isError: true, content: [{ type: 'text', text: String(result) }] } : result }) + '\n'); }
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async line => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') { reply(msg.id, { protocolVersion: msg.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'dsh-skydive', version: '1.0.0' } }); return; }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'tools/list') { reply(msg.id, { tools }); return; }
  if (msg.method === 'tools/call') {
    try {
      const name = msg.params?.name; const args = msg.params?.arguments || {};
      const map = { desktop_screenshot: 'screenshot', window_list: 'windows', mouse_click: 'click', keyboard_type: 'type', keyboard_key: 'key', window_focus: 'focus' };
      if (!map[name]) throw new Error(`Unknown tool: ${name}`);
      const result = await run(map[name], args);
      if (result.image) reply(msg.id, { content: [{ type: 'image', data: result.image, mimeType: 'image/png' }, { type: 'text', text: result.text || 'Desktop screenshot captured.' }] });
      else reply(msg.id, { content: [{ type: 'text', text: JSON.stringify(result) }] });
    } catch (e) { reply(msg.id, e.message, true); }
    return;
  }
  if (msg.id !== undefined) reply(msg.id, `Unsupported method: ${msg.method}`, true);
});
