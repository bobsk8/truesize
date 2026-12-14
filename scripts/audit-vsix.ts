// Audits packaged extensions: `npm run audit:vsix [file.vsix ...]` (default: every .vsix in dist/ and the repo root).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { auditVsix, readZip } from './vsixAudit';

const given = process.argv.slice(2);
const found = given.length ? given : ['dist', '.'].flatMap((dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.vsix')).map((f) => path.join(dir, f)) : []));

if (!found.length) {
  console.error('No .vsix to audit. Run `npm run package:all` (or `npm run package:all -- --target <platform>`) first.');
  process.exit(1);
}

let failed = false;
for (const file of found) {
  const audit = auditVsix(readZip(readFileSync(file)));
  console.log(`${audit.ok ? 'OK  ' : 'FAIL'} ${file}: ${audit.files} files, ${(audit.bytes / 1024 / 1024).toFixed(1)} MB unpacked, target ${audit.target ?? 'none'}`);
  for (const p of audit.problems) console.log(`     - ${p}`);
  failed ||= !audit.ok;
}
process.exit(failed ? 1 : 0);
