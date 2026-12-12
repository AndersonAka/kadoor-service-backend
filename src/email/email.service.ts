import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OneSignalService } from '../notifications/onesignal.service';
import { PrismaService } from '../prisma/prisma.service';
import * as handlebars from 'handlebars';

@Injectable()
export class EmailService implements OnModuleInit {
  private readonly logger = new Logger(EmailService.name);
  private readonly fromName: string;
  private readonly fromAddress: string;
  private readonly frontendUrl: string;

  constructor(
    private readonly oneSignalService: OneSignalService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    this.fromName = (this.configService.get<string>('EMAIL_FROM_NAME') || 'KADOOR SERVICE').trim();
    this.fromAddress = (
      this.configService.get<string>('EMAIL_FROM_ADDRESS') || 'no-reply@kadoorservice.com'
    ).trim();
    this.frontendUrl = (this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3000').trim();
    this.logger.log(`[EmailDiag] Expéditeur email: ${this.fromName} <${this.fromAddress}>`);
  }

  /**
   * Au démarrage : valide les vrais comptes ADMIN/staff (User.id) dans OneSignal.
   */
  async onModuleInit() {
    try {
      const admins = await this.resolveAdminEmails();
      this.logger.log(`[EmailDiag] Bootstrap destinataires admin: [${admins.join(' | ')}]`);
      for (const email of admins) {
        const externalId = await this.resolveOnesignalExternalId(email);
        const result = await this.oneSignalService.ensureEmailSubscription(email, externalId);
        this.logger.log(
          `[EmailDiag] Bootstrap validate admin ${email} → ext=${externalId} ok=${result.ok} sub=${result.subscriptionId || 'n/a'}`,
        );
      }

      const staff = await this.prisma.user.findMany({
        where: {
          role: { in: ['ADMIN', 'MANAGER', 'COMMERCIAL', 'RENTAL_PARTNER', 'MERCHANT'] },
        },
        select: { id: true, email: true, role: true },
        take: 50,
      });
      for (const u of staff) {
        const email = (u.email || '').trim().toLowerCase();
        if (!email) continue;
        const result = await this.oneSignalService.ensureEmailSubscription(email, u.id);
        this.logger.log(
          `[EmailDiag] Bootstrap validate ${u.role} ${email} → ext=${u.id} ok=${result.ok} sub=${result.subscriptionId || 'n/a'}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `[EmailDiag] Bootstrap validate OneSignal échoué (non bloquant): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Lie une adresse au User.id Kadoor (même modèle que le client welcome). */
  private async resolveOnesignalExternalId(email: string): Promise<string> {
    const normalized = (email || '').trim().toLowerCase();
    if (!normalized) return `email:unknown`;

    const user = await this.prisma.user.findFirst({
      where: { email: { equals: normalized, mode: 'insensitive' } },
      select: { id: true, role: true },
    });
    if (user?.id) {
      this.logger.log(
        `[EmailDiag] email=${normalized} → User.id=${user.id} role=${user.role} (validation type client)`,
      );
      return user.id;
    }

    this.logger.warn(
      `[EmailDiag] email=${normalized} sans User en base — fallback external_id=email:${normalized}`,
    );
    return `email:${normalized}`;
  }

  /**
   * Envoie un email de confirmation de réservation
   */
  async sendReservationConfirmation(booking: any, userEmail: string): Promise<void> {
    const subject = 'Confirmation de votre réservation - KADOOR SERVICE';
    const isVehicle = Boolean(booking.vehicleId || booking.vehicle);
    // Contrat PDF uniquement pour les locations véhicule — jamais pour les appartements
    const template = this.getEmailTemplate(
      isVehicle ? 'reservation-confirmation' : 'reservation-confirmation-apartment',
    );
    
    // URLs pour les documents téléchargeables
    const bookingPageUrl = `${this.frontendUrl}/fr/bookings/${booking.id}`;
    const logoUrl = `${this.configService.get<string>('BACKEND_URL') || 'http://localhost:4000'}/logo_kadoor_service.png`;
    
    const html = template({
      bookingId: booking.id,
      userName: `${booking.user.firstName || ''} ${booking.user.lastName || ''}`.trim() || 'Client',
      itemName: booking.vehicle?.title || booking.apartment?.title,
      itemType: isVehicle ? 'Véhicule' : 'Appartement',
      startDate: new Date(booking.startDate).toLocaleDateString('fr-FR'),
      endDate: new Date(booking.endDate).toLocaleDateString('fr-FR'),
      totalPrice: booking.totalPrice.toFixed(2),
      status: booking.status,
      logoUrl,
      invoiceUrl: `${bookingPageUrl}?download=invoice`,
      receiptUrl: `${bookingPageUrl}?download=receipt`,
      ...(isVehicle ? { contractUrl: `${bookingPageUrl}?download=contract` } : {}),
    });

    await this.sendEmail(userEmail, subject, html);
  }

  /**
   * Envoie un email avec lien vers le contrat (véhicules uniquement).
   * Note: OneSignal ne supporte pas les pièces jointes, on inclut un lien de téléchargement
   */
  async sendContract(booking: any, userEmail: string): Promise<void> {
    if (booking.apartmentId || booking.apartment || !(booking.vehicleId || booking.vehicle)) {
      this.logger.log(`sendContract ignoré (réservation appartement ${booking.id})`);
      return;
    }
    const subject = 'Votre contrat de location - KADOOR SERVICE';
    const template = this.getEmailTemplate('contract');
    const contractUrl = `${this.frontendUrl}/bookings/${booking.id}?download=contract`;
    const html = template({
      bookingId: booking.id,
      userName: `${booking.user.firstName || ''} ${booking.user.lastName || ''}`,
      itemName: booking.vehicle?.title || booking.apartment?.title,
      contractUrl,
    });

    await this.sendEmail(userEmail, subject, html);
  }

  /**
   * Envoie un email de bienvenue à un nouvel utilisateur
   */
  async sendWelcomeEmail(userEmail: string, firstName: string): Promise<void> {
    const subject = 'Bienvenue chez KADOOR SERVICE !';
    const template = this.getEmailTemplate('welcome');
    const html = template({ userName: firstName || 'Client' });
    await this.sendEmail(userEmail, subject, html);
  }

  /**
   * Envoie un email d'annulation de réservation
   */
  async sendCancellationEmail(booking: any, userEmail: string): Promise<void> {
    const subject = `Annulation de votre réservation #${booking.id?.slice(-8)?.toUpperCase() || ''} - KADOOR SERVICE`;
    const template = this.getEmailTemplate('cancellation');
    const html = template({
      userName: `${booking.user?.firstName || ''} ${booking.user?.lastName || ''}`.trim() || 'Client',
      itemName: booking.vehicle?.title || booking.apartment?.title || 'Service',
      bookingRef: booking.id?.slice(-8)?.toUpperCase() || booking.id,
    });
    await this.sendEmail(userEmail, subject, html);
  }

  /**
   * Envoie un email de réinitialisation de mot de passe
   */
  async sendPasswordResetEmail(userEmail: string, userName: string, resetToken: string): Promise<void> {
    const subject = 'Réinitialisation de votre mot de passe - KADOOR SERVICE';
    const template = this.getEmailTemplate('password-reset');
    const resetUrl = `${this.frontendUrl}/fr/reset-password?token=${resetToken}`;
    const logoUrl = `${this.configService.get<string>('BACKEND_URL') || 'http://localhost:4000'}/logo_kadoor_service.png`;
    
    const html = template({
      userName: userName || 'Client',
      resetUrl,
      logoUrl,
      expirationTime: '1 heure',
    });

    await this.sendEmail(userEmail, subject, html);
  }

  /**
   * Envoie un accusé de réception pour une déclaration d'incident
   */
  async sendIncidentAcknowledgement(incident: any): Promise<void> {
    const subject = 'Accusé de réception - Déclaration d\'incident - KADOOR SERVICE';
    const template = this.getEmailTemplate('incident-acknowledgement');
    
    const typeLabels: Record<string, string> = {
      ACCIDENT: 'Accident',
      PANNE: 'Panne',
      SINISTRE: 'Sinistre',
      VOL: 'Vol',
      DOMMAGE: 'Dommage',
      AUTRES: 'Autres',
    };

    const html = template({
      incidentId: incident.id,
      userName: `${incident.firstName} ${incident.lastName}`,
      incidentType: typeLabels[incident.type] || incident.type,
      incidentTitle: incident.title,
      incidentDescription: incident.description,
      incidentLocation: incident.location || 'Non spécifié',
      incidentDate: incident.date ? new Date(incident.date).toLocaleDateString('fr-FR') : 'Non spécifié',
      declarationDate: new Date(incident.createdAt).toLocaleDateString('fr-FR', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
      vehicleInfo: incident.vehicle ? `Véhicule: ${incident.vehicle.title}` : null,
      apartmentInfo: incident.apartment ? `Appartement: ${incident.apartment.title}` : null,
    });

    await this.sendEmail(incident.email, subject, html);
  }

  /**
   * Notifie l'admin d'un nouveau message de contact
   */
  async sendContactNotification(contact: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    phone?: string | null;
    subject: string;
    message: string;
    createdAt: Date;
  }): Promise<void> {
    const adminEmail = this.configService.get<string>('ADMIN_EMAIL');
    if (!adminEmail) return;

    const subject = `Nouveau message de contact — ${contact.subject}`;
    const html = `
      <!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="font-family:Arial,sans-serif;color:#333;background:#f5f5f5;margin:0;padding:20px;">
        <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.1);">
          <div style="background:#b91c1c;padding:24px;text-align:center;">
            <h2 style="color:#fff;margin:0;">Nouveau message de contact</h2>
          </div>
          <div style="padding:28px;">
            <table style="width:100%;border-collapse:collapse;font-size:14px;">
              <tr><td style="padding:8px 0;color:#666;width:130px;">Expéditeur</td><td style="padding:8px 0;font-weight:600;">${contact.firstName} ${contact.lastName}</td></tr>
              <tr><td style="padding:8px 0;color:#666;">Email</td><td style="padding:8px 0;">${contact.email}</td></tr>
              <tr><td style="padding:8px 0;color:#666;">Téléphone</td><td style="padding:8px 0;">${contact.phone || '—'}</td></tr>
              <tr><td style="padding:8px 0;color:#666;">Sujet</td><td style="padding:8px 0;font-weight:600;">${contact.subject}</td></tr>
              <tr><td style="padding:8px 0;color:#666;">Date</td><td style="padding:8px 0;">${new Date(contact.createdAt).toLocaleDateString('fr-FR', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td></tr>
            </table>
            <div style="margin-top:16px;padding:16px;background:#f8f9fa;border-left:4px solid #b91c1c;border-radius:4px;">
              <p style="margin:0;white-space:pre-wrap;">${contact.message}</p>
            </div>
          </div>
          <div style="padding:16px;text-align:center;font-size:12px;color:#999;border-top:1px solid #eee;">
            KADOOR SERVICE — Message envoyé depuis le formulaire de contact
          </div>
        </div>
      </body></html>
    `;

    await this.sendEmail(adminEmail, subject, html);
  }

  /**
   * Envoie le code OTP au détenteur de la carte lors d'une tentative d'encaissement
   */
  async sendOtpCode(ctx: {
    contact: string;
    contactType: 'email' | 'sms';
    otpCode: string;
    cardCode: string;
    currentBalance: number;
    expiresAt: Date;
  }): Promise<void> {
    if (ctx.contactType === 'sms') {
      // SMS : brancher ici l'API Orange CI / MTN CI quand disponible
      this.logger.log(`[SMS-OTP] ${ctx.contact} → ${ctx.otpCode} (SMS non encore branché)`);
      return;
    }

    const formatted = ctx.otpCode.replace(/(\d{3})(\d{3})/, '$1 $2');
    const balance = ctx.currentBalance.toLocaleString('fr-FR') + ' FCFA';
    const expires = ctx.expiresAt.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

    const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif;">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.1);">
    <div style="background:#1a0508;padding:24px;text-align:center;">
      <p style="margin:0 0 2px;font-size:10px;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:#c9a227;">Kadoor Service</p>
      <p style="margin:0;font-size:16px;color:#fff;font-weight:600;">Code de sécurité</p>
    </div>
    <div style="padding:32px 24px;text-align:center;">
      <p style="margin:0 0 8px;font-size:13px;color:#666;">Un marchand partenaire souhaite encaisser votre carte</p>
      <p style="margin:0 0 24px;font-size:12px;color:#999;font-family:monospace;">${ctx.cardCode}</p>

      <div style="background:#f8f8f8;border-radius:12px;padding:20px;margin:0 0 20px;border:2px dashed #e0e0e0;">
        <p style="margin:0 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.1em;color:#999;">Votre code de sécurité</p>
        <p style="margin:0;font-size:42px;font-weight:900;letter-spacing:.15em;color:#1a0508;font-family:monospace;">${formatted}</p>
        <p style="margin:8px 0 0;font-size:11px;color:#c9a227;font-weight:600;">⏱ Valable jusqu'à ${expires} · Usage unique</p>
      </div>

      <p style="margin:0 0 6px;font-size:13px;color:#333;">Solde actuel de votre carte : <strong>${balance}</strong></p>
      <p style="margin:0 0 24px;font-size:12px;color:#888;">Dictez ce code au marchand uniquement si vous êtes physiquement présent(e) en caisse.</p>

      <div style="background:#fff3cd;border:1px solid #ffc107;border-radius:8px;padding:12px;text-align:left;">
        <p style="margin:0;font-size:12px;color:#856404;">
          ⚠️ <strong>Attention :</strong> Si vous ne faites pas d'achat en ce moment, ne communiquez pas ce code.
          Contactez-nous immédiatement.
        </p>
      </div>
    </div>
    <div style="padding:14px 24px;background:#fafafa;border-top:1px solid #eee;text-align:center;font-size:11px;color:#aaa;">
      <strong>KADOOR SERVICE</strong> · Ce message est généré automatiquement
    </div>
  </div>
</body></html>`;

    await this.sendEmail(
      ctx.contact,
      `🔐 Code de sécurité Kadoor : ${formatted}`,
      html,
      `Votre code : ${formatted} — Valable jusqu'à ${expires}`,
    );
  }

  /**
   * Notifie le destinataire de la carte cadeau (email sur la carte) + l'acheteur
   * Appelé lors de la validation admin (PENDING → ACTIVE)
   */
  async sendGiftCardValidated(card: {
    code: string;
    initialAmount: number;
    currentBalance: number;
    theme: string;
    recipientName?: string | null;
    recipientEmail?: string | null;
    senderMessage?: string | null;
    validUntil: Date;
    user: { email: string; firstName?: string | null; lastName?: string | null };
  }): Promise<void> {
    const cardUrl = `${this.frontendUrl}/fr/cadeau/${card.code}`;
    const formatPrice = (n: number) => n.toLocaleString('fr-FR') + ' FCFA';
    const validUntilFr = new Date(card.validUntil).toLocaleDateString('fr-FR', {
      day: '2-digit', month: 'long', year: 'numeric',
    });
    const themeColor = card.theme === 'blue' ? '#1a3a6b' : '#5c0a12';

    // ── Email au destinataire (si recipientEmail renseigné) ──
    if (card.recipientEmail) {
      const recipientHtml = this.buildGiftCardRecipientEmail({
        code: card.code,
        amount: formatPrice(card.initialAmount),
        recipientName: card.recipientName || 'vous',
        senderMessage: card.senderMessage,
        cardUrl,
        validUntilFr,
        themeColor,
      });
      await this.sendEmail(
        card.recipientEmail,
        `🎁 Vous avez reçu une carte cadeau Kadoor — ${formatPrice(card.initialAmount)}`,
        recipientHtml,
        `${card.recipientName || 'Quelqu\'un'} vous offre ${formatPrice(card.initialAmount)} à dépenser chez nos partenaires`,
      );
    }

    // ── Email à l'acheteur (user qui a précommandé) ──
    const ordererName = `${card.user.firstName || ''} ${card.user.lastName || ''}`.trim() || 'Client';
    const ordererHtml = this.buildGiftCardOrdererEmail({
      code: card.code,
      amount: formatPrice(card.initialAmount),
      ordererName,
      recipientName: card.recipientName,
      cardUrl,
      validUntilFr,
      themeColor,
    });
    await this.sendEmail(
      card.user.email,
      `✅ Votre carte cadeau Kadoor est activée — ${formatPrice(card.initialAmount)}`,
      ordererHtml,
      `Votre carte cadeau de ${formatPrice(card.initialAmount)} est maintenant active`,
    );
  }

  /**
   * Notifie l'acheteur d'un achat groupé de cartes cadeaux — un seul email récapitulatif
   * listant tous les codes du lot (l'acheteur est l'unique destinataire, pas d'envoi individuel).
   */
  async sendGiftCardBatchValidated(batch: {
    quantity: number;
    unitAmount: number;
    totalAmount: number;
    buyerType: string;
    companyName?: string | null;
    giftCards: { code: string }[];
    user: { email: string; firstName?: string | null; lastName?: string | null };
  }): Promise<void> {
    const formatPrice = (n: number) => n.toLocaleString('fr-FR') + ' FCFA';
    const ordererName = `${batch.user.firstName || ''} ${batch.user.lastName || ''}`.trim() || 'Client';
    const themeColor = '#5c0a12';

    const codesRows = batch.giftCards
      .map(
        (c) => `<tr>
          <td style="padding:10px 14px;border-bottom:1px solid #eee;font-family:monospace;font-size:14px;font-weight:700;letter-spacing:1px;">${c.code}</td>
          <td style="padding:10px 14px;border-bottom:1px solid #eee;text-align:right;font-size:14px;">${formatPrice(batch.unitAmount)}</td>
        </tr>`,
      )
      .join('');

    const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif;color:#333;">
  <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.1);">
    <div style="background:${themeColor};padding:32px 24px;text-align:center;">
      <p style="margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:#c9a227;">Kadoor Service</p>
      <h1 style="margin:0;font-size:22px;color:#e8d5a3;font-family:Georgia,serif;">Achat groupé — ${batch.quantity} cartes cadeaux</h1>
    </div>
    <div style="padding:24px;">
      <p style="font-size:15px;">Bonjour ${ordererName},</p>
      <p style="font-size:15px;">
        Votre paiement a été confirmé${batch.buyerType === 'COMPANY' && batch.companyName ? ` pour <strong>${batch.companyName}</strong>` : ''}.
        Vos <strong>${batch.quantity}</strong> cartes cadeaux de ${formatPrice(batch.unitAmount)} chacune
        (total ${formatPrice(batch.totalAmount)}) sont maintenant actives.
      </p>
      <table style="width:100%;border-collapse:collapse;margin:20px 0;">
        <thead>
          <tr>
            <th style="text-align:left;padding:10px 14px;border-bottom:2px solid ${themeColor};font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#888;">Code</th>
            <th style="text-align:right;padding:10px 14px;border-bottom:2px solid ${themeColor};font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#888;">Montant</th>
          </tr>
        </thead>
        <tbody>${codesRows}</tbody>
      </table>
      <p style="font-size:13px;color:#888;">Retrouvez le détail de vos cartes dans votre espace « Mes cartes cadeaux ».</p>
    </div>
  </div>
</body></html>`;

    await this.sendEmail(
      batch.user.email,
      `✅ Votre achat groupé de ${batch.quantity} cartes cadeaux est activé`,
      html,
      `${batch.quantity} cartes cadeaux Kadoor de ${formatPrice(batch.unitAmount)} sont maintenant actives`,
    );
  }

  /**
   * Envoie le reçu professionnel Kadoor après un encaissement marchand sur une carte cadeau,
   * au destinataire de la carte (ou à l'acheteur à défaut d'email destinataire renseigné).
   */
  async sendGiftCardTransactionReceipt(ctx: {
    to: string;
    recipientName?: string | null;
    cardCode: string;
    partnerName: string;
    amountDeducted: number;
    balanceBefore: number;
    balanceAfter: number;
    receiptRef: string;
    note?: string | null;
    date: Date;
  }): Promise<void> {
    const formatPrice = (n: number) => n.toLocaleString('fr-FR') + ' FCFA';
    const dateFr = ctx.date.toLocaleString('fr-FR', {
      day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
    });
    const themeColor = '#5c0a12';

    const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif;color:#333;">
  <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.1);">
    <div style="background:${themeColor};padding:32px 24px;text-align:center;">
      <p style="margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:#c9a227;">Kadoor Service</p>
      <h1 style="margin:0;font-size:22px;color:#e8d5a3;font-family:Georgia,serif;">Reçu de paiement</h1>
      <p style="margin:8px 0 0;font-size:13px;color:rgba(255,255,255,.75);">N° ${ctx.receiptRef}</p>
    </div>
    <div style="padding:28px 24px;">
      <p>Bonjour ${ctx.recipientName ? `<strong>${ctx.recipientName}</strong>` : ''},</p>
      <p>Voici le reçu de votre achat réglé avec votre carte cadeau Kadoor Service chez <strong>${ctx.partnerName}</strong>.</p>

      <table style="width:100%;border-collapse:collapse;margin:20px 0;font-size:14px;">
        <tr><td style="padding:8px 0;color:#888;">Date</td><td style="padding:8px 0;text-align:right;font-weight:600;">${dateFr}</td></tr>
        <tr style="border-top:1px solid #eee;"><td style="padding:8px 0;color:#888;">Marchand</td><td style="padding:8px 0;text-align:right;font-weight:600;">${ctx.partnerName}</td></tr>
        <tr style="border-top:1px solid #eee;"><td style="padding:8px 0;color:#888;">Carte utilisée</td><td style="padding:8px 0;text-align:right;font-weight:600;font-family:monospace;">${ctx.cardCode}</td></tr>
        ${ctx.note ? `<tr style="border-top:1px solid #eee;"><td style="padding:8px 0;color:#888;">Note</td><td style="padding:8px 0;text-align:right;">${ctx.note}</td></tr>` : ''}
        <tr style="border-top:1px solid #eee;"><td style="padding:8px 0;color:#888;">Solde avant</td><td style="padding:8px 0;text-align:right;">${formatPrice(ctx.balanceBefore)}</td></tr>
        <tr style="border-top:2px solid ${themeColor};"><td style="padding:10px 0;font-weight:700;">Montant payé</td><td style="padding:10px 0;text-align:right;font-weight:700;color:${themeColor};font-size:16px;">-${formatPrice(ctx.amountDeducted)}</td></tr>
        <tr style="border-top:1px solid #eee;"><td style="padding:8px 0;color:#888;">Solde restant</td><td style="padding:8px 0;text-align:right;font-weight:600;">${formatPrice(ctx.balanceAfter)}</td></tr>
      </table>

      <p style="font-size:12px;color:#999;text-align:center;margin-top:24px;">
        Reçu généré automatiquement par Kadoor Service — conservez-le comme justificatif d'achat.
      </p>
    </div>
  </div>
</body></html>`;

    await this.sendEmail(
      ctx.to,
      `🧾 Reçu Kadoor Service — ${ctx.partnerName} (${formatPrice(ctx.amountDeducted)})`,
      html,
      `Reçu de votre achat de ${formatPrice(ctx.amountDeducted)} chez ${ctx.partnerName}`,
    );
  }

  private buildGiftCardRecipientEmail(ctx: {
    code: string; amount: string; recipientName: string;
    senderMessage?: string | null; cardUrl: string; validUntilFr: string; themeColor: string;
  }): string {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif;color:#333;">
  <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.1);">
    <!-- Header -->
    <div style="background:${ctx.themeColor};padding:32px 24px;text-align:center;">
      <p style="margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:#c9a227;">Kadoor Service</p>
      <h1 style="margin:0;font-size:24px;color:#e8d5a3;font-family:Georgia,serif;">Carte Cadeau</h1>
      <p style="margin:8px 0 0;font-size:14px;color:rgba(255,255,255,.75);">Vous avez reçu un cadeau !</p>
    </div>

    <!-- Carte visuelle -->
    <div style="background:${ctx.themeColor};padding:0 24px 24px;">
      <div style="background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.15);border-radius:12px;padding:24px;text-align:center;">
        <p style="margin:0 0 4px;font-size:11px;color:#c9a227;font-weight:700;letter-spacing:.15em;text-transform:uppercase;">Montant</p>
        <p style="margin:0;font-size:36px;font-weight:700;color:#fff;">${ctx.amount}</p>
        <div style="height:2px;background:linear-gradient(90deg,transparent,#c9a227,transparent);margin:12px 0;"></div>
        <p style="margin:0;font-size:14px;color:rgba(255,255,255,.8);">Pour : <strong style="color:#e8d5a3;">${ctx.recipientName}</strong></p>
        ${ctx.senderMessage ? `<p style="margin:10px 0 0;font-size:13px;color:rgba(255,255,255,.65);font-style:italic;">« ${ctx.senderMessage} »</p>` : ''}
      </div>
    </div>

    <!-- Contenu -->
    <div style="padding:28px 24px;">
      <p>Bonjour <strong>${ctx.recipientName}</strong>,</p>
      <p>Vous avez reçu une <strong>carte cadeau Kadoor Service</strong> d'une valeur de <strong>${ctx.amount}</strong>. Elle est désormais active et utilisable immédiatement chez tous nos partenaires agréés.</p>

      <!-- Code + bouton -->
      <div style="background:#f8f8f8;border-radius:10px;padding:20px;text-align:center;margin:20px 0;border:1px solid #eee;">
        <p style="margin:0 0 6px;font-size:11px;text-transform:uppercase;color:#999;letter-spacing:.1em;">Votre code carte</p>
        <p style="margin:0;font-size:26px;font-weight:700;letter-spacing:.15em;color:#1a0508;font-family:monospace;">${ctx.code}</p>
        <p style="margin:8px 0 0;font-size:12px;color:#aaa;">Valable jusqu'au ${ctx.validUntilFr}</p>
      </div>

      <div style="text-align:center;margin:20px 0;">
        <a href="${ctx.cardUrl}" style="display:inline-block;background:${ctx.themeColor};color:#e8d5a3;padding:13px 28px;border-radius:50px;text-decoration:none;font-weight:700;font-size:14px;">
          Voir ma carte cadeau
        </a>
      </div>

      <p style="font-size:13px;color:#666;">En présentant votre code ou le <strong>QR code</strong> disponible sur la page de votre carte, le marchand partenaire pourra déduire le montant de votre achat.</p>
    </div>

    <div style="padding:16px 24px;background:#fafafa;border-top:1px solid #eee;text-align:center;font-size:12px;color:#999;">
      <strong>KADOOR SERVICE</strong> · Abidjan, Côte d'Ivoire<br>
      Cet email est généré automatiquement.
    </div>
  </div>
</body></html>`;
  }

  private buildGiftCardOrdererEmail(ctx: {
    code: string; amount: string; ordererName: string;
    recipientName?: string | null; cardUrl: string; validUntilFr: string; themeColor: string;
  }): string {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif;color:#333;">
  <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.1);">
    <!-- Header -->
    <div style="background:${ctx.themeColor};padding:32px 24px;text-align:center;">
      <p style="margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:#c9a227;">Kadoor Service</p>
      <h1 style="margin:0;font-size:24px;color:#e8d5a3;font-family:Georgia,serif;">Carte activée ✓</h1>
    </div>

    <!-- Contenu -->
    <div style="padding:28px 24px;">
      <p>Bonjour <strong>${ctx.ordererName}</strong>,</p>
      <p>Bonne nouvelle ! Votre carte cadeau Kadoor Service d'une valeur de <strong>${ctx.amount}</strong> a été <strong>validée et activée</strong> par notre équipe.</p>

      ${ctx.recipientName ? `<p>Elle a été envoyée à <strong>${ctx.recipientName}</strong> par email.</p>` : ''}

      <!-- Résumé -->
      <div style="background:#f8f8f8;border-radius:10px;padding:20px;margin:20px 0;border:1px solid #eee;">
        <table style="width:100%;border-collapse:collapse;font-size:14px;">
          <tr><td style="padding:6px 0;color:#888;">Code carte</td><td style="padding:6px 0;font-weight:700;font-family:monospace;letter-spacing:.1em;">${ctx.code}</td></tr>
          <tr><td style="padding:6px 0;color:#888;">Montant</td><td style="padding:6px 0;font-weight:700;">${ctx.amount}</td></tr>
          <tr><td style="padding:6px 0;color:#888;">Valable jusqu'au</td><td style="padding:6px 0;">${ctx.validUntilFr}</td></tr>
          ${ctx.recipientName ? `<tr><td style="padding:6px 0;color:#888;">Destinataire</td><td style="padding:6px 0;">${ctx.recipientName}</td></tr>` : ''}
        </table>
      </div>

      <div style="text-align:center;margin:20px 0;">
        <a href="${ctx.cardUrl}" style="display:inline-block;background:${ctx.themeColor};color:#e8d5a3;padding:13px 28px;border-radius:50px;text-decoration:none;font-weight:700;font-size:14px;">
          Voir la carte cadeau
        </a>
      </div>

      <p style="font-size:13px;color:#666;">Vous pouvez suivre le solde et l'historique d'utilisation de cette carte depuis la page ci-dessus ou depuis votre espace client.</p>
    </div>

    <div style="padding:16px 24px;background:#fafafa;border-top:1px solid #eee;text-align:center;font-size:12px;color:#999;">
      <strong>KADOOR SERVICE</strong> · Abidjan, Côte d'Ivoire<br>
      Cet email est généré automatiquement.
    </div>
  </div>
</body></html>`;
  }

  /**
   * Destinataires admin =
   * 1) ADMIN_EMAIL (.env, une ou plusieurs adresses)
   * 2) + tous les User role ADMIN en base (ex. admin@kadoorservice.com du seed)
   *
   * Cause fréquente : ADMIN_EMAIL=kadoorservice@gmail.com n’a pas de User →
   * identité OneSignal orpheline → successful=0, alors que le compte seed ADMIN marche.
   */
  private async resolveAdminEmails(): Promise<string[]> {
    const raw = this.configService.get<string>('ADMIN_EMAIL') || '';
    const fromEnv = raw
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);

    let fromDb: string[] = [];
    try {
      const admins = await this.prisma.user.findMany({
        where: { role: 'ADMIN', isActive: true },
        select: { email: true },
      });
      fromDb = admins
        .map((u) => (u.email || '').trim().toLowerCase())
        .filter(Boolean);
    } catch (error) {
      this.logger.warn(
        `[EmailDiag] Impossible de lire les ADMIN en base: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const merged = [...new Set([...fromEnv, ...fromDb])];
    for (const email of fromEnv) {
      const user = await this.prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
        select: { id: true },
      });
      if (!user) {
        this.logger.warn(
          `[EmailDiag] ADMIN_EMAIL=${email} n’a PAS de User en base Postgres VPS. ` +
            `OneSignal ne peut pas le valider comme un client. Les comptes ADMIN DB seront aussi notifiés: [${fromDb.join(' | ') || 'aucun'}]`,
        );
      }
    }
    return merged;
  }

  /** Alerte admin : ADMIN_EMAIL + comptes ADMIN de la base (1 envoi / adresse). */
  async sendAdminAlert(subject: string, htmlBody: string, preheader?: string): Promise<void> {
    const raw = this.configService.get<string>('ADMIN_EMAIL') || '';
    const admins = await this.resolveAdminEmails();
    this.logger.log(
      `[EmailDiag] sendAdminAlert subject="${subject}" ADMIN_EMAIL_raw="${raw}" resolved=[${admins.join(' | ')}]`,
    );
    if (admins.length === 0) {
      this.logger.error(
        '[EmailDiag] Aucun destinataire admin (ADMIN_EMAIL vide et aucun User role=ADMIN).',
      );
      return;
    }
    const html = this.wrapSimpleEmail(htmlBody);
    // Un envoi par adresse : une subscription cassée (ex. gmail orpheline) ne bloque pas les ADMIN DB
    for (const email of admins) {
      await this.sendEmail(email, subject, html, preheader);
    }
  }

  private wrapSimpleEmail(innerHtml: string): string {
    return `
      <div style="font-family:Arial,sans-serif;color:#333;max-width:600px;margin:0 auto;">
        ${innerHtml}
        <p style="font-size:13px;color:#666;margin-top:28px;">KADOOR SERVICE · Abidjan</p>
      </div>`;
  }

  private bookingDatesLabel(startDate: Date | string, endDate: Date | string): string {
    const s = new Date(startDate).toLocaleDateString('fr-FR');
    const e = new Date(endDate).toLocaleDateString('fr-FR');
    return `${s} → ${e}`;
  }

  /** Client : demande enregistrée, vérification disponibilité sous 24 h. */
  async sendAvailabilityRequestReceivedClient(ctx: {
    email: string;
    userName?: string;
    itemTitle: string;
    bookingId: string;
    startDate: Date | string;
    endDate: Date | string;
  }): Promise<void> {
    const link = `${this.frontendUrl}/fr/bookings/${ctx.bookingId}`;
    const html = this.wrapSimpleEmail(`
      <h1 style="color:#b91c1c;font-size:22px;">Demande enregistrée</h1>
      <p>${ctx.userName || 'Bonjour'},</p>
      <p>Votre demande pour <strong>« ${ctx.itemTitle} »</strong> (${this.bookingDatesLabel(ctx.startDate, ctx.endDate)}) a bien été enregistrée.</p>
      <p>Nous vérifions la disponibilité du bien et vous recontacterons sous <strong>24 heures</strong> pour la suite.</p>
      <p><a href="${link}" style="display:inline-block;background:#b91c1c;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">Voir ma demande</a></p>
    `);
    await this.sendEmail(
      ctx.email,
      'Demande de réservation enregistrée — Kadoor Service',
      html,
      'Vérification de disponibilité en cours',
    );
  }

  /** Partenaire : nouvelle demande à confirmer sous 24 h. */
  async sendAvailabilityRequestToPartner(ctx: {
    email: string;
    partnerName?: string;
    itemTitle: string;
    bookingId: string;
    startDate: Date | string;
    endDate: Date | string;
    clientName?: string;
  }): Promise<void> {
    const link = `${this.frontendUrl}/fr/espace-partenaire/reservations`;
    const html = this.wrapSimpleEmail(`
      <h1 style="color:#b91c1c;font-size:22px;">Nouvelle demande de réservation</h1>
      <p>${ctx.partnerName || 'Bonjour'},</p>
      <p>Une demande concerne <strong>« ${ctx.itemTitle} »</strong> (${this.bookingDatesLabel(ctx.startDate, ctx.endDate)})${ctx.clientName ? ` — client : ${ctx.clientName}` : ''}.</p>
      <p>Merci de <strong>confirmer ou indiquer l’indisponibilité sous 24 heures</strong>.</p>
      <p><a href="${link}" style="display:inline-block;background:#0f1f3d;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">Ouvrir mes réservations</a></p>
    `);
    await this.sendEmail(
      ctx.email,
      `Action requise — disponibilité « ${ctx.itemTitle} »`,
      html,
      'Confirmez la disponibilité sous 24 h',
    );
  }

  /** Admin : nouvelle demande disponibilité. */
  async sendAvailabilityRequestToAdmin(ctx: {
    itemTitle: string;
    bookingId: string;
    startDate: Date | string;
    endDate: Date | string;
    clientName?: string;
    clientEmail?: string;
  }): Promise<void> {
    const link = `${this.frontendUrl}/fr/admin/reservations/${ctx.bookingId}`;
    await this.sendAdminAlert(
      `Nouvelle demande de disponibilité — ${ctx.itemTitle}`,
      `
        <h1 style="color:#b91c1c;font-size:22px;">Demande de disponibilité</h1>
        <p>Bien : <strong>« ${ctx.itemTitle} »</strong></p>
        <p>Période : ${this.bookingDatesLabel(ctx.startDate, ctx.endDate)}</p>
        <p>Client : ${ctx.clientName || '—'} ${ctx.clientEmail ? `(${ctx.clientEmail})` : ''}</p>
        <p>Réf. : ${ctx.bookingId}</p>
        <p><a href="${link}">Ouvrir dans l’admin</a></p>
      `,
      'Confirmation sous 24 h',
    );
  }

  /** Client : disponible → payer sous 24 h. */
  async sendAvailabilityConfirmedClient(ctx: {
    email: string;
    userName?: string;
    itemTitle: string;
    bookingId: string;
    totalPrice?: number | null;
  }): Promise<void> {
    const link = `${this.frontendUrl}/fr/bookings/${ctx.bookingId}`;
    const price =
      ctx.totalPrice != null
        ? `${Number(ctx.totalPrice).toLocaleString('fr-FR')} FCFA`
        : null;
    const html = this.wrapSimpleEmail(`
      <h1 style="color:#b91c1c;font-size:22px;">Disponibilité confirmée</h1>
      <p>${ctx.userName || 'Bonjour'},</p>
      <p>Bonne nouvelle : <strong>« ${ctx.itemTitle} »</strong> est disponible sur vos dates.</p>
      <p>Réglez votre réservation sous <strong>24 heures</strong>${price ? ` (${price})` : ''} pour la conserver.</p>
      <p><a href="${link}" style="display:inline-block;background:#b91c1c;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">Payer maintenant</a></p>
    `);
    await this.sendEmail(
      ctx.email,
      'Disponibilité confirmée — payez sous 24 h',
      html,
      'Votre bien est disponible',
    );
  }

  /** Client : bien indisponible / demande annulée. */
  async sendAvailabilityRefusedClient(ctx: {
    email: string;
    userName?: string;
    itemTitle: string;
    message: string;
  }): Promise<void> {
    const link = `${this.frontendUrl}/fr/bookings`;
    const html = this.wrapSimpleEmail(`
      <h1 style="color:#b91c1c;font-size:22px;">Demande annulée</h1>
      <p>${ctx.userName || 'Bonjour'},</p>
      <p>${ctx.message}</p>
      <p>Bien concerné : <strong>« ${ctx.itemTitle} »</strong>.</p>
      <p><a href="${link}" style="display:inline-block;background:#b91c1c;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">Voir mes réservations</a></p>
    `);
    await this.sendEmail(ctx.email, 'Demande de réservation annulée — Kadoor Service', html);
  }

  /** Client : alternatives proposées. */
  async sendAlternativesProposedClient(ctx: {
    email: string;
    userName?: string;
    itemTitle: string;
    bookingId: string;
    alternativeTitles: string[];
    proposalMessage?: string | null;
  }): Promise<void> {
    const link = `${this.frontendUrl}/fr/bookings/${ctx.bookingId}`;
    const list = ctx.alternativeTitles.map((t) => `<li>${t}</li>`).join('');
    const html = this.wrapSimpleEmail(`
      <h1 style="color:#b91c1c;font-size:22px;">Autres options disponibles</h1>
      <p>${ctx.userName || 'Bonjour'},</p>
      <p><strong>« ${ctx.itemTitle} »</strong> n’est plus libre sur vos dates. Nous vous proposons :</p>
      <ul>${list}</ul>
      ${ctx.proposalMessage ? `<p><em>« ${ctx.proposalMessage} »</em></p>` : ''}
      <p>Choisissez une option sous <strong>24 heures</strong> (le montant de votre demande initiale est conservé).</p>
      <p><a href="${link}" style="display:inline-block;background:#b91c1c;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">Choisir une option</a></p>
    `);
    await this.sendEmail(
      ctx.email,
      'Options alternatives pour votre réservation — Kadoor Service',
      html,
      'Choisissez une alternative sous 24 h',
    );
  }

  /** Partenaire : l’admin a confirmé / refusé / proposé à sa place. */
  async sendPartnerStaffActionNotice(ctx: {
    email: string;
    partnerName?: string;
    itemTitle: string;
    actionLabel: string;
    detail: string;
  }): Promise<void> {
    const link = `${this.frontendUrl}/fr/espace-partenaire/reservations`;
    const html = this.wrapSimpleEmail(`
      <h1 style="color:#b91c1c;font-size:22px;">${ctx.actionLabel}</h1>
      <p>${ctx.partnerName || 'Bonjour'},</p>
      <p>Concernant <strong>« ${ctx.itemTitle} »</strong> : ${ctx.detail}</p>
      <p><a href="${link}" style="display:inline-block;background:#0f1f3d;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">Voir mes réservations</a></p>
    `);
    await this.sendEmail(ctx.email, `${ctx.actionLabel} — « ${ctx.itemTitle} »`, html);
  }

  async sendPartnerApplicationReceived(email: string, name: string): Promise<void> {
    const safeName = name || 'Bonjour';
    const html = `
      <div style="font-family:Arial,sans-serif;color:#333;max-width:600px;margin:0 auto;">
        <h1 style="color:#b91c1c;font-size:22px;">Demande bien reçue</h1>
        <p>${safeName},</p>
        <p>Nous avons bien reçu votre demande pour devenir partenaire Kadoor Service.</p>
        <p>Elle est en cours d'examen. Vous ne pouvez pas encore vous connecter : un mot de passe vous sera envoyé par e-mail après validation.</p>
        <p style="font-size:13px;color:#666;">KADOOR SERVICE · Abidjan</p>
      </div>`;
    await this.sendEmail(email, 'Demande partenaire reçue — Kadoor Service', html, 'Votre dossier est en cours d\'examen');
  }

  async sendPartnerAccessEmail(email: string, name: string, password: string): Promise<void> {
    const safeName = name || 'Bonjour';
    const loginUrl = `${this.frontendUrl}/fr/login`;
    const html = `
      <div style="font-family:Arial,sans-serif;color:#333;max-width:600px;margin:0 auto;">
        <h1 style="color:#b91c1c;font-size:22px;">Votre espace partenaire est ouvert</h1>
        <p>${safeName},</p>
        <p>Votre demande a été validée. Voici votre accès temporaire :</p>
        <p><strong>E-mail :</strong> ${email}<br><strong>Mot de passe :</strong> ${password}</p>
        <p>À la première connexion, vous devrez choisir un nouveau mot de passe.</p>
        <p><a href="${loginUrl}" style="display:inline-block;background:#b91c1c;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">Se connecter</a></p>
        <p style="font-size:13px;color:#666;">KADOOR SERVICE · Abidjan</p>
      </div>`;
    await this.sendEmail(email, 'Votre accès partenaire Kadoor Service', html, 'Votre mot de passe temporaire');
  }

  /**
   * Envoie un email via OneSignal
   */
  private async sendEmail(
    to: string | string[],
    subject: string,
    html: string,
    preheader?: string,
  ): Promise<void> {
    const recipients = (Array.isArray(to) ? to : [to])
      .map((e) => (e || '').trim().toLowerCase())
      .filter(Boolean);

    this.logger.log(
      `[EmailDiag] EmailService.sendEmail subject="${subject}" recipients=[${recipients.join(' | ')}] fromName="${this.fromName?.trim()}" fromAddress="${this.fromAddress?.trim()}" htmlChars=${html?.length || 0}`,
    );

    if (recipients.length === 0) {
      this.logger.warn(`[EmailDiag] sendEmail ignoré (destinataire vide): "${subject}"`);
      return;
    }

    // Validation auto OneSignal : User.id comme le client (welcome)
    const emailExternalIds: Record<string, string> = {};
    for (const email of recipients) {
      emailExternalIds[email] = await this.resolveOnesignalExternalId(email);
    }

    try {
      const result = await this.oneSignalService.sendEmail({
        includeEmailTokens: recipients,
        emailExternalIds,
        subject,
        body: html,
        fromName: this.fromName?.trim(),
        fromAddress: this.fromAddress?.trim(),
        preheader,
        includeUnsubscribed: true,
      });

      const anyResult = result as { id?: string; recipients?: number; errors?: unknown } | null;
      if (anyResult?.id && (anyResult.recipients === undefined || anyResult.recipients > 0)) {
        this.logger.log(
          `[EmailDiag] EmailService OK "${subject}" → [${recipients.join(' | ')}] id=${anyResult.id} recipients=${anyResult.recipients ?? 'n/a'}`,
        );
      } else {
        this.logger.warn(
          `[EmailDiag] EmailService KO "${subject}" → [${recipients.join(' | ')}] id=${anyResult?.id || 'vide'} recipients=${anyResult?.recipients ?? 'n/a'} errors=${JSON.stringify(anyResult?.errors || null)}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `[EmailDiag] EmailService EXCEPTION "${subject}" → [${recipients.join(' | ')}]`,
        error,
      );
      throw error;
    }
  }

  /**
   * Récupère un template email
   */
  private getEmailTemplate(templateName: string): handlebars.TemplateDelegate {
    // Templates simples intégrés (en production, utiliser des fichiers séparés)
    const templates: Record<string, string> = {
      'reservation-confirmation': `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0; background-color: #f5f5f5; }
            .container { max-width: 600px; margin: 0 auto; background-color: #ffffff; }
            .header { background-color: #ffffff; padding: 20px; text-align: center; border-bottom: 4px solid #b91c1c; }
            .header img { max-width: 180px; height: auto; }
            .header h1 { color: #b91c1c; margin: 15px 0 0 0; font-size: 22px; }
            .content { padding: 30px; background-color: #ffffff; }
            .details-box { background-color: #f8f9fa; border-radius: 8px; padding: 20px; margin: 20px 0; }
            .details-box h3 { margin-top: 0; color: #b91c1c; }
            .details-box ul { list-style: none; padding: 0; margin: 0; }
            .details-box li { padding: 8px 0; border-bottom: 1px solid #e0e0e0; }
            .details-box li:last-child { border-bottom: none; }
            .documents-section { background-color: #fff8f8; border: 1px solid #f0d0d0; border-radius: 8px; padding: 20px; margin: 25px 0; }
            .documents-section h3 { margin-top: 0; color: #b91c1c; }
            .btn { display: inline-block; background-color: #b91c1c; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 6px; margin: 8px 8px 8px 0; font-weight: bold; }
            .btn:hover { background-color: #991b1b; }
            .btn-outline { background-color: #ffffff; color: #b91c1c; border: 2px solid #b91c1c; }
            .footer { text-align: center; padding: 20px; font-size: 12px; color: #666; background-color: #f8f9fa; border-top: 1px solid #e0e0e0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <img src="{{logoUrl}}" alt="KADOOR SERVICE" />
              <h1>Confirmation de Réservation</h1>
            </div>
            <div class="content">
              <p>Bonjour <strong>{{userName}}</strong>,</p>
              <p>Votre réservation a été confirmée avec succès ! Nous vous remercions de votre confiance.</p>
              
              <div class="details-box">
                <h3>Détails de la réservation</h3>
                <ul>
                  <li><strong>N° Réservation :</strong> {{bookingId}}</li>
                  <li><strong>{{itemType}} :</strong> {{itemName}}</li>
                  <li><strong>Période :</strong> Du {{startDate}} au {{endDate}}</li>
                  <li><strong>Montant total :</strong> {{totalPrice}} FCFA</li>
                  <li><strong>Statut :</strong> {{status}}</li>
                </ul>
              </div>

              <div class="documents-section">
                <h3>Vos documents</h3>
                <p>Téléchargez vos documents importants :</p>
                <a href="{{invoiceUrl}}" class="btn">Facture</a>
                <a href="{{receiptUrl}}" class="btn btn-outline">Reçu</a>
                <a href="{{contractUrl}}" class="btn btn-outline">Contrat</a>
              </div>

              <p>Si vous avez des questions, n'hésitez pas à nous contacter.</p>
              <p style="margin-top: 30px;">Cordialement,<br><strong>L'équipe KADOOR SERVICE</strong></p>
            </div>
            <div class="footer">
              <p><strong>KADOOR SERVICE</strong></p>
              <p>Abidjan, Côte d'Ivoire</p>
              <p>Cet email est généré automatiquement, merci de ne pas y répondre.</p>
            </div>
          </div>
        </body>
        </html>
      `,
      // Variante appartement : facture + reçu uniquement (pas de contrat)
      'reservation-confirmation-apartment': `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0; background: #f5f5f5; }
            .container { max-width: 600px; margin: 0 auto; background: #fff; }
            .header { background: linear-gradient(135deg, #b91c1c 0%, #d4af37 100%); color: white; padding: 30px; text-align: center; }
            .header img { max-height: 48px; margin-bottom: 12px; }
            .content { padding: 30px; }
            .details-box { background: #f8f9fa; border-radius: 8px; padding: 20px; margin: 20px 0; }
            .details-box ul { list-style: none; padding: 0; margin: 0; }
            .details-box li { padding: 8px 0; border-bottom: 1px solid #eee; }
            .details-box li:last-child { border-bottom: none; }
            .documents-section { margin: 24px 0; text-align: center; }
            .btn { display: inline-block; background: #b91c1c; color: white !important; padding: 12px 20px; text-decoration: none; border-radius: 6px; margin: 6px; font-weight: 600; }
            .btn-outline { background: transparent; color: #b91c1c !important; border: 2px solid #b91c1c; }
            .footer { text-align: center; padding: 20px; font-size: 12px; color: #666; background: #f8f9fa; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <img src="{{logoUrl}}" alt="KADOOR SERVICE" />
              <h1>Confirmation de Réservation</h1>
            </div>
            <div class="content">
              <p>Bonjour <strong>{{userName}}</strong>,</p>
              <p>Votre réservation a été confirmée avec succès ! Nous vous remercions de votre confiance.</p>
              
              <div class="details-box">
                <h3>Détails de la réservation</h3>
                <ul>
                  <li><strong>N° Réservation :</strong> {{bookingId}}</li>
                  <li><strong>{{itemType}} :</strong> {{itemName}}</li>
                  <li><strong>Période :</strong> Du {{startDate}} au {{endDate}}</li>
                  <li><strong>Montant total :</strong> {{totalPrice}} FCFA</li>
                  <li><strong>Statut :</strong> {{status}}</li>
                </ul>
              </div>

              <div class="documents-section">
                <h3>Vos documents</h3>
                <p>Téléchargez vos documents :</p>
                <a href="{{invoiceUrl}}" class="btn">Facture</a>
                <a href="{{receiptUrl}}" class="btn btn-outline">Reçu</a>
              </div>

              <p>Si vous avez des questions, n'hésitez pas à nous contacter.</p>
              <p style="margin-top: 30px;">Cordialement,<br><strong>L'équipe KADOOR SERVICE</strong></p>
            </div>
            <div class="footer">
              <p><strong>KADOOR SERVICE</strong></p>
              <p>Abidjan, Côte d'Ivoire</p>
              <p>Cet email est généré automatiquement, merci de ne pas y répondre.</p>
            </div>
          </div>
        </body>
        </html>
      `,
      contract: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #b91c1c 0%, #d4af37 100%); color: white; padding: 30px; text-align: center; border-radius: 8px 8px 0 0; }
            .content { padding: 30px; background: #fff; border: 1px solid #e0e0e0; }
            .btn { display: inline-block; background: #b91c1c; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; margin: 16px 0; }
            .footer { text-align: center; padding: 20px; font-size: 12px; color: #666; background: #f8f9fa; border-radius: 0 0 8px 8px; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin:0">Votre Contrat de Location</h1>
            </div>
            <div class="content">
              <p>Bonjour <strong>{{userName}}</strong>,</p>
              <p>Votre contrat de location pour la réservation <strong>#{{bookingId}}</strong> est prêt.</p>
              <p><strong>Service :</strong> {{itemName}}</p>
              <p style="text-align:center"><a href="{{contractUrl}}" class="btn">Télécharger le contrat</a></p>
              <p>Merci de conserver ce document pour vos archives.</p>
            </div>
            <div class="footer">
              <p><strong>KADOOR SERVICE</strong> — Abidjan, Côte d'Ivoire</p>
            </div>
          </div>
        </body>
        </html>
      `,
      'welcome': `
        <!DOCTYPE html>
        <html>
        <head><meta charset="UTF-8">
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #b91c1c 0%, #d4af37 100%); color: white; padding: 30px; text-align: center; border-radius: 8px 8px 0 0; }
            .content { padding: 30px; background: #fff; border: 1px solid #e0e0e0; }
            .footer { text-align: center; padding: 20px; font-size: 12px; color: #666; background: #f8f9fa; border-radius: 0 0 8px 8px; }
          </style>
        </head>
        <body><div class="container">
          <div class="header"><h1 style="margin:0">KADOOR SERVICE</h1><p style="margin:8px 0 0">Bienvenue !</p></div>
          <div class="content">
            <p>Bonjour <strong>{{userName}}</strong>,</p>
            <p>Nous sommes ravis de vous accueillir chez <strong>KADOOR SERVICE</strong> !</p>
            <p>Vous pouvez dès maintenant explorer notre catalogue de véhicules et d'appartements disponibles à la location.</p>
            <p style="margin-top:24px">À très bientôt,<br><strong>L'équipe KADOOR SERVICE</strong></p>
          </div>
          <div class="footer"><p><strong>KADOOR SERVICE</strong> — Abidjan, Côte d'Ivoire</p></div>
        </div></body></html>
      `,
      'cancellation': `
        <!DOCTYPE html>
        <html>
        <head><meta charset="UTF-8">
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: #b91c1c; color: white; padding: 30px; text-align: center; border-radius: 8px 8px 0 0; }
            .content { padding: 30px; background: #fff; border: 1px solid #e0e0e0; }
            .info-box { background: #fff5f5; border-left: 4px solid #b91c1c; padding: 15px; margin: 20px 0; border-radius: 4px; }
            .footer { text-align: center; padding: 20px; font-size: 12px; color: #666; background: #f8f9fa; border-radius: 0 0 8px 8px; }
          </style>
        </head>
        <body><div class="container">
          <div class="header"><h1 style="margin:0">Annulation de réservation</h1></div>
          <div class="content">
            <p>Bonjour <strong>{{userName}}</strong>,</p>
            <p>Nous vous informons que votre réservation a été annulée.</p>
            <div class="info-box">
              <p><strong>Référence :</strong> {{bookingRef}}</p>
              <p><strong>Service :</strong> {{itemName}}</p>
            </div>
            <p>Si vous avez des questions, n'hésitez pas à nous contacter.</p>
            <p style="margin-top:24px">Cordialement,<br><strong>L'équipe KADOOR SERVICE</strong></p>
          </div>
          <div class="footer"><p><strong>KADOOR SERVICE</strong> — Abidjan, Côte d'Ivoire</p></div>
        </div></body></html>
      `,
      'incident-acknowledgement': `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #b91c1c 0%, #d4af37 100%); color: white; padding: 30px; text-align: center; border-radius: 8px 8px 0 0; }
            .content { padding: 30px; background-color: #ffffff; border: 1px solid #e0e0e0; }
            .info-box { background-color: #f8f9fa; border-left: 4px solid #b91c1c; padding: 15px; margin: 20px 0; border-radius: 4px; }
            .footer { text-align: center; padding: 20px; font-size: 12px; color: #666; background-color: #f8f9fa; border-radius: 0 0 8px 8px; }
            .incident-id { background-color: #fff3cd; padding: 10px; border-radius: 4px; font-weight: bold; text-align: center; margin: 15px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">Accusé de Réception</h1>
              <p style="margin: 10px 0 0 0; font-size: 16px;">Déclaration d'incident</p>
            </div>
            <div class="content">
              <p>Bonjour <strong>{{userName}}</strong>,</p>
              <p>Nous accusons réception de votre déclaration d'incident. Votre demande a été enregistrée et sera traitée dans les plus brefs délais.</p>
              
              <div class="incident-id">
                N° de référence : <strong>{{incidentId}}</strong>
              </div>

              <div class="info-box">
                <h3 style="margin-top: 0; color: #b91c1c;">Détails de l'incident :</h3>
                <p><strong>Type d'incident :</strong> {{incidentType}}</p>
                <p><strong>Titre :</strong> {{incidentTitle}}</p>
                <p><strong>Description :</strong> {{incidentDescription}}</p>
                <p><strong>Lieu :</strong> {{incidentLocation}}</p>
                <p><strong>Date de l'incident :</strong> {{incidentDate}}</p>
                {{#if vehicleInfo}}
                <p><strong>{{vehicleInfo}}</strong></p>
                {{/if}}
                {{#if apartmentInfo}}
                <p><strong>{{apartmentInfo}}</strong></p>
                {{/if}}
                <p><strong>Date de déclaration :</strong> {{declarationDate}}</p>
              </div>

              <p><strong>Prochaines étapes :</strong></p>
              <ul>
                <li>Notre équipe va examiner votre déclaration</li>
                <li>Vous serez contacté(e) dans les 24-48 heures</li>
                <li>Un suivi régulier vous sera communiqué</li>
              </ul>

              <p>En cas d'urgence, n'hésitez pas à nous contacter directement.</p>
              
              <p style="margin-top: 30px;">Cordialement,<br><strong>L'équipe KADOOR SERVICE</strong></p>
            </div>
            <div class="footer">
              <p><strong>KADOOR SERVICE</strong></p>
              <p>Cet email est généré automatiquement, merci de ne pas y répondre.</p>
              <p>Pour toute question, contactez-nous via notre site web ou par téléphone.</p>
            </div>
          </div>
        </body>
        </html>
      `,
      'password-reset': `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0; background-color: #f5f5f5; }
            .container { max-width: 600px; margin: 0 auto; background-color: #ffffff; }
            .header { background-color: #ffffff; padding: 20px; text-align: center; border-bottom: 4px solid #b91c1c; }
            .header img { max-width: 180px; height: auto; }
            .header h1 { color: #b91c1c; margin: 15px 0 0 0; font-size: 22px; }
            .content { padding: 30px; background-color: #ffffff; }
            .btn { display: inline-block; background-color: #b91c1c; color: #ffffff !important; padding: 14px 30px; text-decoration: none; border-radius: 6px; font-weight: bold; margin: 20px 0; }
            .btn:hover { background-color: #991b1b; }
            .warning-box { background-color: #fff3cd; border: 1px solid #ffc107; border-radius: 6px; padding: 15px; margin: 20px 0; }
            .warning-box p { margin: 0; color: #856404; }
            .footer { text-align: center; padding: 20px; font-size: 12px; color: #666; background-color: #f8f9fa; border-top: 1px solid #e0e0e0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <img src="{{logoUrl}}" alt="KADOOR SERVICE" />
              <h1>Réinitialisation du mot de passe</h1>
            </div>
            <div class="content">
              <p>Bonjour <strong>{{userName}}</strong>,</p>
              <p>Vous avez demandé la réinitialisation de votre mot de passe. Cliquez sur le bouton ci-dessous pour créer un nouveau mot de passe :</p>
              
              <div style="text-align: center;">
                <a href="{{resetUrl}}" class="btn">Réinitialiser mon mot de passe</a>
              </div>

              <div class="warning-box">
                <p><strong>⚠️ Important :</strong> Ce lien expire dans <strong>{{expirationTime}}</strong>.</p>
              </div>

              <p>Si vous n'avez pas demandé cette réinitialisation, ignorez simplement cet email. Votre mot de passe restera inchangé.</p>
              
              <p>Si le bouton ne fonctionne pas, copiez et collez ce lien dans votre navigateur :</p>
              <p style="word-break: break-all; color: #666; font-size: 12px;">{{resetUrl}}</p>
              
              <p style="margin-top: 30px;">Cordialement,<br><strong>L'équipe KADOOR SERVICE</strong></p>
            </div>
            <div class="footer">
              <p><strong>KADOOR SERVICE</strong></p>
              <p>Cet email est généré automatiquement, merci de ne pas y répondre.</p>
            </div>
          </div>
        </body>
        </html>
      `,
    };

    const templateContent = templates[templateName] || templates['reservation-confirmation'];
    return handlebars.compile(templateContent);
  }
}
