import { Injectable, BadRequestException, NotFoundException, ConflictException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { CreateReservationVehicleDto } from './dto/create-reservation-vehicle.dto';
import { CreateReservationApartmentDto } from './dto/create-reservation-apartment.dto';
import { VehiclesService, VehiclePricingSnapshot } from '../vehicles/vehicles.service';
import { ApartmentsService } from '../apartments/apartments.service';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import { GeniusPayService } from '../payments/providers/geniuspay/geniuspay.service';
import { SettingsService } from '../settings/settings.service';
import { PromoCodesService } from '../promo-codes/promo-codes.service';
import { AuditService } from '../audit/audit.service';
import { PartnerAvailabilityService } from './partner-availability.service';
import { ProposeAlternativesDto } from './dto/partner-booking-actions.dto';

/** Clés SiteSettings — forfaits kilométriques */
const MILEAGE_TIER1_KM_KEY   = 'mileage_tier1_limit';          // km/jour inclus (défaut 100)
const MILEAGE_TIER1_PRICE_KEY = 'mileage_tier1_price_per_km';  // FCFA/km (défaut 300)
const MILEAGE_TIER2_KM_KEY   = 'mileage_tier2_limit';          // km/jour inclus (défaut 200)
const MILEAGE_TIER2_PRICE_KEY = 'mileage_tier2_price_per_km';  // FCFA/km (défaut 270)
const MILEAGE_TIER3_KM_KEY   = 'mileage_tier3_limit';          // km/jour inclus (défaut 250)
const MILEAGE_TIER3_PRICE_KEY = 'mileage_tier3_price_per_km';  // FCFA/km (défaut 280)

@Injectable()
export class ReservationsService {
  constructor(
    private prisma: PrismaService,
    private vehiclesService: VehiclesService,
    private apartmentsService: ApartmentsService,
    private emailService: EmailService,
    private notificationsService: NotificationsService,
    private inAppNotifications: InAppNotificationsService,
    private geniusPayService: GeniusPayService,
    private configService: ConfigService,
    private settingsService: SettingsService,
    private promoCodesService: PromoCodesService,
    private audit: AuditService,
    private partnerAvailability: PartnerAvailabilityService,
  ) {}

  /** Tarification du véhicule (champs sur Vehicle). */
  private requireVehiclePricing(
    vehicle: {
      title?: string;
      tier1MileageDailyAmount?: number;
      tier2MileageDailyAmount?: number;
      tier3MileageDailyAmount?: number;
      overagePricePerKm?: number;
      insuranceAmount?: number;
      insuranceDiscountPercent?: number;
      typePricing?: VehiclePricingSnapshot | null;
    },
  ): VehiclePricingSnapshot {
    if (vehicle.typePricing) return vehicle.typePricing;
    if (
      vehicle.tier1MileageDailyAmount == null ||
      vehicle.tier2MileageDailyAmount == null ||
      vehicle.tier3MileageDailyAmount == null
    ) {
      throw new BadRequestException(
        `Tarification introuvable pour le véhicule « ${vehicle.title || 'sans titre'} ». Renseignez les forfaits sur la fiche véhicule.`,
      );
    }
    return {
      tier1MileageDailyAmount: vehicle.tier1MileageDailyAmount,
      tier2MileageDailyAmount: vehicle.tier2MileageDailyAmount,
      tier3MileageDailyAmount: vehicle.tier3MileageDailyAmount,
      overagePricePerKm: vehicle.overagePricePerKm ?? 350,
      insuranceAmount: vehicle.insuranceAmount ?? 15000,
      insuranceDiscountPercent: vehicle.insuranceDiscountPercent ?? 0,
    };
  }

  /** Enrichit le véhicule lié (affichage admin / détail réservation) */
  private attachVehiclePricing<T extends {
    tier1MileageDailyAmount?: number;
    tier2MileageDailyAmount?: number;
    tier3MileageDailyAmount?: number;
    overagePricePerKm?: number;
    insuranceAmount?: number;
    insuranceDiscountPercent?: number;
  }>(vehicle: T | null) {
    if (!vehicle) return null;
    if (vehicle.tier1MileageDailyAmount == null) {
      return { ...vehicle, typePricing: null, fromPriceTier1: null } as T & {
        typePricing: VehiclePricingSnapshot | null;
        fromPriceTier1: number | null;
      };
    }
    const typePricing: VehiclePricingSnapshot = {
      tier1MileageDailyAmount: vehicle.tier1MileageDailyAmount,
      tier2MileageDailyAmount: vehicle.tier2MileageDailyAmount ?? 0,
      tier3MileageDailyAmount: vehicle.tier3MileageDailyAmount ?? 0,
      overagePricePerKm: vehicle.overagePricePerKm ?? 350,
      insuranceAmount: vehicle.insuranceAmount ?? 15000,
      insuranceDiscountPercent: vehicle.insuranceDiscountPercent ?? 0,
    };
    return {
      ...vehicle,
      typePricing,
      fromPriceTier1: Math.round(typePricing.tier1MileageDailyAmount),
    } as T & {
      typePricing: VehiclePricingSnapshot;
      fromPriceTier1: number;
    };
  }

  /** Forfait km retenu pour le calcul (défaut : TIER1, moins de 150 km/j). */
  private resolveVehicleMileageTier(mileagePackage?: string | null): 'TIER1' | 'TIER2' | 'TIER3' {
    if (mileagePackage === 'TIER2' || mileagePackage === 'TIER3') return mileagePackage;
    return 'TIER1';
  }

  /**
   * Résout l’option chauffeur : obligatoire si driverRequired,
   * sinon seulement si le véhicule propose withDriver et que le client l’a choisi.
   */
  private resolveDriverOption(
    vehicle: { withDriver?: boolean; driverRequired?: boolean; driverDailyFee?: number; title?: string },
    requestedHasDriver?: boolean,
    days = 1,
  ): { hasDriver: boolean; driverFee: number | null } {
    if (vehicle.driverRequired) {
      const daily = vehicle.driverDailyFee ?? 10000;
      return { hasDriver: true, driverFee: Math.round(daily * Math.max(days, 1)) };
    }
    if (!vehicle.withDriver) {
      if (requestedHasDriver) {
        throw new BadRequestException(
          `Le véhicule « ${vehicle.title || ''} » ne propose pas l’option chauffeur.`,
        );
      }
      return { hasDriver: false, driverFee: null };
    }
    if (!requestedHasDriver) return { hasDriver: false, driverFee: null };
    const daily = vehicle.driverDailyFee ?? 10000;
    return { hasDriver: true, driverFee: Math.round(daily * Math.max(days, 1)) };
  }

  private calculateDays(startDate: Date, endDate: Date): number {
    const diffTime = Math.abs(endDate.getTime() - startDate.getTime());
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    // Nuits / jours de location : date de fin = jour de départ (exclu du séjour).
    // Ex. entrée 27/04, départ 03/05 → 6 nuits (27→28, …, 02→03).
    return Math.max(diffDays, 1);
  }

  /**
   * Crée une réservation de véhicule
   */
  async createVehicleReservation(userId: string, dto: CreateReservationVehicleDto) {
    const { vehicleId, startDate, endDate } = dto;

    const start = new Date(startDate);
    const end = new Date(endDate);

    // Validation des dates
    if (start >= end) {
      throw new BadRequestException('La date de fin doit être après la date de début');
    }

    if (start < new Date()) {
      throw new BadRequestException('La date de début ne peut pas être dans le passé');
    }

    // Vérifier la disponibilité
    const availability = await this.vehiclesService.checkAvailability(
      vehicleId,
      startDate,
      endDate,
    );

    if (!availability.available) {
      throw new ConflictException(
        `Le véhicule n'est pas disponible pour cette période. ${availability.reason || ''}`,
      );
    }

    // Récupérer le véhicule pour calculer le prix
    const vehicle = await this.vehiclesService.findOne(vehicleId);
    if (!vehicle) {
      throw new NotFoundException('Véhicule non trouvé');
    }

    if ((vehicle as { partnerId?: string | null }).partnerId) {
      throw new BadRequestException(
        'Ce bien nécessite une vérification de disponibilité. Utilisez le parcours de réservation standard.',
      );
    }

    const pricing = this.requireVehiclePricing(vehicle);

    const days = this.calculateDays(start, end);
    const tier = this.resolveVehicleMileageTier(dto.mileagePackage);
    const mileagePackageCost = await this.computeMileageCost(tier, days, pricing);
    const driver = this.resolveDriverOption(vehicle, dto.hasDriver, days);
    const totalPrice = mileagePackageCost + (driver.driverFee || 0);

    const reservation = await this.prisma.booking.create({
      data: {
        userId,
        vehicleId,
        startDate: start,
        endDate: end,
        pickupTime: dto.pickupTime || null,
        returnTime: dto.returnTime || null,
        totalPrice,
        status: 'PENDING',
        mileagePackage: tier,
        mileagePackageCost,
        hasDriver: driver.hasDriver,
        driverFee: driver.driverFee,
      },
      include: {
        vehicle: true,
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
          },
        },
      },
    });

    // Note: L'email de confirmation sera envoyé après paiement confirmé

    return reservation;
  }

  /**
   * Crée une réservation d'appartement
   */
  async createApartmentReservation(userId: string, dto: CreateReservationApartmentDto) {
    const { apartmentId, startDate, endDate } = dto;

    const start = new Date(startDate);
    const end = new Date(endDate);

    // Validation des dates
    if (start >= end) {
      throw new BadRequestException('La date de fin doit être après la date de début');
    }

    if (start < new Date()) {
      throw new BadRequestException('La date de début ne peut pas être dans le passé');
    }

    // Vérifier la disponibilité
    const availability = await this.apartmentsService.checkAvailability(
      apartmentId,
      startDate,
      endDate,
    );

    if (!availability.available) {
      throw new ConflictException(
        `L'appartement n'est pas disponible pour cette période. ${availability.reason || ''}`,
      );
    }

    // Récupérer l'appartement pour calculer le prix
    const apartment = await this.apartmentsService.findOne(apartmentId);
    if (!apartment) {
      throw new NotFoundException('Appartement non trouvé');
    }

    if ((apartment as { partnerId?: string | null }).partnerId) {
      throw new BadRequestException(
        'Ce bien nécessite une vérification de disponibilité. Utilisez le parcours de réservation standard.',
      );
    }

    // Calculer le prix total
    const days = this.calculateDays(start, end);
    const basePrice = apartment.pricePerNight * days;
    // TODO: Ajouter les suppléments (invités supplémentaires, etc.)
    const totalPrice = basePrice;

    // Créer la réservation
    const reservation = await this.prisma.booking.create({
      data: {
        userId,
        apartmentId,
        startDate: start,
        endDate: end,
        totalPrice,
        status: 'PENDING',
      },
      include: {
        apartment: true,
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
          },
        },
      },
    });

    // Note: L'email de confirmation sera envoyé après paiement confirmé

    return reservation;
  }

  /** Bornes du jour civil (Abidjan = UTC+0). */
  private dayBounds(ref = new Date()) {
    const day = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Abidjan',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(ref);
    return {
      start: new Date(`${day}T00:00:00.000Z`),
      end: new Date(`${day}T23:59:59.999Z`),
    };
  }

  private bookingListInclude = {
    vehicle: true,
    apartment: true,
    user: {
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
      },
    },
  } as const;

  /**
   * Récupère toutes les réservations (avec filtres et pagination)
   */
  async findAll(userId?: string, status?: string, page: number = 1, limit: number = 10) {
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 10));
    const where: any = {};

    if (userId) {
      where.userId = userId;
    }

    if (status) {
      where.status = status;
    }

    const total = await this.prisma.booking.count({ where });
    const totalPages = Math.ceil(total / safeLimit) || 1;
    const skip = (safePage - 1) * safeLimit;

    const data = await this.prisma.booking.findMany({
      where,
      include: this.bookingListInclude,
      orderBy: { createdAt: 'desc' },
      skip,
      take: safeLimit,
    });

    return {
      data,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages,
      },
    };
  }

  /**
   * Liste admin paginée (10/page) + résumé global pour les cartes stats.
   */
  async findAllAdmin(query: {
    status?: string;
    page?: number;
    limit?: number;
    search?: string;
    type?: string;
    period?: string;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query.limit) || 10));
    const where: any = {};

    if (query.status) where.status = query.status;
    if (query.type === 'vehicle') where.vehicleId = { not: null };
    if (query.type === 'apartment') where.apartmentId = { not: null };

    const { start, end } = this.dayBounds();
    if (query.period === 'today') {
      where.createdAt = { gte: start, lte: end };
    } else if (query.period === 'today-start') {
      where.startDate = { gte: start, lte: end };
    }

    const search = query.search?.trim();
    if (search) {
      where.OR = [
        {
          user: {
            OR: [
              { firstName: { contains: search, mode: 'insensitive' } },
              { lastName: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
            ],
          },
        },
        { vehicle: { title: { contains: search, mode: 'insensitive' } } },
        { apartment: { title: { contains: search, mode: 'insensitive' } } },
      ];
    }

    const skip = (page - 1) * limit;
    const nowStart = start;

    const overdueWhere = {
      status: 'PENDING' as const,
      OR: [{ startDate: { lt: nowStart } }, { endDate: { lt: nowStart } }],
    };

    const [
      data,
      total,
      statusGroups,
      todayCreated,
      todayStarting,
      revenueAgg,
      overdueCount,
      overduePending,
    ] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        include: this.bookingListInclude,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.booking.count({ where }),
      this.prisma.booking.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      this.prisma.booking.count({
        where: { createdAt: { gte: start, lte: end } },
      }),
      this.prisma.booking.count({
        where: { startDate: { gte: start, lte: end } },
      }),
      this.prisma.booking.aggregate({
        where: {
          status: { in: ['CONFIRMED', 'COMPLETED'] },
          source: { not: 'INTERNAL' },
        },
        _sum: { totalPrice: true },
      }),
      this.prisma.booking.count({ where: overdueWhere }),
      this.prisma.booking.findMany({
        where: overdueWhere,
        include: {
          vehicle: { select: { title: true } },
          apartment: { select: { title: true } },
          user: { select: { firstName: true, lastName: true } },
        },
        orderBy: { startDate: 'asc' },
        take: 5,
      }),
    ]);

    const countByStatus = Object.fromEntries(
      statusGroups.map((g) => [g.status, g._count._all]),
    ) as Record<string, number>;

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
      summary: {
        total: statusGroups.reduce((s, g) => s + g._count._all, 0),
        pending: countByStatus.PENDING || 0,
        confirmed: countByStatus.CONFIRMED || 0,
        cancelled: countByStatus.CANCELLED || 0,
        completed: countByStatus.COMPLETED || 0,
        todayCreated,
        todayStarting,
        totalRevenue: revenueAgg._sum.totalPrice || 0,
        overdueCount,
      },
      overduePreview: overduePending.map((r) => ({
        id: r.id,
        user: r.user,
        vehicle: r.vehicle,
        apartment: r.apartment,
      })),
    };
  }

  /**
   * Récupère une réservation par ID
   */
  async findOne(id: string) {
    const reservation = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        vehicle: true,
        apartment: true,
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
          },
        },
      },
    });

    if (!reservation) {
      throw new NotFoundException(`Réservation avec l'ID ${id} non trouvée`);
    }

    if (reservation.vehicle) {
      reservation.vehicle = this.attachVehiclePricing(reservation.vehicle) as typeof reservation.vehicle;
    }

    return reservation;
  }

  /** Date calendaire (YYYY-MM-DD) : début à 00:00 UTC, fin à 23:59 UTC (Abidjan = GMT). */
  private parseInternalDate(value: string, endOfDay: boolean): Date | null {
    if (!value) return null;
    if (value.includes('T')) {
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  /**
   * Passe en historique COMPLETED les réservations internes dont la période est terminée.
   */
  private async closeExpiredInternalReservations() {
    const expired = await this.prisma.booking.findMany({
      where: {
        source: 'INTERNAL',
        status: 'CONFIRMED',
        endDate: { lt: new Date() },
      },
      select: { id: true, vehicleId: true, apartmentId: true, startDate: true, endDate: true },
    });
    if (expired.length === 0) return;

    await this.prisma.booking.updateMany({
      where: { id: { in: expired.map((b) => b.id) } },
      data: { status: 'COMPLETED' },
    });

    for (const booking of expired) {
      await this.audit.record({
        action: 'booking.internal_completed',
        entityType: 'Booking',
        entityId: booking.id,
        outcome: 'SUCCESS',
        source: 'SYSTEM',
        summary: 'Réservation interne clôturée (période terminée)',
        after: {
          status: 'COMPLETED',
          startDate: booking.startDate,
          endDate: booking.endDate,
          vehicleId: booking.vehicleId,
          apartmentId: booking.apartmentId,
        },
      });
    }
  }

  async listInternalReservations(vehicleId?: string, apartmentId?: string) {
    await this.closeExpiredInternalReservations();
    return this.prisma.booking.findMany({
      where: {
        source: 'INTERNAL',
        ...(vehicleId ? { vehicleId } : {}),
        ...(apartmentId ? { apartmentId } : {}),
      },
      orderBy: { startDate: 'desc' },
      include: {
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
      take: 50,
    });
  }

  /** Vérifie que le bien appartient au partenaire loueur du userId. */
  private async assertListingOwnedByPartnerUser(
    partnerUserId: string,
    vehicleId?: string | null,
    apartmentId?: string | null,
  ) {
    const partner = await this.prisma.partner.findFirst({
      where: { userId: partnerUserId },
      select: { id: true, category: true },
    });
    if (!partner) throw new ForbiddenException('Compte partenaire introuvable');

    if (vehicleId) {
      const vehicle = await this.prisma.vehicle.findUnique({
        where: { id: vehicleId },
        select: { id: true, partnerId: true, title: true },
      });
      if (!vehicle) throw new NotFoundException('Véhicule introuvable');
      if (vehicle.partnerId !== partner.id) {
        throw new ForbiddenException('Ce véhicule ne vous est pas rattaché');
      }
      return { partner, label: vehicle.title };
    }

    const apartment = await this.prisma.apartment.findUnique({
      where: { id: apartmentId! },
      select: { id: true, partnerId: true, title: true },
    });
    if (!apartment) throw new NotFoundException('Appartement introuvable');
    if (apartment.partnerId !== partner.id) {
      throw new ForbiddenException('Ce logement ne vous est pas rattaché');
    }
    return { partner, label: apartment.title };
  }

  /**
   * Liste les réservations internes d’un bien du loueur.
   * `canManage` = créée par ce loueur (les internes admin sont en lecture seule).
   */
  async listPartnerInternalReservations(
    partnerUserId: string,
    vehicleId?: string,
    apartmentId?: string,
  ) {
    if (!vehicleId && !apartmentId) {
      throw new BadRequestException('Véhicule ou appartement requis');
    }
    if (vehicleId && apartmentId) {
      throw new BadRequestException('Un seul bien à la fois');
    }
    await this.assertListingOwnedByPartnerUser(partnerUserId, vehicleId, apartmentId);
    const rows = await this.listInternalReservations(vehicleId, apartmentId);
    return rows.map((row) => ({
      ...row,
      canManage: row.userId === partnerUserId,
      createdByStaff: row.userId !== partnerUserId,
    }));
  }

  /** Création interne par un loueur (ownership + notif staff). */
  async createPartnerInternalReservation(
    actor: { id: string; email?: string | null; role?: string | null },
    input: { vehicleId?: string; apartmentId?: string; startDate: string; endDate: string; note?: string },
  ) {
    return this.createInternalReservation(actor, input, {
      auditSource: 'PARTNER_UI',
      requirePartnerOwnerUserId: actor.id,
      notifyStaff: true,
    });
  }

  async updatePartnerInternalReservation(
    id: string,
    actor: { id: string; email?: string | null; role?: string | null },
    input: { startDate: string; endDate: string; note?: string },
  ) {
    return this.updateInternalReservation(id, actor, input, {
      auditSource: 'PARTNER_UI',
      requireCreatorUserId: actor.id,
      requirePartnerOwnerUserId: actor.id,
    });
  }

  async cancelPartnerInternalReservation(
    id: string,
    actor: { id: string; email?: string | null; role?: string | null },
  ) {
    return this.cancelInternalReservation(id, actor, {
      auditSource: 'PARTNER_UI',
      requireCreatorUserId: actor.id,
      requirePartnerOwnerUserId: actor.id,
    });
  }

  /**
   * Réservation interne : occupe le bien sur la période (statut CONFIRMED),
   * sans paiement ni notification client. Refus si une réservation PENDING ou CONFIRMED chevauche.
   * Autorisé aussi sur biens PENDING/REJECTED (blocage avant publication).
   */
  async createInternalReservation(
    actor: { id: string; email?: string | null; role?: string | null },
    input: { vehicleId?: string; apartmentId?: string; startDate: string; endDate: string; note?: string },
    options?: {
      auditSource?: 'ADMIN_UI' | 'PARTNER_UI';
      requirePartnerOwnerUserId?: string;
      notifyStaff?: boolean;
    },
  ) {
    const { vehicleId, apartmentId, startDate, endDate } = input;
    if (!vehicleId && !apartmentId) {
      throw new BadRequestException('Véhicule ou appartement requis');
    }
    if (vehicleId && apartmentId) {
      throw new BadRequestException('Une réservation interne concerne un seul bien');
    }

    const start = this.parseInternalDate(startDate, false);
    const end = this.parseInternalDate(endDate, true);
    if (!start || !end || start >= end) {
      throw new BadRequestException('La date de fin doit être après la date de début');
    }

    await this.closeExpiredInternalReservations();

    const conflict = await this.prisma.booking.findFirst({
      where: {
        status: { in: ['PENDING', 'CONFIRMED'] },
        startDate: { lte: end },
        endDate: { gte: start },
        ...(vehicleId ? { vehicleId } : { apartmentId }),
      },
      select: { id: true },
    });
    if (conflict) {
      throw new ConflictException(
        'Une réservation existe déjà sur cette période (en attente ou confirmée).',
      );
    }

    let listingLabel = '';
    if (options?.requirePartnerOwnerUserId) {
      const owned = await this.assertListingOwnedByPartnerUser(
        options.requirePartnerOwnerUserId,
        vehicleId,
        apartmentId,
      );
      listingLabel = owned.label;
    } else if (vehicleId) {
      const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, select: { id: true, title: true } });
      if (!vehicle) throw new NotFoundException('Véhicule introuvable');
      listingLabel = vehicle.title;
    } else {
      const apartment = await this.prisma.apartment.findUnique({
        where: { id: apartmentId },
        select: { id: true, title: true },
      });
      if (!apartment) throw new NotFoundException('Appartement introuvable');
      listingLabel = apartment.title;
    }

    const booking = await this.prisma.booking.create({
      data: {
        startDate: start,
        endDate: end,
        totalPrice: 0,
        status: 'CONFIRMED',
        source: 'INTERNAL',
        internalNote: input.note?.trim() || null,
        userId: actor.id,
        vehicleId: vehicleId || null,
        apartmentId: apartmentId || null,
      },
      include: {
        vehicle: { select: { id: true, title: true } },
        apartment: { select: { id: true, title: true } },
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    });

    const label = booking.vehicle?.title || booking.apartment?.title || listingLabel || booking.id;
    const auditSource = options?.auditSource || 'ADMIN_UI';
    await this.audit.record({
      action: 'booking.internal_create',
      entityType: 'Booking',
      entityId: booking.id,
      actorId: actor.id,
      actorEmail: actor.email || undefined,
      actorRole: actor.role || undefined,
      outcome: 'SUCCESS',
      source: auditSource,
      summary: `Réservation interne — ${label}`,
      after: {
        startDate: booking.startDate,
        endDate: booking.endDate,
        vehicleId: booking.vehicleId,
        apartmentId: booking.apartmentId,
        note: booking.internalNote,
        status: booking.status,
      },
    });

    if (options?.notifyStaff) {
      const startLabel = start.toLocaleDateString('fr-FR');
      const endLabel = end.toLocaleDateString('fr-FR');
      this.inAppNotifications
        .createAdminBroadcast({
          titleFr: 'Blocage de dates partenaire',
          titleEn: 'Partner date block',
          messageFr: `Le loueur a bloqué « ${label} » du ${startLabel} au ${endLabel}.`,
          messageEn: `The rental partner blocked "${label}" from ${startLabel} to ${endLabel}.`,
          link: `/admin/reservations/${booking.id}`,
        })
        .catch((err) => console.error('[Internal] Staff notify error:', err));
    }

    return booking;
  }

  async cancelInternalReservation(
    id: string,
    actor: { id: string; email?: string | null; role?: string | null },
    options?: {
      auditSource?: 'ADMIN_UI' | 'PARTNER_UI';
      requireCreatorUserId?: string;
      requirePartnerOwnerUserId?: string;
    },
  ) {
    const booking = await this.prisma.booking.findUnique({ where: { id } });
    if (!booking || booking.source !== 'INTERNAL') {
      throw new NotFoundException('Réservation interne introuvable');
    }
    if (options?.requirePartnerOwnerUserId) {
      await this.assertListingOwnedByPartnerUser(
        options.requirePartnerOwnerUserId,
        booking.vehicleId,
        booking.apartmentId,
      );
    }
    if (options?.requireCreatorUserId && booking.userId !== options.requireCreatorUserId) {
      throw new ForbiddenException('Cette réservation interne est en lecture seule (créée par Kadoor Service)');
    }
    if (booking.status === 'COMPLETED') {
      throw new BadRequestException('Cette réservation interne est déjà dans l\'historique');
    }
    if (booking.status === 'CANCELLED') return booking;

    const updated = await this.prisma.booking.update({
      where: { id },
      data: { status: 'CANCELLED' },
    });

    await this.audit.record({
      action: 'booking.internal_cancel',
      entityType: 'Booking',
      entityId: id,
      actorId: actor.id,
      actorEmail: actor.email || undefined,
      actorRole: actor.role || undefined,
      outcome: 'SUCCESS',
      source: options?.auditSource || 'ADMIN_UI',
      summary: 'Réservation interne annulée',
      before: { status: booking.status, startDate: booking.startDate, endDate: booking.endDate },
      after: { status: 'CANCELLED' },
    });

    return updated;
  }

  /**
   * Corrige une réservation interne (dates, note) sans en créer une nouvelle.
   * Le bien ne change pas. Une période déjà passée reste en historique COMPLETED.
   */
  async updateInternalReservation(
    id: string,
    actor: { id: string; email?: string | null; role?: string | null },
    input: { startDate: string; endDate: string; note?: string },
    options?: {
      auditSource?: 'ADMIN_UI' | 'PARTNER_UI';
      requireCreatorUserId?: string;
      requirePartnerOwnerUserId?: string;
    },
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        vehicle: { select: { id: true, title: true } },
        apartment: { select: { id: true, title: true } },
      },
    });
    if (!booking || booking.source !== 'INTERNAL') {
      throw new NotFoundException('Réservation interne introuvable');
    }
    if (options?.requirePartnerOwnerUserId) {
      await this.assertListingOwnedByPartnerUser(
        options.requirePartnerOwnerUserId,
        booking.vehicleId,
        booking.apartmentId,
      );
    }
    if (options?.requireCreatorUserId && booking.userId !== options.requireCreatorUserId) {
      throw new ForbiddenException('Cette réservation interne est en lecture seule (créée par Kadoor Service)');
    }
    if (booking.status === 'CANCELLED') {
      throw new BadRequestException('Une réservation interne annulée ne se modifie pas');
    }

    const start = this.parseInternalDate(input.startDate, false);
    const end = this.parseInternalDate(input.endDate, true);
    if (!start || !end || start >= end) {
      throw new BadRequestException('La date de fin doit être après la date de début');
    }

    await this.closeExpiredInternalReservations();

    const conflict = await this.prisma.booking.findFirst({
      where: {
        id: { not: id },
        status: { in: ['PENDING', 'CONFIRMED'] },
        startDate: { lte: end },
        endDate: { gte: start },
        ...(booking.vehicleId ? { vehicleId: booking.vehicleId } : { apartmentId: booking.apartmentId }),
      },
      select: { id: true },
    });
    if (conflict) {
      throw new ConflictException(
        'Une réservation existe déjà sur cette période (en attente ou confirmée).',
      );
    }

    const status = end < new Date() ? 'COMPLETED' : 'CONFIRMED';
    const updated = await this.prisma.booking.update({
      where: { id },
      data: {
        startDate: start,
        endDate: end,
        internalNote: input.note?.trim() || null,
        status,
      },
      include: {
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    });

    const label = booking.vehicle?.title || booking.apartment?.title || booking.id;
    await this.audit.record({
      action: 'booking.internal_update',
      entityType: 'Booking',
      entityId: id,
      actorId: actor.id,
      actorEmail: actor.email || undefined,
      actorRole: actor.role || undefined,
      outcome: 'SUCCESS',
      source: options?.auditSource || 'ADMIN_UI',
      summary: `Réservation interne corrigée — ${label}`,
      before: {
        startDate: booking.startDate,
        endDate: booking.endDate,
        note: booking.internalNote,
        status: booking.status,
      },
      after: {
        startDate: updated.startDate,
        endDate: updated.endDate,
        note: updated.internalNote,
        status: updated.status,
      },
    });

    return updated;
  }

  /**
   * Met à jour le statut d'une réservation
   */
  async updateStatus(id: string, status: string) {
    const validStatuses = ['PENDING', 'CONFIRMED', 'CANCELLED', 'COMPLETED'];
    if (!validStatuses.includes(status)) {
      throw new BadRequestException(`Statut invalide. Statuts valides: ${validStatuses.join(', ')}`);
    }

    const existing = await this.prisma.booking.findUnique({ where: { id }, select: { source: true } });
    if (!existing) throw new NotFoundException(`Réservation avec l'ID ${id} non trouvée`);
    if (existing.source === 'INTERNAL') {
      throw new BadRequestException(
        'Une réservation interne se corrige ou s\'annule depuis la fiche du bien.',
      );
    }

    const booking = await this.prisma.booking.update({
      where: { id },
      data: {
        status,
        ...(status === 'CONFIRMED' ? { confirmedAt: new Date() } : {}),
      },
      include: {
        vehicle: true,
        apartment: true,
        user: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });

    if (status === 'CANCELLED' && booking.source !== 'INTERNAL' && booking.user?.email) {
      this.emailService
        .sendCancellationEmail(booking, booking.user.email)
        .catch((err) => console.error('[ReservationsService] Cancellation email error:', err));
    }
    if (status === 'CANCELLED' && booking.source !== 'INTERNAL' && booking.userId) {
      const itemTitle = booking.vehicle?.title || booking.apartment?.title || 'votre réservation';
      this.inAppNotifications
        .notifyReservationCancelled(booking.userId, itemTitle, booking.id)
        .catch((err) => console.error('[ReservationsService] In-app cancel notif error:', err));
    }

    return booking;
  }

  /**
   * Annule une réservation (admin / usage interne).
   */
  async cancel(id: string) {
    return this.updateStatus(id, 'CANCELLED');
  }

  /** Fenêtre d’annulation client après paiement / confirmation : 24 h. */
  private static readonly CLIENT_CANCEL_HOURS_AFTER_CONFIRM = 24;

  /**
   * Annulation par le client propriétaire de la réservation.
   * PENDING : toujours possible.
   * CONFIRMED (payée) : uniquement dans les 24 h suivant la confirmation — passé ce délai, aucune annulation ni remboursement.
   */
  async cancelByClient(bookingId: string, userId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        vehicle: { select: { title: true, partnerId: true } },
        apartment: { select: { title: true, partnerId: true } },
        user: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });
    if (!booking) throw new NotFoundException('Réservation non trouvée');
    if (booking.userId !== userId) {
      throw new ForbiddenException("Vous n'avez pas accès à cette réservation");
    }
    if (booking.source === 'INTERNAL') {
      throw new BadRequestException('Cette réservation ne peut pas être annulée ainsi');
    }
    if (booking.status === 'CANCELLED') {
      return booking;
    }
    if (booking.status === 'COMPLETED') {
      throw new BadRequestException('Une réservation terminée ne peut pas être annulée');
    }
    if (booking.status === 'CONFIRMED') {
      const confirmedAt = booking.confirmedAt || booking.updatedAt;
      const deadline = new Date(
        confirmedAt.getTime() +
          ReservationsService.CLIENT_CANCEL_HOURS_AFTER_CONFIRM * 60 * 60 * 1000,
      );
      if (new Date() > deadline) {
        throw new BadRequestException(
          'Le délai d’annulation de 24 h après confirmation est dépassé. Aucune annulation ni remboursement n’est possible.',
        );
      }
    } else if (booking.status !== 'PENDING') {
      throw new BadRequestException('Cette réservation ne peut pas être annulée');
    }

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
        vehicle: { select: { title: true, partnerId: true } },
        apartment: { select: { title: true, partnerId: true } },
        user: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });

    const title = updated.vehicle?.title || updated.apartment?.title || 'votre réservation';

    if (updated.user?.email) {
      this.emailService
        .sendCancellationEmail(updated, updated.user.email)
        .catch((err) => console.error('[cancelByClient] Cancellation email error:', err));
    }
    this.inAppNotifications
      .notifyReservationCancelled(updated.userId, title, updated.id)
      .catch((err) => console.error('[cancelByClient] In-app cancel notif error:', err));

    this.inAppNotifications
      .createNotification({
        type: 'RESERVATION_CANCELLED',
        titleFr: 'Annulation client',
        titleEn: 'Client cancellation',
        messageFr: `Le client a annulé la réservation « ${title} ».`,
        messageEn: `The client cancelled the booking for "${title}".`,
        link: `/admin/reservations/${bookingId}`,
        isGlobal: true,
      })
      .catch((err) => console.error('[cancelByClient] Staff notif error:', err));

    this.emailService
      .sendAdminAlert(
        `Annulation client — ${title}`,
        `
          <h1 style="color:#b91c1c;font-size:22px;">Annulation client</h1>
          <p>Le client a annulé la réservation <strong>« ${title} »</strong>.</p>
          <p>Réf. : ${bookingId}</p>
        `,
      )
      .catch((err) => console.error('[cancelByClient] Admin email error:', err));

    const partnerId = updated.vehicle?.partnerId || updated.apartment?.partnerId;
    if (partnerId) {
      const partner = await this.prisma.partner.findUnique({
        where: { id: partnerId },
        select: {
          userId: true,
          email: true,
          fullName: true,
          legalName: true,
          user: { select: { email: true } },
        },
      });
      if (partner?.userId) {
        this.inAppNotifications
          .createNotification({
            type: 'RESERVATION_CANCELLED',
            titleFr: 'Réservation annulée par le client',
            titleEn: 'Booking cancelled by client',
            messageFr: `Le client a annulé sa demande pour « ${title} ».`,
            messageEn: `The client cancelled their request for "${title}".`,
            link: `/espace-partenaire/reservations`,
            userId: partner.userId,
          })
          .catch((err) => console.error('[cancelByClient] Partner notif error:', err));
      }
      const partnerEmail = (partner?.email || partner?.user?.email || '').trim().toLowerCase();
      if (partnerEmail) {
        this.emailService
          .sendPartnerStaffActionNotice({
            email: partnerEmail,
            partnerName: partner?.fullName || partner?.legalName || undefined,
            itemTitle: title,
            actionLabel: 'Réservation annulée par le client',
            detail: 'Le client a annulé sa demande. Les dates sont de nouveau libres.',
          })
          .catch((err) => console.error('[cancelByClient] Partner email error:', err));
      }
    }

    await this.audit.record({
      action: 'booking.cancelled_by_client',
      entityType: 'Booking',
      entityId: bookingId,
      actorId: userId,
      outcome: 'SUCCESS',
      source: 'API',
      summary: `Annulation client — ${title}`,
      before: { status: booking.status },
      after: { status: 'CANCELLED' },
    });

    return updated;
  }

  // ─── GeniusPay Payment Methods ─────────────────────────────────────────

  /**
   * Lit un paramètre numérique dans SiteSettings.
   * Retourne `defaultValue` si la clé est absente ou invalide.
   */
  private async getNumericSetting(key: string, defaultValue: number): Promise<number> {
    const setting = await this.settingsService.findByKey(key);
    if (!setting) return defaultValue;
    const parsed = parseFloat(setting.value);
    return isNaN(parsed) ? defaultValue : parsed;
  }

  /**
   * Supplément assurance : montant fixe et % de réduction issus de la grille du véhicule.
   * totalWithInsurance = basePrice − réduction + assurance
   */
  private computeInsurance(
    basePrice: number,
    pricing: VehiclePricingSnapshot,
  ): {
    insurancePrice: number;
    insuranceDiscount: number;
    totalWithInsurance: number;
  } {
    const insurancePrice = pricing.insuranceAmount;
    const discountPercent = pricing.insuranceDiscountPercent;
    const insuranceDiscount = Math.round(basePrice * (discountPercent / 100));
    const totalWithInsurance = basePrice - insuranceDiscount + insurancePrice;
    return { insurancePrice, insuranceDiscount, totalWithInsurance };
  }

  /**
   * Montant location sur la durée : tarif journalier du forfait km × nb de jours
   * (sans prix « base » séparé).
   */
  private async computeMileageCost(
    tier: 'TIER1' | 'TIER2' | 'TIER3',
    days: number,
    pricing?: VehiclePricingSnapshot | null,
  ): Promise<number> {
    if (pricing) {
      if (tier === 'TIER1') {
        return Math.round(pricing.tier1MileageDailyAmount * days);
      }
      if (tier === 'TIER2') {
        return Math.round(pricing.tier2MileageDailyAmount * days);
      }
      return Math.round(pricing.tier3MileageDailyAmount * days);
    }

    let kmKey: string, priceKey: string, defaultKm: number, defaultPrice: number;

    if (tier === 'TIER1') {
      kmKey = MILEAGE_TIER1_KM_KEY; priceKey = MILEAGE_TIER1_PRICE_KEY; defaultKm = 100; defaultPrice = 300;
    } else if (tier === 'TIER2') {
      kmKey = MILEAGE_TIER2_KM_KEY; priceKey = MILEAGE_TIER2_PRICE_KEY; defaultKm = 200; defaultPrice = 270;
    } else {
      kmKey = MILEAGE_TIER3_KM_KEY; priceKey = MILEAGE_TIER3_PRICE_KEY; defaultKm = 250; defaultPrice = 280;
    }

    const kmPerDay = await this.getNumericSetting(kmKey, defaultKm);
    const pricePerKm = await this.getNumericSetting(priceKey, defaultPrice);

    return Math.round(kmPerDay * pricePerKm * days);
  }

  /**
   * Applique éventuellement un code promo sur un montant.
   * Lance une exception si le code est invalide.
   */
  private async applyPromoCode(
    code: string | undefined,
    amount: number,
    itemType: 'VEHICLE' | 'APARTMENT',
    userId?: string,
  ): Promise<{ promoCode: string | null; promoCodeId: string | null; promoDiscount: number | null; finalAmount: number }> {
    if (!code || !code.trim()) {
      return { promoCode: null, promoCodeId: null, promoDiscount: null, finalAmount: amount };
    }

    const result = await this.promoCodesService.validate(code, amount, itemType, userId);
    if (!result.valid || !result.promo) {
      throw new BadRequestException(result.reason || 'Code promo invalide');
    }

    return {
      promoCode: result.promo.code,
      promoCodeId: result.promo.id,
      promoDiscount: result.promo.discount,
      finalAmount: result.promo.finalAmount,
    };
  }

  private buildCallbackUrl(bookingId: string): string {
    const webAppUrl = this.configService.get<string>('WEB_APP_URL') || 'http://localhost:3000';
    const defaultLocale = this.configService.get<string>('WEB_APP_DEFAULT_LOCALE') || 'fr';
    return `${webAppUrl}/${defaultLocale}/payment/callback?bookingId=${bookingId}`;
  }

  /** Include utilisé pour les emails / réponses après confirmation de paiement */
  private getBookingConfirmationInclude() {
    return {
      vehicle: true,
      apartment: true,
      user: { select: { id: true, email: true, firstName: true, lastName: true, phone: true } },
    };
  }

  /**
   * Passe la réservation de PENDING à CONFIRMED de façon atomique.
   * Évite les doubles envois d'email lorsque verifyPayment et le webhook
   * (ou des retries) arrivent en concurrence.
   */
  private async tryTransitionBookingToConfirmed(
    bookingId: string,
    options?: { paymentReference?: string },
  ) {
    const where: { id: string; status: string; paymentReference?: string } = {
      id: bookingId,
      status: 'PENDING',
    };
    if (options?.paymentReference) {
      where.paymentReference = options.paymentReference;
    }

    const updateResult = await this.prisma.booking.updateMany({
      where,
      data: { status: 'CONFIRMED', confirmedAt: new Date() },
    });

    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: this.getBookingConfirmationInclude(),
    });

    return { transitioned: updateResult.count > 0, booking };
  }

  private async afterBookingConfirmed(confirmed: any, bookingId: string) {
    const itemTitle = confirmed?.vehicle?.title || confirmed?.apartment?.title || 'votre réservation';
    if (confirmed?.user?.email) {
      this.emailService.sendReservationConfirmation(confirmed, confirmed.user.email).catch(
        (err) => console.error('Erreur email confirmation réservation:', err),
      );
    }
    if (confirmed?.promoCodeId) {
      this.promoCodesService
        .incrementUsage(confirmed.promoCodeId)
        .catch((err) => console.error('[verifyPayment] Promo usage error:', err));
    }
    if (confirmed?.userId) {
      this.notificationsService
        .sendReservationConfirmation(confirmed.userId, bookingId, confirmed.vehicle ? 'vehicle' : 'apartment')
        .catch((err) => console.error('[verifyPayment] Push notification error:', err));
      // In-app : client (confirmé) + staff (paiement reçu)
      this.inAppNotifications
        .notifyReservationConfirmed(confirmed.userId, itemTitle, bookingId)
        .catch((err) => console.error('[verifyPayment] In-app client notif error:', err));
      this.inAppNotifications
        .notifyPaymentReceived(confirmed.userId, confirmed.totalPrice || 0, bookingId)
        .catch((err) => console.error('[verifyPayment] In-app staff notif error:', err));
    }
  }

  /** Notifie le staff qu'une nouvelle réservation PENDING a été créée. */
  private notifyStaffNewBooking(booking: {
    id: string;
    userId: string;
    vehicle?: { title?: string } | null;
    apartment?: { title?: string } | null;
  }) {
    const itemTitle = booking.vehicle?.title || booking.apartment?.title || 'Service';
    this.inAppNotifications
      .notifyNewReservation(booking.userId, itemTitle, booking.id)
      .catch((err) => console.error('[Reservations] In-app new booking notif error:', err));
  }

  /**
   * Crée une réservation de véhicule PENDING puis initie le paiement GeniusPay.
   * Retourne { booking, paymentUrl }
   */
  async initiateVehiclePayment(
    userId: string,
    userEmail: string,
    dto: CreateReservationVehicleDto,
  ) {
    const { vehicleId, startDate, endDate } = dto;
    const start = new Date(startDate);
    const end = new Date(endDate);

    if (start >= end) throw new BadRequestException('La date de fin doit être après la date de début');
    if (start < new Date()) throw new BadRequestException('La date de début ne peut pas être dans le passé');

    const availability = await this.vehiclesService.checkAvailability(vehicleId, startDate, endDate);
    if (!availability.available) {
      throw new ConflictException(`Le véhicule n'est pas disponible. ${availability.reason || ''}`);
    }

    const vehicle = await this.vehiclesService.findOne(vehicleId);
    if (!vehicle) throw new NotFoundException('Véhicule non trouvé');

    const pricing = this.requireVehiclePricing(vehicle);

    const days = this.calculateDays(start, end);

    const tier = this.resolveVehicleMileageTier(dto.mileagePackage);
    const mileagePackageCost = await this.computeMileageCost(tier, days, pricing);
    const priceWithMileage = mileagePackageCost;
    const driver = this.resolveDriverOption(vehicle, dto.hasDriver, days);

    let totalPrice = priceWithMileage;
    let insurancePrice: number | null = null;
    let insuranceDiscount: number | null = null;

    if (dto.hasInsurance) {
      const insurance = this.computeInsurance(priceWithMileage, pricing);
      totalPrice = insurance.totalWithInsurance;
      insurancePrice = insurance.insurancePrice;
      insuranceDiscount = insurance.insuranceDiscount;
    }

    totalPrice += driver.driverFee || 0;

    const promo = await this.applyPromoCode(dto.promoCode, totalPrice, 'VEHICLE', userId);
    totalPrice = promo.finalAmount;

    const isPartnerListing = !!(vehicle as { partnerId?: string | null }).partnerId;
    const confirmationDeadline = isPartnerListing
      ? this.partnerAvailability.hoursFromNow(24)
      : null;

    const booking = await this.prisma.booking.create({
      data: {
        userId,
        vehicleId,
        startDate: start,
        endDate: end,
        pickupTime: dto.pickupTime || null,
        returnTime: dto.returnTime || null,
        totalPrice,
        status: 'PENDING',
        hasInsurance: dto.hasInsurance ?? false,
        insurancePrice,
        insuranceDiscount,
        hasDriver: driver.hasDriver,
        driverFee: driver.driverFee,
        mileagePackage: tier,
        mileagePackageCost,
        promoCode: promo.promoCode,
        promoCodeId: promo.promoCodeId,
        promoDiscount: promo.promoDiscount,
        awaitingPartnerConfirmation: isPartnerListing,
        confirmationDeadline,
      },
      include: {
        vehicle: true,
        user: { select: { id: true, email: true, firstName: true, lastName: true, phone: true } },
      },
    });

    // Biens hors Kadoor : pas de paiement immédiat — confirmation de disponibilité sous 24 h
    if (isPartnerListing) {
      await this.partnerAvailability.notifyPartnerAndStaffNewRequest(booking);
      return {
        booking,
        paymentUrl: null,
        requiresConfirmation: true,
        message: this.partnerAvailability.clientPendingMessage(),
      };
    }

    const callbackUrl = this.buildCallbackUrl(booking.id);
    const result = await this.geniusPayService.createPayment({
      amount: totalPrice,
      description: `Réservation véhicule — ${vehicle.title || vehicleId}`,
      customer: { email: userEmail, firstName: booking.user?.firstName || undefined, lastName: booking.user?.lastName || undefined },
      success_url: callbackUrl,
      error_url: callbackUrl,
      metadata: {
        paymentType: 'booking',
        entityId: booking.id,
        userId,
        type: 'vehicle',
        vehicleId,
      },
    });

    const updated = await this.prisma.booking.update({
      where: { id: booking.id },
      data: { paymentReference: result.reference },
      include: {
        vehicle: true,
        user: { select: { id: true, email: true, firstName: true, lastName: true, phone: true } },
      },
    });

    this.notifyStaffNewBooking(updated);

    return { booking: updated, paymentUrl: result.checkout_url };
  }

  /**
   * Crée une réservation d'appartement PENDING puis initie le paiement GeniusPay.
   * Retourne { booking, paymentUrl }
   */
  async initiateApartmentPayment(
    userId: string,
    userEmail: string,
    dto: CreateReservationApartmentDto,
  ) {
    const { apartmentId, startDate, endDate } = dto;
    const start = new Date(startDate);
    const end = new Date(endDate);

    if (start >= end) throw new BadRequestException('La date de fin doit être après la date de début');
    if (start < new Date()) throw new BadRequestException('La date de début ne peut pas être dans le passé');

    const availability = await this.apartmentsService.checkAvailability(apartmentId, startDate, endDate);
    if (!availability.available) {
      throw new ConflictException(`L'appartement n'est pas disponible. ${availability.reason || ''}`);
    }

    const apartment = await this.apartmentsService.findOne(apartmentId);
    if (!apartment) throw new NotFoundException('Appartement non trouvé');

    const days = this.calculateDays(start, end);
    const nightsPrice = apartment.pricePerNight * days;
    const cleaningFee = apartment.cleaningFee ?? 0;
    let totalPrice = nightsPrice + cleaningFee;

    const promo = await this.applyPromoCode(dto.promoCode, totalPrice, 'APARTMENT', userId);
    totalPrice = promo.finalAmount;

    const isPartnerListing = !!(apartment as { partnerId?: string | null }).partnerId;
    const confirmationDeadline = isPartnerListing
      ? this.partnerAvailability.hoursFromNow(24)
      : null;

    const booking = await this.prisma.booking.create({
      data: {
        userId,
        apartmentId,
        startDate: start,
        endDate: end,
        totalPrice,
        cleaningFee: cleaningFee > 0 ? cleaningFee : null,
        status: 'PENDING',
        promoCode: promo.promoCode,
        promoCodeId: promo.promoCodeId,
        promoDiscount: promo.promoDiscount,
        awaitingPartnerConfirmation: isPartnerListing,
        confirmationDeadline,
      },
      include: {
        apartment: true,
        user: { select: { id: true, email: true, firstName: true, lastName: true, phone: true } },
      },
    });

    if (isPartnerListing) {
      await this.partnerAvailability.notifyPartnerAndStaffNewRequest(booking);
      return {
        booking,
        paymentUrl: null,
        requiresConfirmation: true,
        message: this.partnerAvailability.clientPendingMessage(),
      };
    }

    const callbackUrl = this.buildCallbackUrl(booking.id);
    const result = await this.geniusPayService.createPayment({
      amount: totalPrice,
      description: `Réservation logement — ${apartment.title || apartmentId}`,
      customer: { email: userEmail, firstName: booking.user?.firstName || undefined, lastName: booking.user?.lastName || undefined },
      success_url: callbackUrl,
      error_url: callbackUrl,
      metadata: {
        paymentType: 'booking',
        entityId: booking.id,
        userId,
        type: 'apartment',
        apartmentId,
      },
    });

    const updated = await this.prisma.booking.update({
      where: { id: booking.id },
      data: { paymentReference: result.reference },
      include: {
        apartment: true,
        user: { select: { id: true, email: true, firstName: true, lastName: true, phone: true } },
      },
    });

    this.notifyStaffNewBooking(updated);

    return { booking: updated, paymentUrl: result.checkout_url };
  }

  /**
   * Vérifie le paiement GeniusPay et confirme la réservation.
   */
  async verifyPayment(bookingId: string) {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId } });
    if (!booking) throw new NotFoundException('Réservation non trouvée');

    if (booking.status === 'CONFIRMED') {
      const full = await this.prisma.booking.findUnique({
        where: { id: bookingId },
        include: this.getBookingConfirmationInclude(),
      });
      return { booking: full, status: 'success', message: 'Paiement déjà confirmé' };
    }

    if (!booking.paymentReference) {
      throw new BadRequestException('Aucune référence de paiement associée');
    }

    const verification = await this.geniusPayService.getPayment(booking.paymentReference);

    if (verification.status === 'success') {
      const { transitioned, booking: confirmed } = await this.tryTransitionBookingToConfirmed(bookingId);
      if (!confirmed) throw new NotFoundException('Réservation non trouvée');

      if (transitioned) {
        await this.afterBookingConfirmed(confirmed, bookingId);
        await this.audit.record({
          action: 'booking.confirmed_by_payment',
          entityType: 'Booking',
          entityId: bookingId,
          outcome: 'SUCCESS',
          source: 'SYSTEM',
          summary: 'Réservation confirmée après vérification paiement',
          metadata: { reference: booking.paymentReference },
          before: { status: 'PENDING' },
          after: { status: 'CONFIRMED' },
        });
      }

      return { booking: confirmed, status: 'success', paymentStatus: verification.status };
    }

    if (verification.status === 'failed') {
      await this.prisma.booking.update({ where: { id: bookingId }, data: { status: 'CANCELLED' } });
      await this.audit.record({
        action: 'booking.cancelled_by_payment',
        entityType: 'Booking',
        entityId: bookingId,
        outcome: 'FAILURE',
        source: 'SYSTEM',
        summary: 'Réservation annulée — paiement échoué',
        metadata: { reference: booking.paymentReference },
      });
      return { booking, status: 'failed', paymentStatus: verification.status };
    }

    return { booking, status: 'pending', paymentStatus: verification.status };
  }

  /**
   * Relance le checkout GeniusPay pour une réservation PENDING (paiement interrompu / expiré).
   * Crée une nouvelle référence et met à jour paymentReference.
   */
  async resumePayment(bookingId: string, userId: string, userEmail: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        vehicle: true,
        apartment: true,
        user: { select: { id: true, email: true, firstName: true, lastName: true, phone: true } },
      },
    });

    if (!booking) throw new NotFoundException('Réservation non trouvée');
    if (booking.userId !== userId) {
      throw new ForbiddenException("Vous n'avez pas accès à cette réservation");
    }
    if (booking.status !== 'PENDING') {
      throw new BadRequestException('Seules les réservations en attente de paiement peuvent être réglées');
    }
    if (booking.awaitingPartnerConfirmation) {
      throw new BadRequestException(
        'La disponibilité du bien est encore en cours de vérification. Le paiement sera possible ensuite.',
      );
    }
    if (booking.awaitingClientChoice) {
      throw new BadRequestException(
        'Veuillez d’abord choisir une option proposée avant de payer.',
      );
    }
    if (booking.paymentDeadline && booking.paymentDeadline < new Date()) {
      throw new BadRequestException('Le délai de paiement est dépassé. Cette réservation a expiré.');
    }
    if (!booking.totalPrice || booking.totalPrice <= 0) {
      throw new BadRequestException('Montant de réservation invalide');
    }

    const title = booking.vehicle?.title || booking.apartment?.title || bookingId;
    const kind = booking.vehicleId ? 'vehicle' : 'apartment';
    const callbackUrl = this.buildCallbackUrl(booking.id);

    const result = await this.geniusPayService.createPayment({
      amount: booking.totalPrice,
      description: `Réservation ${kind === 'vehicle' ? 'véhicule' : 'appartement'} — ${title}`,
      customer: {
        email: userEmail || booking.user?.email,
        firstName: booking.user?.firstName || undefined,
        lastName: booking.user?.lastName || undefined,
      },
      success_url: callbackUrl,
      error_url: callbackUrl,
      metadata: {
        paymentType: 'booking',
        entityId: booking.id,
        userId,
        type: kind,
        vehicleId: booking.vehicleId || undefined,
        apartmentId: booking.apartmentId || undefined,
        resume: true,
      },
    });

    const updated = await this.prisma.booking.update({
      where: { id: booking.id },
      data: { paymentReference: result.reference },
      include: {
        vehicle: true,
        apartment: true,
        user: { select: { id: true, email: true, firstName: true, lastName: true, phone: true } },
      },
    });

    await this.audit.record({
      action: 'booking.payment_resumed',
      entityType: 'Booking',
      entityId: bookingId,
      outcome: 'SUCCESS',
      source: 'API',
      actorId: userId,
      actorEmail: userEmail || booking.user?.email || undefined,
      summary: 'Checkout GeniusPay relancé pour réservation en attente',
      metadata: { reference: result.reference },
    });

    return { booking: updated, paymentUrl: result.checkout_url };
  }

  /**
   * Activation / annulation depuis le webhook GeniusPay (après re-vérification API).
   */
  async applyPaymentResultFromWebhook(bookingId: string, success: boolean) {
    const existing = await this.prisma.booking.findUnique({ where: { id: bookingId } });
    if (!existing) return { status: 'ok', message: 'Booking not found' };
    if (existing.status === 'CONFIRMED' || existing.status === 'CANCELLED') {
      return { status: 'ok', message: 'Already processed' };
    }

    if (success) {
      const { transitioned, booking: confirmed } = await this.tryTransitionBookingToConfirmed(existing.id, {
        paymentReference: existing.paymentReference || undefined,
      });
      if (transitioned && confirmed) {
        await this.afterBookingConfirmed(confirmed, confirmed.id);
        await this.audit.record({
          action: 'booking.confirmed_by_payment',
          entityType: 'Booking',
          entityId: bookingId,
          outcome: 'SUCCESS',
          source: 'WEBHOOK',
          summary: 'Réservation confirmée via webhook paiement',
          metadata: { reference: existing.paymentReference },
        });
      }
    } else {
      const cancelResult = await this.prisma.booking.updateMany({
        where: { id: existing.id, status: 'PENDING' },
        data: { status: 'CANCELLED' },
      });
      if (cancelResult.count === 0) {
        return { status: 'ok', message: 'Already processed' };
      }
      await this.audit.record({
        action: 'booking.cancelled_by_payment',
        entityType: 'Booking',
        entityId: bookingId,
        outcome: 'FAILURE',
        source: 'WEBHOOK',
        summary: 'Réservation annulée via webhook paiement',
        metadata: { reference: existing.paymentReference },
      });
      const cancelled = await this.prisma.booking.findUnique({
        where: { id: existing.id },
        include: {
          vehicle: true,
          apartment: true,
          user: { select: { id: true, email: true, firstName: true, lastName: true } },
        },
      });
      if (cancelled?.user?.email) {
        this.emailService
          .sendCancellationEmail(cancelled, cancelled.user.email)
          .catch((err) => console.error('[Webhook] Cancellation email error:', err));
      }
    }

    return { status: 'ok' };
  }

  // ─── Flux disponibilité biens partenaires ───────────────────────────────

  confirmPartnerAvailability(bookingId: string, actor: { id: string; role?: string }) {
    return this.partnerAvailability.confirmAvailability(bookingId, actor);
  }

  refusePartnerAvailability(bookingId: string, actor: { id: string; role?: string }) {
    return this.partnerAvailability.refuseAvailability(bookingId, actor);
  }

  proposePartnerAlternatives(
    bookingId: string,
    actor: { id: string; role?: string },
    dto: ProposeAlternativesDto,
  ) {
    return this.partnerAvailability.proposeAlternatives(bookingId, actor, dto);
  }

  listPartnerAlternatives(bookingId: string, actor: { id: string; role?: string }) {
    return this.partnerAvailability.listAlternativeCandidates(bookingId, actor);
  }

  acceptBookingAlternative(bookingId: string, userId: string, alternativeId: string) {
    return this.partnerAvailability.acceptAlternative(bookingId, userId, alternativeId);
  }

  declineBookingAlternatives(bookingId: string, userId: string) {
    return this.partnerAvailability.declineAlternatives(bookingId, userId);
  }
}
