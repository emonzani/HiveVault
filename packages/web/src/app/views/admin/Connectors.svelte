<script lang="ts">
  // Connectors (migration 021): a mailbox (IMAP) or a file share (WebDAV, as Nextcloud) read at
  // an interval into a vault. The password goes to the server and never comes back; a removal
  // of more than a fifth of the vault waits for a confirmation here.
  import Explain from "../../../components/Explain.svelte";
  import { EXPLAIN_ADMIN } from "../../../lib/explain.ts";
  import Button from "../../../components/Button.svelte";
  import { api, request } from "../../../lib/api.ts";
  import type { AdminVault } from "../../../lib/admin.ts";
  import { CLASSIFICATIONS, nf, valueLabel, when } from "../../../lib/format.ts";
  import { ui } from "../../../lib/ui.svelte.ts";
  import { t } from "../../../lib/i18n.ts";

  interface Connector {
    id: string;
    vaultId: string;
    kind: "imap" | "webdav" | "smb";
    name: string;
    url: string;
    username: string;
    folders: string[];
    classification: number;
    intervalMinutes: number;
    maxFileBytes: number;
    removeMissing: boolean;
    status: "active" | "paused";
    stats: { stored?: number; duplicates?: number; skipped?: number; errors?: number; replaced?: number; gone?: number; removed?: number; goneHeld?: number; nextRunAt?: string | null };
    error: string | null;
    lastRunAt: string | null;
  }

  let list = $state<Connector[] | null>(null);
  let vaults = $state<AdminVault[]>([]);
  let error = $state("");
  let creating = $state(false);
  let busy = $state("");
  const blank = () => ({ vaultId: "", kind: "imap" as "imap" | "webdav" | "smb", name: "", url: "", username: "", password: "", folders: "", classification: "", intervalMinutes: 60, maxFileMb: 200, removeMissing: false });
  let nc = $state(blank());

  async function load() {
    try {
      list = await api.get<Connector[]>("/api/admin/connectors");
    } catch (e) {
      error = (e as Error).message;
    }
  }
  $effect(() => {
    void load();
    api.get<AdminVault[]>("/api/admin/vaults").then((v) => (vaults = v), () => {});
  });

  const folders = (s: string) => s.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
  const host = (u: string) => {
    try {
      return new URL(u).host;
    } catch {
      return u;
    }
  };
  const KIND_LABEL = { imap: "IMAP", webdav: "WebDAV", smb: "SMB" } as const;
  const PLACEHOLDER = { imap: "imaps://posta.azienda.lan", webdav: "https://cloud.azienda.lan/remote.php/dav/files/utente/Contratti/", smb: "smb://nas.azienda.lan/dati/Contratti" } as const;
  const vaultName = (id: string) => vaults.find((v) => v.id === id)?.name ?? id;

  async function create() {
    busy = "create";
    try {
      await api.post("/api/admin/connectors", {
        vaultId: nc.vaultId,
        kind: nc.kind,
        name: nc.name.trim(),
        url: nc.url.trim(),
        username: nc.username,
        password: nc.password,
        ...(nc.kind === "imap" ? { folders: folders(nc.folders) } : { removeMissing: nc.removeMissing }),
        ...(nc.classification !== "" ? { classification: Number(nc.classification) } : {}),
        intervalMinutes: nc.intervalMinutes,
        maxFileMb: nc.maxFileMb,
      });
      ui.toast(t("Connettore creato: la prima lettura parte subito."), "ok");
      creating = false;
      nc = blank();
      await load();
    } catch (e) {
      ui.toast((e as Error).message, "error");
    } finally {
      busy = "";
    }
  }

  async function act(c: Connector, action: "run" | "pause" | "resume" | "delete" | "remove") {
    if (action === "delete" && !confirm(t("Eliminare il connettore? I documenti già letti restano nel vault."))) return;
    if (action === "remove" && !confirm(t("Togliere {held} documenti dal vault? Prima viene salvato un punto di ripristino.", { held: nf.format(c.stats.goneHeld ?? 0) }))) return;
    busy = c.id + action;
    try {
      if (action === "run") await api.post(`/api/admin/connectors/${c.id}/run`);
      else if (action === "delete") await request("DELETE", `/api/admin/connectors/${c.id}`);
      else if (action === "remove") {
        const r = await api.post<{ removed: number }>(`/api/admin/connectors/${c.id}/remove-missing`, { confirm: true });
        ui.toast(t("Documenti tolti dal vault: {removed}.", { removed: nf.format(r.removed) }), "ok");
      } else await request("PATCH", `/api/admin/connectors/${c.id}`, { status: action === "pause" ? "paused" : "active" });
      await load();
    } catch (e) {
      ui.toast((e as Error).message, "error");
    } finally {
      busy = "";
    }
  }

  // --- edit: everything except the kind, the address and the vault ---------------------------
  let ec = $state<{ id: string; kind: "imap" | "webdav" | "smb"; name: string; username: string; password: string; folders: string; classification: number; intervalMinutes: number; maxFileMb: number; removeMissing: boolean } | null>(null);
  const startEdit = (c: Connector) =>
    (ec = ec?.id === c.id ? null : {
      id: c.id,
      kind: c.kind,
      name: c.name,
      username: c.username,
      password: "",
      folders: c.folders.join(", "),
      classification: c.classification,
      intervalMinutes: c.intervalMinutes,
      maxFileMb: Math.round(c.maxFileBytes / 1024 ** 2),
      removeMissing: c.removeMissing,
    });
  async function saveEdit() {
    const e = ec!;
    busy = e.id + "save";
    try {
      await request("PATCH", `/api/admin/connectors/${e.id}`, {
        name: e.name.trim(),
        username: e.username,
        ...(e.password ? { password: e.password } : {}),
        ...(e.kind === "imap" ? { folders: folders(e.folders) } : { removeMissing: e.removeMissing }),
        classification: e.classification,
        intervalMinutes: e.intervalMinutes,
        maxFileMb: e.maxFileMb,
      });
      ui.toast(t("Connettore aggiornato."), "ok");
      ec = null;
      await load();
    } catch (err) {
      ui.toast((err as Error).message, "error");
    } finally {
      busy = "";
    }
  }
</script>

<div class="adm">
  <header class="adm-head">
    <div>
      <p class="eyebrow you">{t("Console")}</p>
      <h1>{t("Connettori")}</h1>
      <p>{t("Legge a intervalli una casella di posta (IMAP) o una cartella condivisa (WebDAV, per esempio Nextcloud, o SMB, per esempio un NAS) e carica i documenti in un vault. La password resta cifrata sul server.")}</p>
    </div>
    <Button variant="primary" onclick={() => (creating = !creating)}>{t("Nuovo connettore")}</Button>
  </header>
  <Explain id="admin-connettori" text={EXPLAIN_ADMIN["connettori"]!} />

  {#if creating}
    <form class="adm-card" onsubmit={(e) => (e.preventDefault(), create())}>
      <h2>{t("Nuovo connettore")}</h2>
      <div class="adm-form">
        <label class="field"><span class="label">{t("Tipo")}</span>
          <select class="input" bind:value={nc.kind}><option value="imap">{t("Posta (IMAP)")}</option><option value="webdav">{t("Cartella condivisa (WebDAV)")}</option><option value="smb">{t("Cartella di rete (SMB)")}</option></select>
        </label>
        <label class="field"><span class="label">{t("Vault")}</span>
          <select class="input" required bind:value={nc.vaultId}><option value="" disabled>{t("Scegli…")}</option>{#each vaults as v (v.id)}<option value={v.id}>{v.name}</option>{/each}</select>
        </label>
        <label class="field"><span class="label">{t("Nome")}</span><input class="input" required maxlength="120" bind:value={nc.name} /></label>
        <label class="field wide"><span class="label">{t("Indirizzo")}</span>
          <input class="input mono" required bind:value={nc.url} placeholder={PLACEHOLDER[nc.kind]} />
          {#if nc.url.trim().toLowerCase().startsWith("http://")}<span class="hint">{t("Con http:// la password e i file viaggiano in chiaro sulla rete. Usa https://.")}</span>{/if}
        </label>
        <label class="field"><span class="label">{t("Utente")}</span><input class="input" required autocomplete="off" bind:value={nc.username} placeholder={nc.kind === "smb" ? "AZIENDA\\utente" : ""} /></label>
        <label class="field"><span class="label">{t("Password")}</span><input class="input" type="password" required autocomplete="new-password" bind:value={nc.password} /></label>
        {#if nc.kind === "imap"}
          <label class="field"><span class="label">{t("Cartelle di posta")}</span><input class="input mono" bind:value={nc.folders} placeholder="INBOX, Clienti" /></label>
        {/if}
        <label class="field"><span class="label">{t("Classificazione")}</span>
          <select class="input" bind:value={nc.classification}><option value="">{t("del vault")}</option>{#each CLASSIFICATIONS as c, i (c)}<option value={String(i)}>{valueLabel(c)}</option>{/each}</select>
        </label>
        <label class="field"><span class="label">{t("Leggi ogni (minuti)")}</span><input class="input" type="number" min="15" max="10080" required bind:value={nc.intervalMinutes} /></label>
        <label class="field"><span class="label">{t("File massimo (MB)")}</span><input class="input" type="number" min="1" max="10000" required bind:value={nc.maxFileMb} /></label>
      </div>
      {#if nc.kind !== "imap"}
        <label class="check"><input type="checkbox" bind:checked={nc.removeMissing} /> {t("Togli dal vault i documenti cancellati dalla cartella")}</label>
        {#if nc.kind === "smb"}<p class="dim small">{t("SMB 2 con NTLMv2. I file passano in chiaro sulla rete: usa il connettore solo nella rete aziendale.")}</p>{/if}
      {:else}
        <p class="dim small">{t("Le cartelle si aprono in sola lettura: i messaggi restano come sono. Le email diventano almeno «riservato».")}</p>
      {/if}
      <p class="dim small">{t("Il server raggiunge solo indirizzi della rete aziendale, salvo gli host che l'operatore elenca in CONNECTOR_PUBLIC_HOSTS.")}</p>
      <div class="adm-bar">
        <Button variant="primary" type="submit" busy={busy === "create"}>{t("Avvia")}</Button>
        <Button variant="quiet" type="button" onclick={() => (creating = false)}>{t("Annulla")}</Button>
      </div>
    </form>
  {/if}

  {#if error}
    <p class="notice error">{error}</p>
  {:else if !list}
    <span class="skeleton" style="height:10rem"></span>
  {:else if !list.length}
    <div class="empty"><h2>{t("Nessun connettore")}</h2><p>{t("Un connettore legge da solo, a intervalli, una casella di posta o una cartella condivisa.")}</p></div>
  {:else}
    <ul class="items">
      {#each list as c (c.id)}
        {@const s = c.stats}
        <li class="adm-card">
          <div class="top">
            <div>
              <strong>{c.name}</strong>
              <div class="dim mono">{KIND_LABEL[c.kind]} · {host(c.url)} → {vaultName(c.vaultId)}</div>
            </div>
            <span class="badge {c.error ? 'alert' : c.status === 'paused' ? 'you' : 'idle'}">{c.error ? t("Errore") : c.status === "paused" ? t("In pausa") : t("Attivo")}</span>
          </div>
          <p class="nums">
            {t("{stored} documenti · {duplicates} duplicati · {skipped} saltati", { stored: nf.format(s.stored ?? 0), duplicates: nf.format(s.duplicates ?? 0), skipped: nf.format(s.skipped ?? 0) })}
            {#if s.errors}· <span class="err">{t("{errors} errori", { errors: nf.format(s.errors) })}</span>{/if}
          </p>
          {#if c.lastRunAt}
            <p class="dim small">{t("Ultima lettura {last} · ogni {minutes} min", { last: when(c.lastRunAt), minutes: nf.format(c.intervalMinutes) })}{#if c.status === "active" && s.nextRunAt}{" · "}{t("prossima {next}", { next: when(s.nextRunAt) })}{/if}</p>
          {/if}
          {#if s.gone || s.replaced}
            <p class="dim small">{t("{gone} file non più nella cartella · {removed} tolti dal vault · {replaced} sostituiti da una versione nuova", { gone: nf.format(s.gone ?? 0), removed: nf.format(s.removed ?? 0), replaced: nf.format(s.replaced ?? 0) })}</p>
          {/if}
          {#if s.goneHeld}
            <div class="notice">
              <p>{t("{held} documenti non sono più nella cartella. Toglierli cambierebbe più di un quinto del vault: aspettano la tua conferma.", { held: nf.format(s.goneHeld) })}</p>
              <Button size="sm" busy={busy === c.id + "remove"} onclick={() => act(c, "remove")}>{t("Togli {held} documenti", { held: nf.format(s.goneHeld) })}</Button>
            </div>
          {/if}
          {#if c.error}<p class="err">{c.error}</p>{/if}
          <div class="adm-bar">
            <Button size="sm" busy={busy === c.id + "run"} onclick={() => act(c, "run")}>{t("Leggi ora")}</Button>
            {#if c.status === "active"}
              <Button size="sm" busy={busy === c.id + "pause"} onclick={() => act(c, "pause")}>{t("Pausa")}</Button>
            {:else}
              <Button size="sm" variant="primary" busy={busy === c.id + "resume"} onclick={() => act(c, "resume")}>{t("Riprendi")}</Button>
            {/if}
            <Button size="sm" variant="quiet" aria-expanded={ec?.id === c.id} onclick={() => startEdit(c)}>{t("Modifica")}</Button>
            <Button size="sm" variant="quiet" busy={busy === c.id + "delete"} onclick={() => act(c, "delete")}>{t("Elimina")}</Button>
          </div>
          {#if ec?.id === c.id}
            <form class="edit" onsubmit={(e) => (e.preventDefault(), saveEdit())}>
              <div class="adm-form">
                <label class="field"><span class="label">{t("Nome")}</span><input class="input" required maxlength="120" bind:value={ec.name} /></label>
                <label class="field"><span class="label">{t("Utente")}</span><input class="input" required autocomplete="off" bind:value={ec.username} /></label>
                <label class="field"><span class="label">{t("Nuova password")}</span><input class="input" type="password" autocomplete="new-password" bind:value={ec.password} placeholder={t("invariata")} /></label>
                {#if ec.kind === "imap"}
                  <label class="field"><span class="label">{t("Cartelle di posta")}</span><input class="input mono" bind:value={ec.folders} placeholder="INBOX" /></label>
                {/if}
                <label class="field"><span class="label">{t("Classificazione")}</span>
                  <select class="input" bind:value={ec.classification}>{#each CLASSIFICATIONS as cl, i (cl)}<option value={i}>{valueLabel(cl)}</option>{/each}</select>
                </label>
                <label class="field"><span class="label">{t("Leggi ogni (minuti)")}</span><input class="input" type="number" min="15" max="10080" required bind:value={ec.intervalMinutes} /></label>
                <label class="field"><span class="label">{t("File massimo (MB)")}</span><input class="input" type="number" min="1" max="10000" required bind:value={ec.maxFileMb} /></label>
              </div>
              {#if ec.kind !== "imap"}
                <label class="check"><input type="checkbox" bind:checked={ec.removeMissing} /> {t("Togli dal vault i documenti cancellati dalla cartella")}</label>
              {/if}
              <div class="adm-bar">
                <Button size="sm" variant="primary" type="submit" busy={busy === c.id + "save"}>{t("Salva")}</Button>
                <Button size="sm" variant="quiet" type="button" onclick={() => (ec = null)}>{t("Annulla")}</Button>
              </div>
            </form>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .wide {
    grid-column: span 2;
  }
  .check {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    font-size: var(--fs-sm);
  }
  .items {
    list-style: none;
    display: grid;
    gap: 0.75rem;
  }
  .top {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    align-items: start;
  }
  .top .dim {
    font-size: var(--fs-xs);
    margin-top: 0.15rem;
  }
  .nums {
    font-size: var(--fs-sm);
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }
  .err {
    color: var(--alert-ink);
    font-size: var(--fs-sm);
  }
  .edit {
    display: grid;
    gap: 0.6rem;
    padding-top: 0.75rem;
    border-top: 1px solid var(--line);
  }
  .small {
    font-size: var(--fs-xs);
  }
  @media (max-width: 700px) {
    .wide {
      grid-column: auto;
    }
  }
</style>
