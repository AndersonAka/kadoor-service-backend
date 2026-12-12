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

type EmailSubResolved = {
  email: string;
  ok: boolean;
  detail: string;
  subscriptionId?: string;
  enabled?: boolean;
  onesignalId?: string;
  externalId: string;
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

  private authHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Key ${this.restApiKey}`,
      Accept: 'application/json',
    };
  }

  /**
   * Valide / rattache une adresse Email OneSignal comme pour un client inscrit :
   * external_id = User.id (recommandé) sinon fallback `email:adresse`.
   */
  async ensureEmailSubscription(
    email: string,
    preferredExternalId?: string,
  ): Promise<EmailSubResolved> {
    const normalized = (email || '').trim().toLowerCase();
    const externalId = (preferredExternalId || '').trim() || `email:${normalized}`;
    if (!normalized) {
      return { email: '', ok: false, detail: 'email vide', externalId };
    }
    if (!this.isConfigured) {
      return { email: normalized, ok: false, detail: 'OneSignal non configuré', externalId };
    }

    this.logger.log(
      `[EmailDiag] ensureSubscription START email=${normalized} externalId=${externalId} (validation auto type client)`,
    );

    try {
      // Même schéma que sendWelcomeEmail : identity = User.id + subscription Email enabled
      const createRes = await fetch(`https://api.onesignal.com/apps/${this.appId}/users`, {
        method: 'POST',
        headers: this.authHeaders(),
        body: JSON.stringify({
          identity: { external_id: externalId },
          subscriptions: [{ type: 'Email', token: normalized, enabled: true }],
          properties: {
            tags: {
              source: 'kadoor_auto_validate',
              email: normalized,
            },
          },
        }),
      });
      const createRaw = await createRes.text();
      this.logger.log(
        `[EmailDiag] ensureSubscription createUser HTTP=${createRes.status} email=${normalized} externalId=${externalId} body=${createRaw.slice(0, 500)}`,
      );

      // Lire le profil pour obtenir le vrai subscription_id Email
      let resolved = await this.resolveEmailSubscription(normalized, externalId);

      // Si l’identité User.id n’a pas encore la sub Email, tenter le fallback email:…
      if (!resolved.subscriptionId && externalId !== `email:${normalized}`) {
        this.logger.warn(
          `[EmailDiag] Pas de sub Email sur ${externalId} — tentative fallback email:${normalized}`,
        );
        await fetch(`https://api.onesignal.com/apps/${this.appId}/users`, {
          method: 'POST',
          headers: this.authHeaders(),
          body: JSON.stringify({
            identity: { external_id: `email:${normalized}` },
            subscriptions: [{ type: 'Email', token: normalized, enabled: true }],
          }),
        });
        resolved = await this.resolveEmailSubscription(normalized, `email:${normalized}`);
      }

      if (resolved.subscriptionId && resolved.enabled === false) {
        await this.forceEnableSubscription(resolved.subscriptionId, normalized);
        resolved.enabled = true;
        resolved.detail = `${resolved.detail}; re-enabled`;
      }

      this.logger.log(
        `[EmailDiag] ensureSubscription RESOLVED email=${normalized} subId=${resolved.subscriptionId || 'ABSENT'} enabled=${resolved.enabled ?? 'n/a'} onesignalId=${resolved.onesignalId || 'n/a'} externalId=${resolved.externalId} detail=${resolved.detail}`,
      );
      return resolved;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`[EmailDiag] ensureSubscription EXCEPTION email=${normalized} | ${msg}`);
      return { email: normalized, ok: false, detail: msg, externalId };
    }
  }

  private async resolveEmailSubscription(
    email: string,
    externalId: string,
  ): Promise<EmailSubResolved> {
    const url = `https://api.onesignal.com/apps/${this.appId}/users/by/external_id/${encodeURIComponent(externalId)}`;
    const response = await fetch(url, { method: 'GET', headers: this.authHeaders() });
    const raw = await response.text();
    if (!response.ok) {
      return {
        email,
        ok: false,
        detail: `viewUser HTTP ${response.status} ${raw.slice(0, 300)}`,
        externalId,
      };
    }

    let data: any = {};
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      return { email, ok: false, detail: 'viewUser JSON invalide', externalId };
    }

    const onesignalId = data?.identity?.onesignal_id as string | undefined;
    const subscriptions: any[] = Array.isArray(data?.subscriptions) ? data.subscriptions : [];
    const emailSubs = subscriptions.filter(
      (s) =>
        String(s?.type || '').toLowerCase() === 'email' &&
        String(s?.token || '').toLowerCase() === email,
    );
    const emailSub = emailSubs[0];

    this.logger.log(
      `[EmailDiag] viewUser email=${email} subs=${subscriptions.length} emailSubs=${emailSubs.length} ` +
        `dump=${JSON.stringify(
          emailSubs.map((s) => ({
            id: s.id,
            enabled: s.enabled,
            token: s.token,
            notification_types: s.notification_types,
          })),
        )}`,
    );

    if (!emailSub?.id) {
      return {
        email,
        ok: false,
        detail: `aucune subscription Email sur ${externalId}`,
        onesignalId,
        externalId,
      };
    }

    return {
      email,
      ok: true,
      detail: `subId=${emailSub.id} enabled=${emailSub.enabled}`,
      subscriptionId: String(emailSub.id),
      enabled: Boolean(emailSub.enabled),
      onesignalId,
      externalId,
    };
  }

  private async forceEnableSubscription(subscriptionId: string, email: string): Promise<void> {
    try {
      const response = await fetch(
        `https://api.onesignal.com/apps/${this.appId}/subscriptions/${subscriptionId}`,
        {
          method: 'PATCH',
          headers: this.authHeaders(),
          body: JSON.stringify({ subscription: { enabled: true, token: email } }),
        },
      );
      const raw = await response.text();
      this.logger.log(
        `[EmailDiag] forceEnable subId=${subscriptionId} email=${email} HTTP=${response.status} body=${raw.slice(0, 300)}`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`[EmailDiag] forceEnable EXCEPTION subId=${subscriptionId} | ${msg}`);
    }
  }

  /** Supprime une identité OneSignal (subscriptions incluses) pour forcer une resouscription propre. */
  private async deleteOnesignalIdentity(externalId: string): Promise<void> {
    try {
      const response = await fetch(
        `https://api.onesignal.com/apps/${this.appId}/users/by/external_id/${encodeURIComponent(externalId)}`,
        { method: 'DELETE', headers: this.authHeaders() },
      );
      const raw = await response.text();
      this.logger.log(
        `[EmailDiag] deleteUser externalId=${externalId} HTTP=${response.status} body=${raw.slice(0, 200)}`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`[EmailDiag] deleteUser EXCEPTION externalId=${externalId} | ${msg}`);
    }
  }

  /**
   * Envoie un email via OneSignal avec fallback de ciblage :
   * subscription_ids → email_to → include_email_tokens → aliases.
   * Vérifie ensuite les stats DELIVERY (successful).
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
      const externalMap = dto.emailExternalIds || {};
      const resolved = await Promise.all(
        tokens.map((email) =>
          this.ensureEmailSubscription(email, externalMap[email] || externalMap[email.toLowerCase()]),
        ),
      );
      this.logger.log(
        `[EmailDiag] ensureSubscriptions résumé: ${resolved
          .map(
            (r) =>
              `${r.email}=${r.ok ? 'OK' : 'FAIL'}(ext=${r.externalId},sub=${r.subscriptionId || 'n/a'},enabled=${r.enabled ?? 'n/a'})`,
          )
          .join(' ; ')}`,
      );

      let lastResult: OneSignalEmailApiResult | null = null;

      const tryStrategies = async (
        currentResolved: EmailSubResolved[],
        label: string,
      ): Promise<OneSignal.CreateNotificationSuccessResponse | null> => {
        const subIds = currentResolved
          .map((r) => r.subscriptionId)
          .filter((id): id is string => Boolean(id));
        const extIds = currentResolved.map((r) => r.externalId);
        const localStrategies: Array<{ name: string; targeting: Record<string, unknown> }> = [];
        if (subIds.length > 0) {
          localStrategies.push({
            name: `${label}:include_subscription_ids`,
            targeting: { include_subscription_ids: subIds },
          });
        }
        localStrategies.push({
          name: `${label}:email_to`,
          targeting: { email_to: tokens },
        });
        localStrategies.push({
          name: `${label}:include_email_tokens`,
          targeting: { include_email_tokens: tokens },
        });
        localStrategies.push({
          name: `${label}:include_aliases`,
          targeting: {
            include_aliases: { external_id: extIds },
            target_channel: 'email',
          },
        });

        for (const strategy of localStrategies) {
          const posted = await this.postEmailNotification(strategy.targeting, dto, strategy.name);
          lastResult = posted.result;
          if (!posted.result?.id) {
            this.logger.warn(`[EmailDiag] strategy=${strategy.name} sans id — suivante`);
            continue;
          }

          const stats = await this.fetchDeliveryStats(posted.result.id);
          this.logDeliverySummary(posted.result.id, tokens, stats);

          if ((stats?.successful ?? 0) > 0) {
            this.logger.log(
              `[EmailDiag] SUCCÈS RÉEL strategy=${strategy.name} id=${posted.result.id} successful=${stats?.successful}`,
            );
            return posted.result as OneSignal.CreateNotificationSuccessResponse;
          }

          this.logger.warn(
            `[EmailDiag] strategy=${strategy.name} id=${posted.result.id} successful=0 — tentative suivante`,
          );
        }
        return null;
      };

      const firstTry = await tryStrategies(resolved, 'pass1');
      if (firstTry) return firstTry;

      // Réparation : supprimer les identités OneSignal liées puis recréer (subscription orpheline / cassée)
      this.logger.warn(
        `[EmailDiag] REPAIR — suppression/recréation OneSignal pour [${tokens.join(' | ')}]`,
      );
      const repaired = await Promise.all(
        tokens.map(async (email) => {
          const preferred =
            externalMap[email] || externalMap[email.toLowerCase()] || `email:${email}`;
          await this.deleteOnesignalIdentity(preferred);
          if (preferred !== `email:${email}`) {
            await this.deleteOnesignalIdentity(`email:${email}`);
          }
          // OneSignal delete est async — court délai
          await new Promise((r) => setTimeout(r, 1500));
          return this.ensureEmailSubscription(email, preferred);
        }),
      );

      const secondTry = await tryStrategies(repaired, 'pass2-repair');
      if (secondTry) return secondTry;

      this.logger.error(
        `[EmailDiag] ÉCHEC FINAL subject="${dto.subject}" to=[${tokens.join(' | ')}] last=${JSON.stringify(lastResult)}`,
      );
      return lastResult as OneSignal.CreateNotificationSuccessResponse | null;
    } catch (error) {
      this.logger.error(`[EmailDiag] sendEmail EXCEPTION to=[${tokens.join(' | ')}]`, error);
      return null;
    }
  }

  private async fetchDeliveryStats(messageId: string): Promise<{
    successful?: number;
    failed?: number;
    errored?: number;
    remaining?: number;
    received?: number;
    suppressed?: number;
    bounced?: number;
    unsubscribed?: number;
    rawEmail?: Record<string, unknown>;
  } | null> {
    try {
      await new Promise((r) => setTimeout(r, 2500));
      const url = `https://api.onesignal.com/notifications/${messageId}?app_id=${encodeURIComponent(this.appId)}`;
      const response = await fetch(url, { method: 'GET', headers: this.authHeaders() });
      const rawText = await response.text();
      const data = rawText ? JSON.parse(rawText) : {};
      const emailStats = data?.platform_delivery_stats?.email || {};
      return {
        successful: Number(data.successful ?? emailStats.successful ?? 0),
        failed: Number(data.failed ?? emailStats.failed ?? 0),
        errored: Number(data.errored ?? emailStats.errored ?? 0),
        remaining: data.remaining ?? emailStats.remaining,
        received: Number(data.received ?? emailStats.received ?? 0),
        suppressed: Number(emailStats.suppressed ?? 0),
        bounced: Number(emailStats.bounced ?? 0),
        unsubscribed: Number(emailStats.unsubscribed ?? 0),
        rawEmail: emailStats,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`[EmailDiag] DELIVERY stats EXCEPTION id=${messageId} | ${msg}`);
      return null;
    }
  }

  private logDeliverySummary(
    messageId: string,
    tokens: string[],
    stats: Awaited<ReturnType<OneSignalService['fetchDeliveryStats']>>,
  ) {
    if (!stats) return;
    const delivered = (stats.successful || 0) + (stats.received || 0);
    const level = delivered > 0 ? 'log' : 'warn';
    this.logger[level](
      `[EmailDiag] DELIVERY id=${messageId} to=[${tokens.join(' | ')}] ` +
        `successful=${stats.successful} received=${stats.received} failed=${stats.failed} errored=${stats.errored} ` +
        `remaining=${stats.remaining ?? 'n/a'} suppressed=${stats.suppressed} bounced=${stats.bounced} unsubscribed=${stats.unsubscribed} ` +
        `rawStats=${JSON.stringify(stats.rawEmail || {}).slice(0, 500)}`,
    );
  }

  private async postEmailNotification(
    targeting: Record<string, unknown>,
    dto: SendEmailDto,
    strategy: string,
  ): Promise<{ ok: boolean; result: OneSignalEmailApiResult | null }> {
    const body: Record<string, unknown> = {
      app_id: this.appId,
      email_subject: dto.subject,
      email_body: dto.body,
      include_unsubscribed:
        dto.includeUnsubscribed !== undefined ? dto.includeUnsubscribed : true,
      ...targeting,
    };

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
      headers: this.authHeaders(),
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

    this.logger.log(
      `[EmailDiag] RESPONSE strategy=${strategy} HTTP=${response.status} id=${result?.id || '(vide)'} ` +
        `recipients=${result?.recipients ?? 'n/a'} errors=${JSON.stringify(result?.errors || null)} raw=${rawText.slice(0, 600)}`,
    );

    if (!response.ok || !result?.id) {
      return { ok: false, result };
    }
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
