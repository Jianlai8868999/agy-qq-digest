import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const SKIP_DIRS = new Set(['.git', 'node_modules', 'coverage', '.nyc_output', 'tmp-dev-data']);
const SKIP_FILES = new Set(['scripts/check-privacy.mjs']);

const ALLOWED_PLACEHOLDER_DIGITS = new Set([
  '123456',
  '12345678',
  '123456789',
  '1234567890',
  '100000000',
  '100000001',
  '987654321',
  '10086',
]);

const FORBIDDEN_FILENAMES = [
  /^settings\.json$/i,
  /^webui\.json$/i,
  /^onebot11_.*\.json$/i,
  /^napcat_.*\.json$/i,
  /^NapCat-AutoStart\.vbs$/i,
  /\.db(?:-wal|-shm)?$/i,
  /\.sqlite3?$/i,
  /\.log$/i,
  /^\.env(?:\..+)?$/i,
];

const TEXT_EXTENSIONS = new Set([
  '.mjs',
  '.js',
  '.json',
  '.md',
  '.html',
  '.svg',
  '.yml',
  '.yaml',
  '.vbs',
  '.txt',
  '.example',
]);

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

function isAllowedEnvFile(relPosix) {
  return relPosix === '.env.example';
}

function scanFile(fullPath, relPosix) {
  const findings = [];
  const base = path.basename(relPosix);

  for (const pattern of FORBIDDEN_FILENAMES) {
    if (pattern.test(base) && !isAllowedEnvFile(relPosix) && relPosix !== 'scripts/NapCat-AutoStart.example.vbs') {
      findings.push(`Forbidden runtime/config file committed: ${relPosix}`);
    }
  }

  const ext = path.extname(base).toLowerCase();
  if (!TEXT_EXTENSIONS.has(ext) && base !== 'LICENSE' && base !== '.gitignore' && base !== '.gitattributes') {
    return findings;
  }

  const buf = fs.readFileSync(fullPath);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    findings.push(`UTF-8 BOM detected in ${relPosix}`);
  }

  const text = buf.toString('utf8');
  if (text.includes('\r\n')) {
    findings.push(`CRLF line endings detected in ${relPosix}`);
  }

  if (SKIP_FILES.has(relPosix)) {
    return findings;
  }

  const secretPatterns = [
    ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
    ['OpenAI-style API key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g],
    ['Private key block', /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g],
    ['Personal Windows Users path', /[A-Za-z]:[\\/]+Users[\\/]+(?!<|your|username|example)[^\s\\/"'`<>]+/gi],
    ['Personal macOS Users path', /\/Users\/(?!<|your|username|example)[^\s/"'`<>]+/gi],
    ['Personal drive NapCat path', /[D-Zd-z]:[\\/]+NapCat\b/gi],
    ['Hardcoded targetUin literal', /\b(?:targetUin|autoLoginAccount)\s*(?:\|\||:|=)\s*['"](\d{5,12})['"]/g],
    ['Hardcoded QQ UIN fallback', /\bnc\.targetUin\s*\|\|\s*['"](\d{5,12})['"]/g],
  ];

  for (const [label, re] of secretPatterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[1] && ALLOWED_PLACEHOLDER_DIGITS.has(m[1])) {
        continue;
      }
      const line = text.slice(0, m.index).split('\n').length;
      findings.push(`${label} matched at ${relPosix}:${line}`);
    }
  }

  if (relPosix.endsWith('.json') && relPosix !== 'settings.example.json') {
    try {
      const parsed = JSON.parse(text);
      for (const secretKey of ['accessToken', 'apiKey', 'webuiToken', 'token', 'Credential']) {
        const val = parsed?.[secretKey] ?? parsed?.onebot?.[secretKey] ?? parsed?.llm?.[secretKey] ?? parsed?.napcat?.[secretKey];
        if (typeof val === 'string' && val.trim() && !/^YOUR_/i.test(val.trim())) {
          findings.push(`Non-empty secret key "${secretKey}" in ${relPosix}`);
        }
      }
    } catch {
      findings.push(`Invalid JSON syntax in ${relPosix}`);
    }
  }

  return findings;
}

const files = walkFiles(REPO_ROOT);
const allFindings = [];
for (const file of files) {
  const relPosix = path.relative(REPO_ROOT, file).split(path.sep).join('/');
  allFindings.push(...scanFile(file, relPosix));
}

if (allFindings.length > 0) {
  console.error('[privacy-check] FAILED:');
  for (const item of allFindings) {
    console.error(`  - ${item}`);
  }
  process.exit(1);
}

console.log(`[privacy-check] PASS (${files.length} files scanned, 0 leaks, 0 BOM, 0 CRLF).`);
