<script lang="ts">
  // Why a question does not find a page: the place of the page after each step of the
  // search, or the reason it is not there. The rights are the ones of the administrator who asks.
  import Button from "../../../components/Button.svelte";
  import Explain from "../../../components/Explain.svelte";
  import { api } from "../../../lib/api.ts";
  import { EXPLAIN_ADMIN } from "../../../lib/explain.ts";
  import { intlLocale, t } from "../../../lib/i18n.ts";

  type Reason =
    | "missing_words" | "words_apart" | "beyond_candidates" | "one_word" | "not_needed" | "already_found" | "few_words" | "no_index" | "model_down"
    | "no_vectors" | "other_model" | "too_far" | "no_name" | "name_missing" | "not_a_page" | "title_differs";
  interface Diagnosis {
    target: { id: string; kind: "page" | "source"; title: string };
    outcome: "returned" | "limit" | "budget" | "fusion_limit" | "no_branch" | "vault_filter" | "type_filter" | "source_filter";
    position: number | null;
    limit: number;
    branches: { name: "words" | "some_words" | "vector" | "names" | "titles"; position: number | null; of: number; reason: Reason | null; detail: string[] }[];
    fusion: { part: number | null; parts: number; kept: number; score: number | null; base: number | null; factors: { name: "page" | "title" | "name"; value: number }[] };
    rerank: { asked: boolean; applied: boolean; before: number | null; after: number | null; top: number };
    vectors: { parts: number; ready: number; otherModel: number };
    degraded: string[];
  }

  let query = $state("");
  let page = $state("");
  let as = $state<"app" | "agent">("app");
  let d = $state<Diagnosis | null>(null);
  let error = $state("");
  let busy = $state(false);

  async function run(e: SubmitEvent) {
    e.preventDefault();
    if (!query.trim() || !page.trim() || busy) return;
    busy = true;
    error = "";
    d = null;
    try {
      // the address of a page works too: its id is the part after #/p/ or #/sorgente/
      const id = /#\/(?:p|sorgente)\/([^/?\s]+)/.exec(page)?.[1];
      d = await api.post<Diagnosis>("/api/admin/search/diagnose", { query: query.trim(), target: id ? decodeURIComponent(id) : page.trim(), as });
    } catch (err) {
      error = (err as Error).message;
    } finally {
      busy = false;
    }
  }

  const BRANCH = { words: t("Tutte le parole"), some_words: t("Alcune parole"), vector: t("Significato (vettori)"), names: t("Nomi propri"), titles: t("Titoli e altri nomi") };
  const FACTOR = { page: t("pagina compilata"), title: t("titolo simile"), name: t("nome proprio") };
  const num = (n: number, digits: number) => n.toLocaleString(intlLocale, { maximumFractionDigits: digits });

  function why(reason: Reason, detail: string[]): string {
    const list = detail.join(", ");
    switch (reason) {
      case "missing_words": return t("La pagina non contiene: {list}", { list });
      case "words_apart": return t("Le parole ci sono, ma in parti diverse della pagina");
      case "beyond_candidates": return t("Corrisponde, ma dopo l'ultimo candidato del ramo");
      case "one_word": return t("Serve una domanda di almeno due parole");
      case "not_needed": return t("Ramo non usato: abbastanza testi contengono tutte le parole");
      case "already_found": return t("Già trovata con tutte le parole");
      case "few_words": return list ? t("Le parole presenti pesano troppo poco. Mancano: {list}", { list }) : t("Le parole presenti pesano troppo poco");
      case "no_index": return t("Il vault non ha un indice dei vettori");
      case "model_down": return t("Il modello di embedding non ha risposto");
      case "no_vectors": return t("I vettori della pagina non sono ancora calcolati");
      case "other_model": return t("I vettori della pagina vengono da un altro modello");
      case "too_far": return t("Somiglianza {a}, sotto il minimo di {b}", { a: detail[0] ?? "", b: detail[1] ?? "" });
      case "no_name": return t("La domanda non contiene nomi propri");
      case "name_missing": return t("La pagina non contiene il nome: {list}", { list });
      case "not_a_page": return t("I documenti non hanno un ramo dei titoli");
      case "title_differs": return t("Il titolo non somiglia alla domanda");
    }
  }

  function verdict(x: Diagnosis): string {
    switch (x.outcome) {
      case "returned": return t("La ricerca la restituisce in posizione {position}.", { position: x.position });
      case "limit": return t("È in posizione {position}, oltre il limite di {limit} risultati.", { position: x.position, limit: x.limit });
      case "budget": return t("È in posizione {position}, ma i risultati prima di lei esauriscono il budget di token.", { position: x.position });
      case "fusion_limit": return t("Un ramo la trova, ma dopo la fusione la sua parte migliore è in posizione {part}: passano solo le prime {kept}.", { part: x.fusion.part, kept: x.fusion.kept });
      case "no_branch": return t("Nessun ramo della ricerca la trova.");
      case "vault_filter": return t("È in un vault escluso dalla ricerca.");
      case "type_filter": return t("Il suo tipo è escluso dalla ricerca.");
      case "source_filter": return t("La ricerca esclude i documenti.");
    }
  }
</script>

<div class="adm">
  <header class="adm-head">
    <div>
      <p class="eyebrow you">{t("Console")}</p>
      <h1>{t("Diagnosi ricerca")}</h1>
      <p>{t("Scrivi una domanda e la pagina che ti aspettavi. Vedi in quale passaggio la pagina si perde o scende. Valgono i tuoi permessi: una pagina che non puoi leggere risulta non trovata.")}</p>
    </div>
  </header>
  <Explain id="admin-diagnosi" text={EXPLAIN_ADMIN["diagnosi"]!} />

  <form class="adm-card" onsubmit={run} aria-label={t("Diagnosi ricerca")}>
    <label class="field"><span>{t("Domanda")}</span><input class="input" bind:value={query} maxlength="1000" /></label>
    <label class="field"><span>{t("Pagina attesa (titolo, id o indirizzo)")}</span><input class="input" bind:value={page} maxlength="300" /></label>
    <label class="field">
      <span>{t("Come cerca")}</span>
      <select class="input" bind:value={as}>
        <option value="app">{t("La pagina «Cerca» (50 risultati, senza reranker)")}</option>
        <option value="agent">{t("L'agente (8 risultati, con reranker e budget di token)")}</option>
      </select>
    </label>
    <div><Button variant="primary" type="submit" {busy} disabled={busy || !query.trim() || !page.trim()}>{t("Analizza")}</Button></div>
  </form>

  <div aria-live="polite">
    {#if error}<p class="notice error">{error}</p>{/if}
    {#if d}
      <section class="adm-card" aria-labelledby="dia-h">
        <h2 id="dia-h">{d.target.title}</h2>
        <p class="verdict">{verdict(d)}</p>
        {#if d.degraded.includes("vector")}<p class="notice">{t("Il modello di embedding non ha risposto: la ricerca ha usato solo le parole.")}</p>{/if}
        {#if d.degraded.includes("rerank")}<p class="notice">{t("Il reranker non ha risposto: vale l'ordine della fusione.")}</p>{/if}
        {#if d.branches.length}
          <div class="adm-scroll">
            <table class="adm-table">
              <thead><tr><th>{t("Ramo")}</th><th class="num">{t("Posizione")}</th><th>{t("Perché manca")}</th></tr></thead>
              <tbody>
                {#each d.branches as b (b.name)}
                  <tr>
                    <td>{BRANCH[b.name]}</td>
                    <td class="num">{b.position !== null ? t("{position} di {of}", { position: b.position, of: b.of }) : "—"}</td>
                    <td>{b.reason ? why(b.reason, b.detail) : ""}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
        <dl class="kv">
          <dt>{t("Vettori della pagina")}</dt>
          <dd>{t("{ready} di {parts} parti", { ready: d.vectors.ready, parts: d.vectors.parts })}{#if d.vectors.otherModel}&nbsp;· {t("{n} di un altro modello", { n: d.vectors.otherModel })}{/if}</dd>
          {#if d.fusion.score !== null && d.fusion.base !== null}
            <dt>{t("Punteggio dopo la fusione")}</dt>
            <dd>{num(d.fusion.base, 4)}{#each d.fusion.factors as f (f.name)}&nbsp;× {num(f.value, 2)} ({FACTOR[f.name]}){/each}&nbsp;= {num(d.fusion.score, 4)}</dd>
          {/if}
          <dt>{t("Posizione dopo la fusione")}</dt>
          <dd>{d.rerank.before ?? "—"}</dd>
          <dt>{t("Posizione dopo il reranker")}</dt>
          <dd>
            {#if !d.rerank.asked}{t("questa ricerca non lo usa")}
            {:else if d.rerank.applied}{d.rerank.after}
            {:else if d.rerank.before !== null && d.rerank.before > d.rerank.top}{t("non valutata: legge solo le prime {top}", { top: d.rerank.top })}
            {:else}—{/if}
          </dd>
        </dl>
      </section>
    {/if}
  </div>
</div>

<style>
  form {
    display: grid;
    gap: 0.8rem;
  }
  section {
    display: grid;
    gap: 0.8rem;
  }
  h2 {
    overflow-wrap: anywhere;
  }
  .verdict {
    font-weight: 600;
  }
</style>
