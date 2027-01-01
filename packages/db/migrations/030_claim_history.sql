-- The values of a page over time. "claims" has one row for each value of a page: a value
-- that comes back would lose its first period. Here each period is a row.
--
-- valid_from: date of the document that states the value, null when it is not known (never the day
-- of the upload, never a date taken from the value itself). The end is not stored: it is the start of
-- "replaced_by". A value that left the page without another one in its place has no replaced_by.
create table claim_history (
  id            text primary key,
  vault_id      text not null references vaults(id) on delete cascade,
  page_id       text not null references pages(id) on delete cascade,
  predicate     text not null,
  value         text not null,
  value_norm    text not null,
  cites         text[] not null default '{}',
  refs          text[] not null default '{}',        -- documents and pages of the citations, without the part
  valid_from    date,
  recorded_at   timestamptz not null default now(),  -- when the value was first found on the page
  ended_at      timestamptz,                         -- when it was found gone; null = still on the page
  replaced_by   text references claim_history(id) on delete set null,
  classification smallint not null default 1 check (classification < 4)
);
create unique index claim_history_open_idx on claim_history (page_id, predicate, value_norm) where ended_at is null;
create index claim_history_page_idx on claim_history (page_id, predicate);
create index claim_history_vault_idx on claim_history (vault_id);
create index claim_history_replaced_idx on claim_history (replaced_by) where replaced_by is not null;
create index claim_history_refs_idx on claim_history using gin (refs);

-- A value is readable when its page is, and when everything it cites still exists and is readable:
-- a document withdrawn or raised takes its old values with it at once.
grant select on claim_history to cb_reader;
alter table claim_history enable row level security;
create policy reader_claim_history on claim_history for select to cb_reader
  using (vault_id = any ((select cb_vaults())::text[]) and classification <= (select cb_clearance())
         and exists (select 1 from pages p where p.id = page_id)
         and not exists (select 1 from unnest(refs) r
                         where not exists (select 1 from sources s where s.id = r)
                           and not exists (select 1 from pages q where q.id = r)));

-- A deleted document leaves no value behind, whatever deletes it.
create function cb_forget_claim_history() returns trigger language plpgsql as $$
begin
  delete from claim_history where refs && array(select id from gone);
  return null;
end $$;
create trigger sources_forget_claim_history after delete on sources
  referencing old table as gone for each statement execute function cb_forget_claim_history();

-- What is already known. Values retracted until now have no period: nobody wrote it.
create function pg_temp.doc_date(t text) returns date language plpgsql as $$
begin
  return substring(t from '^\d{4}-\d{2}-\d{2}')::date;
exception when others then
  return null;
end $$;
insert into claim_history (id, vault_id, page_id, predicate, value, value_norm, cites, refs, valid_from, recorded_at, ended_at, classification)
select 'clh' || substring(c.id from 4), c.vault_id, c.page_id, c.predicate, c.value, c.value_norm, c.cites, r.refs,
       case when c.status = 'active' then
         (select max(d.day) from sources s cross join lateral (select pg_temp.doc_date(coalesce(s.meta->>'date', s.meta->>'created')) as day) d
          where s.id = any(r.refs) and d.day <= s.created_at::date) end,
       c.created_at, case when c.status = 'retracted' then c.updated_at end, greatest(c.classification, p.classification)
from claims c
join pages p on p.id = c.page_id
cross join lateral (select coalesce(array_agg(distinct regexp_replace(x, '[#:].*$', '')), '{}') as refs from unnest(c.cites) x) r
where c.predicate <> '_' and p.classification < 4 and c.classification < 4
  and not (p.frontmatter ? 'hive_subject') and p.path not like '\_inbox/%';
