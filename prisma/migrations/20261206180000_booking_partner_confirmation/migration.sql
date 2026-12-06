-- Flux réservation biens partenaires : confirmation dispo 24h puis paiement 24h
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "awaitingPartnerConfirmation" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "confirmationDeadline" TIMESTAMP(3);
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "paymentDeadline" TIMESTAMP(3);
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "availabilityConfirmedAt" TIMESTAMP(3);
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "availabilityConfirmedById" TEXT;
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "proposedAlternatives" JSONB;
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "proposalMessage" TEXT;
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "proposalMadeAt" TIMESTAMP(3);
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "awaitingClientChoice" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "Booking_awaitingPartnerConfirmation_confirmationDeadline_idx"
  ON "Booking"("awaitingPartnerConfirmation", "confirmationDeadline");
CREATE INDEX IF NOT EXISTS "Booking_paymentDeadline_status_idx"
  ON "Booking"("paymentDeadline", "status");
