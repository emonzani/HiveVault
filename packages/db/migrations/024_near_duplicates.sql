-- Near-duplicate documents (N9): MinHash signature of every source with enough text, and its
-- LSH band hashes to find candidates inside a vault. The dream cycle opens a curator item
-- "near_duplicate" for each pair above the threshold.

create table source_signatures (
  source_id  text primary key references sources(id) on delete cascade,
  vault_id   text not null references vaults(id) on delete cascade,
  minhash    int[] not null,
  words      int not null,
  updated_at timestamptz not null default now()
);
create index source_signatures_vault_idx on source_signatures (vault_id, updated_at);

create table source_bands (
  vault_id  text not null references vaults(id) on delete cascade,
  band_hash bigint not null,                       -- band number * 2^32 + hash of its rows
  source_id text not null references sources(id) on delete cascade,
  primary key (vault_id, band_hash, source_id)
);
create index source_bands_source_idx on source_bands (source_id);

alter table curator_items drop constraint curator_items_kind_check;
alter table curator_items add constraint curator_items_kind_check
  check (kind in ('conflict', 'duplicate', 'lint', 'low_confidence', 'proposal', 'mass_change', 'rectification', 'review', 'near_duplicate'));
