// Fastest nested JSON flattener to dotted CSV (make.fun bounty entry).
// Reads the single file in $MAKEFUN_INPUT_DIR (default /input), writes the
// flattened CSV to $MAKEFUN_OUTPUT_DIR/<same name> (default /output).
// Node 22, stdlib only, deterministic byte-for-byte.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

interface PathNode {
  i: number; // provisional column index, -1 until this path is seen as a leaf
  n: string | null; // full dotted name (null for the root)
  k: Map<string, PathNode> | null; // children, created lazily
}

const root: PathNode = { i: -1, n: null, k: null };
const colByName = new Map<string, number>();
const cols: string[] = [];

// A field needs CSV quoting only when it holds a comma, a double quote,
// an LF or a CR.
const NEEDS_QUOTE = /[",\n\r]/;
const ESCAPE_QUOTES = /"/g;

function cellText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return '' + v;
  if (v === null) return '';
  if (v === true) return 'true';
  if (v === false) return 'false';
  return JSON.stringify(v); // arrays stay compact JSON text
}

function walk(obj: Record<string, unknown>, node: PathNode): void {
  for (const key in obj) {
    const v = obj[key];
    let kids = node.k;
    if (kids === null) kids = node.k = new Map<string, PathNode>();
    let child = kids.get(key);
    if (child === undefined) {
      child = { i: -1, n: node.n === null ? key : node.n + '.' + key, k: null };
      kids.set(key, child);
    }
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      // Plain object: flatten deeper. An empty object contributes no column.
      walk(v as Record<string, unknown>, child);
    } else {
      let idx = child.i;
      if (idx < 0) {
        const name = child.n as string;
        const seen = colByName.get(name);
        if (seen === undefined) {
          idx = cols.length;
          colByName.set(name, idx);
          cols.push(name);
        } else {
          idx = seen;
        }
        child.i = idx;
      }
      cellPos.push(idx);
      cellStr.push(cellText(v));
    }
  }
}

const inName = readdirSync(inDir)[0];
// The case id names the input <id>.in and the output <id>.out.
const outName = inName.endsWith('.in') ? inName.slice(0, -3) + '.out' : inName + '.out';
const rows = JSON.parse(readFileSync(join(inDir, inName), 'utf8')) as unknown[];

// Pass 1: flatten every row into (provisional column, cell text) pairs held in
// two flat arrays; rowStart[r] is where row r's cells begin.
const rowStart = new Int32Array(rows.length + 1);
const cellPos: number[] = [];
const cellStr: string[] = [];
for (let r = 0; r < rows.length; r++) {
  rowStart[r] = cellPos.length;
  const row = rows[r];
  if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
    walk(row as Record<string, unknown>, root);
  }
}
rowStart[rows.length] = cellPos.length;

// Sort columns by name in UTF-16 code unit order (plain JavaScript string
// comparison) and remap every cell to its final column position.
const n = cols.length;
const order = new Array<number>(n);
for (let i = 0; i < n; i++) order[i] = i;
order.sort((a, b) => (cols[a] < cols[b] ? -1 : cols[a] > cols[b] ? 1 : 0));
const posOf = new Int32Array(n);
for (let j = 0; j < n; j++) posOf[order[j]] = j;
for (let k = 0; k < cellPos.length; k++) cellPos[k] = posOf[cellPos[k]];

const header = new Array<string>(n);
for (let j = 0; j < n; j++) {
  const name = cols[order[j]];
  header[j] = NEEDS_QUOTE.test(name) ? '"' + name.replace(ESCAPE_QUOTES, '""') + '"' : name;
}

// Pass 2: emit into one array of pieces (comma runs cut from one long comma
// string, then the cell text) and join it once for a single write.
const COMMAS = ','.repeat(n);
const pieces: string[] = new Array(rows.length * 24);
let np = 0;
pieces[np++] = header.join(',');
pieces[np++] = '\n';
const packed = new Float64Array(n); // cell position * 65536 + index within the row
const blankRow = n > 1 ? COMMAS.slice(0, n - 1) : '';
const CMAX = Math.min(n, 512);
const commaStr: string[] = new Array(CMAX + 1);
for (let g = 0; g <= CMAX; g++) commaStr[g] = COMMAS.slice(0, g);

for (let r = 0; r < rows.length; r++) {
  const s = rowStart[r];
  const e = rowStart[r + 1];
  const m = e - s;
  if (m === 0) {
    pieces[np++] = blankRow;
    pieces[np++] = '\n';
    continue;
  }
  const view = packed.subarray(0, m);
  for (let i = 0; i < m; i++) view[i] = cellPos[s + i] * 65536 + i;
  view.sort();
  let prev = -1;
  let i = 0;
  while (i < m) {
    const p = (view[i] / 65536) | 0;
    // a repeated path in one row keeps the last value written
    let j = i;
    while (j + 1 < m && ((view[j + 1] / 65536) | 0) === p) j++;
    const k = s + (view[j] - p * 65536);
    const gap = prev < 0 ? p : p - prev;
    if (gap > 0) pieces[np++] = gap <= CMAX ? commaStr[gap] : COMMAS.slice(0, gap);
    const v = cellStr[k];
    pieces[np++] = NEEDS_QUOTE.test(v) ? '"' + v.replace(ESCAPE_QUOTES, '""') + '"' : v;
    prev = p;
    i = j + 1;
  }
  const tail = (n > 1 ? n - 1 : 0) - (prev < 0 ? 0 : prev);
  if (tail > 0) pieces[np++] = tail <= CMAX ? commaStr[tail] : COMMAS.slice(0, tail);
  pieces[np++] = '\n';
}

writeFileSync(join(outDir, outName), pieces.join(''));
