-- A signing key added by an administrator opens sessions of the person without their "personale"
-- content: nobody signs in as somebody else to read it.

-- Who added the key, when it was not the person. No foreign key: the mark outlives the administrator.
alter table public_keys add column added_by text;
update public_keys k set added_by = a.principal_id
from audit_log a
where a.action = 'admin.key.add' and a.data->>'keyId' = k.id and a.principal_id <> k.principal_id;

-- A session opened with such a key.
alter table sessions add column delegated boolean not null default false;
-- The open ones do not say which key they used: the person signs in again.
update sessions set revoked_at = now()
where method = 'signature' and revoked_at is null
  and principal_id in (select principal_id from public_keys where added_by is not null);

-- Failed logins of every name together (limit against guesses spread over many names).
create index auth_failures_at_idx on auth_failures (at);
