import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'coverage', '.nyc_output', 'tmp-dev-data']);

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const files = walkFiles(REPO_ROOT);
let jsChecked = 0;
let jsonChecked = 0;

for (const file of files) {
  const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
  if (file.endsWith('.mjs') || file.endsWith('.js')) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    jsChecked += 1;
  } else if (file.endsWith('.json')) {
    JSON.parse(fs.readFileSync(file, 'utf8'));
    jsonChecked += 1;
  } else if (rel === 'sidecars/qq_digest/index.html') {
    const html = fs.readFileSync(file, 'utf8');
    const scriptMatches = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
    if (scriptMatches.length === 0) {
      throw new Error(`No inline <script> found in ${rel}`);
    }
    for (let i = 0; i < scriptMatches.length; i += 1) {
      new vm.Script(scriptMatches[i][1], { filename: `${rel}#script-${i}` });
    }
  }
}

console.log(`[syntax-check] PASS (${jsChecked} JS/MJS files, ${jsonChecked} JSON files, inline HTML scripts verified).`);
