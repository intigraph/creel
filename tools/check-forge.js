'use strict';
// A lexical tripwire for direct literal comparisons, including inline scripts.
// Keep the exemption exact so a caller cannot opt out by renaming its file.
const fs = require('node:fs');
const path = require('node:path');

const forge = "['\"`/](?:github|forgejo|gitlab)['\"`/]";
const operator = String.raw`(?:===?|!==?|=~|\beq\b)`;
const comparison = new RegExp(
  `(?:${operator}|\\bcase)\\s*${forge}|${forge}\\s*${operator}`, 'i');

function violation(file, source) {
  if (file === 'app/sync-providers.js') return null;
  const match = comparison.exec(source);
  return match && source.slice(0, match.index).split('\n').length;
}

function scan(dir = '.') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      if ((!entry.name.startsWith('.') || entry.name === '.github') &&
          !['node_modules', 'target', 'dist'].includes(entry.name)) scan(file);
    } else if (entry.isFile() && /(?:\.(?:[cm]?js|ts|html|py|rs|sh|ya?ml)|^justfile)$/i.test(file)) {
      const line = violation(file, fs.readFileSync(file, 'utf8'));
      if (line) {
        console.error(`${file}:${line}: move forge selection into a provider`);
        process.exitCode = 1;
      }
    }
  }
}

if (require.main === module) scan();
module.exports = { violation };
