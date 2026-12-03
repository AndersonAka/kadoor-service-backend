import { Injectable, NotFoundException } from '@nestjs/common';
import { CreateApartmentDto } from './dto/create-apartment.dto';
import { UpdateApartmentDto } from './dto/update-apartment.dto';
import { QueryApartmentsDto } from './dto/query-apartments.dto';
import { PrismaService } from '../prisma/prisma.service';
import { ListingModerationService } from '../listings/listing-moderation.service';
import { ListingStatus, Prisma } from '@prisma/client';
import { buildCityFilterList } from '../common/cities-ci';

@Injectable()
export class ApartmentsService {
  constructor(
    private prisma: PrismaService,
    private moderation: ListingModerationService,
  ) {}

  /**
   * `overrides` permet de forcer partnerId/status côté serveur (ex: soumission par un
   * partenaire loueur -> status PENDING) sans dépendre de ce que le client envoie dans le DTO.
   */
  async create(createApartmentDto: CreateApartmentDto, overrides?: { partnerId?: string; status?: ListingStatus }) {
    if (!overrides?.partnerId) await this.moderation.assertOwnerPartner(createApartmentDto.partnerId, 'apartment');
    return this.prisma.apartment.create({
      data: { ...createApartmentDto, ...overrides },
    });
  }

  async findAll(query: QueryApartmentsDto) {
    const {
      type,
      city,
      minPrice,
      maxPrice,
      bedrooms,
      search,
      startDate,
      endDate,
      guests,
      page = 1,
      limit = 10,
      includeUnavailable,
      includeAllStatuses,
    } = query;

    const where: Prisma.ApartmentWhereInput = {};
    if (!includeUnavailable) {
      where.isAvailable = true;
    }

    // Vue publique : seuls les logements validés (APPROVED) sont visibles.
    // Un partenaire loueur soumet un logement en PENDING, invisible tant qu'un admin ne l'a pas validé.
    if (!includeAllStatuses) {
      where.status = 'APPROVED';
    } else if (query.status) {
      where.status = query.status;
    }

    // Filtre par type (Studio, T1, Villa… — comparaison insensible à la casse)
    if (type) {
      where.type = { equals: type, mode: 'insensitive' };
    }

    // Filtre par ville
    if (city) {
      where.city = {
        contains: city,
        mode: 'insensitive',
      };
    }

    // Filtre par prix
    if (minPrice !== undefined || maxPrice !== undefined) {
      where.pricePerNight = {};
      if (minPrice !== undefined) {
        where.pricePerNight.gte = minPrice;
      }
      if (maxPrice !== undefined) {
        where.pricePerNight.lte = maxPrice;
      }
    }

    // Filtre par nombre de chambres (filtre explicite > capacité voyageurs)
    if (bedrooms !== undefined) {
      where.bedrooms = { gte: bedrooms };
    } else if (typeof guests === 'number' && guests >= 1) {
      // Heuristique : 1 chambre ≈ 2 personnes
      where.bedrooms = { gte: Math.max(1, Math.ceil(guests / 2)) };
    }

    // Filtre de disponibilité : aucun Booking PENDING/CONFIRMED ne chevauche la période.
    if (startDate && endDate) {
      const start = new Date(startDate);
      const end = new Date(endDate);
      if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && start < end) {
        where.bookings = {
          none: {
            status: { in: ['PENDING', 'CONFIRMED'] },
            AND: [
              { startDate: { lt: end } },
              { endDate: { gt: start } },
            ],
          },
        };
      }
    }

    // Recherche textuelle
    if (search) {
      where.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
        { address: { contains: search, mode: 'insensitive' } },
        { city: { contains: search, mode: 'insensitive' } },
      ];
    }

    const skip = (page - 1) * limit;

    const [apartments, total] = await Promise.all([
      this.prisma.apartment.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        // Back-office : l'admin doit savoir quel partenaire a proposé le bien pour le modérer.
        ...(includeAllStatuses && {
          include: { partner: { select: { id: true, legalName: true, fullName: true, email: true } } },
        }),
      }),
      this.prisma.apartment.count({ where }),
    ]);

    return {
      data: apartments,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: string) {
    const apartment = await this.prisma.apartment.findUnique({
      where: { id },
      include: {
        bookings: {
          where: {
            status: {
              in: ['PENDING', 'CONFIRMED'],
            },
          },
          select: {
            startDate: true,
            endDate: true,
            status: true,
          },
        },
      },
    });

    if (!apartment) {
      throw new NotFoundException(`Appartement avec l'ID ${id} non trouvé`);
    }

    return apartment;
  }

  async checkAvailability(id: string, startDate: string, endDate: string) {
    const apartment = await this.findOne(id);

    const start = new Date(startDate);
    const end = new Date(endDate);

    if (start >= end) {
      return {
        available: false,
        reason: 'La date de fin doit être après la date de début',
        bookedDates: [],
      };
    }

    // Récupérer toutes les réservations pour la période
    const bookings = await this.prisma.booking.findMany({
      where: {
        apartmentId: id,
        status: {
          in: ['PENDING', 'CONFIRMED'],
        },
        OR: [
          {
            startDate: { lte: end },
            endDate: { gte: start },
          },
        ],
      },
      select: {
        startDate: true,
        endDate: true,
      },
    });

    // Générer la liste des dates réservées
    const bookedDates: string[] = [];
    bookings.forEach((booking) => {
      const bookingStart = new Date(booking.startDate);
      const bookingEnd = new Date(booking.endDate);
      const current = new Date(Math.max(bookingStart.getTime(), start.getTime()));
      const lastDate = new Date(Math.min(bookingEnd.getTime(), end.getTime()));
      
      while (current <= lastDate) {
        bookedDates.push(current.toISOString().split('T')[0]);
        current.setDate(current.getDate() + 1);
      }
    });

    // Vérifier s'il y a des conflits
    const hasConflict = bookings.length > 0;
    // Un bien non validé (PENDING/REJECTED) n'est jamais réservable, même via un lien direct.
    const available = !hasConflict && apartment.isAvailable && apartment.status === 'APPROVED';

    return {
      available,
      apartmentId: id,
      startDate,
      endDate,
      bookedDates,
    };
  }

  /** Mise à jour admin : contrôle du propriétaire, motif obligatoire au refus, notification du partenaire. */
  async update(id: string, updateApartmentDto: UpdateApartmentDto) {
    const previous = await this.prisma.apartment.findUnique({ where: { id }, select: { status: true } });
    if (!previous) throw new NotFoundException(`Appartement avec l'ID ${id} non trouvé`);
    if (updateApartmentDto.partnerId !== undefined) {
      await this.moderation.assertOwnerPartner(updateApartmentDto.partnerId, 'apartment');
    }
    this.moderation.normalizeStatusChange(updateApartmentDto);

    const updated = await this.prisma.apartment.update({
      where: { id },
      data: updateApartmentDto,
    });
    await this.moderation.notifyPartnerDecision('apartment', updated, previous.status);
    return updated;
  }

  /** Fiche publique : un bien non validé n'existe pas pour les visiteurs. */
  async findPublicOne(id: string) {
    const apartment = await this.findOne(id);
    if (apartment.status !== 'APPROVED') {
      throw new NotFoundException(`Appartement avec l'ID ${id} non trouvé`);
    }
    return apartment;
  }

  /** Villes distinctes des logements publiés ; repli référentiel CI si vide. */
  async findDistinctCities(): Promise<string[]> {
    const rows = await this.prisma.apartment.findMany({
      where: { status: 'APPROVED', isAvailable: true },
      select: { city: true },
      distinct: ['city'],
    });
    return buildCityFilterList(rows.map((r) => r.city));
  }

  remove(id: string) {
    return this.prisma.apartment.delete({
      where: { id },
    });
  }
}
