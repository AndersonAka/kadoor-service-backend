import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Request, UseGuards } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { RentalPartnersService } from './rental-partners.service';
import { ReservationsService } from '../reservations/reservations.service';
import { ProposeAlternativesDto } from '../reservations/dto/partner-booking-actions.dto';
import { CreateVehicleDto } from '../vehicles/dto/create-vehicle.dto';
import { CreateApartmentDto } from '../apartments/dto/create-apartment.dto';
import { UpdateVehicleDto } from '../vehicles/dto/update-vehicle.dto';
import { UpdateApartmentDto } from '../apartments/dto/update-apartment.dto';

@ApiTags('rental-partners')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('RENTAL_PARTNER')
@Controller('rental-partner')
export class RentalPartnersController {
  constructor(
    private readonly rentalPartnersService: RentalPartnersService,
    private readonly reservationsService: ReservationsService,
  ) {}

  @Get('profile')
  @ApiOperation({ summary: 'Profil partenaire du loueur connecté' })
  getProfile(@Request() req: any) {
    return this.rentalPartnersService.getMyProfile(req.user.id);
  }

  @Get('dashboard')
  @ApiOperation({ summary: 'Statistiques du tableau de bord loueur (flotte, réservations, revenus)' })
  getDashboard(@Request() req: any) {
    return this.rentalPartnersService.getDashboardStats(req.user.id);
  }

  @Get('vehicles')
  @ApiOperation({ summary: 'Véhicules rattachés au loueur connecté' })
  getVehicles(@Request() req: any) {
    return this.rentalPartnersService.getMyVehicles(req.user.id);
  }

  @Get('apartments')
  @ApiOperation({ summary: 'Logements rattachés au loueur connecté' })
  getApartments(@Request() req: any) {
    return this.rentalPartnersService.getMyApartments(req.user.id);
  }

  @Post('vehicles')
  @ApiOperation({ summary: 'Soumettre un nouveau véhicule (statut PENDING, validation admin requise avant publication)' })
  createVehicle(@Request() req: any, @Body() dto: CreateVehicleDto) {
    return this.rentalPartnersService.submitVehicle(req.user.id, dto);
  }

  @Post('apartments')
  @ApiOperation({ summary: 'Soumettre un nouveau logement (statut PENDING, validation admin requise avant publication)' })
  createApartment(@Request() req: any, @Body() dto: CreateApartmentDto) {
    return this.rentalPartnersService.submitApartment(req.user.id, dto);
  }

  @Patch('vehicles/:id')
  @ApiOperation({ summary: "Modifier un de ses véhicules (repasse en validation, sauf simple changement de disponibilité)" })
  updateVehicle(@Request() req: any, @Param('id') id: string, @Body() dto: UpdateVehicleDto) {
    return this.rentalPartnersService.updateMyVehicle(req.user.id, id, dto);
  }

  @Patch('apartments/:id')
  @ApiOperation({ summary: "Modifier un de ses logements (repasse en validation, sauf simple changement de disponibilité)" })
  updateApartment(@Request() req: any, @Param('id') id: string, @Body() dto: UpdateApartmentDto) {
    return this.rentalPartnersService.updateMyApartment(req.user.id, id, dto);
  }

  @Delete('vehicles/:id')
  @ApiOperation({ summary: 'Retirer un véhicule pas encore publié (en attente ou refusé, sans réservation)' })
  removeVehicle(@Request() req: any, @Param('id') id: string) {
    return this.rentalPartnersService.removeMyVehicle(req.user.id, id);
  }

  @Delete('apartments/:id')
  @ApiOperation({ summary: 'Retirer un logement pas encore publié (en attente ou refusé, sans réservation)' })
  removeApartment(@Request() req: any, @Param('id') id: string) {
    return this.rentalPartnersService.removeMyApartment(req.user.id, id);
  }

  @Get('bookings')
  @ApiOperation({ summary: 'Réservations reçues sur les biens du loueur connecté' })
  getBookings(
    @Request() req: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const parsedPage = Math.max(1, parseInt(page || '1', 10) || 1);
    const parsedLimit = Math.min(100, Math.max(1, parseInt(limit || '20', 10) || 20));
    return this.rentalPartnersService.getMyBookings(req.user.id, parsedPage, parsedLimit);
  }

  @Post('bookings/:id/confirm-availability')
  @ApiOperation({ summary: 'Confirmer la disponibilité → le client peut payer sous 24 h' })
  confirmAvailability(@Param('id') id: string, @Request() req: any) {
    return this.reservationsService.confirmPartnerAvailability(id, {
      id: req.user.id,
      role: req.user.role,
    });
  }

  @Post('bookings/:id/refuse-availability')
  @ApiOperation({ summary: 'Indiquer le bien indisponible sans alternative' })
  refuseAvailability(@Param('id') id: string, @Request() req: any) {
    return this.reservationsService.refusePartnerAvailability(id, {
      id: req.user.id,
      role: req.user.role,
    });
  }

  @Get('bookings/:id/alternative-candidates')
  @ApiOperation({ summary: 'Candidats alternatives (même type)' })
  listAlternatives(@Param('id') id: string, @Request() req: any) {
    return this.reservationsService.listPartnerAlternatives(id, {
      id: req.user.id,
      role: req.user.role,
    });
  }

  @Post('bookings/:id/propose-alternatives')
  @ApiOperation({ summary: 'Proposer des alternatives au client' })
  proposeAlternatives(
    @Param('id') id: string,
    @Body() dto: ProposeAlternativesDto,
    @Request() req: any,
  ) {
    return this.reservationsService.proposePartnerAlternatives(
      id,
      { id: req.user.id, role: req.user.role },
      dto,
    );
  }

  @Get('internal-reservations')
  @ApiOperation({ summary: 'Liste des blocages de dates (internes) d’un bien du loueur' })
  listInternal(
    @Request() req: any,
    @Query('vehicleId') vehicleId?: string,
    @Query('apartmentId') apartmentId?: string,
  ) {
    return this.reservationsService.listPartnerInternalReservations(
      req.user.id,
      vehicleId,
      apartmentId,
    );
  }

  @Post('internal-reservations')
  @ApiOperation({ summary: 'Bloquer des dates sur un de ses biens (avant ou après publication)' })
  createInternal(
    @Request() req: any,
    @Body()
    body: { vehicleId?: string; apartmentId?: string; startDate: string; endDate: string; note?: string },
  ) {
    return this.reservationsService.createPartnerInternalReservation(
      { id: req.user.id, email: req.user.email, role: req.user.role },
      body,
    );
  }

  @Patch('internal-reservations/:id')
  @ApiOperation({ summary: 'Modifier un blocage de dates créé par le loueur (pas ceux de Kadoor)' })
  updateInternal(
    @Request() req: any,
    @Param('id') id: string,
    @Body() body: { startDate: string; endDate: string; note?: string },
  ) {
    return this.reservationsService.updatePartnerInternalReservation(
      id,
      { id: req.user.id, email: req.user.email, role: req.user.role },
      body,
    );
  }

  @Patch('internal-reservations/:id/cancel')
  @ApiOperation({ summary: 'Annuler un blocage de dates créé par le loueur' })
  cancelInternal(@Request() req: any, @Param('id') id: string) {
    return this.reservationsService.cancelPartnerInternalReservation(id, {
      id: req.user.id,
      email: req.user.email,
      role: req.user.role,
    });
  }
}
