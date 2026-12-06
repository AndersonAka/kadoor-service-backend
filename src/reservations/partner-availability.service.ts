import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import { ProposeAlternativesDto } from './dto/partner-booking-actions.dto';

const CONFIRMATION_HOURS = 24;
const PAYMENT_HOURS = 24;
const WARNING_MINUTES = 30;
const EXPIRY_POLL_MS = 5 * 60 * 1000;

type AlternativeSnap = { id: string; kind: 'vehicle' | 'apartment'; title: string };

@Injectable()
export class PartnerAvailabilityService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PartnerAvailabilityService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private prisma: PrismaService,
    private inApp: InAppNotificationsService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      this.runDeadlineJobs().catch((err) =>
        this.logger.error('runDeadlineJobs failed', err),
      );
    }, EXPIRY_POLL_MS);
    // Premier passage différé pour ne pas ralentir le boot
    setTimeout(() => {
      this.runDeadlineJobs().catch(() => undefined);
    }, 15_000);
  }

  private async runDeadlineJobs() {
    await this.sendExpiryWarnings();
    await this.expireOverdueBookings();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  hoursFromNow(hours: number): Date {
    return new Date(Date.now() + hours * 60 * 60 * 1000);
  }

  /** Message client post-réservation — sans jargon partenaire. */
  clientPendingMessage(): string {
    return 'Votre demande de réservation a bien été enregistrée. Nous vérifions la disponibilité du bien et vous recontacterons sous 24 heures pour la suite.';
  }

  async notifyPartnerAndStaffNewRequest(booking: {
    id: string;
    userId: string;
    vehicleId?: string | null;
    apartmentId?: string | null;
    vehicle?: { title?: string | null; partnerId?: string | null } | null;
    apartment?: { title?: string | null; partnerId?: string | null } | null;
  }) {
    const title = booking.vehicle?.title || booking.apartment?.title || 'Bien';
    const partnerId = booking.vehicle?.partnerId || booking.apartment?.partnerId;

    await this.inApp.createNotification({
      type: 'RESERVATION_NEW',
      titleFr: 'Demande enregistrée',
      titleEn: 'Request received',
      messageFr: this.clientPendingMessage(),
      messageEn:
        'Your booking request has been recorded. We are checking availability and will get back to you within 24 hours.',
      link: `/bookings/${booking.id}`,
      userId: booking.userId,
    });

    await this.inApp.createNotification({
      type: 'RESERVATION_NEW',
      titleFr: 'Demande de disponibilité',
      titleEn: 'Availability request',
      messageFr: `Nouvelle demande pour « ${title} » — confirmation sous 24 h.`,
      messageEn: `New request for "${title}" — confirm within 24h.`,
      link: `/admin/reservations/${booking.id}`,
      isGlobal: true,
    });
    if (partnerId) {
      const partner = await this.prisma.partner.findUnique({
        where: { id: partnerId },
        select: { userId: true, email: true },
      });
      if (partner?.userId) {
        await this.inApp.createNotification({
          type: 'RESERVATION_NEW',
          titleFr: 'Nouvelle demande de réservation',
          titleEn: 'New booking request',
          messageFr: `Une demande concerne « ${title} ». Merci de confirmer la disponibilité sous 24 h.`,
          messageEn: `A request concerns "${title}". Please confirm availability within 24h.`,
          link: `/espace-partenaire/reservations`,
          userId: partner.userId,
        });
      }
    }
  }

  private async assertCanManagePartnerBooking(
    bookingId: string,
    actor: { id: string; role?: string },
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        vehicle: { select: { id: true, title: true, type: true, partnerId: true, images: true } },
        apartment: { select: { id: true, title: true, type: true, partnerId: true, images: true } },
        user: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });
    if (!booking) throw new NotFoundException('Réservation non trouvée');
    if (booking.status !== 'PENDING' || !booking.awaitingPartnerConfirmation) {
      throw new BadRequestException('Cette réservation n’attend plus de confirmation de disponibilité');
    }

    const partnerId = booking.vehicle?.partnerId || booking.apartment?.partnerId;
    if (!partnerId) {
      throw new BadRequestException('Cette réservation ne concerne pas un bien partenaire');
    }

    const isStaff = ['ADMIN', 'MANAGER', 'COMMERCIAL'].includes(actor.role || '');
    if (isStaff) return booking;

    const partner = await this.prisma.partner.findFirst({
      where: { id: partnerId, userId: actor.id },
      select: { id: true },
    });
    if (!partner) throw new ForbiddenException('Accès refusé à cette réservation');
    return booking;
  }

  /** Bien indisponible sans alternative → annulation + notif client. */
  async refuseAvailability(bookingId: string, actor: { id: string; role?: string }) {
    await this.assertCanManagePartnerBooking(bookingId, actor);
    return this.cancelPendingWithClientNotice(
      bookingId,
      'Le bien demandé n’est malheureusement pas disponible sur vos dates. Votre demande a été annulée — vous pouvez en formuler une nouvelle.',
    );
  }

  /** Suggestions d’alternatives (même type, APPROVED, hors bien d’origine). */
  async listAlternativeCandidates(bookingId: string, actor: { id: string; role?: string }) {
    const booking = await this.assertCanManagePartnerBooking(bookingId, actor);
    const kind: 'vehicle' | 'apartment' = booking.vehicleId ? 'vehicle' : 'apartment';
    const originalType = kind === 'vehicle' ? booking.vehicle?.type : booking.apartment?.type;
    const excludeId = kind === 'vehicle' ? booking.vehicleId! : booking.apartmentId!;

    if (kind === 'vehicle') {
      const vehicles = await this.prisma.vehicle.findMany({
        where: {
          id: { not: excludeId },
          status: 'APPROVED',
          isAvailable: true,
          ...(originalType ? { type: originalType } : {}),
        },
        select: {
          id: true,
          title: true,
          type: true,
          location: true,
          images: true,
          partnerId: true,
          tier1MileageDailyAmount: true,
        },
        take: 40,
        orderBy: { updatedAt: 'desc' },
      });
      const free: typeof vehicles = [];
      for (const v of vehicles) {
        const clash = await this.prisma.booking.findFirst({
          where: {
            vehicleId: v.id,
            status: { in: ['PENDING', 'CONFIRMED'] },
            AND: [{ startDate: { lt: booking.endDate } }, { endDate: { gt: booking.startDate } }],
          },
          select: { id: true },
        });
        if (!clash) free.push(v);
      }
      return { kind, type: originalType, items: free };
    }

    const apartments = await this.prisma.apartment.findMany({
      where: {
        id: { not: excludeId },
        status: 'APPROVED',
        isAvailable: true,
        ...(originalType ? { type: originalType } : {}),
      },
      select: {
        id: true,
        title: true,
        type: true,
        city: true,
        images: true,
        partnerId: true,
        pricePerNight: true,
      },
      take: 40,
      orderBy: { updatedAt: 'desc' },
    });
    const free: typeof apartments = [];
    for (const a of apartments) {
      const clash = await this.prisma.booking.findFirst({
        where: {
          apartmentId: a.id,
          status: { in: ['PENDING', 'CONFIRMED'] },
          AND: [{ startDate: { lt: booking.endDate } }, { endDate: { gt: booking.startDate } }],
        },
        select: { id: true },
      });
      if (!clash) free.push(a);
    }
    return { kind, type: originalType, items: free };
  }

  /** Disponible → ouvre le délai de paiement 24 h (prix déjà figé). */
  async confirmAvailability(bookingId: string, actor: { id: string; role?: string }) {
    const booking = await this.assertCanManagePartnerBooking(bookingId, actor);
    const paymentDeadline = this.hoursFromNow(PAYMENT_HOURS);
    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        awaitingPartnerConfirmation: false,
        awaitingClientChoice: false,
        proposedAlternatives: Prisma.DbNull,
        proposalMessage: null,
        availabilityConfirmedAt: new Date(),
        availabilityConfirmedById: actor.id,
        paymentDeadline,
        confirmationDeadline: null,
        expiryWarningSentAt: null,
      },
      include: {
        vehicle: true,
        apartment: true,
        user: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });

    const title = booking.vehicle?.title || booking.apartment?.title || 'votre bien';
    await this.inApp.createNotification({
      type: 'RESERVATION_CONFIRMED',
      titleFr: 'Disponibilité confirmée',
      titleEn: 'Availability confirmed',
      messageFr: `Bonne nouvelle : « ${title} » est disponible. Réglez votre réservation sous 24 heures.`,
      messageEn: `Good news: "${title}" is available. Please pay within 24 hours.`,
      link: `/bookings/${bookingId}`,
      userId: updated.userId,
    });

    return updated;
  }

  /** Indisponible + propositions (même type) pour le client. */
  async proposeAlternatives(
    bookingId: string,
    actor: { id: string; role?: string },
    dto: ProposeAlternativesDto,
  ) {
    const booking = await this.assertCanManagePartnerBooking(bookingId, actor);
    const kind: 'vehicle' | 'apartment' = booking.vehicleId ? 'vehicle' : 'apartment';
    const originalType = kind === 'vehicle' ? booking.vehicle?.type : booking.apartment?.type;

    const snaps: AlternativeSnap[] = [];
    for (const id of dto.alternativeIds) {
      if (kind === 'vehicle') {
        const v = await this.prisma.vehicle.findFirst({
          where: { id, status: 'APPROVED', isAvailable: true },
          select: { id: true, title: true, type: true },
        });
        if (!v) throw new BadRequestException(`Véhicule alternatif introuvable : ${id}`);
        if (originalType && v.type !== originalType) {
          throw new BadRequestException(`L’alternative « ${v.title} » n’est pas du même type (${originalType})`);
        }
        snaps.push({ id: v.id, kind: 'vehicle', title: v.title });
      } else {
        const a = await this.prisma.apartment.findFirst({
          where: { id, status: 'APPROVED', isAvailable: true },
          select: { id: true, title: true, type: true },
        });
        if (!a) throw new BadRequestException(`Logement alternatif introuvable : ${id}`);
        if (originalType && a.type && a.type !== originalType) {
          throw new BadRequestException(`L’alternative « ${a.title} » n’est pas du même type (${originalType})`);
        }
        snaps.push({ id: a.id, kind: 'apartment', title: a.title });
      }
    }

    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        awaitingPartnerConfirmation: false,
        awaitingClientChoice: true,
        proposedAlternatives: snaps,
        proposalMessage: dto.message?.trim() || null,
        proposalMadeAt: new Date(),
        // Le client a 24 h pour choisir (réutilise confirmationDeadline)
        confirmationDeadline: this.hoursFromNow(CONFIRMATION_HOURS),
        expiryWarningSentAt: null,
      },
      include: {
        vehicle: true,
        apartment: true,
        user: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });

    const title = booking.vehicle?.title || booking.apartment?.title || 'le bien demandé';
    await this.inApp.createNotification({
      type: 'SYSTEM',
      titleFr: 'Autres options disponibles',
      titleEn: 'Other options available',
      messageFr: `« ${title} » n’est plus libre sur vos dates. Nous vous proposons ${snaps.length} alternative(s) — consultez votre réservation.`,
      messageEn: `"${title}" is unavailable for your dates. We propose ${snaps.length} alternative(s) — check your booking.`,
      link: `/bookings/${bookingId}`,
      userId: updated.userId,
    });

    return updated;
  }

  /** Client accepte une alternative (prix figé). */
  async acceptAlternative(bookingId: string, userId: string, alternativeId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { vehicle: true, apartment: true },
    });
    if (!booking) throw new NotFoundException('Réservation non trouvée');
    if (booking.userId !== userId) throw new ForbiddenException('Accès refusé');
    if (booking.status !== 'PENDING' || !booking.awaitingClientChoice) {
      throw new BadRequestException('Aucune proposition en attente sur cette réservation');
    }

    const alts = (booking.proposedAlternatives as AlternativeSnap[] | null) || [];
    const chosen = alts.find((a) => a.id === alternativeId);
    if (!chosen) throw new BadRequestException('Alternative invalide');

    // Vérifier dispo calendaire de l’alternative
    const overlap = await this.prisma.booking.findFirst({
      where: {
        id: { not: bookingId },
        status: { in: ['PENDING', 'CONFIRMED'] },
        ...(chosen.kind === 'vehicle' ? { vehicleId: chosen.id } : { apartmentId: chosen.id }),
        AND: [{ startDate: { lt: booking.endDate } }, { endDate: { gt: booking.startDate } }],
      },
      select: { id: true },
    });
    if (overlap) {
      throw new BadRequestException('Cette alternative n’est plus disponible sur vos dates');
    }

    const paymentDeadline = this.hoursFromNow(PAYMENT_HOURS);
    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        vehicleId: chosen.kind === 'vehicle' ? chosen.id : null,
        apartmentId: chosen.kind === 'apartment' ? chosen.id : null,
        awaitingClientChoice: false,
        awaitingPartnerConfirmation: false,
        proposedAlternatives: Prisma.DbNull,
        proposalMessage: null,
        paymentDeadline,
        confirmationDeadline: null,
        availabilityConfirmedAt: new Date(),
        expiryWarningSentAt: null,
        // totalPrice inchangé (figé)
      },
      include: {
        vehicle: true,
        apartment: true,
        user: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });

    await this.inApp.createNotification({
      type: 'RESERVATION_CONFIRMED',
      titleFr: 'Option enregistrée',
      titleEn: 'Option saved',
      messageFr: `Vous avez choisi « ${chosen.title} ». Réglez votre réservation sous 24 heures.`,
      messageEn: `You chose "${chosen.title}". Please pay within 24 hours.`,
      link: `/bookings/${bookingId}`,
      userId,
    });
    await this.inApp.createNotification({
      type: 'RESERVATION_NEW',
      titleFr: 'Client a choisi une alternative',
      titleEn: 'Client chose an alternative',
      messageFr: `Réservation ${bookingId.slice(0, 8)}… → « ${chosen.title} »`,
      messageEn: `Booking ${bookingId.slice(0, 8)}… → "${chosen.title}"`,
      link: `/admin/reservations/${bookingId}`,
      isGlobal: true,
    });

    return updated;
  }

  /** Client refuse les alternatives → annulation. */
  async declineAlternatives(bookingId: string, userId: string) {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId } });
    if (!booking) throw new NotFoundException('Réservation non trouvée');
    if (booking.userId !== userId) throw new ForbiddenException('Accès refusé');
    if (booking.status !== 'PENDING' || !booking.awaitingClientChoice) {
      throw new BadRequestException('Aucune proposition en attente');
    }
    return this.cancelPendingWithClientNotice(bookingId, 'Vous avez décliné les alternatives proposées. La demande a été annulée.');
  }

  async cancelPendingWithClientNotice(bookingId: string, clientMessageFr: string) {
    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        status: 'CANCELLED',
        awaitingPartnerConfirmation: false,
        awaitingClientChoice: false,
        confirmationDeadline: null,
        paymentDeadline: null,
      },
      include: {
        vehicle: { select: { title: true } },
        apartment: { select: { title: true } },
        user: { select: { id: true, email: true } },
      },
    });
    const title = updated.vehicle?.title || updated.apartment?.title || 'votre réservation';
    await this.inApp.createNotification({
      type: 'RESERVATION_CANCELLED',
      titleFr: 'Réservation annulée',
      titleEn: 'Reservation cancelled',
      messageFr: clientMessageFr.replace('votre réservation', `« ${title} »`),
      messageEn: `Your reservation for "${title}" was cancelled.`,
      link: `/bookings`,
      userId: updated.userId,
    });
    return updated;
  }

  /** Rappel ~30 min avant expiration auto (une fois par délai). */
  async sendExpiryWarnings() {
    const now = new Date();
    const warnUntil = new Date(now.getTime() + WARNING_MINUTES * 60 * 1000);

    const markWarned = async (id: string) => {
      await this.prisma.booking.update({
        where: { id },
        data: { expiryWarningSentAt: now },
      });
    };

    // 1) Confirmation disponibilité → staff + partenaire (+ client informé)
    const confirmSoon = await this.prisma.booking.findMany({
      where: {
        status: 'PENDING',
        awaitingPartnerConfirmation: true,
        expiryWarningSentAt: null,
        confirmationDeadline: { gt: now, lte: warnUntil },
      },
      include: {
        vehicle: { select: { title: true, partnerId: true } },
        apartment: { select: { title: true, partnerId: true } },
      },
      take: 50,
    });
    for (const b of confirmSoon) {
      const title = b.vehicle?.title || b.apartment?.title || 'Bien';
      const partnerId = b.vehicle?.partnerId || b.apartment?.partnerId;
      await this.inApp.createNotification({
        type: 'SYSTEM',
        titleFr: 'Délai bientôt expiré',
        titleEn: 'Deadline approaching',
        messageFr: `Confirmation de disponibilité pour « ${title} » : moins de 30 minutes restantes.`,
        messageEn: `Availability confirmation for "${title}": less than 30 minutes left.`,
        link: `/admin/reservations/${b.id}`,
        isGlobal: true,
      });
      if (partnerId) {
        const partner = await this.prisma.partner.findUnique({
          where: { id: partnerId },
          select: { userId: true },
        });
        if (partner?.userId) {
          await this.inApp.createNotification({
            type: 'SYSTEM',
            titleFr: 'Action requise sous 30 min',
            titleEn: 'Action needed within 30 min',
            messageFr: `La demande pour « ${title} » expire bientôt. Confirmez la disponibilité ou proposez une alternative.`,
            messageEn: `The request for "${title}" expires soon. Confirm availability or propose an alternative.`,
            link: `/espace-partenaire/reservations`,
            userId: partner.userId,
          });
        }
      }
      await this.inApp.createNotification({
        type: 'SYSTEM',
        titleFr: 'Demande bientôt expirée',
        titleEn: 'Request expiring soon',
        messageFr: `Votre demande pour « ${title} » expire dans moins de 30 minutes si la disponibilité n’est pas confirmée.`,
        messageEn: `Your request for "${title}" expires in less than 30 minutes if availability is not confirmed.`,
        link: `/bookings/${b.id}`,
        userId: b.userId,
      });
      await markWarned(b.id);
    }

    // 2) Choix d’alternative → client
    const choiceSoon = await this.prisma.booking.findMany({
      where: {
        status: 'PENDING',
        awaitingClientChoice: true,
        expiryWarningSentAt: null,
        confirmationDeadline: { gt: now, lte: warnUntil },
      },
      include: {
        vehicle: { select: { title: true } },
        apartment: { select: { title: true } },
      },
      take: 50,
    });
    for (const b of choiceSoon) {
      const title = b.vehicle?.title || b.apartment?.title || 'votre réservation';
      await this.inApp.createNotification({
        type: 'SYSTEM',
        titleFr: 'Choix à faire sous 30 min',
        titleEn: 'Choose within 30 min',
        messageFr: `Les options proposées pour « ${title} » expirent bientôt. Choisissez une alternative ou la demande sera annulée.`,
        messageEn: `Proposed options for "${title}" expire soon. Choose an alternative or the request will be cancelled.`,
        link: `/bookings/${b.id}`,
        userId: b.userId,
      });
      await markWarned(b.id);
    }

    // 3) Paiement → client
    const paymentSoon = await this.prisma.booking.findMany({
      where: {
        status: 'PENDING',
        awaitingPartnerConfirmation: false,
        awaitingClientChoice: false,
        expiryWarningSentAt: null,
        paymentDeadline: { gt: now, lte: warnUntil },
      },
      include: {
        vehicle: { select: { title: true } },
        apartment: { select: { title: true } },
      },
      take: 50,
    });
    for (const b of paymentSoon) {
      const title = b.vehicle?.title || b.apartment?.title || 'votre réservation';
      await this.inApp.createNotification({
        type: 'SYSTEM',
        titleFr: 'Paiement sous 30 min',
        titleEn: 'Pay within 30 min',
        messageFr: `Le délai de paiement pour « ${title} » expire bientôt. Réglez maintenant pour conserver votre réservation.`,
        messageEn: `The payment window for "${title}" expires soon. Pay now to keep your reservation.`,
        link: `/bookings/${b.id}`,
        userId: b.userId,
      });
      await markWarned(b.id);
    }

    const warned = confirmSoon.length + choiceSoon.length + paymentSoon.length;
    if (warned > 0) {
      this.logger.log(`Sent expiry warnings for ${warned} booking(s)`);
    }
  }

  /** Job : expire confirmations / choix client / délais de paiement. */
  async expireOverdueBookings() {
    const now = new Date();

    const expiredConfirmation = await this.prisma.booking.findMany({
      where: {
        status: 'PENDING',
        awaitingPartnerConfirmation: true,
        confirmationDeadline: { lt: now },
      },
      select: { id: true },
      take: 50,
    });
    for (const b of expiredConfirmation) {
      await this.cancelPendingWithClientNotice(
        b.id,
        'Délai dépassé : nous n’avons pas pu confirmer la disponibilité à temps. Votre demande a été annulée. Vous pouvez en formuler une nouvelle.',
      );
    }

    const expiredChoice = await this.prisma.booking.findMany({
      where: {
        status: 'PENDING',
        awaitingClientChoice: true,
        confirmationDeadline: { lt: now },
      },
      select: { id: true },
      take: 50,
    });
    for (const b of expiredChoice) {
      await this.cancelPendingWithClientNotice(
        b.id,
        'Délai dépassé pour choisir une alternative. Votre demande a été annulée.',
      );
    }

    const expiredPayment = await this.prisma.booking.findMany({
      where: {
        status: 'PENDING',
        awaitingPartnerConfirmation: false,
        awaitingClientChoice: false,
        paymentDeadline: { lt: now },
      },
      select: { id: true },
      take: 50,
    });
    for (const b of expiredPayment) {
      await this.cancelPendingWithClientNotice(
        b.id,
        'Délai de paiement dépassé. Votre réservation a été annulée. Vous pouvez recommencer une demande.',
      );
    }

    const total =
      expiredConfirmation.length + expiredChoice.length + expiredPayment.length;
    if (total > 0) {
      this.logger.log(`Expired ${total} partner-flow booking(s)`);
    }
  }
}
