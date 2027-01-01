-- The level of what a curator item shows: titles, values and summaries of the pages and documents
-- it comes from, when the finding was written. The queue checked only the page of the item, and a
-- mass change, or an item whose page is gone, was shown to every curator of the space.
alter table curator_items add column classification smallint not null default 3 check (classification between 0 and 4);

-- Items of today: the level of their page; the others stay "segreto" until the next night writes them again.
update curator_items i set classification = p.classification from pages p where p.id = i.page_id;

drop policy reader_curator on curator_items;
create policy reader_curator on curator_items for select to cb_reader
  using (space_id = any ((select cb_vaults())::text[]) and classification <= (select cb_clearance()));
