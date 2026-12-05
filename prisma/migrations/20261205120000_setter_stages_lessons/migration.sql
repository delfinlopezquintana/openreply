-- Additive only: setter funnel stages, their history and learned lessons.

-- CreateEnum
CREATE TYPE "SetterStage" AS ENUM ('OPEN', 'LINK_SENT', 'SLOT_REQUESTED', 'CALL_BOOKED', 'HANDED_OFF', 'CLOSED');

-- AlterTable
ALTER TABLE "SetterConversation" ADD COLUMN "stage" "SetterStage" NOT NULL DEFAULT 'OPEN';
ALTER TABLE "SetterConversation" ADD COLUMN "stageChangedAt" TIMESTAMP(3);
ALTER TABLE "SetterConversation" ADD COLUMN "program" TEXT;

-- CreateIndex
CREATE INDEX "SetterConversation_stage_idx" ON "SetterConversation"("stage");

-- CreateTable
CREATE TABLE "SetterStageChange" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "fromStage" "SetterStage",
    "toStage" "SetterStage" NOT NULL,
    "reason" TEXT,
    "dryRun" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SetterStageChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SetterStageChange_conversationId_idx" ON "SetterStageChange"("conversationId");
CREATE INDEX "SetterStageChange_instagramAccountId_createdAt_idx" ON "SetterStageChange"("instagramAccountId", "createdAt");

-- CreateTable
CREATE TABLE "SetterLesson" (
    "id" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "reply" TEXT,
    "draftEventId" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SetterLesson_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SetterLesson_instagramAccountId_active_idx" ON "SetterLesson"("instagramAccountId", "active");
