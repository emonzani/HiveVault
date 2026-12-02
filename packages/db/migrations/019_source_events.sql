-- Source events carry the classification of the source.
--
-- The server-sent events of /api/events announce status changes of sources. A reader of a vault
-- must not learn that a source above its clearance exists (its id, its name in the inbox, when it
-- was added): the server filters every event by vault and by clearance, as it does for reads.

create or replace function sources_notify() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status or new.level is distinct from old.level then
    perform pg_notify('cb_source', json_build_object('id', new.id, 'vault', new.vault_id, 'status', new.status,
      'level', new.level, 'classification', new.classification)::text);
  end if;
  return new;
end $$;
