-- AlterTable
ALTER TABLE "SetterAccountSettings" ADD COLUMN "preCallEmail" TEXT;

-- AlterTable
ALTER TABLE "SetterBooking" ADD COLUMN "preCallSentAt" TIMESTAMP(3);
