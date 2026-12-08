-- rev: 0002
-- down: 0001__create_account.sql

ALTER TABLE account ADD COLUMN email text;
