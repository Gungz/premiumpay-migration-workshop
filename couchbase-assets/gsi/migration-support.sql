-- Migration support indexes (Lab 3 / Lab 6 export). Created by migration-toolkit/scripts/export.sh,
-- not by `npm run setup`: they exist only so the export can read what cbexport cannot.
--   expiry   : Couchbase expiry is metadata, so export-extras reads META().expiration with SQL++
--   control  : binary counters (counter::invoice::SG ...) are listed by key
-- Without an index, SQL++ falls back to a sequential scan, which needs the extra RBAC role
-- "Query Use Sequential Scans". The app user can create these indexes (query_manage_index).
-- Safe to re-run. Run with query_context default:premiumpay._default.

CREATE INDEX IF NOT EXISTS ix_mig_expiry ON `premiumpay`.`sg`.`idempotency`(META().expiration) WHERE META().expiration > 0;
CREATE INDEX IF NOT EXISTS ix_mig_expiry ON `premiumpay`.`sg`.`sessions`(META().expiration) WHERE META().expiration > 0;
CREATE INDEX IF NOT EXISTS ix_mig_expiry ON `premiumpay`.`id`.`idempotency`(META().expiration) WHERE META().expiration > 0;
CREATE INDEX IF NOT EXISTS ix_mig_expiry ON `premiumpay`.`id`.`sessions`(META().expiration) WHERE META().expiration > 0;
CREATE PRIMARY INDEX IF NOT EXISTS `#primary` ON `premiumpay`.`_default`.`control`;
