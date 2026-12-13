-- AlterTable
ALTER TABLE "SetterAccountSettings" ADD COLUMN "bookingCalendarId" TEXT;

-- CreateTable
CREATE TABLE "SetterBooking" (
    "id" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "calendarId" TEXT,
    "title" TEXT,
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3),
    "bookedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'SCHEDULED',
    "noShow" BOOLEAN NOT NULL DEFAULT false,
    "inviteeName" TEXT,
    "inviteeEmails" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "utmContent" TEXT,
    "conversationId" TEXT,
    "matchMethod" TEXT,
    "excluded" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SetterBooking_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SetterBooking_source_externalId_key" ON "SetterBooking"("source", "externalId");

-- CreateIndex
CREATE INDEX "SetterBooking_instagramAccountId_startAt_idx" ON "SetterBooking"("instagramAccountId", "startAt");

-- CreateIndex
CREATE INDEX "SetterBooking_conversationId_idx" ON "SetterBooking"("conversationId");
