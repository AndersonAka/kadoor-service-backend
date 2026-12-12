import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as OneSignal from '@onesignal/node-onesignal';
import { SendPushDto, SendEmailDto } from './dto';

@Injectable()
export class OneSignalService {
  private readonly logger = new Logger(OneSignalService.name);
  private readonly client: OneSignal.DefaultApi;
  private readonly appId: string;
  private readonly restApiKey: string;
  private readonly isConfigured: boolean;

  constructor(private readonly configService: ConfigService) {
    const restApiKey = this.configService.get<string>('ONESIGNAL_REST_API_KEY');
    const appId = this.configService.get<string>('ONESIGNAL_APP_ID');

    this.restApiKey = restApiKey || '';
    this.isConfigured = !!(restApiKey && appId);
    this.appId = appId || '';

    if (!this.isConfigured) {
      this.logger.warn(
        'OneSignal credentials not configured. Push/Email notifications will not work.',
      );
    }

    const configuration = OneSignal.createConfiguration({
      restApiKey: restApiKey || '',
    });

    this.client = new OneSignal.DefaultApi(configuration);
    this.logger.log('OneSignal client initialized');
  }

  /**
   * Check if OneSignal is properly configured
   */
  isReady(): boolean {
    return this.isConfigured;
  }

  /**
   * Envoie une notification push
   */
  async sendPush(dto: SendPushDto): Promise<OneSignal.CreateNotificationSuccessResponse | null> {
    if (!this.isConfigured) {
      this.logger.warn('OneSignal not configured - push not sent');
      return null;
    }

    try {
      const notification = new OneSignal.Notification();
      notification.app_id = this.appId;

      // Ciblage
      if (dto.includedSegments) {
        notification.included_segments = dto.includedSegments;
      }
      if (dto.includeSubscriptionIds) {
        notification.include_subscription_ids = dto.includeSubscriptionIds;
      }
      if (dto.includeAliases) {
        notification.include_aliases = dto.includeAliases;
        notification.target_channel = 'push';
      }

      // Contenu
      notification.contents = dto.contents;
      if (dto.headings) {
        notification.headings = dto.headings;
      }

      // Options
      if (dto.url) {
        notification.url = dto.url;
      }
      if (dto.data) {
        notification.data = dto.data;
      }
      if (dto.bigPicture) {
        notification.big_picture = dto.bigPicture;
      }

      const result = await this.client.createNotification(notification);
      this.logger.log(`Push notification sent: ${result.id}`);
      return result;
    } catch (error) {
      this.logger.error('Failed to send push notification', error);
      return null;
    }
  }

  /**
   * Garantit une subscription Email OneSignal (enabled) pour l’adresse.
   */
  async ensureEmailSubscription(email: string): Promise<void> {
    const normalized = (email || '').trim().toLowerCase();
    if (!normalized) return;
    await this.createOrUpdateUser({
      externalId: `email:${normalized}`,
      email: normalized,
    });
  }

  /**
   * Envoie un email via l’API Email OneSignal (`?c=email` + `email_to`).
   *
   * Important : le SDK node `@onesignal/node-onesignal@5.4.0-beta1` ne connaît pas
   * `email_to` et POST sur `/notifications` sans canal email — ce qui produit des
   * messages « créés » avec 0 destinataire si la subscription n’est pas Subscribed.
   */
  async sendEmail(dto: SendEmailDto): Promise<OneSignal.CreateNotificationSuccessResponse | null> {
    if (!this.isConfigured) {
      this.logger.warn('OneSignal not configured - email not sent');
      return null;
    }

    const tokens = (dto.includeEmailTokens || [])
      .map((e) => (e || '').trim().toLowerCase())
      .filter(Boolean);

    if (tokens.length === 0) {
      this.logger.warn('sendEmail: aucun destinataire');
      return null;
    }

    try {
      // Best-effort : rattacher / réactiver la subscription avant l’envoi
      await Promise.all(tokens.map((email) => this.ensureEmailSubscription(email)));

      const body: Record<string, unknown> = {
        app_id: this.appId,
        // Ciblage Email officiel (crée la subscription si absente)
        email_to: tokens,
        email_subject: dto.subject,
        email_body: dto.body,
        // Transactionnel : inclure aussi les Unsubscribed
        include_unsubscribed:
          dto.includeUnsubscribed !== undefined ? dto.includeUnsubscribed : true,
      };

      if (dto.fromName) body.email_from_name = dto.fromName;
      if (dto.fromAddress) body.email_from_address = dto.fromAddress;
      if (dto.preheader) body.email_preheader = dto.preheader;
      if (dto.disableEmailClickTracking !== undefined) {
        body.disable_email_click_tracking = dto.disableEmailClickTracking;
      }

      const response = await fetch('https://api.onesignal.com/notifications?c=email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Key ${this.restApiKey}`,
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
      });

      const result = (await response.json()) as OneSignal.CreateNotificationSuccessResponse & {
        errors?: unknown;
        id?: string;
      };

      if (!response.ok) {
        this.logger.error(
          `OneSignal email HTTP ${response.status} → ${tokens.join(', ')} | ${JSON.stringify(result)}`,
        );
        return null;
      }

      if (!result?.id) {
        this.logger.warn(
          `Email OneSignal sans destinataire → ${tokens.join(', ')} | errors=${JSON.stringify(result?.errors || result)}`,
        );
      } else {
        this.logger.log(`Email sent to ${tokens.length} recipient(s): ${result.id}`);
      }
      return result;
    } catch (error) {
      this.logger.error(`Failed to send email to ${tokens.join(', ')}`, error);
      return null;
    }
  }

  /**
   * Crée ou met à jour un utilisateur OneSignal
   */
  async createOrUpdateUser(params: {
    externalId: string;
    email?: string;
    phoneNumber?: string;
    tags?: Record<string, string | number>;
  }): Promise<OneSignal.User | null> {
    if (!this.isConfigured) {
      this.logger.warn('OneSignal not configured - user not created/updated');
      return null;
    }

    try {
      const user = new OneSignal.User();

      // Identity
      user.identity = { external_id: params.externalId };

      // Subscriptions
      const subscriptions: OneSignal.Subscription[] = [];

      if (params.email) {
        subscriptions.push({
          type: 'Email',
          token: params.email.trim().toLowerCase(),
          enabled: true,
        });
      }

      if (params.phoneNumber) {
        subscriptions.push({ type: 'SMS', token: params.phoneNumber });
      }

      if (subscriptions.length > 0) {
        user.subscriptions = subscriptions;
      }

      // Tags
      if (params.tags) {
        user.properties = { tags: params.tags } as any;
      }

      const result = await this.client.createUser(this.appId, user);
      this.logger.log(`User created/updated in OneSignal: ${params.externalId}`);
      return result;
    } catch (error) {
      this.logger.error(
        `Failed to create/update user in OneSignal (${params.externalId})`,
        error,
      );
      return null;
    }
  }
}
