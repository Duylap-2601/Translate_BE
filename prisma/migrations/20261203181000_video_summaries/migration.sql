-- CreateTable
CREATE TABLE "video_summaries" (
    "id" UUID NOT NULL,
    "videoId" UUID NOT NULL,
    "overview" TEXT NOT NULL,
    "keyPoints" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "video_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "video_summaries_videoId_key" ON "video_summaries"("videoId");

-- AddForeignKey
ALTER TABLE "video_summaries" ADD CONSTRAINT "video_summaries_videoId_fkey" FOREIGN KEY ("videoId") REFERENCES "videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;
