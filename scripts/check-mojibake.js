// scripts/check-mojibake.js
// Scans src/ for common mojibake signatures that come from UTF-8 read as ANSI/CP1252.
// Run: node scripts/check-mojibake.js [--fix]
//
// Exit code: 0 if clean, 1 if any mojibake found.
// --fix attempts a best-effort replacement using the map below (won't catch all cases).

const fs = require('fs');
const path = require('path');

// Common mojibake artifacts — UTF-8 bytes read as CP1252 then re-encoded as UTF-8
// e.g. "—" (em-dash) → "â€"" (CP1252) → "ΓÇö" (visible in terminal)
const MOJIBAKE_PATTERNS = [
  // common in this codebase
  { bad: /\u0393\u00c7\u00f6/g,            good: '\u2014' },    // ΓÇö → — (em-dash)
  { bad: /\u0393\u00c7\u00f4/g,            good: '\u2013' },    // ΓÇô → – (en-dash)
  { bad: /\u0393\u00e5\u00c6/g,            good: '\u2192' },    // ΓåÆ → → (right arrow)
  { bad: /\u0393\u00c7\u00f9/g,            good: '\u2018' },    // ΓÇù → ' (left single quote)
  { bad: /\u0393\u00c7\u00fa/g,            good: '\u2019' },    // ΓÇù → ' (right single quote)
  { bad: /\u00e2\u20ac\u201d/g,            good: '\u2014' },    // â€" → — (CP1252 em-dash)
  { bad: /\u00e2\u20ac\u2122/g,            good: '\u2019' },    // â€™ → ' (right single quote)
  { bad: /\u00e2\u20ac\u0153/g,            good: '\u201c' },    // â€œ → " (left double quote)
  { bad: /\u00e2\u20ac\u009d/g,            good: '\u201d' },    // â€    → " (right double quote)
  { bad: /\u00c2\u00b7/g,                  good: '\u00b7' },    // Â· → · (middle dot)
  { bad: /\u00e2\u0080\u0099/g,            good: '\u2019' },    // â€™ → '
  { bad: /\u00c2\u00a0/g,                  good: '\u00a0' },    // Â   → NBSP
  { bad: /\u00f0\u0178\u201c\u00a6/g,      good: '\u{1F4E6}' }, // ≡ƒôª → 📦
  { bad: /\u00f0\u0178\u00a7\u00ba/g,      good: '\u{1F9FA}' }, // ≡ƒº║ → 🧺
  { bad: /\u00f0\u0178\u009b\u0092/g,      good: '\u{1F6D2}' }, // ≡ƒ¢' → 🛒
  { bad: /\u00f0\u0178\u008f\u00a0/g,      good: '\u{1F3E0}' }, // ≡ƒ Å  → 🏠 (rough)
  // Add more as we encounter them
];

// Files to scan — all JS + HTML + SQL in src/
function walk(dir, out = []) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    if (f.name === 'node_modules' || f.name === '.git') continue;
    const full = path.join(dir, f.name);
    if (f.isDirectory()) walk(full, out);
    else if (/\.(js|html|sql|md|json)$/.test(f.name)) out.push(full);
  }
  return out;
}

const FIX = process.argv.includes('--fix');
const files = walk(path.join(__dirname, '..', 'src'));

let bad = 0;
let fixed = 0;

for (const file of files) {
  const original = fs.readFileSync(file, 'utf8');
  let content = original;
  const hits = [];

  for (const { bad: pat, good } of MOJIBAKE_PATTERNS) {
    const m = content.match(pat);
    if (m) {
      const lineNum = content.substring(0, m.index).split('\n').length;
      hits.push(`  line ${lineNum}: ${JSON.stringify(m[0])} → should be ${JSON.stringify(good)}`);
      if (FIX) content = content.replace(pat, good);
    }
  }

  if (hits.length) {
    if (FIX) {
      if (content !== original) {
        fs.writeFileSync(file, content, 'utf8');
        fixed += hits.length;
      }
    } else {
      bad += hits.length;
      console.log(`\n${file}:`);
      hits.forEach(h => console.log(h));
    }
  }
}

if (FIX) {
  console.log(`Fixed ${fixed} mojibake instance(s).`);
} else if (bad) {
  console.log(`\n${bad} mojibake instance(s) found. Run with --fix to repair.`);
  process.exit(1);
} else {
  console.log('✓ No mojibake found.');
}