import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as OneSignal from '@onesignal/node-onesignal';
import { SendPushDto, SendEmailDto } from './dto';

type OneSignalEmailApiResult = {
  id?: string;
  recipients?: number;
  errors?: unknown;
  invalid_email_tokens?: string[];
  [key: string]: unknown;
};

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
    } else {
      this.logger.log(
        `OneSignal prêt — appId=${this.appId} keyPrefix=${this.restApiKey.slice(0, 8)}…`,
      );
    }

    const configuration = OneSignal.createConfiguration({
      restApiKey: restApiKey || '',
    });

    this.client = new OneSignal.DefaultApi(configuration);
  }

  isReady(): boolean {
    return this.isConfigured;
  }

  async sendPush(dto: SendPushDto): Promise<OneSignal.CreateNotificationSuccessResponse | null> {
    if (!this.isConfigured) {
      this.logger.warn('OneSignal not configured - push not sent');
      return null;
    }

    try {
      const notification = new OneSignal.Notification();
      notification.app_id = this.appId;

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

      notification.contents = dto.contents;
      if (dto.headings) {
        notification.headings = dto.headings;
      }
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
   * Crée / réactive une subscription Email via REST (logs complets).
   */
  async ensureEmailSubscription(email: string): Promise<{ ok: boolean; detail: string }> {
    const normalized = (email || '').trim().toLowerCase();
    if (!normalized) {
      return { ok: false, detail: 'email vide' };
    }
    if (!this.isConfigured) {
      return { ok: false, detail: 'OneSignal non configuré' };
    }

    const externalId = `email:${normalized}`;
    const payload = {
      identity: { external_id: externalId },
      subscriptions: [
        {
          type: 'Email',
          token: normalized,
          enabled: true,
        },
      ],
    };

    this.logger.log(`[EmailDiag] ensureSubscription START email=${normalized} externalId=${externalId}`);

    try {
      const response = await fetch(`https://api.onesignal.com/apps/${this.appId}/users`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Key ${this.restApiKey}`,
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const rawText = await response.text();
      let parsed: unknown = rawText;
      try {
        parsed = rawText ? JSON.parse(rawText) : null;
      } catch {
        /* garder texte brut */
      }

      if (!response.ok) {
        const detail = `HTTP ${response.status} body=${rawText.slice(0, 500)}`;
        this.logger.error(`[EmailDiag] ensureSubscription FAIL email=${normalized} | ${detail}`);
        return { ok: false, detail };
      }

      const onesignalId =
        (parsed as { identity?: { onesignal_id?: string } })?.identity?.onesignal_id ||
        (parsed as { onesignal_id?: string })?.onesignal_id ||
        'n/a';
      const detail = `OK onesignal_id=${onesignalId}`;
      this.logger.log(`[EmailDiag] ensureSubscription OK email=${normalized} | ${detail}`);
      return { ok: true, detail };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`[EmailDiag] ensureSubscription EXCEPTION email=${normalized} | ${msg}`);
      return { ok: false, detail: msg };
    }
  }

  /**
   * Envoie un email via l’API Email OneSignal (`?c=email`).
   * Logs diagnostiques complets : destinataires, stratégie, HTTP, recipients, errors.
   */
  async sendEmail(dto: SendEmailDto): Promise<OneSignal.CreateNotificationSuccessResponse | null> {
    if (!this.isConfigured) {
      this.logger.warn('[EmailDiag] sendEmail ABORT — OneSignal non configuré');
      return null;
    }

    const tokens = (dto.includeEmailTokens || [])
      .map((e) => (e || '').trim().toLowerCase())
      .filter(Boolean);

    this.logger.log(
      `[EmailDiag] sendEmail START subject="${dto.subject}" to=[${tokens.join(' | ')}] from=${dto.fromAddress || 'default'} unsubscribed=${dto.includeUnsubscribed !== false}`,
    );

    if (tokens.length === 0) {
      this.logger.warn('[EmailDiag] sendEmail ABORT — aucun destinataire');
      return null;
    }

    try {
      const ensureResults = await Promise.all(
        tokens.map(async (email) => {
          const r = await this.ensureEmailSubscription(email);
          return { email, ...r };
        }),
      );
      this.logger.log(
        `[EmailDiag] ensureSubscriptions résumé: ${ensureResults
          .map((r) => `${r.email}=${r.ok ? 'OK' : 'FAIL'}(${r.detail})`)
          .join(' ; ')}`,
      );

      // Stratégie 1 : email_to (API Email officielle)
      const primary = await this.postEmailNotification(
        {
          email_to: tokens,
          include_email_tokens: undefined,
        },
        dto,
        'email_to',
      );

      if (this.isSuccessfulDelivery(primary.result)) {
        return primary.result as OneSignal.CreateNotificationSuccessResponse;
      }

      this.logger.warn(
        `[EmailDiag] Stratégie email_to insuffisante (recipients=${primary.result?.recipients ?? 'n/a'} id=${primary.result?.id || 'vide'}) — retry include_email_tokens`,
      );

      // Stratégie 2 : include_email_tokens (legacy transactional)
      const fallback = await this.postEmailNotification(
        {
          email_to: undefined,
          include_email_tokens: tokens,
        },
        dto,
        'include_email_tokens',
      );

      if (this.isSuccessfulDelivery(fallback.result)) {
        return fallback.result as OneSignal.CreateNotificationSuccessResponse;
      }

      this.logger.error(
        `[EmailDiag] ÉCHEC FINAL subject="${dto.subject}" to=[${tokens.join(' | ')}] ` +
          `email_to=${JSON.stringify(primary.result)} | tokens=${JSON.stringify(fallback.result)}`,
      );
      return (fallback.result || primary.result) as OneSignal.CreateNotificationSuccessResponse | null;
    } catch (error) {
      this.logger.error(
        `[EmailDiag] sendEmail EXCEPTION to=[${tokens.join(' | ')}]`,
        error,
      );
      return null;
    }
  }

  private isSuccessfulDelivery(result: OneSignalEmailApiResult | null): boolean {
    if (!result?.id) return false;
    // Si OneSignal renvoie recipients, exiger > 0 ; sinon accepter id non vide
    if (typeof result.recipients === 'number') {
      return result.recipients > 0;
    }
    return true;
  }

  private async postEmailNotification(
    targeting: { email_to?: string[]; include_email_tokens?: string[] },
    dto: SendEmailDto,
    strategy: string,
  ): Promise<{ ok: boolean; result: OneSignalEmailApiResult | null }> {
    const body: Record<string, unknown> = {
      app_id: this.appId,
      email_subject: dto.subject,
      email_body: dto.body,
      include_unsubscribed:
        dto.includeUnsubscribed !== undefined ? dto.includeUnsubscribed : true,
    };

    if (targeting.email_to) body.email_to = targeting.email_to;
    if (targeting.include_email_tokens) {
      body.include_email_tokens = targeting.include_email_tokens;
    }
    if (dto.fromName) body.email_from_name = dto.fromName;
    if (dto.fromAddress) body.email_from_address = dto.fromAddress;
    if (dto.preheader) body.email_preheader = dto.preheader;
    if (dto.disableEmailClickTracking !== undefined) {
      body.disable_email_click_tracking = dto.disableEmailClickTracking;
    }

    const bodyForLog = {
      ...body,
      email_body: `[html ${String(dto.body || '').length} chars]`,
    };
    this.logger.log(
      `[EmailDiag] POST ?c=email strategy=${strategy} payload=${JSON.stringify(bodyForLog)}`,
    );

    const response = await fetch('https://api.onesignal.com/notifications?c=email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Key ${this.restApiKey}`,
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    });

    const rawText = await response.text();
    let result: OneSignalEmailApiResult | null = null;
    try {
      result = rawText ? (JSON.parse(rawText) as OneSignalEmailApiResult) : null;
    } catch {
      this.logger.error(
        `[EmailDiag] Réponse non-JSON strategy=${strategy} HTTP ${response.status} raw=${rawText.slice(0, 400)}`,
      );
      return { ok: false, result: null };
    }

    const recipients = result?.recipients;
    const id = result?.id || '';
    const errors = result?.errors;
    const invalid = result?.invalid_email_tokens;

    this.logger.log(
      `[EmailDiag] RESPONSE strategy=${strategy} HTTP=${response.status} id=${id || '(vide)'} recipients=${recipients ?? 'n/a'} ` +
        `invalid_email_tokens=${JSON.stringify(invalid || null)} errors=${JSON.stringify(errors || null)} raw=${rawText.slice(0, 600)}`,
    );

    if (!response.ok) {
      this.logger.error(`[EmailDiag] HTTP error strategy=${strategy} | ${rawText.slice(0, 600)}`);
      return { ok: false, result };
    }

    if (!id) {
      this.logger.warn(
        `[EmailDiag] Message non créé (id vide = 0 destinataire éligible) strategy=${strategy}`,
      );
      return { ok: false, result };
    }

    if (typeof recipients === 'number' && recipients === 0) {
      this.logger.warn(
        `[EmailDiag] Message créé mais recipients=0 strategy=${strategy} id=${id}`,
      );
      return { ok: false, result };
    }

    this.logger.log(
      `[EmailDiag] SUCCÈS strategy=${strategy} id=${id} recipients=${recipients ?? 'inconnu'}`,
    );
    return { ok: true, result };
  }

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

    if (params.email && !params.phoneNumber && !params.tags) {
      const ensured = await this.ensureEmailSubscription(params.email);
      return ensured.ok ? ({} as OneSignal.User) : null;
    }

    try {
      const user = new OneSignal.User();
      user.identity = { external_id: params.externalId };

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
