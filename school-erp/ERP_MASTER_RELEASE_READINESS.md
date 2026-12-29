# School ERP — Master Release Readiness

> Last updated: 2026-12-29 (Real Production Backup Rehearsal Complete — see `FINAL_PRODUCTION_READINESS_REPORT.md`).

## Current Release Decision: **`NO-GO`** *(5 real production data/migration blockers discovered during backup rehearsal)*

## Closed Gates
- [x] Real production backup `erp-production-20261229-121712.archive.gz` restored & rehearsed in isolated `mongo:8.0 --replSet rs0` (`6,138` docs, `0` failures, `766` migrated, idempotent, `766/766` doc rollback verified, Receipt/TC Docker PDFs `%PDF-1.4`).
- [x] `SEC-01`–`SEC-07`, `101/101` backend tests, `npm run build`, Docker image (`P1-OPS-03`), post-Docker synthetic E2E (Admin/Clerk/Teacher).

## Open Blocking Gates (Must Close Before Production Cutover)
1. **`DATA-01`:** Production `schoolsettings.session` is `"2025-2026"` while all `437` payments (`2026-06`–`2026-12`) and `10` exams (`"2026-27"`) are **`2026-2027`** — dashboards show **`₹0` collected** until updated.
2. **`DATA-02`:** Production has `subjects: 0` & `assignments: 0` (`25` teachers have legacy `assignedClasses`) — live check proved active teachers get **`count: 0` students** and marks lockout until `Subject`/`Assignment` docs are created.
3. **`DATA-03`:** Resolve `2` quarantined financial records: orphan Fee `6a224c966958458080d062e4` (`₹10,000` drift, missing `totalAmount`, quoted status `"\"partial\""`) and RTE student `6a17e79bf95c73246805bba6` (`₹17,000` paid, appears as `₹17,000` credit).
4. **`IDX-01`:** Build `payments.unique_payment_idempotency_key` (not built by `migratePhase1BMultiYear.js --build-indexes`, and `autoIndex: false`) plus new module indexes. Note `--rollback-from` does **not** revert `--drop-legacy-unique` DDL!
5. **`ENV-01` / `P1-OPS-04` / Atlas PITR:** Confirm production DB name `test` vs explicit DB path, set final Render/Vercel env vars, confirm Atlas Cloud Backup/PITR policy, rotate exposed staging password, and scan remote `.git` history.
