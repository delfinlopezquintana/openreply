-- AlterTable
ALTER TABLE "Automation" ADD COLUMN "openingDmHandToSetter" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "SetterConversation" ADD COLUMN "sourceAutomationId" TEXT;
