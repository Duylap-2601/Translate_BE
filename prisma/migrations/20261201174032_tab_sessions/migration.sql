-- CreateEnum
CREATE TYPE "SessionType" AS ENUM ('MEETING', 'TAB');

-- AlterTable
ALTER TABLE "meetings" ADD COLUMN     "sessionType" "SessionType" NOT NULL DEFAULT 'MEETING',
ADD COLUMN     "sourceUrl" TEXT;
