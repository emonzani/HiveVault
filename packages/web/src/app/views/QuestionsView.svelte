<script lang="ts">
  // Pinned questions: the questions of this person with the last answer. Each sentence
  // links its sources and says when one of them changed after the answer.
  import Button from "../../components/Button.svelte";
  import VaultFilter from "../../components/VaultFilter.svelte";
  import { api } from "../../lib/api.ts";
  import { when } from "../../lib/format.ts";
  import { session } from "../../lib/session.svelte.ts";
  import { target, ui } from "../../lib/ui.svelte.ts";
  import { ws } from "../../lib/workspace.svelte.ts";
  import { t } from "../../lib/i18n.ts";

  interface Cite {
    id: string;
    kind: "page" | "source";
    part: string | null;
    title: string;
  }
  interface Question {
    id: string;
    question: string;
    vaults: string[];
    status: "waiting" | "answered" | "unknown" | "failed";
    createdAt: string;
    checkedAt: string | null;
    answeredAt: string | null;
    changedAt: string | null;
    sentences: { text: string | null; state: "current" | "changed" | "withdrawn"; cites: Cite[] }[];
  }

  let data = $state<{ max: number; questions: Question[] } | null>(null);
  let error = $state("");
  let text = $state("");
  let vaults = $state<string[]>([]);
  let busy = $state(false);

  async function load() {
    try {
      data = await api.get<NonNullable<typeof data>>("/api/me/questions");
      error = "";
    } catch (e) {
      error = (e as Error).message;
    }
  }
  $effect(() => void load());
  // the first answer comes after the question: the list looks for it while one is missing
  const waiting = $derived(!!data?.questions.some((x) => x.status === "waiting"));
  $effect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void (document.visibilityState === "visible" && load()), 10_000);
    return () => clearInterval(timer);
  });

  const full = $derived(!!data && data.questions.length >= data.max);

  async function pin(e: SubmitEvent) {
    e.preventDefault();
    if (text.trim().length < 3 || busy) return;
    busy = true;
    try {
      await api.post("/api/me/questions", { question: text.trim(), ...(vaults.length ? { vaults: [...vaults] } : {}) });
      text = "";
      vaults = [];
      await load();
    } catch (err) {
      ui.toast((err as Error).message, "error");
    } finally {
      busy = false;
    }
  }

  async function unpin(x: Question) {
    if (!confirm(t("Togliere la domanda «{question}»? Viene eliminata anche la risposta.", { question: x.question }))) return;
    try {
      await api.del(`/api/me/questions/${encodeURIComponent(x.id)}`);
      await load();
    } catch (err) {
      ui.toast((err as Error).message, "error");
    }
  }

  const chunkOf = (c: Cite) => (c.part ? `${c.id}:${c.part.slice(1)}` : undefined);
  const href = (c: Cite) => (c.kind === "page" ? `#/p/${encodeURIComponent(c.id)}` : `#/sorgente/${encodeURIComponent(c.id)}${c.part ? `/${encodeURIComponent(chunkOf(c)!)}` : ""}`);
  function open(e: MouseEvent, c: Cite) {
    e.preventDefault();
    const chunk = chunkOf(c);
    ws.open(c.kind === "page" ? { kind: "page", id: c.id } : { kind: "source", id: c.id, ...(chunk ? { chunk } : {}) }, target(e));
  }
</script>

<div class="qv">
  <div class="col">
    <header>
      <h1>{t("Domande fissate")}</h1>
      <p class="lead">{t("Fissa una domanda che ti fai spesso. Il modello locale risponde con le pagine che puoi leggere e cita la fonte di ogni frase. Ogni notte il server controlla le fonti e, se sono cambiate, risponde di nuovo. I contenuti «personale» non vengono mai usati.")}</p>
    </header>

    <form onsubmit={pin} aria-label={t("Nuova domanda")}>
      <label class="field">
        <span>{t("Domanda")}</span>
        <input class="input" bind:value={text} maxlength="500" placeholder={t("Per esempio: qual è lo stato del contratto con Alfa?")} disabled={full} />
      </label>
      <div class="row">
        <VaultFilter bind:selected={vaults} vaults={session.vaults} />
        <Button variant="primary" type="submit" {busy} disabled={busy || full || text.trim().length < 3}>{t("Fissa la domanda")}</Button>
      </div>
      {#if full}<p class="dim">{t("Hai raggiunto il limite di {max} domande. Togline una per aggiungerne un'altra.", { max: data!.max })}</p>{/if}
    </form>

    {#if error}<p class="notice error">{error}</p>{/if}
    {#if !data && !error}
      <span class="skeleton" style="height:8rem"></span>
    {:else if data && !data.questions.length}
      <div class="empty"><h2>{t("Nessuna domanda fissata")}</h2><p>{t("La prima risposta arriva pochi minuti dopo, quando il modello locale è libero.")}</p></div>
    {:else if data}
      <ul class="list" aria-label={t("Domande fissate")}>
        {#each data.questions as x (x.id)}
          <li class="q">
            <div class="head">
              <h2>{x.question}</h2>
              <Button size="sm" variant="quiet" onclick={() => unpin(x)} aria-label={t("Togli la domanda «{question}»", { question: x.question })}>{t("Togli")}</Button>
            </div>
            {#if x.status === "waiting"}
              <p class="dim">{t("In attesa della prima risposta.")}</p>
            {:else if x.status === "failed"}
              <p class="dim">{t("La risposta non è riuscita. Il server riprova la prossima notte.")}</p>
            {:else if !x.sentences.length}
              <p>{t("La memoria non ha una risposta a questa domanda.")}</p>
            {:else}
              <ul class="answer">
                {#each x.sentences as s, i (i)}
                  <li class={s.state}>
                    {#if s.state === "withdrawn"}
                      <span class="dim">{t("Frase nascosta: la fonte è stata ritirata o non puoi più leggerla.")}</span>
                    {:else}
                      <span>{s.text}</span>
                      {#if s.state === "changed"}<span class="old" title={t("La fonte è cambiata dopo questa risposta.")}>{t("Superata")}</span>{/if}
                      {#each s.cites as c (c.id + (c.part ?? ""))}<a class="cite" href={href(c)} onclick={(e) => open(e, c)}>{c.title}</a>{/each}
                    {/if}
                  </li>
                {/each}
              </ul>
            {/if}
            <p class="dim meta">
              {#if x.vaults.length}<span>{t("Cerca in: {vaults}", { vaults: x.vaults.map((v) => session.vaultName(v)).join(", ") })}</span>{/if}
              {#if x.answeredAt}<span>{t("Risposta di {when}", { when: when(x.answeredAt) })}</span>{/if}
              {#if x.changedAt}<span>{t("Cambiata {when}", { when: when(x.changedAt) })}</span>{/if}
            </p>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</div>

<style>
  .qv {
    overflow-y: auto;
    min-height: 0;
    padding: 2rem 2rem 5rem;
  }
  .col {
    max-width: 58rem;
    margin: 0 auto;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1.5rem;
  }
  header,
  form {
    display: grid;
    gap: 0.6rem;
  }
  h1 {
    font-size: var(--fs-2xl);
  }
  h2 {
    font-size: var(--fs-md);
    overflow-wrap: anywhere;
  }
  .lead {
    color: var(--text-muted);
    max-width: 68ch;
  }
  .row,
  .head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.6rem;
  }
  .head {
    flex-wrap: nowrap;
    align-items: start;
  }
  .list,
  .answer {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.9rem;
  }
  .answer {
    gap: 0.45rem;
  }
  .q {
    display: grid;
    gap: 0.6rem;
    padding: 1rem 1.1rem;
    background: var(--ink-1);
    border: 1px solid var(--line);
    border-radius: var(--r-panel);
  }
  .answer li {
    overflow-wrap: anywhere;
  }
  .old {
    margin-left: 0.4rem;
    padding: 0.05rem 0.4rem;
    border-radius: var(--r-xs);
    background: var(--alert-soft);
    color: var(--alert-ink);
    font-size: var(--fs-xs);
  }
  .cite {
    margin-left: 0.4rem;
    font-size: var(--fs-xs);
    color: var(--link);
    text-decoration: underline;
  }
  .dim {
    color: var(--text-dim);
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0 1rem;
    font-size: var(--fs-xs);
  }
  @media (max-width: 760px) {
    .qv {
      padding: 1.25rem 1rem 4rem;
    }
  }
</style>
