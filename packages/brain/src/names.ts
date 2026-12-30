/**
 * Other names of a page: short forms of standard names, and the code of a document. Links
 * and the dream crosslink step use them to find a page by the name people write.
 */

const ISSUERS = "ETSI|CENELEC|CEN|UNI|CEI|DIN|BS|NF|ÖNORM|EN|ISO\\/IEC|ISO|IEC|IEEE|ANSI|NIST";
/** Issuing bodies written before a standard code: "ETSI EN 319 522-2" is also cited as "EN 319 522-2". */
const ISSUER = new RegExp(`^(?:${ISSUERS})\\s+(?=\\p{Lu})`, "u");

/**
 * Short forms of a standard name, without its issuing bodies: "UNI EN ISO 9001" →
 * "EN ISO 9001", "ISO 9001". A short form must still start with a capital letter and
 * contain a number, so "ISO/IEC 27001" gives no "27001".
 */
export function shortForms(name: string): string[] {
  const out: string[] = [];
  let n = name.trim();
  for (let m = ISSUER.exec(n); m; m = ISSUER.exec(n)) {
    n = n.slice(m[0].length);
    if (/\d/.test(n)) out.push(n);
  }
  return out;
}

/** Short words that may join the parts of a name: "Banca di Roma", "Rossi & Figli". */
const NAME_JOINERS = new Set(["di", "del", "della", "dei", "de", "da", "van", "von", "&"]);
/** Legal forms after a company name: they end the name and are left out (their dots split differently in full-text). */
const LEGAL_FORM = /^(?:s\.?p\.?a\.?|s\.?r\.?l\.?s?|s\.?n\.?c\.?|s\.?a\.?s\.?|s\.?c\.?a\.?r\.?l\.?|inc\.?|ltd\.?|llc|gmbh|ag|sa|plc|co\.?)$/i;
const MAX_NAMES = 4;
const MAX_NAME_WORDS = 6;

/**
 * The proper names a query writes: runs of words with a capital letter, as in "Who is the
 * technical contact for Alpi Sanità S.p.A.?" → ["Alpi Sanità"]. The first word of the query
 * alone is not a name ("Chi", "Quante", "Who"); two capitalized words at the start are.
 * Search uses them as phrases: a document that writes the name is the answer to a lookup more
 * often than one that only matches the meaning of the question.
 */
export function namesInQuery(q: string): string[] {
  const words = q
    .replace(/[«»"“”()[\]{}?!;:,]/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^['’]+|['’]+$/g, ""))
    .filter(Boolean);
  const out: string[] = [];
  let run: string[] = [];
  let start = 0;
  const flush = (i: number) => {
    while (run.length && NAME_JOINERS.has(run.at(-1)!.toLowerCase())) run.pop();
    const single = run.length === 1;
    const name = run.join(" ");
    if (run.length && !(single && start === 0) && name.replace(/\P{L}/gu, "").length >= 3 && !out.includes(name)) out.push(name);
    run = [];
    start = i + 1;
  };
  words.forEach((w, i) => {
    if (LEGAL_FORM.test(w)) return flush(i);
    const capital = /^\p{Lu}/u.test(w);
    const joiner = run.length > 0 && NAME_JOINERS.has(w.toLowerCase());
    if ((capital || joiner) && run.length < MAX_NAME_WORDS && !/\.\p{L}/u.test(w)) {
      if (!run.length) start = i;
      run.push(w.replace(/\.$/, ""));
    } else flush(i);
  });
  flush(words.length);
  return out.slice(0, MAX_NAMES);
}

/** A code: capital letters (words like "EN", "ISO/IEC", "RFC"), then numbers: "EN 319 522-4-2", "RFC 2045". */
const CODE = /^\p{Lu}[\p{Lu}/&.]*(?:\s\p{Lu}[\p{Lu}/&.]*)*\s?\d[\p{N}.\-:/ ]*$/u;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The issuing body is looked for at the start of the text only: the cover of the document. */
const CODE_TEXT = 20_000;

/**
 * The code of a document whose title starts with it ("EN 319 522-2 - V1.2.1 - Electronic …"
 * → "EN 319 522-2"). When the text writes an issuing body before the code ("ETSI EN 319
 * 522-2"), that form too; then the short forms of the code. Empty when the title has no code.
 * `text` is the body of the source page, for the compiler and the dream cycle alike.
 */
export function documentCodes(title: string, text: string): string[] {
  text = text.slice(0, CODE_TEXT);
  const parts = title.split(/(?<!\s)\s+[-–—]\s+/); // from the first space of a run only: linear time
  if (parts.length < 2) return [];
  const code = parts[0]!.trim();
  if (!CODE.test(code) || code.length > 40) return [];
  const out = [code];
  const body = escapeRe(code).replace(/\s+/g, "\\s+");
  const m = new RegExp(`(?<![\\p{L}\\p{N}])(${ISSUERS})\\s+${body}(?![\\p{L}\\p{N}]|-\\p{N})`, "u").exec(text);
  if (m && !code.startsWith(`${m[1]} `)) out.push(`${m[1]} ${code}`);
  out.push(...shortForms(code));
  return [...new Set(out)];
}
