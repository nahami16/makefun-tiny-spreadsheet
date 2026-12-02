// Tiny Spreadsheet evaluator — implements make.fun's formula subset (SPEC v1).
// Reads /input/<id>/workbook.txt, writes /output/<id>/values.txt for every formula cell.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------- values ----------------
type Val =
  | { t: 'n'; v: number }
  | { t: 's'; v: string }
  | { t: 'b'; v: boolean }
  | { t: 'e'; v: string }
  | { t: 'blank' };
const N = (v: number): Val => ({ t: 'n', v });
const S = (v: string): Val => ({ t: 's', v });
const B = (v: boolean): Val => ({ t: 'b', v });
const E = (v: string): Val => ({ t: 'e', v });
const BLANK: Val = { t: 'blank' };
const ERR_VALUE = '#VALUE!', ERR_DIV = '#DIV/0!', ERR_REF = '#REF!', ERR_NAME = '#NAME?', ERR_NA = '#N/A', ERR_NUM = '#NUM!', ERR_CIRC = '#CIRC!';

// ---------------- coercions ----------------
const TEXT_NUM_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?%?$/;
function toNumber(v: Val): Val {
  if (v.t === 'n' || v.t === 'e') return v;
  if (v.t === 'b') return N(v.v ? 1 : 0);
  if (v.t === 'blank') return N(0);
  const s = v.v.replace(/^ +| +$/g, '');
  if (!TEXT_NUM_RE.test(s)) return E(ERR_VALUE);
  const pct = s.endsWith('%');
  const num = parseFloat(pct ? s.slice(0, -1) : s);
  return N(pct ? num / 100 : num);
}
function toText(v: Val): Val {
  if (v.t === 's' || v.t === 'e') return v;
  if (v.t === 'blank') return S('');
  if (v.t === 'b') return S(v.v ? 'TRUE' : 'FALSE');
  return S(String(Number(v.v.toPrecision(15))));
}
function toBoolean(v: Val): Val {
  if (v.t === 'b' || v.t === 'e') return v;
  if (v.t === 'n') return B(v.v !== 0);
  if (v.t === 'blank') return B(false);
  const u = v.v.toUpperCase();
  if (u === 'TRUE') return B(true);
  if (u === 'FALSE') return B(false);
  return E(ERR_VALUE);
}
function toInt(v: Val): Val {
  const n = toNumber(v);
  if (n.t !== 'n') return n;
  return N(Math.trunc(n.v));
}

// compare two non-blank, non-error values; returns -1/0/1 (type order number < text < boolean)
function compareVals(a: Val, b: Val): number {
  const rank = (v: Val) => (v.t === 'n' ? 0 : v.t === 's' ? 1 : 2);
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (a.t === 'n' && b.t === 'n') return a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
  if (a.t === 's' && b.t === 's') {
    const x = a.v.toLowerCase(), y = b.v.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (a.t === 'b' && b.t === 'b') return a.v === b.v ? 0 : a.v ? 1 : -1;
  return 0;
}

// ---------------- tokenizer ----------------
type Tok =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'ref'; col: number; row: number }
  | { k: 'word'; v: string }
  | { k: 'op'; v: string };
function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const isDigit = (c: string) => c >= '0' && c <= '9';
  const isLetter = (c: string) => (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t') { i++; continue; }
    if (isDigit(c) || (c === '.' && isDigit(src[i + 1] ?? ''))) {
      let j = i;
      while (j < src.length && isDigit(src[j])) j++;
      if (src[j] === '.') { j++; while (j < src.length && isDigit(src[j])) j++; }
      toks.push({ k: 'num', v: parseFloat(src.slice(i, j)) });
      i = j; continue;
    }
    if (c === '"') {
      let j = i + 1, out = '';
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') { out += '"'; j += 2; } else { j++; break; }
        } else { out += src[j]; j++; }
      }
      toks.push({ k: 'str', v: out });
      i = j; continue;
    }
    if (isLetter(c) || c === '$') {
      const m = /^\$?[A-Za-z]\$?\d+/.exec(src.slice(i));
      if (m) {
        const clean = m[0].replace(/\$/g, '');
        const col = clean.toUpperCase().charCodeAt(0) - 65;
        const row = parseInt(clean.slice(1), 10);
        toks.push({ k: 'ref', col, row });
        i += m[0].length; continue;
      }
      let j = i;
      while (j < src.length && isLetter(src[j])) j++;
      toks.push({ k: 'word', v: src.slice(i, j) });
      i = j; continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '<=' || two === '>=' || two === '<>') { toks.push({ k: 'op', v: two }); i += 2; continue; }
    if ('=<>&+-*/^%(),:'.includes(c)) { toks.push({ k: 'op', v: c }); i++; continue; }
    i++; // should not happen per spec (every formula parses)
  }
  return toks;
}

// ---------------- parser ----------------
type Node =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'bool'; v: boolean }
  | { k: 'ref'; col: number; row: number }
  | { k: 'range'; c1: number; r1: number; c2: number; r2: number }
  | { k: 'nameerr' }
  | { k: 'call'; name: string; args: Node[] }
  | { k: 'un'; op: string; e: Node }
  | { k: 'pct'; e: Node }
  | { k: 'bin'; op: string; l: Node; r: Node };
class Parser {
  toks: Tok[]; pos = 0;
  constructor(toks: Tok[]) { this.toks = toks; }
  peekOp(v: string): boolean { const t = this.toks[this.pos]; return !!t && t.k === 'op' && t.v === v; }
  eatOp(v: string): boolean { if (this.peekOp(v)) { this.pos++; return true; } return false; }
  parseExpr(): Node { return this.parseComparison(); }
  parseComparison(): Node {
    let l = this.parseConcat();
    for (;;) {
      const t = this.toks[this.pos];
      if (t && t.k === 'op' && ['=', '<>', '<', '>', '<=', '>='].includes(t.v)) { this.pos++; const r = this.parseConcat(); l = { k: 'bin', op: t.v, l, r }; }
      else return l;
    }
  }
  parseConcat(): Node {
    let l = this.parseAdd();
    while (this.eatOp('&')) { const r = this.parseAdd(); l = { k: 'bin', op: '&', l, r }; }
    return l;
  }
  parseAdd(): Node {
    let l = this.parseMul();
    for (;;) {
      if (this.eatOp('+')) { const r = this.parseMul(); l = { k: 'bin', op: '+', l, r }; }
      else if (this.eatOp('-')) { const r = this.parseMul(); l = { k: 'bin', op: '-', l, r }; }
      else return l;
    }
  }
  parseMul(): Node {
    let l = this.parsePow();
    for (;;) {
      if (this.eatOp('*')) { const r = this.parsePow(); l = { k: 'bin', op: '*', l, r }; }
      else if (this.eatOp('/')) { const r = this.parsePow(); l = { k: 'bin', op: '/', l, r }; }
      else return l;
    }
  }
  parsePow(): Node {
    let l = this.parsePercent();
    while (this.eatOp('^')) { const r = this.parsePercent(); l = { k: 'bin', op: '^', l, r }; }
    return l;
  }
  parsePercent(): Node {
    let e = this.parseSign();
    while (this.eatOp('%')) e = { k: 'pct', e };
    return e;
  }
  parseSign(): Node {
    if (this.eatOp('-')) return { k: 'un', op: '-', e: this.parseSign() };
    if (this.eatOp('+')) return { k: 'un', op: '+', e: this.parseSign() };
    return this.parsePrimary();
  }
  parsePrimary(): Node {
    const t = this.toks[this.pos++];
    if (!t) return { k: 'nameerr' };
    if (t.k === 'num') return { k: 'num', v: t.v };
    if (t.k === 'str') return { k: 'str', v: t.v };
    if (t.k === 'ref') {
      if (this.eatOp(':')) {
        const t2 = this.toks[this.pos++];
        if (t2 && t2.k === 'ref') {
          return { k: 'range', c1: Math.min(t.col, t2.col), r1: Math.min(t.row, t2.row), c2: Math.max(t.col, t2.col), r2: Math.max(t.row, t2.row) };
        }
      }
      return { k: 'ref', col: t.col, row: t.row };
    }
    if (t.k === 'word') {
      const up = t.v.toUpperCase();
      if (this.peekOp('(')) {
        this.pos++;
        const args: Node[] = [];
        if (!this.peekOp(')')) {
          args.push(this.parseExpr());
          while (this.eatOp(',')) args.push(this.parseExpr());
        }
        this.eatOp(')');
        return { k: 'call', name: up, args };
      }
      if (up === 'TRUE') return { k: 'bool', v: true };
      if (up === 'FALSE') return { k: 'bool', v: false };
      return { k: 'nameerr' };
    }
    if (t.k === 'op' && t.v === '(') {
      const e = this.parseExpr();
      this.eatOp(')');
      return e;
    }
    return { k: 'nameerr' };
  }
}

// ---------------- dates ----------------
function serialFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m > 2 ? m - 3 : m + 9) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468 + 25569;
}
function civilFromSerial(serial: number): [number, number, number] {
  let z = serial - 25569 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  let y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  if (m <= 2) y += 1;
  return [y, m, d];
}

// ---------------- workbook ----------------
interface Cell { raw: string; formula: boolean; ast?: Node; }
class Workbook {
  cells = new Map<string, Cell>();
  memo = new Map<string, Val>();
  circ = new Set<string>();
  key(col: number, row: number): string { return String.fromCharCode(65 + col) + row; }
  cellValue(col: number, row: number): Val {
    const k = this.key(col, row);
    const cell = this.cells.get(k);
    if (!cell) return BLANK;
    if (!cell.formula) return this.literalValue(cell.raw);
    if (this.circ.has(k)) return E(ERR_CIRC);
    const hit = this.memo.get(k);
    if (hit) return hit;
    const v = this.evalNode(cell.ast!);
    this.memo.set(k, v);
    return v;
  }
  literalValue(raw: string): Val {
    if (raw.startsWith("'")) return S(raw.slice(1));
    if (raw === 'TRUE') return B(true);
    if (raw === 'FALSE') return B(false);
    if (/^-?\d+(\.\d+)?$/.test(raw)) return N(parseFloat(raw));
    return S(raw);
  }
  markCircular(): void {
    // collect edges formula-cell -> formula-cells it names (any ref/range, any argument)
    const edges = new Map<string, string[]>();
    for (const [k, cell] of this.cells) {
      if (!cell.formula) continue;
      const targets = new Set<string>();
      const walk = (n: Node): void => {
        if (n.k === 'ref') {
          const tk = this.key(n.col, n.row);
          if (this.cells.get(tk)?.formula) targets.add(tk);
        } else if (n.k === 'range') {
          for (let r = n.r1; r <= n.r2; r++) for (let c = n.c1; c <= n.c2; c++) {
            const tk = this.key(c, r);
            if (this.cells.get(tk)?.formula) targets.add(tk);
          }
        } else if (n.k === 'call') n.args.forEach(walk);
        else if (n.k === 'un' || n.k === 'pct') walk(n.e);
        else if (n.k === 'bin') { walk(n.l); walk(n.r); }
      };
      walk(cell.ast!);
      edges.set(k, [...targets]);
    }
    // Tarjan SCC
    const index = new Map<string, number>(), low = new Map<string, number>(), onStack = new Set<string>();
    const stack: string[] = [];
    let counter = 0;
    const strong = (v: string): void => {
      index.set(v, counter); low.set(v, counter); counter++;
      stack.push(v); onStack.add(v);
      for (const w of edges.get(v) ?? []) {
        if (!index.has(w)) { strong(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
        else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
      if (low.get(v) === index.get(v)) {
        const scc: string[] = [];
        for (;;) { const w = stack.pop()!; onStack.delete(w); scc.push(w); if (w === v) break; }
        if (scc.length > 1) scc.forEach((x) => this.circ.add(x));
        else if ((edges.get(v) ?? []).includes(v)) this.circ.add(v);
      }
    };
    for (const v of edges.keys()) if (!index.has(v)) strong(v);
  }
  rangeCells(n: { c1: number; r1: number; c2: number; r2: number }): Val[] {
    const out: Val[] = [];
    for (let r = n.r1; r <= n.r2; r++) for (let c = n.c1; c <= n.c2; c++) out.push(this.cellValue(c, r));
    return out;
  }
  refCells(n: Node): Val[] | null {
    if (n.k === 'ref') return [this.cellValue(n.col, n.row)];
    if (n.k === 'range') return this.rangeCells(n);
    return null;
  }
  // the shared lookup: value in cells (row-major), type 0/1/-1; returns 1-based index or -1
  lookup(value: Val, cells: Val[], type: number): number {
    let found = -1;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (c.t === 'blank' || c.t === 'e' || c.t !== value.t) continue;
      const cmp = compareVals(c, value);
      if (type === 0) { if (cmp === 0) return i + 1; }
      else if (type === 1) { if (cmp > 0) break; if (cmp <= 0) found = i + 1; }
      else { if (cmp < 0) break; if (cmp >= 0) found = i + 1; }
    }
    return found;
  }
  evalNode(n: Node): Val {
    switch (n.k) {
      case 'num': return N(n.v);
      case 'str': return S(n.v);
      case 'bool': return B(n.v);
      case 'nameerr': return E(ERR_NAME);
      case 'ref': return this.cellValue(n.col, n.row);
      case 'range': return E(ERR_VALUE);
      case 'pct': {
        const v = this.evalNode(n.e);
        if (v.t === 'e') return v;
        const num = toNumber(v);
        if (num.t === 'e') return num;
        return N((num as { v: number }).v / 100);
      }
      case 'un': {
        const v = this.evalNode(n.e);
        if (v.t === 'e') return v;
        if (n.op === '+') { const num = toNumber(v); return num; }
        const num = toNumber(v);
        if (num.t === 'e') return num;
        const x = -(num as { v: number }).v;
        return N(x === 0 ? 0 : x);
      }
      case 'bin': return this.evalBinary(n);
      case 'call': return this.evalCall(n);
    }
  }
  evalBinary(n: { op: string; l: Node; r: Node }): Val {
    const lv = this.evalNode(n.l);
    if (lv.t === 'e') return lv;
    const rv = this.evalNode(n.r);
    if (rv.t === 'e') return rv;
    const op = n.op;
    if (op === '&') {
      const a = toText(lv); if (a.t === 'e') return a;
      const b = toText(rv); if (b.t === 'e') return b;
      return S((a as { v: string }).v + (b as { v: string }).v);
    }
    if (['=', '<>', '<', '>', '<=', '>='].includes(op)) {
      let a = lv, b = rv;
      const defFor = (v: Val): Val => (v.t === 'n' ? N(0) : v.t === 's' ? S('') : B(false));
      if (a.t === 'blank' && b.t === 'blank') { a = N(0); b = N(0); }
      else if (a.t === 'blank') a = defFor(b);
      else if (b.t === 'blank') b = defFor(a);
      const c = compareVals(a, b);
      return B(op === '=' ? c === 0 : op === '<>' ? c !== 0 : op === '<' ? c < 0 : op === '>' ? c > 0 : op === '<=' ? c <= 0 : c >= 0);
    }
    const an = toNumber(lv); if (an.t === 'e') return an;
    const bn = toNumber(rv); if (bn.t === 'e') return bn;
    const a = (an as { v: number }).v, b = (bn as { v: number }).v;
    let res: number;
    if (op === '+') res = a + b;
    else if (op === '-') res = a - b;
    else if (op === '*') res = a * b;
    else if (op === '/') { if (b === 0) return E(ERR_DIV); res = a / b; }
    else { // ^
      if (a === 0 && b === 0) return E(ERR_NUM);
      if (a === 0 && b < 0) return E(ERR_DIV);
      res = Math.pow(a, b);
      if (Number.isNaN(res)) return E(ERR_NUM);
    }
    if (!Number.isFinite(res)) return E(ERR_NUM);
    return N(res);
  }
  evalCall(n: { name: string; args: Node[] }): Val {
    const name = n.name, args = n.args;
    const arity = (min: number, max: number): boolean => args.length >= min && args.length <= max;
    switch (name) {
      case 'SUM': case 'AVERAGE': case 'MIN': case 'MAX': {
        if (!arity(1, Infinity)) return E(ERR_VALUE);
        const nums: number[] = [];
        for (const arg of args) {
          const cells = this.refCells(arg);
          if (cells) {
            for (const c of cells) {
              if (c.t === 'e') return c;
              if (c.t === 'n') nums.push(c.v);
            }
          } else {
            const v = this.evalNode(arg);
            if (v.t === 'e') return v;
            const num = toNumber(v);
            if (num.t === 'e') return num;
            nums.push((num as { v: number }).v);
          }
        }
        if (name === 'MIN' || name === 'MAX') {
          if (!nums.length) return N(0);
          return N(name === 'MIN' ? Math.min(...nums) : Math.max(...nums));
        }
        let sum = 0;
        for (const x of nums) { sum += x; if (!Number.isFinite(sum)) return E(ERR_NUM); }
        if (name === 'SUM') return N(sum);
        if (!nums.length) return E(ERR_DIV);
        return N(sum / nums.length);
      }
      case 'COUNT': {
        if (!arity(1, Infinity)) return E(ERR_VALUE);
        let count = 0;
        for (const arg of args) {
          const cells = this.refCells(arg);
          if (cells) { for (const c of cells) if (c.t === 'n') count++; }
          else {
            const v = this.evalNode(arg);
            if (v.t === 'e') continue;
            if (v.t === 'n' || v.t === 'b') count++;
            else if (v.t === 's' && toNumber(v).t === 'n') count++;
          }
        }
        return N(count);
      }
      case 'IF': {
        if (!arity(2, 3)) return E(ERR_VALUE);
        const cond = this.evalNode(args[0]);
        if (cond.t === 'e') return cond;
        const b = toBoolean(cond);
        if (b.t === 'e') return b;
        if ((b as { v: boolean }).v) return this.evalNode(args[1]);
        return args.length === 3 ? this.evalNode(args[2]) : B(false);
      }
      case 'VLOOKUP': {
        if (!arity(3, 4)) return E(ERR_VALUE);
        const value = this.evalNode(args[0]);
        if (value.t === 'e') return value;
        if (value.t === 'blank') return E(ERR_NA);
        const tbl = args[1];
        if (tbl.k !== 'ref' && tbl.k !== 'range') return E(ERR_VALUE);
        const colV = this.evalNode(args[2]);
        if (colV.t === 'e') return colV;
        const colI = toInt(colV);
        if (colI.t === 'e') return colI;
        let approx = true;
        if (args.length === 4) {
          const ap = this.evalNode(args[3]);
          if (ap.t === 'e') return ap;
          const ab = toBoolean(ap);
          if (ab.t === 'e') return ab;
          approx = (ab as { v: boolean }).v;
        }
        const col = (colI as { v: number }).v;
        const width = tbl.k === 'ref' ? 1 : tbl.c2 - tbl.c1 + 1;
        const r1 = tbl.k === 'ref' ? tbl.row : tbl.r1, r2 = tbl.k === 'ref' ? tbl.row : tbl.r2;
        const c1 = tbl.k === 'ref' ? tbl.col : tbl.c1;
        if (col < 1) return E(ERR_VALUE);
        if (col > width) return E(ERR_REF);
        const firstCol: Val[] = [];
        for (let r = r1; r <= r2; r++) firstCol.push(this.cellValue(c1, r));
        const pos = this.lookup(value, firstCol, approx ? 1 : 0);
        if (pos < 0) return E(ERR_NA);
        return this.cellValue(c1 + col - 1, r1 + pos - 1);
      }
      case 'INDEX': {
        if (!arity(2, 3)) return E(ERR_VALUE);
        const rg = args[0];
        if (rg.k !== 'ref' && rg.k !== 'range') return E(ERR_VALUE);
        const r1 = rg.k === 'ref' ? rg.row : rg.r1, r2 = rg.k === 'ref' ? rg.row : rg.r2;
        const c1 = rg.k === 'ref' ? rg.col : rg.c1, c2 = rg.k === 'ref' ? rg.col : rg.c2;
        const height = r2 - r1 + 1, width = c2 - c1 + 1;
        const a1 = this.evalNode(args[1]);
        if (a1.t === 'e') return a1;
        const i1 = toInt(a1);
        if (i1.t === 'e') return i1;
        let row: number, col: number;
        if (args.length === 2) {
          if (height === 1 && width > 1) { row = 1; col = (i1 as { v: number }).v; }
          else { row = (i1 as { v: number }).v; col = 1; }
        } else {
          const a2 = this.evalNode(args[2]);
          if (a2.t === 'e') return a2;
          const i2 = toInt(a2);
          if (i2.t === 'e') return i2;
          row = (i1 as { v: number }).v; col = (i2 as { v: number }).v;
        }
        if (row < 1 || col < 1) return E(ERR_VALUE);
        if (row > height || col > width) return E(ERR_REF);
        return this.cellValue(c1 + col - 1, r1 + row - 1);
      }
      case 'MATCH': {
        if (!arity(2, 3)) return E(ERR_VALUE);
        const value = this.evalNode(args[0]);
        if (value.t === 'e') return value;
        if (value.t === 'blank') return E(ERR_NA);
        const rg = args[1];
        if (rg.k !== 'ref' && rg.k !== 'range') return E(ERR_VALUE);
        let type = 1;
        if (args.length === 3) {
          const tv = this.evalNode(args[2]);
          if (tv.t === 'e') return tv;
          const ti = toInt(tv);
          if (ti.t === 'e') return ti;
          type = Math.sign((ti as { v: number }).v);
        }
        const r1 = rg.k === 'ref' ? rg.row : rg.r1, r2 = rg.k === 'ref' ? rg.row : rg.r2;
        const c1 = rg.k === 'ref' ? rg.col : rg.c1, c2 = rg.k === 'ref' ? rg.col : rg.c2;
        if (r2 - r1 + 1 > 1 && c2 - c1 + 1 > 1) return E(ERR_NA);
        const cells = this.rangeCells({ c1, r1, c2, r2 });
        const pos = this.lookup(value, cells, type);
        return pos < 0 ? E(ERR_NA) : N(pos);
      }
      case 'CONCAT': {
        if (!arity(1, Infinity)) return E(ERR_VALUE);
        let out = '';
        for (const arg of args) {
          const cells = this.refCells(arg);
          if (cells) {
            for (const c of cells) {
              if (c.t === 'e') return c;
              out += (toText(c) as { v: string }).v;
            }
          } else {
            const v = this.evalNode(arg);
            if (v.t === 'e') return v;
            out += (toText(v) as { v: string }).v;
          }
        }
        return S(out);
      }
      case 'LEFT': case 'RIGHT': {
        if (!arity(1, 2)) return E(ERR_VALUE);
        const tv = this.evalNode(args[0]);
        if (tv.t === 'e') return tv;
        const text = (toText(tv) as { v: string }).v;
        let cnt = 1;
        if (args.length === 2) {
          const nv = this.evalNode(args[1]);
          if (nv.t === 'e') return nv;
          const ni = toInt(nv);
          if (ni.t === 'e') return ni;
          cnt = (ni as { v: number }).v;
        }
        if (cnt < 0) return E(ERR_VALUE);
        if (name === 'LEFT') return S(text.slice(0, cnt));
        return S(cnt === 0 ? '' : text.slice(Math.max(0, text.length - cnt)));
      }
      case 'LEN': {
        if (!arity(1, 1)) return E(ERR_VALUE);
        const tv = this.evalNode(args[0]);
        if (tv.t === 'e') return tv;
        return N((toText(tv) as { v: string }).v.length);
      }
      case 'DATE': {
        if (!arity(3, 3)) return E(ERR_VALUE);
        const parts: number[] = [];
        for (const arg of args) {
          const v = this.evalNode(arg);
          if (v.t === 'e') return v;
          const iv = toInt(v);
          if (iv.t === 'e') return iv;
          parts.push((iv as { v: number }).v);
        }
        const [y, m, d] = parts;
        if (y < 1900 || y > 9999) return E(ERR_NUM);
        const mt = y * 12 + (m - 1);
        const y2 = Math.floor(mt / 12);
        const m2 = mt - y2 * 12 + 1;
        const serial = serialFromCivil(y2, m2, 1) + (d - 1);
        if (serial < 61 || serial > 2958465) return E(ERR_NUM);
        return N(serial);
      }
      case 'YEAR': case 'MONTH': case 'DAY': {
        if (!arity(1, 1)) return E(ERR_VALUE);
        const v = this.evalNode(args[0]);
        if (v.t === 'e') return v;
        const num = toNumber(v);
        if (num.t === 'e') return num;
        const serial = Math.floor((num as { v: number }).v);
        if (serial < 61 || serial > 2958465) return E(ERR_NUM);
        const [y, m, d] = civilFromSerial(serial);
        return N(name === 'YEAR' ? y : name === 'MONTH' ? m : d);
      }
      default:
        return E(ERR_NAME);
    }
  }
}

// ---------------- main ----------------
function formatValue(v: Val): string {
  if (v.t === 'n') return String(v.v === 0 ? 0 : v.v);
  if (v.t === 's') return JSON.stringify(v.v);
  if (v.t === 'b') return v.v ? 'TRUE' : 'FALSE';
  if (v.t === 'e') return v.v;
  return '0'; // blank
}
for (const id of readdirSync(I).sort()) {
  const text = readFileSync(join(I, id, 'workbook.txt'), 'utf8');
  const wb = new Workbook();
  const order: string[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const ref = line.slice(0, tab);
    const content = line.slice(tab + 1);
    const cell: Cell = { raw: content, formula: content.startsWith('=') };
    if (cell.formula) {
      cell.ast = new Parser(tokenize(content.slice(1))).parseExpr();
      order.push(ref);
    }
    wb.cells.set(ref, cell);
  }
  wb.markCircular();
  const lines = order.map((ref) => `${ref}\t${formatValue(wb.cellValue(ref.charCodeAt(0) - 65, parseInt(ref.slice(1), 10)))}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'values.txt'), lines.length ? lines.join('\n') + '\n' : '');
}
