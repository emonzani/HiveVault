-- Weekly digest by email: what changed in the vaults a person reads. Off by default; the person
-- turns it on. Only titles up to "interno" leave the server; other changed pages are counted.

alter table principals add column digest text not null default 'off' check (digest in ('off', 'weekly'));
alter table principals add column digest_sent_at timestamptz;
