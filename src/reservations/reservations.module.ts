import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ReservationsService } from './reservations.service';
import { ReservationsController } from './reservations.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { VehiclesModule } from '../vehicles/vehicles.module';
import { ApartmentsModule } from '../apartments/apartments.module';
import { DocumentsModule } from '../documents/documents.module';
import { EmailModule } from '../email/email.module';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SettingsModule } from '../settings/settings.module';
import { PromoCodesModule } from '../promo-codes/promo-codes.module';
import { GeniusPayModule } from '../payments/providers/geniuspay/geniuspay.module';
import { PartnerAvailabilityService } from './partner-availability.service';

@Module({
  imports: [
    ConfigModule,
    PrismaModule,
    VehiclesModule,
    ApartmentsModule,
    DocumentsModule,
    EmailModule,
    AuthModule,
    NotificationsModule,
    SettingsModule,
    PromoCodesModule,
    GeniusPayModule,
  ],
  providers: [ReservationsService, PartnerAvailabilityService],
  controllers: [ReservationsController],
  exports: [ReservationsService, PartnerAvailabilityService],
})
export class ReservationsModule {}
