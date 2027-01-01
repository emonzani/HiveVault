-- The level a page had when it was saved: a restore never brings a page back below it, nor below
-- the level the page has now. Null: saved before this column.
alter table vault_checkpoint_pages add column classification smallint;
