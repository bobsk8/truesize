/**
 * Messages the Build Explorer webview may send to the extension. The webview is
 * our own code, but it renders names from an untrusted project: every message
 * is checked before it is acted on.
 */

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'rescan' }
  | { type: 'copy' }
  | { type: 'budget' }
  | { type: 'open'; file: string; line: number }
  | { type: 'importers'; pkg: string }
  | { type: 'project'; root: string };

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0');

export function parseMessage(m: unknown): WebviewMessage | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const msg = m as Record<string, unknown>;
  switch (msg.type) {
    case 'ready': case 'rescan': case 'copy': case 'budget':
      return { type: msg.type };
    case 'open': {
      if (!text(msg.file, 4096)) return undefined;
      const line = typeof msg.line === 'number' && Number.isInteger(msg.line) && msg.line >= 0 && msg.line < 10_000_000 ? msg.line : 0;
      return { type: 'open', file: msg.file, line };
    }
    case 'importers':
      return text(msg.pkg, 214) ? { type: 'importers', pkg: msg.pkg } : undefined;
    case 'project':
      return text(msg.root, 4096) ? { type: 'project', root: msg.root } : undefined;
    default:
      return undefined;
  }
}
