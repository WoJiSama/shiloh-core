import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const layer = /^src\/(?:contracts\/|modules\/[^/]+\/(?:domain|application)\/)|^packages\/(?:plugin-sdk|core\/(?:contracts|kernel|control-plane|butler))\//;
const terms = /QQ|OneBot|Yunzai|NapCat|Lagrange|Redis|SQLite|群聊|群友/giu;

export function scanDomainTerms(root = process.cwd()) {
  const findings = [];

  function walk(dir, prefix) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const filename = resolve(dir, entry.name);
      const path = prefix + '/' + entry.name;
      if (entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', 'dist', 'build', 'coverage'].includes(entry.name)) {
        walk(filename, path);
      } else if (entry.isFile() && layer.test(path) && /\.[cm]?ts$/.test(path)) {
        const lines = readFileSync(filename, 'utf8').split(/\r?\n/);
        for (const [index, line] of lines.entries()) {
          const matches = [...new Set(line.match(terms) ?? [])];
          if (matches.length) findings.push({ path, line: index + 1, terms: matches });
        }
      }
    }
  }

  for (const dir of ['src/contracts', 'src/modules', 'packages/plugin-sdk', 'packages/core']) {
    walk(resolve(root, dir), dir);
  }
  return findings;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = scanDomainTerms();
  for (const { path, line, terms } of findings) console.log(path + ':' + line + ': ' + terms.join(', '));
  console.log('Domain vocabulary scan found ' + findings.length + ' matching lines for review.');
}
