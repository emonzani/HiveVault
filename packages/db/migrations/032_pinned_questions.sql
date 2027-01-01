-- Pinned questions: a question a person keeps, with its last answer. The answer is private
-- to that person: cb_reader has no grant here, and the routes read only the rows of the caller.
create table pinned_questions (
  id            text primary key,
  principal_id  text not null references principals(id) on delete cascade,
  question      text not null,
  vaults        text[] not null default '{}',        -- where to look; empty = every readable vault
  status        text not null default 'waiting' check (status in ('waiting', 'answered', 'unknown', 'failed')),
  fingerprint   text,                                -- what the answer was made from: equal = nothing to do
  created_at    timestamptz not null default now(),
  checked_at    timestamptz,                         -- last look at the sources
  answered_at   timestamptz,                         -- last answer of the model
  changed_at    timestamptz                          -- last time the answer said something else
);
create index pinned_questions_principal_idx on pinned_questions (principal_id, created_at);
create index pinned_questions_checked_idx on pinned_questions (checked_at nulls first, id);

create table pinned_sentences (
  question_id   text not null references pinned_questions(id) on delete cascade,
  seq           int not null,
  text          text not null,
  primary key (question_id, seq)
);

-- The page or the document of a sentence, at the version the model read. No foreign key: the row
-- stays when its source is withdrawn, so that the sentence is shown as out of date.
create table pinned_cites (
  question_id   text not null,
  seq           int not null,
  ord           int not null,
  ref           text not null,
  part          text,                                -- "c3": part of a document
  version       text not null,
  primary key (question_id, seq, ord),
  foreign key (question_id, seq) references pinned_sentences(question_id, seq) on delete cascade
);
create index pinned_cites_ref_idx on pinned_cites (ref);

-- A deleted page or document leaves no text behind, whatever deletes it.
create function cb_forget_pinned() returns trigger language plpgsql as $$
begin
  update pinned_sentences s set text = '' from pinned_cites c
  where c.ref in (select id from gone) and s.question_id = c.question_id and s.seq = c.seq;
  return null;
end $$;
create trigger pages_forget_pinned after delete on pages
  referencing old table as gone for each statement execute function cb_forget_pinned();
create trigger sources_forget_pinned after delete on sources
  referencing old table as gone for each statement execute function cb_forget_pinned();
