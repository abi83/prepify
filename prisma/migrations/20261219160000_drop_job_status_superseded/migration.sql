-- Superseded jobs are deleted, not migrated (pre-release).
DELETE FROM "Job" WHERE "status" = 'superseded';

-- AlterEnum
BEGIN;
CREATE TYPE "JobStatus_new" AS ENUM ('created', 'running', 'interrupted', 'executed', 'failed');
ALTER TABLE "Job" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "Job" ALTER COLUMN "status" TYPE "JobStatus_new" USING ("status"::text::"JobStatus_new");
ALTER TYPE "JobStatus" RENAME TO "JobStatus_old";
ALTER TYPE "JobStatus_new" RENAME TO "JobStatus";
DROP TYPE "JobStatus_old";
ALTER TABLE "Job" ALTER COLUMN "status" SET DEFAULT 'created';
COMMIT;
