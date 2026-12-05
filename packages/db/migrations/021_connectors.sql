-- Connectors: mailboxes (IMAP) and file shares (WebDAV, as Nextcloud) read at an interval into
-- a vault. The originals are stored like uploads (L0, encrypted); the password is sealed with a
-- key derived from the master key and is never returned by the API.

alter table sources drop constraint sources_origin_check;
alter table sources add constraint sources_origin_check check (origin in ('upload', 'import', 'link', 'attachment', 'connector'));

create table connectors (
  id               text primary key,
  vault_id         text not null references vaults(id) on delete cascade,
  kind             text not null check (kind in ('imap', 'webdav')),
  name             text not null,
  url              text not null,                       -- imaps://host:993 | https://host/remote.php/dav/files/user/folder/
  username         text not null,
  secret_enc       bytea not null,                      -- password, sealed (aad: connector id)
  folders          text[] not null default '{}',        -- imap: mailboxes (empty: INBOX)
  classification   smallint not null default 1 check (classification between 0 and 3),
  interval_minutes int not null default 60 check (interval_minutes between 15 and 10080),
  max_file_bytes   bigint not null default 524288000,
  remove_missing   boolean not null default false,      -- webdav: delete the sources of files deleted from the share
  status           text not null default 'active' check (status in ('active', 'paused')),
  state            jsonb not null default '{}',         -- imap: { "<folder>": { uidValidity, lastUid } }
  stats            jsonb not null default '{}',
  error            text,
  task_id          text,
  created_by       text references principals(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  last_run_at      timestamptz
);
create index connectors_vault_idx on connectors (vault_id);

-- One row per item read: a message (folder/uidValidity/uid) or a file (path, version = ETag).
create table connector_items (
  connector_id text not null references connectors(id) on delete cascade,
  key          text not null,
  version      text,
  source_id    text references sources(id) on delete set null,
  status       text not null check (status in ('stored', 'skipped', 'error', 'gone')),
  reason       text,
  seen_at      timestamptz not null default now(),
  primary key (connector_id, key)
);
create index connector_items_source_idx on connector_items (source_id) where source_id is not null;
