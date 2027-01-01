/**
 * Process pages (type `process`): a procedure in numbered steps, after the stage contracts of the
 * Interpretable Context Methodology (ICM, arXiv 2603.16021). Each step declares what it reads,
 * what it produces and when it is done, so an agent loads only the inputs of the step it runs:
 *
 *   ## 1. Raccolta dati
 *   - Input: [[Acme]], [[Checklist onboarding#Documenti]]
 *   - Output: scheda cliente compilata
 *   - Fatto quando: la scheda ha referente e contratto
 *
 * A step is a level-2 heading that starts with its number ("1.", "2)", "Passo 3 —"). The keys are
 * Input / Output / Fatto quando; "Fatto quando" is also read in the languages of the web app (Done
 * when, Terminé quand, Fertig wenn, Terminado cuando, Concluído quando). An input is a wikilink; its
 * anchor names the section to read.
 */
import { extractWikilinks, sections } from "./markdown.ts";

export const PROCESS_TYPE = "process";

export interface ProcessInput {
  /** Title or id of the page. */
  target: string;
  /** Section to read, from the anchor of the link; null: the whole page within the budget. */
  section: string | null;
}

export interface ProcessStep {
  n: number;
  title: string;
  /** Section id of the step heading, for citations. */
  sectionId: string;
  /** Markdown of the step, heading included, up to the next heading of level 1 or 2. */
  text: string;
  inputs: ProcessInput[];
  /** False when the step has no "Input:" line (an explicit "Input: nessuno" is true). */
  declaresInputs: boolean;
  output: string | null;
  done: string | null;
}

const STEP = /^(?:passo|step|fase)?\s*(\d{1,3})\s*[.):\-—–]\s*(.+)$/i;
const field = (names: string) => new RegExp(`^[ \\t]*(?:[-*+][ \\t]+)?(?:\\*\\*|__)?(?:${names})(?:\\*\\*|__)?[ \\t]*:(?:\\*\\*|__)?[ \\t]*(.*)$`, "im");
const INPUT = field("input|inputs|ingressi");
const OUTPUT = field("output|outputs|uscita|risultato");
// the Italian key, its translations in the template of the web app, and a few synonyms
const DONE = field("fatto quando|done when|terminé quand|fertig wenn|terminado cuando|concluído quando|completato quando|verifica");

export const isProcess = (type: string) => type.split("/")[0] === PROCESS_TYPE;

/** Value of the "Input:" line; when nothing follows the key, the indented list under it. */
function inputsOf(text: string): string | null {
  const m = INPUT.exec(text);
  if (!m) return null;
  if (m[1]!.trim()) return m[1]!;
  const indent = /^[ \t]*/.exec(m[0])![0].length;
  const nested: string[] = [];
  for (const line of text.slice(m.index + m[0].length + 1).split("\n")) {
    if (!line.trim() || /^[ \t]*/.exec(line)![0].length <= indent) break;
    nested.push(line);
  }
  return nested.join("\n");
}

export function parseProcess(body: string): ProcessStep[] {
  const secs = sections(body);
  const steps: ProcessStep[] = [];
  // where the step of each section ends: the next heading of level 1 or 2
  const ends = new Array<number>(secs.length);
  for (let i = secs.length - 1, end = body.length; i >= 0; i--) {
    ends[i] = end;
    if (secs[i]!.level >= 1 && secs[i]!.level <= 2) end = secs[i]!.headingStart;
  }
  secs.forEach((s, i) => {
    if (s.level !== 2) return;
    const m = STEP.exec(s.title.trim());
    if (!m) return;
    const text = body.slice(s.headingStart, ends[i]).trimEnd();
    const inputLine = inputsOf(text);
    const value = (re: RegExp) => re.exec(text)?.[1]?.trim() || null;
    steps.push({
      n: Number(m[1]),
      title: m[2]!.trim(),
      sectionId: s.id,
      text,
      inputs: inputLine === null ? [] : extractWikilinks(inputLine).map((l) => ({ target: l.target, section: l.anchor })),
      declaresInputs: inputLine !== null,
      output: value(OUTPUT),
      done: value(DONE),
    });
  });
  return steps;
}

/** What a process page lacks for an agent to run it: one line per problem, empty when complete. */
export function processProblems(steps: ProcessStep[]): string[] {
  if (!steps.length) return ["nessun passo numerato (## 1. Titolo)"];
  const out: string[] = [];
  steps.forEach((s, i) => {
    if (s.n !== i + 1) out.push(`passo ${s.n}: numero fuori sequenza (atteso ${i + 1})`);
    const missing = [!s.declaresInputs && "Input", !s.output && "Output", !s.done && "Fatto quando"].filter(Boolean);
    if (missing.length) out.push(`passo ${s.n}: manca ${missing.map((x) => `«${x}»`).join(", ")}`);
  });
  return out;
}
