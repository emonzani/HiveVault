/**
 * Aho-Corasick over the names of the link targets (M11). The crosslink used to build one
 * regular expression with every name of the vault for every page: its cost grew as pages ×
 * names. The automaton is built once per pass and finds every name in one scan of a page.
 *
 * Matching is on lower-case text, at the same positions as the original: `lower` leaves as they
 * are the few Unicode letters whose lower case has another length.
 */

/** A letter, a digit or "_": a name inside a longer word is not a mention. */
const WORD = /[\p{L}\p{N}_]/u;

interface Node {
  next: Map<string, number>;
  fail: number;
  /** Patterns that end here (indexes), the longest first. */
  out: number[];
}

export interface Match {
  start: number;
  /** Index of the pattern. */
  pattern: number;
  length: number;
}

export class NameAutomaton {
  private readonly nodes: Node[] = [{ next: new Map(), fail: 0, out: [] }];
  readonly lengths: number[];

  constructor(patterns: string[]) {
    this.lengths = patterns.map((p) => p.length);
    patterns.forEach((p, i) => {
      let n = 0;
      // UTF-16 units, as the scan of the text: the positions stay the positions of the string
      const lp = NameAutomaton.lower(p);
      for (let k = 0; k < lp.length; k++) {
        const ch = lp[k]!;
        let c = this.nodes[n]!.next.get(ch);
        if (c === undefined) {
          c = this.nodes.push({ next: new Map(), fail: 0, out: [] }) - 1;
          this.nodes[n]!.next.set(ch, c);
        }
        n = c;
      }
      this.nodes[n]!.out.push(i);
    });
    // failure links, breadth first; outputs of the failure node join the node's own
    const queue: number[] = [];
    for (const c of this.nodes[0]!.next.values()) queue.push(c);
    for (let h = 0; h < queue.length; h++) {
      const n = queue[h]!;
      for (const [ch, c] of this.nodes[n]!.next) {
        let f = this.nodes[n]!.fail;
        while (f && !this.nodes[f]!.next.has(ch)) f = this.nodes[f]!.fail;
        const g = this.nodes[f]!.next.get(ch);
        this.nodes[c]!.fail = g !== undefined && g !== c ? g : 0;
        this.nodes[c]!.out.push(...this.nodes[this.nodes[c]!.fail]!.out);
        queue.push(c);
      }
    }
    for (const n of this.nodes) n.out.sort((a, b) => this.lengths[b]! - this.lengths[a]!);
  }

  /** Lower case of `text` with the same length. */
  static lower(text: string): string {
    const l = text.toLowerCase();
    if (l.length === text.length) return l;
    return Array.from(text, (c) => {
      const x = c.toLowerCase();
      return x.length === c.length ? x : c;
    }).join("");
  }

  /**
   * The occurrences of the patterns as whole words, left to right and without overlaps, the
   * longest pattern first at one position. `allowed` leaves patterns out. The memory is four bytes
   * per character of the text, whatever the number of occurrences: names that contain each other
   * ("aaaaa", "aaaaaa", …) on a long run of the same letter would give hundreds of millions.
   */
  words(lowerText: string, allowed: (pattern: number) => boolean = () => true): Match[] {
    /** Longest pattern that starts at each position, plus one; 0 = none. */
    const best = new Int32Array(lowerText.length);
    let n = 0;
    for (let i = 0; i < lowerText.length; i++) {
      const ch = lowerText[i]!;
      while (n && !this.nodes[n]!.next.has(ch)) n = this.nodes[n]!.fail;
      n = this.nodes[n]!.next.get(ch) ?? 0;
      const ends = this.nodes[n]!.out;
      if (!ends.length || WORD.test(lowerText[i + 1] ?? "")) continue;
      for (const p of ends) {
        const start = i + 1 - this.lengths[p]!;
        // a later end at the same start is a longer pattern; of equal ones the first stays
        const have = best[start]!;
        if (have && this.lengths[have - 1]! >= this.lengths[p]!) continue;
        if (!WORD.test(lowerText[start - 1] ?? "") && allowed(p)) best[start] = p + 1;
      }
    }
    const out: Match[] = [];
    for (let i = 0; i < best.length; i++) {
      if (!best[i]) continue;
      const pattern = best[i]! - 1;
      const length = this.lengths[pattern]!;
      out.push({ start: i, pattern, length });
      i += length - 1;
    }
    return out;
  }
}
