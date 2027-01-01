-- The same bytes uploaded again by somebody who may not read the source that has them. The answer
-- said "duplicate": with a file in hand, anybody could ask whether a vault holds it. Now the
-- upload becomes a source of its own, with its own level; the hidden one does not change.
-- copy 0: the first source with these bytes. The raw store keeps one file for all of them.
alter table sources add column copy smallint not null default 0;
alter table sources drop constraint sources_vault_id_sha256_key;
alter table sources add constraint sources_vault_id_sha256_copy_key unique (vault_id, sha256, copy);
