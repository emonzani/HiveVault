import { describe, expect, it } from "vitest";
import { parseProcess, processProblems } from "../src/index.ts";

const BODY = `# Onboarding cliente

Scopo: attivare un nuovo cliente.

## 1. Raccolta dati
- Input: [[Acme]], [[Checklist onboarding#Documenti]]
- Output: scheda cliente compilata
- Fatto quando: la scheda ha referente e contratto

Chiedi i dati al commerciale.

### Nota
Il commerciale risponde entro due giorni.

## 2) Contratto
- **Input:** nessuno
- Output: contratto firmato
- Done when: the contract is in the archive

## Allegati
Non è un passo.
`;

describe("process pages", () => {
  it("reads numbered steps with inputs, output and end condition", () => {
    const steps = parseProcess(BODY);
    expect(steps.map((s) => [s.n, s.title])).toEqual([
      [1, "Raccolta dati"],
      [2, "Contratto"],
    ]);
    expect(steps[0]!.inputs).toEqual([
      { target: "Acme", section: null },
      { target: "Checklist onboarding", section: "Documenti" },
    ]);
    expect(steps[0]!).toMatchObject({ sectionId: "1-raccolta-dati", output: "scheda cliente compilata", done: "la scheda ha referente e contratto" });
    // a step includes its subsections and stops at the next level-2 heading
    expect(steps[0]!.text).toContain("Il commerciale risponde entro due giorni.");
    expect(steps[0]!.text).not.toContain("Contratto");
    expect(steps[1]!).toMatchObject({ inputs: [], declaresInputs: true, done: "the contract is in the archive" });
    expect(steps[1]!.text).not.toContain("Allegati");
    expect(processProblems(steps)).toEqual([]);
  });

  it("lists what a step lacks", () => {
    expect(processProblems(parseProcess("# Vuota\n\nSolo testo."))).toEqual(["nessun passo numerato (## 1. Titolo)"]);
    const steps = parseProcess("## 1. Primo\n- Output: x\n\n## 3. Terzo\n- Input: [[A]]\n- Output: y\n- Fatto quando: z\n");
    expect(processProblems(steps)).toEqual(["passo 1: manca «Input», «Fatto quando»", "passo 3: numero fuori sequenza (atteso 2)"]);
  });
});
