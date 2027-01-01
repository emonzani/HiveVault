/**
 * The words of a question for the full-text branches of the search.
 *
 * `websearch_to_tsquery` asks for every word in the same chunk. A question also holds words that no
 * document answers with ("quando", "quali", "who"): most are not stop words for Postgres.
 */

const fold = (w: string) => w.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const set = (s: string) => new Set(s.split(/\s+/));

/** Words that ask. They are taken out of every full-text query that is not in quotes. */
const ASKING = set(
  "chi che cosa cos come quando quanto quanta quanti quante quale quali qual dove perche " +
    "who whom whose what which when where why how",
);
/** Words of a question, or of any text, that say nothing of its subject: they never count as a match by themselves. */
const EMPTY = set(
  "il lo la i gli le un uno una l d dell all dall nell sull quell di a da in con su per tra fra del dello della dei degli delle al allo alla ai agli alle dal dallo dalla dai dagli dalle " +
    "nel nello nella nei negli nelle sul sullo sulla sui sugli sulle e ed o od ma se non si ci vi ne mi ti c m t s " +
    "sono sei siamo siete essere stato stata stati state era erano sara saranno ho hai ha abbiamo avete hanno avere aveva avevano " +
    "devo devi deve dobbiamo dovete devono posso puoi puo possiamo potete possono bisogna questo questa questi queste quello quella quelli quelle " +
    "nostro nostra nostri nostre vostro vostra vostri vostre suo sua suoi sue loro mio mia miei mie anche piu meno gia ancora poi entro fino " +
    "the an of to for on at by from with and or is are was were be been do does did has have had can could should must will would " +
    "this that these those our your their its it we you they he she my me us there any some",
);

/** Quotes, "-word" and OR: the caller writes the query syntax, which is kept as it is. */
const SYNTAX = /"|(?:^|\s)-\S|\sOR\s/;
const WORD = /[\p{L}\p{N}]+(?:[-._/@][\p{L}\p{N}]+)*/gu;
const MAX_WORDS = 12;

/** "WHO", "CHE" in capitals are acronyms, not questions. */
const asks = (w: string) => ASKING.has(fold(w)) && !/^\p{Lu}{2,}$/u.test(w);

/** The query without the words that ask. Unchanged when nothing else is left, or when it uses the query syntax. */
export function ftsText(q: string): string {
  if (SYNTAX.test(q)) return q;
  const out = q.replace(WORD, (w) => (asks(w) ? " " : w));
  return /[\p{L}\p{N}]/u.test(out) ? out : q;
}

/** The words that can match one by one. Empty when there are not at least two: then all the words are enough. */
export function looseWords(q: string): string[] {
  if (SYNTAX.test(q)) return [];
  const out = new Map<string, string>();
  for (const [w] of q.matchAll(WORD)) {
    const f = fold(w);
    if (f.length < 2 || asks(w) || EMPTY.has(f) || out.has(f)) continue;
    out.set(f, w);
    if (out.size === MAX_WORDS) break;
  }
  return out.size > 1 ? [...out.values()] : [];
}
