# School ERP — Final Production Readiness Audit Report

**Date:** 2026-12-29  
**Backup Audited:** `/Users/nirajsanjaykarnawat/SchoolERP_Backups/erp-production-20261229-121712.archive.gz` (`11 MB`, source namespace `test.*`, `22` collections in archive prelude / `6,138` documents restored, `0` failures)  
**Isolated Rehearsal Environment:** Disposable Docker `mongo:8.0 --replSet rs0` (`erp-audit-rs0`, DB `school_erp_prod_rehearsal_dev`) + production Docker backend image `school-erp-backend:release-check` (`USER node`, `Chromium 156`). Production was **never** accessed, modified, migrated, or deployed.  
**Privacy Notice:** Zero student, parent, or staff PII is included in this report.

---

## Final Decision: **`NO-GO`**

Application code, Docker packaging, PDF rendering, backend tests (`101/101`), frontend build, and synthetic staging E2E all **PASS**. **However, rehearsing against the real 6,138-document production backup uncovered 5 concrete data/migration blockers that would break Day-1 production operations if deployed as-is.**

---

## 1. Test Results & Verification Evidence

| Check | Environment | Exact Result | Status |
|---|---|---|---|
| **Backup Restore into Isolated `rs0`** | `mongorestore` `100.16.1` → `school_erp_prod_rehearsal_dev` (`erp-audit-rs0`) | `6,138` docs restored, `0` failures, `22` collections (`test.*` remapped to isolated DB) | **PASS** |
| **Migration Dry-Run (Default, no flags)** | `migratePhase1BMultiYear.js` on clone | `756` quarantined (`AMBIGUOUS_CLASSFEE_YEAR: 12`, `MISSING_FEE_OBLIGATION_YEAR: 307`, etc.), `0` financial mutations | **PASS (fail-safe)** |
| **Migration Dry-Run (`month=6, year=2026-2027`)** | `migratePhase1BMultiYear.js` on clone | `modified` preview: `classfees: 12`, `fees: 307`, `payments: 437`, `exams: 10`; **`quarantinedCount: 2`** (`RTE_WITH_PAYMENT: 1`, `PAID_SYNC_DRIFT: 1`) | **PASS (2 flags)** |
| **Migration Execute + Index Build + Drop Legacy Unique** | Clone only (`--execute --build-indexes --drop-legacy-unique`) | `766` docs updated (`12+307+437+10`), `0` conflicts, `7` new indexes built, `2` legacy unique indexes replaced with non-unique | **PASS** |
| **Migration Idempotency Re-Run** | Clone only (second `--execute`) | `modified: {0,0,0,0}`, `skippedAlreadyTagged: {12,307,437,10}`, `conflicts: 0` | **PASS** |
| **Migration Conditional Rollback** | Clone only (`--rollback-from`) | **`766/766` docs restored**, `0` skipped; `feeWithYear: 0`, `payWithFeeId: 0`, `cfWithYear: 0`, `examYears: ["2026-27"]` *(indexes NOT reverted — see §2)* | **PASS (docs only)** |
| **Live App Compatibility (Migrated Clone)** | Docker `school-erp-backend:release-check` → clone | Receipt HTML (`200`, `94,542 B`), Receipt PDF (`200`, `145,947 B`, `%PDF-1.4`), Bonafide HTML (`200`, `81,886 B`), TC PDF (`200`, `103,225 B`, `%PDF-1.4`), Clerk `403` RBAC, Teacher `403` RBAC, Exams `10/10` `"2026-2027"`; **CAUGHT `session: "2025-2026"` mismatch & `assignments: 0` Teacher lockout** | **FAIL (data blockers)** |
| **Backend Test Suite** *(no app source edits since run)* | `cd backend && npm test` | `101/101` passed, `17/17` suites (`11,849.15 ms`) | **PASS** |
| **Frontend Production Build** *(no app source edits since run)* | `npm run build` | `dist/` built cleanly (`4.67s`) | **PASS** |
| **Post-Docker Chrome E2E (Synthetic Staging)** *(no app source edits since run)* | `vite preview` (`dist/`) + Docker backend → `school_erp_dev` | Admin/Clerk/Teacher E2E passed (`0` `pageErrors`, `0` 500s, `9` expected `403`s; all PDFs `%PDF-1.4`) | **PASS** |
| **Cleanup** | Temporary logs & containers | `/tmp/mig-*` deleted; `erp-audit-rs0` removed; `erp-restore-verification` left untouched | **PASS** |

> **Note on E2E vs Migrated Production Clone:** Full destructive Admin/Clerk/Teacher Chrome E2E write flows ran against synthetic staging `school_erp_dev` (preserving real user passwords in the backup clone), while live read/dashboard/RBAC/document/PDF compatibility ran directly via the production Docker container against the migrated real production clone.

---

## 2. Migration-by-Migration Risk Assessment

| Operation / File | What It Modifies | Risk Level | Reversible? | Notes |
|---|---|---|---|---|
| **`migratePhase1BMultiYear.js --dry-run`** | Nothing (read-only) | **Low** | N/A | Always run first; inspects raw MongoDB driver docs so Mongoose defaults never mask missing fields. |
| **`migratePhase1BMultiYear.js --execute` (`classfees`, `fees`, `payments`, `exams`)** | Sets `academicYear`, `feeCategory`, `baseFee`, `version`, `adjustments`, `feeId`, `obligationAcademicYear`, `collectionAcademicYear`, `snapshot`, normalizes `exams.academicYear` `"2026-27"→"2026-2027"`; acquires `migration_locks` lease; writes fsynced JSONL recovery log **before** each `updateOne` | **Medium** | **YES** (via `--rollback-from`, proven `766/766` restored) | Uses conditional guard filters (`HIGH-03`) so concurrent edits are never overwritten. Does **not** fix `schoolsettings.session`, orphan Fee `status: "\"partial\""`, or missing `Subject`/`Assignment` docs. |
| **`migratePhase1BMultiYear.js --build-indexes`** | Builds 7 compound/lookup indexes (`fees.unique_fee_student_year_category`, `fees.fee_year_category_status`, `classfees.unique_classfee_year_pattern`, `payments.payment_feeId_date`, `payments.payment_collection_year_cat_status`, `payments.payment_obligation_year_cat`, `payments.payment_reversalOf`) | **Medium** | Manual `dropIndex` only *(NOT handled by `--rollback-from`)* | **GAP:** Does **NOT** build `payments.unique_payment_idempotency_key` (required for concurrent duplicate-payment protection; `Payment.js` has `autoIndex: false`!). Must be created explicitly! |
| **`migratePhase1BMultiYear.js --drop-legacy-unique`** | **Drops** unique `fees.studentId_1` and unique `classfees.classPattern_1`, replacing them with non-unique versions | **HIGH (DDL)** | **NO via `--rollback-from`** *(proven empirically)* | Irreversible via JSONL rollback script! Rollback left new unique indexes active and legacy indexes non-unique. Reverting to pre-multi-year code requires manual `dropIndex`/`createIndex` (only if still 1 doc per `studentId`/`classPattern`) or full `mongorestore`. |
| **`backend/src/models/Student.js` lines 308 & 313** | Calls `Student.collection.dropIndex('generalRegisterNumber_1')` and `Student.collection.dropIndex('academic.class_1_academic.section_1_academic.rollNumber_1')` automatically on module load | **Low-Medium (startup DDL)** | Manual recreate only | Both legacy indexes are **already absent** in the production backup (silent no-op today), but startup DDL should still be noted/removed post-launch. |
| **`Fee.js`, `Payment.js`, `ClassFee.js` (`autoIndex: false`)** | Prevents Mongoose from auto-creating new schema indexes on server start | **Medium (operational)** | N/A | Any new index (notably `payments.unique_payment_idempotency_key`) will **not** exist in production unless built explicitly via script/`mongosh`. |
| **New Module Collections** (`financialaccounts`, `ledgerentries`, `creditentries`, `creditrepayments`, `accounttransfers`, `expensecategories`, `expensecounters`, `studentenrollments`, `promotionbatches`) | Currently do not exist in production (`0` docs); created lazily on first use | **Low** | Drop empty/unused cols if reverting before use | `expenses` has `0` legacy docs in production, so zero legacy expense migration risk. |

---

## 3. Data Integrity Comparison (Real Production Backup Clone)

### A. Before vs After Migration (`school_erp_prod_rehearsal_dev`)

| Metric | Before Migration | After Migration (`month=6, year=2026-2027`) | Delta | After `--rollback-from` |
|---|---:|---:|---:|---:|
| `students` | `723` (`386` active, `337` inactive, `61` RTE, `26` customFee, `315` TC printed) | `723` | `0` | `723` |
| `classfees` | `12` (`12` missing `academicYear`) | `12` (`12` tagged `2026-2027`) | `0` | `12` (`0` tagged) |
| `fees` | `307` (`307` missing `academicYear`, `baseFee`, `version`, `adjustments`) | `307` (`307` tagged `2026-2027`/`current_year`) | `0` | `307` (`0` tagged) |
| `payments` | `437` (`receiptNo` `1..437`, `0` dupes, `0` missing, `0` fractional, `0` disc/late; `437` missing `status`/`feeId`/`snapshot`/`year`) | `437` (`437` tagged `2026-2027`, `feeId`, `snapshot`) | `0` | `437` (`0` `feeId`) |
| `exams` | `10` (`10` legacy `"2026-27"`) | `10` (`10` canonical `"2026-2027"`) | `0` | `10` (`"2026-27"`) |
| `marks` | `4,492` (`0` missing `teacherId`) | `4,492` | `0` | `4,492` |
| `users` | `29` (`1` admin, `1` clerk, `27` teachers: `15` active / `12` inactive) | `29` | `0` | `29` |
| `subjects` / `assignments` | `0` / `0` (**`25` teachers have `assignedClasses`**) | `0` / `0` | `0` | `0` / `0` |
| `expenses` / `documentrecords` | `0` / `0` | `0` / `0` | `0` | `0` / `0` |
| `attendances` / `tcprintlogs` / `tcduplicaterequests` | `41` / `60` / `10` | `41` / `60` / `10` | `0` | `41` / `60` / `10` |
| `allPaymentsAmount` | **`₹34,03,500`** | **`₹34,03,500`** | **`₹0`** | **`₹34,03,500`** |
| `feePaidAmount` | **`₹34,13,500`** *(includes `₹10,000` orphan Fee)* | **`₹34,13,500`** | **`₹0`** | **`₹34,13,500`** |
| `feeExpectedAmount` | **`₹49,98,500`** | **`₹49,98,500`** | **`₹0`** | **`₹49,98,500`** |
| `feeDueAmount` | **`₹15,95,000`** | **`₹15,95,000`** | **`₹0`** | **`₹15,95,000`** |
| `feeOverpaidCredit` | `₹0` | **`₹10,000`** *(orphan Fee lacks `totalAmount`)* | **`+₹10,000`** | `₹0` |
| `maxReceiptNo` / `receiptCounterSeq` | `437` / `437` | `437` / `437` | `0` / `0` | `437` / `437` |

*(Valid ledger reconciliation excluding the 1 orphan Fee: `306` valid `Fee` docs + `80` active students without `Fee` doc = `386` active students EXACTLY; `306` `Fee.paidAmount` sum = `₹34,03,500` === `437` `Payment.amount` sum = `₹34,03,500`, `0` drift!)*

### B. Live Dashboard Impact of `schoolsettings.session` (Proven on Migrated Clone)

| Metric | With Current Prod `session: "2025-2026"` | After Updating Clone `session: "2026-2027"` |
|---|---:|---:|
| `activeExpectedFees` | `₹4,50,500` *(broken — customFee only)* | **`₹53,63,500`** |
| `activeCollectedFees` | **`₹0`** *(all `₹34,03,500` invisible!)* | **`₹34,03,500`** *(exact match!)* |
| `pendingFees` | `₹4,50,500` *(wrong!)* | **`₹19,77,000`** *(exact: `53,63,500 - 34,03,500 + 17,000`)* |
| `overpaidTotal` | `₹0` | **`₹17,000`** *(exact `RTE_WITH_PAYMENT` case)* |
| `unconfiguredFeeStudents` | **`307`** *(wrong!)* | **`0`** |
| `withFeeDocCount` / `virtualCount` | `0` / `386` | **`306` / `80`** (`= 386`) |
| `bonafideHtml` printed year | `2025-2026` | `2026-2027` |

*(Payment date histogram confirms zero payments prior to June 2026: `2026-06`: `189`, `2026-07`: `69`, `2026-08`: `37`, `2026-09`: `24`, `2026-10`: `22`, `2026-11`: `12`, `2026-12`: `84`.)*

---

## 4. Outstanding Defects & Blockers Preventing `GO`

### Critical Pre-Cutover Blockers (Must Close Before Deployment)
1. **`DATA-01` — `schoolsettings.session` Mismatch (`"2025-2026"` vs `"2026-2027"`):** Confirm with school administration that the current academic session is **`2026-2027`** (matching all `437` June–Dec 2026 payments & all `10` `"2026-27"` exams) and plan the `schoolsettings.session` update during the migration window. Without this, dashboards show **`₹0` collected**.
2. **`DATA-02` — Total Active Teacher Lockout (`subjects: 0`, `assignments: 0`, `15` active teachers):** Proven live on the clone (`GET /api/students?limit=20` → **`count: 0`** for an active teacher with `assignedClasses`). Before cutover, seed/create `Subject` and authoritative `Assignment` records for all `15` active teachers (using `auditAssignments.js` to confirm `teachersLosingMarksAccess: []`).
3. **`DATA-03` — Two Quarantined Financial Records (`quarantinedCount: 2`):**
   - **Orphan Fee `6a224c966958458080d062e4`** (`studentId: 6a2aad1bdaa7db831677e870`, missing student, `paidAmount: ₹10,000`, `paymentsSum: ₹0`, missing `totalAmount`/`dueAmount`, literal quoted **`status: "\"partial\""`**, created `2026-06-05`): investigate whether this student was deleted leaving a stray Fee row and decide remediation before running migration (causes `+₹10,000` `feeOverpaidCredit`).
   - **RTE Student with Payments (`fees._id: 6a2a38f976d5c9bf38b49971`, `studentId: 6a17e79bf95c73246805bba6`):** `isRTE: true` with `totalAmount: ₹21,000`, `paidSum: ₹17,000`. Under new RTE rule (`expected = ₹0`), appears as `₹17,000` credit/overpaid. Confirm with school admin whether `isRTE` flag or payment is erroneous.
4. **`IDX-01` — Missing `payments.unique_payment_idempotency_key` Index:** `migratePhase1BMultiYear.js --build-indexes` does not build `unique_payment_idempotency_key` (and `Payment.js` uses `autoIndex: false`). Build it explicitly before opening production traffic, plus indexes for new modules (`Expense`, `FinancialAccount`, `LedgerEntry`, `CreditEntry`, `CreditRepayment`, `AccountTransfer`, `StudentEnrollment`, `PromotionBatch`).
5. **`ENV-01` — Production DB Name Is `test` & Unverified Production Host Config:** Backup archive namespace is **`test.*`**, meaning production `MONGO_URI` likely omits an explicit database path (Mongoose default `test`). Confirm intentionally before cutover, and verify Render (`MONGO_URI`, `CORS_ORIGIN`, `JWT_SECRET`, `TRUST_PROXY=true`) + Vercel (`VITE_API_URL`) environment variables without printing secrets. Also complete `P1-OPS-04` (rotate exposed staging Atlas password + scan remote `.git` history).

### Non-Blocking Debt (Previously Documented)
- `8` pre-existing non-runtime ESLint errors & `5` warnings in `src/` (`AuthContext.jsx`, `AdminExams.jsx`, `AdminTC.jsx`, `AdminFees.jsx`, `ClerkFees.jsx`).
- `Student.js:308,313` startup `dropIndex` calls (currently no-ops on production).
- Mongoose deprecation warning (`new` option on `findOneAndUpdate`).
- `P1-MOD-01` (extra combined P&L card in `AdminReports.jsx`): `DEFERRED`.

---

## 5. Production Environment Configuration Check (No Secrets Exposed)

- **Backend ([`backend/render.yaml`](file:///Users/nirajsanjaykarnawat/Desktop/erp-main/school-erp/backend/render.yaml) + [`backend/Dockerfile`](file:///Users/nirajsanjaykarnawat/Desktop/erp-main/school-erp/backend/Dockerfile)):** `env: docker`, `PORT=5000`, `NODE_ENV=production`, `TRUST_PROXY=true`, `PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true`, `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium`, `healthCheckPath: /api/health` (`dbReady: true`), non-root `USER node`, `backend/.dockerignore` excludes `.env`. **Required Render env vars (`sync: false`):** `MONGO_URI` (explicit DB name recommended), `CORS_ORIGIN` (exact Vercel frontend origin, **no localhost**), `JWT_SECRET` (strong random secret, `generateValue: true` or ≥32 chars).
- **Frontend ([`vercel.json`](file:///Users/nirajsanjaykarnawat/Desktop/erp-main/school-erp/vercel.json) + [`src/utils/api.js`](file:///Users/nirajsanjaykarnawat/Desktop/erp-main/school-erp/src/utils/api.js)):** Static Vite SPA only (`dist/`, serverless `/api` routes removed). **Required Vercel env var:** `VITE_API_URL` set to the exact deployed Render backend HTTPS URL (no trailing slash).
- **Local Staging Env (`backend/.env`, `.env.local`):** Keys verified only (`PORT`, `NODE_ENV`, `MONGO_URI`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `CORS_ORIGIN`, `TRUST_PROXY`, rate-limit keys); zero secret values printed. Ignored by `.gitignore` and `backend/.dockerignore`.

---

## 6. Exact Deployment Procedure (Only After All 5 Blockers Are Resolved!)

1. **Freeze writes / Maintenance window:** Announce downtime; pause fee collection and staff edits.
2. **Fresh pre-cutover backup:** Run `mongodump --uri="$PROD_URI" --archive=erp-precutover-$(date +%Y%m%d-%H%M%S).archive.gz --gzip` and verify checksum & isolated restore.
3. **Resolve data decisions (`DATA-01`–`DATA-03`):** Document school admin sign-off on `schoolsettings.session = "2026-2027"`, `--session-start-month`, `--classfee-year`, orphan Fee `6a224c966958458080d062e4`, and RTE student `6a17e79bf95c73246805bba6`.
4. **Apply migration step-by-step against production (explicitly verifying URI & DB name):**
   ```bash
   # Dry run first — inspect quarantine CSV
   node backend/scripts/migratePhase1BMultiYear.js --session-start-month 6 --classfee-year 2026-2027 \
     --report-file ./pre-mig-dry.json --quarantine-file ./pre-mig-quarantine.csv

   # Execute with durable fsynced recovery log
   node backend/scripts/migratePhase1BMultiYear.js --execute --build-indexes --drop-legacy-unique \
     --allow-non-staging --session-start-month 6 --classfee-year 2026-2027 \
     --backup-log ./prod-recovery.jsonl --report-file ./prod-mig-report.json --quarantine-file ./prod-mig-quarantine.csv
   ```
   *(Store `./prod-recovery.jsonl` securely offline — never commit it to Git!)*
5. **Build missing new-schema indexes:** Explicitly create `payments.unique_payment_idempotency_key` (partial unique `{ idempotencyKey: 1 }` where `$type: 'string'`) and new module indexes (`expenses`, `financialaccounts`, `ledgerentries`, `creditentries`, `creditrepayments`, `accounttransfers`, `studentenrollments`, `promotionbatches`).
6. **Update `schoolsettings.session` to `"2026-2027"`** (after verifying dry-run output) and **create `Subject` + `Assignment` records** for all `15` active teachers; run `node backend/scripts/auditAssignments.js` to confirm `teachersLosingMarksAccess` has `0` active teachers.
7. **Deploy backend (Render Docker) first**, confirm `/api/health` returns `200 {"message":"API working","dbReady":true}` and test CORS preflight, login, Receipt PDF, and TC PDF.
8. **Deploy frontend (Vercel static SPA)** with production `VITE_API_URL`.
9. **Smoke test & reopen:** Admin dashboard totals (`₹53,63,500` expected / `₹34,03,500` collected before resolving the 2 quarantined rows), Clerk fee collection & receipt reprint, Teacher student list/marks/attendance.

---

## 7. Exact Code Rollback Procedure

- **Backend (Render):** In Render Dashboard → Deploys → select the previous known-good Docker deployment → **Rollback to this deploy** (or re-tag/deploy previous container image). Verify `/api/health` returns `200`.
- **Frontend (Vercel):** In Vercel Dashboard → Deployments → select the previous known-good production deployment → **Promote to Production** (instant CDN alias swap).
- **Compatibility caveat:** If rolling back backend code to a **pre-multi-year** version after `--drop-legacy-unique` ran, remember the legacy unique `fees.studentId_1` and `classfees.classPattern_1` indexes were dropped! Follow §8 below if reverting database state too.

---

## 8. Database Recovery Procedure

### Scenario A — Document Field Rollback Only *(new schema compatible; **proven `766/766` restored**)*
```bash
node backend/scripts/migratePhase1BMultiYear.js --rollback-from ./prod-recovery.jsonl --allow-non-staging
```
- **Limitation (empirically proven):** Does **NOT** drop newly created compound indexes (`unique_fee_student_year_category`, `unique_classfee_year_pattern`) or restore unique constraint on `fees.studentId_1` / `classfees.classPattern_1`.

### Scenario B — Full Index + Document Recovery (Complete Pre-Cutover State)
1. Stop writes / scale Render backend to `0` (or enable maintenance mode).
2. Restore the pre-cutover `mongodump` archive into a **new staging DB first** to verify integrity, or restore into production with `--drop` **only with explicit incident-commander sign-off**:
   ```bash
   mongorestore --uri="$PROD_URI" --archive=erp-precutover-<timestamp>.archive.gz --gzip --drop
   ```
3. Verify exact collection counts (`6,138`+ pre-cutover baseline), legacy unique indexes (`fees.studentId_1`, `classfees.classPattern_1`), and `receiptcounters.seq`.
4. Roll back Render & Vercel deployments (§7), verify `/api/health` and Admin/Clerk/Teacher logins, then reopen traffic.

---

## 9. Final Decision

### **`NO-GO` for Production Deployment**

Do **not** deploy until the **5 real-data blockers discovered in this production backup rehearsal** are explicitly resolved:
1. **`DATA-01`:** Update/confirm `schoolsettings.session` (`"2025-2026"` → `"2026-2027"`) so dashboards don't show `₹0` collected.
2. **`DATA-02`:** Seed `Subject` & authoritative `Assignment` documents for all `15` active teachers so they aren't locked out (`count: 0`).
3. **`DATA-03`:** Resolve the `2` quarantined records (orphan Fee `6a224c966958458080d062e4` with `₹10,000` drift & quoted status `"\"partial\""`, and RTE student `6a17e79bf95c73246805bba6` with `₹17,000` paid).
4. **`IDX-01`:** Add explicit creation of `payments.unique_payment_idempotency_key` (and new module indexes) to the cutover script/runbook.
5. **`ENV-01`:** Confirm production DB name `test` vs explicit DB path, set final Render/Vercel env vars, confirm Atlas Cloud Backup/PITR retention, and complete staging Atlas password rotation + remote `.git` secret scan.
