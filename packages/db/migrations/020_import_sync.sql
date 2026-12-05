-- Incremental sync of an import folder.
--
-- A job with `sync_minutes` scans its folder again at that interval: new and changed files are
-- read, a changed file replaces its earlier version (the earlier source goes once the new one is
-- ready, as for links). A file that is no longer in the folder becomes 'gone'; with
-- `remove_missing` its source is deleted too. A removal of more than a fifth of the vault waits
-- for an administrator (`isMassChange`): the count goes into stats.goneHeld.

alter table import_jobs
  add column sync_minutes   int check (sync_minutes is null or sync_minutes between 15 and 10080),
  add column remove_missing boolean not null default false;

alter table import_files drop constraint import_files_status_check;
alter table import_files add constraint import_files_status_check check (status in ('pending', 'stored', 'skipped', 'error', 'gone'));

create index import_files_gone_idx on import_files (job_id) where status = 'gone' and source_id is not null;
