-- Chat bot accounts linked to people (N10). A Mattermost user name can be changed by its user:
-- the bot trusts only the Mattermost user id, linked once with a short-lived code that the
-- person creates in "My account" (only the SHA-256 of the code is stored).

create table bot_links (
  provider      text not null check (provider in ('mattermost')),
  external_id   text not null,
  principal_id  text not null references principals(id) on delete cascade,
  external_name text,
  linked_at     timestamptz not null default now(),
  primary key (provider, external_id),
  unique (provider, principal_id)
);

create table bot_link_codes (
  code_hash    text primary key,
  provider     text not null check (provider in ('mattermost')),
  principal_id text not null references principals(id) on delete cascade,
  expires_at   timestamptz not null
);
create index bot_link_codes_principal_idx on bot_link_codes (principal_id);
