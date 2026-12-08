-- Additive only: Setter v2 (orchestrator + writer, harness, turns, usage, CRM outbox).

-- CreateEnum
CREATE TYPE "SetterEngine" AS ENUM ('LEGACY', 'SHADOW', 'V2');

-- CreateEnum
CREATE TYPE "SetterRunMode" AS ENUM ('LIVE', 'DRY_RUN', 'SHADOW');

-- AlterTable
ALTER TABLE "SetterLesson" ADD COLUMN     "priority" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "target" TEXT;

-- CreateTable
CREATE TABLE "SetterAccountSettings" (
    "id" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "clientKey" TEXT NOT NULL,
    "engine" "SetterEngine" NOT NULL DEFAULT 'LEGACY',
    "pinnedHarnessVersion" INTEGER,
    "crmEnabled" BOOLEAN NOT NULL DEFAULT false,
    "canaryNewConversations" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SetterAccountSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SetterHarnessVersion" (
    "id" TEXT NOT NULL,
    "clientKey" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "hash" TEXT NOT NULL,
    "content" JSONB NOT NULL,
    "sourcePath" TEXT,
    "notes" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SetterHarnessVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SetterConversationState" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "engine" "SetterEngine" NOT NULL,
    "phase" TEXT NOT NULL,
    "phaseHistory" JSONB NOT NULL,
    "score" DOUBLE PRECISION,
    "scoreBreakdown" JSONB NOT NULL,
    "pains" JSONB NOT NULL,
    "desires" JSONB NOT NULL,
    "objections" JSONB NOT NULL,
    "offerFit" JSONB NOT NULL,
    "commitment" TEXT NOT NULL,
    "nameValue" TEXT,
    "nameStatus" TEXT NOT NULL,
    "nextAction" TEXT,
    "followUp" JSONB,
    "rollingSummary" TEXT NOT NULL,
    "summaryThroughMessageId" TEXT,
    "sensitiveFlags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "categories" JSONB NOT NULL,
    "turns" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SetterConversationState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SetterTurn" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "triggerMessageId" TEXT NOT NULL,
    "jobId" TEXT,
    "mode" "SetterRunMode" NOT NULL,
    "engine" "SetterEngine" NOT NULL,
    "harnessHash" TEXT NOT NULL,
    "harnessVersion" INTEGER,
    "phaseBefore" TEXT,
    "phaseAfter" TEXT,
    "scoreBefore" DOUBLE PRECISION,
    "scoreAfter" DOUBLE PRECISION,
    "decision" JSONB NOT NULL,
    "brief" JSONB,
    "bubbles" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "validation" JSONB NOT NULL,
    "repaired" BOOLEAN NOT NULL DEFAULT false,
    "outcome" TEXT NOT NULL,
    "error" TEXT,
    "latencyMs" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SetterTurn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SetterLlmUsage" (
    "id" TEXT NOT NULL,
    "turnId" TEXT,
    "instagramAccountId" TEXT NOT NULL,
    "agent" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL,
    "outputTokens" INTEGER NOT NULL,
    "cacheReadTokens" INTEGER NOT NULL,
    "cacheWriteTokens" INTEGER NOT NULL,
    "costMicroUsd" INTEGER NOT NULL,
    "latencyMs" INTEGER NOT NULL,
    "stopReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SetterLlmUsage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SetterCrmOutbox" (
    "id" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "dedupeKey" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SetterCrmOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SetterAccountSettings_instagramAccountId_key" ON "SetterAccountSettings"("instagramAccountId");

-- CreateIndex
CREATE INDEX "SetterHarnessVersion_clientKey_active_idx" ON "SetterHarnessVersion"("clientKey", "active");

-- CreateIndex
CREATE UNIQUE INDEX "SetterHarnessVersion_clientKey_version_key" ON "SetterHarnessVersion"("clientKey", "version");

-- CreateIndex
CREATE UNIQUE INDEX "SetterConversationState_conversationId_key" ON "SetterConversationState"("conversationId");

-- CreateIndex
CREATE INDEX "SetterTurn_instagramAccountId_createdAt_idx" ON "SetterTurn"("instagramAccountId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SetterTurn_conversationId_triggerMessageId_mode_key" ON "SetterTurn"("conversationId", "triggerMessageId", "mode");

-- CreateIndex
CREATE INDEX "SetterLlmUsage_instagramAccountId_createdAt_idx" ON "SetterLlmUsage"("instagramAccountId", "createdAt");

-- CreateIndex
CREATE INDEX "SetterLlmUsage_turnId_idx" ON "SetterLlmUsage"("turnId");

-- CreateIndex
CREATE UNIQUE INDEX "SetterCrmOutbox_dedupeKey_key" ON "SetterCrmOutbox"("dedupeKey");

-- CreateIndex
CREATE INDEX "SetterCrmOutbox_status_createdAt_idx" ON "SetterCrmOutbox"("status", "createdAt");

