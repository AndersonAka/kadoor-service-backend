export class SendEmailDto {
  /** Email addresses to send to */
  includeEmailTokens: string[];

  /**
   * Map email → external_id OneSignal (idéalement User.id, comme le welcome client).
   * Sans ça, OneSignal crée des identités orphelines `email:…` peu fiables.
   */
  emailExternalIds?: Record<string, string>;

  /** Email subject */
  subject: string;

  /** Email body (HTML) */
  body: string;

  /** Sender name (e.g., 'KADOOR SERVICE') */
  fromName?: string;

  /** Sender email address */
  fromAddress?: string;

  /** Email preheader text */
  preheader?: string;

  /** Disable click tracking */
  disableEmailClickTracking?: boolean;

  /** Include unsubscribed users */
  includeUnsubscribed?: boolean;
}
