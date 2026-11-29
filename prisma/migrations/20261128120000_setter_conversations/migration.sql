-- Additive only: new tables for the AI setter. No campaign or sending state changes.
CREATE TYPE "SetterStatus" AS ENUM ('ACTIVE', 'HANDED_OFF', 'OWNER_TOOK_OVER', 'CLOSED');

CREATE TABLE "SetterConversation" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "instagramAccountId" TEXT NOT NULL,
  "participantId" TEXT NOT NULL,
  "participantUsername" TEXT,
  "zernioConversationId" TEXT,
  "status" "SetterStatus" NOT NULL DEFAULT 'ACTIVE',
  "phase" TEXT,
  "statusReason" TEXT,
  "sentMessageIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "sentTexts" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "linkSent" BOOLEAN NOT NULL DEFAULT false,
  "turns" INTEGER NOT NULL DEFAULT 0,
  "lastIncomingAt" TIMESTAMP(3),
  "lastReplyAt" TIMESTAMP(3),
  "reminderSentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "SetterConversation_instagramAccountId_participantId_key" ON "SetterConversation"("instagramAccountId", "participantId");
CREATE INDEX "SetterConversation_status_idx" ON "SetterConversation"("status");

CREATE TABLE "SetterEvent" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "conversationId" TEXT,
  "instagramAccountId" TEXT NOT NULL,
  "participantId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "detail" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "SetterEvent_conversationId_idx" ON "SetterEvent"("conversationId");
CREATE INDEX "SetterEvent_createdAt_idx" ON "SetterEvent"("createdAt");
