-- The team recruitment flow was removed from thunderbird and the app.
-- The table was exported to /opt/main/backups before this migration.

DELETE FROM "permissions"
WHERE "name" IN ('team.applications.read', 'team.applications.update');

DROP TABLE IF EXISTS "team_applications";
