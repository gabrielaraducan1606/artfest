-- Abonamente Pro/Business: solicitări de domeniu, calendar, discuții telefonice, notițe Admin,
-- evidența emailurilor fără duplicate. DOAR tabele noi + chei străine spre Vendor / VendorService.
-- Nu modifică date existente. Vezi backend/src/services/planServices/.

-- CreateEnum
CREATE TYPE "VendorDomainRequestStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "VendorMeetingStatus" AS ENUM ('SCHEDULED', 'COMPLETED', 'CANCELLED', 'NO_ANSWER');

-- CreateEnum
CREATE TYPE "VendorMeetingType" AS ENUM ('DOMAIN_SETUP');

-- CreateEnum
CREATE TYPE "VendorMeetingChannel" AS ENUM ('PHONE');

-- CreateTable
CREATE TABLE "VendorDomainRequest" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "slot" INTEGER NOT NULL DEFAULT 1,
    "serviceId" TEXT,
    "vendorSubscriptionId" TEXT,
    "stripeSubscriptionId" VARCHAR(255),
    "planCode" VARCHAR(32) NOT NULL,
    "source" VARCHAR(32) NOT NULL DEFAULT 'first_payment',
    "triggerInvoiceId" VARCHAR(255),
    "status" "VendorDomainRequestStatus" NOT NULL DEFAULT 'OPEN',
    "preferredDomain" VARCHAR(253),
    "configuredDomain" VARCHAR(253),
    "completedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorDomainRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MeetingCalendar" (
    "id" TEXT NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "hostUserId" TEXT,
    "meetingTypes" TEXT[],
    "timezone" VARCHAR(64) NOT NULL DEFAULT 'Europe/Bucharest',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "availability" JSONB NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MeetingCalendar_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorMeeting" (
    "id" TEXT NOT NULL,
    "calendarId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "domainRequestId" TEXT,
    "type" "VendorMeetingType" NOT NULL DEFAULT 'DOMAIN_SETUP',
    "channel" "VendorMeetingChannel" NOT NULL DEFAULT 'PHONE',
    "status" "VendorMeetingStatus" NOT NULL DEFAULT 'SCHEDULED',
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "durationMinutes" INTEGER NOT NULL,
    "phone" VARCHAR(32) NOT NULL,
    "preferredDomain" VARCHAR(253),
    "createdByRole" VARCHAR(16) NOT NULL,
    "createdByUserId" TEXT,
    "vendorConfirmedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelledByRole" VARCHAR(16),
    "cancelReason" VARCHAR(500),
    "rescheduledFromId" TEXT,
    "outcomeAt" TIMESTAMP(3),
    "outcomeByUserId" TEXT,
    "internalNotes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorMeeting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorAdminNote" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "scope" VARCHAR(32) NOT NULL DEFAULT 'subscription',
    "body" TEXT NOT NULL,
    "authorUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorAdminNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlanServiceDispatch" (
    "key" VARCHAR(191) NOT NULL,
    "kind" VARCHAR(48) NOT NULL,
    "vendorId" TEXT,
    "refId" TEXT,
    "status" VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlanServiceDispatch_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "VendorDomainRequest_serviceId_key" ON "VendorDomainRequest"("serviceId");

-- CreateIndex
CREATE INDEX "VendorDomainRequest_status_createdAt_idx" ON "VendorDomainRequest"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "VendorDomainRequest_vendorId_slot_key" ON "VendorDomainRequest"("vendorId", "slot");

-- CreateIndex
CREATE UNIQUE INDEX "MeetingCalendar_key_key" ON "MeetingCalendar"("key");

-- CreateIndex
CREATE UNIQUE INDEX "VendorMeeting_rescheduledFromId_key" ON "VendorMeeting"("rescheduledFromId");

-- CreateIndex
CREATE INDEX "VendorMeeting_calendarId_status_startsAt_idx" ON "VendorMeeting"("calendarId", "status", "startsAt");

-- CreateIndex
CREATE INDEX "VendorMeeting_vendorId_status_startsAt_idx" ON "VendorMeeting"("vendorId", "status", "startsAt");

-- CreateIndex
CREATE INDEX "VendorMeeting_domainRequestId_status_idx" ON "VendorMeeting"("domainRequestId", "status");

-- CreateIndex
CREATE INDEX "VendorMeeting_startsAt_idx" ON "VendorMeeting"("startsAt");

-- CreateIndex
CREATE INDEX "VendorAdminNote_vendorId_scope_createdAt_idx" ON "VendorAdminNote"("vendorId", "scope", "createdAt");

-- CreateIndex
CREATE INDEX "PlanServiceDispatch_status_updatedAt_idx" ON "PlanServiceDispatch"("status", "updatedAt");

-- AddForeignKey
ALTER TABLE "VendorDomainRequest" ADD CONSTRAINT "VendorDomainRequest_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorDomainRequest" ADD CONSTRAINT "VendorDomainRequest_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "VendorService"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorMeeting" ADD CONSTRAINT "VendorMeeting_calendarId_fkey" FOREIGN KEY ("calendarId") REFERENCES "MeetingCalendar"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorMeeting" ADD CONSTRAINT "VendorMeeting_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorMeeting" ADD CONSTRAINT "VendorMeeting_domainRequestId_fkey" FOREIGN KEY ("domainRequestId") REFERENCES "VendorDomainRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorMeeting" ADD CONSTRAINT "VendorMeeting_rescheduledFromId_fkey" FOREIGN KEY ("rescheduledFromId") REFERENCES "VendorMeeting"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorAdminNote" ADD CONSTRAINT "VendorAdminNote_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Indexuri parțiale (Prisma nu le poate exprima în schema.prisma):
-- un singur interval programat activ per calendar și oră de început (a doua linie de apărare după
-- lock-ul tranzacțional din vendorMeetings.js)
CREATE UNIQUE INDEX "VendorMeeting_calendar_start_scheduled_key" ON "VendorMeeting"("calendarId", "startsAt") WHERE "status" = 'SCHEDULED';

-- o singură programare activă per solicitare de domeniu
CREATE UNIQUE INDEX "VendorMeeting_domain_request_scheduled_key" ON "VendorMeeting"("domainRequestId") WHERE "status" = 'SCHEDULED' AND "domainRequestId" IS NOT NULL;

-- intervalul trebuie să aibă durată pozitivă
ALTER TABLE "VendorMeeting" ADD CONSTRAINT "VendorMeeting_interval_check" CHECK ("endsAt" > "startsAt");
