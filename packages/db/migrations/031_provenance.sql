-- Where a text comes from, and texts that look like commands for an agent.

-- Who wrote the first version of a page: a principal, "compiler:<source>", "dream:<step>". The
-- versions say who wrote the others. Null for the pages written before this migration.
alter table pages add column created_by text;

-- An item about a document follows it: raised with it, whatever raises it, so that a curator below
-- the new level does not see its title. An item about its text goes with the document.
create index curator_items_source_idx on curator_items ((data->>'sourceId')) where data ? 'sourceId';
create function cb_raise_source_items() returns trigger language plpgsql as $$
begin
  update curator_items set classification = new.classification
  where data ? 'sourceId' and data->>'sourceId' = new.id and classification < new.classification;
  return null;
end $$;
create trigger sources_raise_items after update of classification on sources
  for each row when (new.classification > old.classification) execute function cb_raise_source_items();
create function cb_forget_source_items() returns trigger language plpgsql as $$
begin
  delete from curator_items where data ? 'sourceId' and data->>'sourceId' in (select id from gone) and data->>'action' = 'agent_orders';
  return null;
end $$;
create trigger sources_forget_items after delete on sources
  referencing old table as gone for each statement execute function cb_forget_source_items();
