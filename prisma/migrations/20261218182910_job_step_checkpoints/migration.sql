-- AlterTable
ALTER TABLE "GenerationMeta" ADD COLUMN     "checkpointId" TEXT;

-- CreateTable
CREATE TABLE "JobCheckpoint" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "output" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JobCheckpoint_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "JobCheckpoint_jobId_key_key" ON "JobCheckpoint"("jobId", "key");

-- CreateIndex
CREATE INDEX "GenerationMeta_checkpointId_idx" ON "GenerationMeta"("checkpointId");

-- AddForeignKey
ALTER TABLE "GenerationMeta" ADD CONSTRAINT "GenerationMeta_checkpointId_fkey" FOREIGN KEY ("checkpointId") REFERENCES "JobCheckpoint"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JobCheckpoint" ADD CONSTRAINT "JobCheckpoint_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE CASCADE ON UPDATE CASCADE;
