<script lang="ts">
  // On a phone the filters of a view stay behind this button, so the content starts higher.
  // The filters are an element with the class "filters-body" (app.css); wider screens always show it.
  import { t } from "../lib/i18n.ts";
  import Icon from "./Icon.svelte";

  let { open = $bindable(false), active, controls }: { open?: boolean; active: number; controls: string } = $props();
</script>

<button class="chip filters-toggle" class:has={active > 0} aria-expanded={open} aria-controls={controls} onclick={() => (open = !open)}>
  <Icon name="filter" size={14} />{t("Filtri")}{#if active}<span class="n">{active}</span>{/if}
</button>
