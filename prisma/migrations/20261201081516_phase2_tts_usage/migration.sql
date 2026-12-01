-- CreateEnum
CREATE TYPE "UsageKind" AS ENUM ('TRANSCRIPTION', 'TRANSLATION', 'TEXT_TO_SPEECH', 'SUMMARY');

-- AlterTable
ALTER TABLE "videos" ADD COLUMN     "voiceAudioKey" TEXT,
ADD COLUMN     "voiceStatus" "ProcessingStatus";

-- CreateTable
CREATE TABLE "usage_records" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "kind" "UsageKind" NOT NULL,
    "model" TEXT,
    "resourceType" "ResourceType",
    "resourceId" UUID,
    "inputUnits" INTEGER NOT NULL DEFAULT 0,
    "outputUnits" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "usage_records_userId_createdAt_idx" ON "usage_records"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
