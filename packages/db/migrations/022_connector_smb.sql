-- Connectors: SMB shares (Windows servers, NAS) next to IMAP and WebDAV.

alter table connectors drop constraint connectors_kind_check;
alter table connectors add constraint connectors_kind_check check (kind in ('imap', 'webdav', 'smb'));
