import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { App, cert, initializeApp, ServiceAccount } from 'firebase-admin/app';
import { getMessaging, Messaging, TokenMessage } from 'firebase-admin/messaging';
import { readBase64JsonEnv } from '../../common/base64-env.util';
import { DispatchOutcome, mergeOutcomes } from './dto/dispatch-outcome';

/** FCM's limit for one sendEachForMulticast / sendEach call. */
const FCM_BATCH_LIMIT = 500;

/** Waits before each retry of a batch whose connection to FCM never opened (4 attempts, ~13 s). */
export const FCM_CONNECT_RETRY_DELAYS_MS = [1000, 3000, 9000];

/**
 * Network codes that mean the HTTP/2 session to fcm.googleapis.com never connected, so no
 * message of the batch can have been sent and resending it cannot notify anyone twice.
 * Errors after the connection opened (ECONNRESET, GOAWAY, timeouts) are left out: part of
 * the batch may already have been delivered.
 */
const CONNECTION_NEVER_OPENED =
  /Session error while making requests: (EAI_AGAIN|ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)\b/;

export function isFcmConnectionNeverOpened(error: unknown): boolean {
  return error instanceof Error && CONNECTION_NEVER_OPENED.test(error.message);
}

/**
 * Firebase Cloud Messaging through the LEGACY Firebase project - the one already-installed
 * app builds registered their tokens with (same service account as Notification-Server-Web).
 */
@Injectable()
export class FcmService implements OnModuleInit {
  private messaging: Messaging;

  constructor(
    private readonly configService: ConfigService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(FcmService.name);
  }

  onModuleInit() {
    // The legacy project's serviceAccountKey.json, base64-encoded in env.
    const serviceAccount = readBase64JsonEnv<ServiceAccount & { project_id?: string }>(
      this.configService,
      'FIREBASE_SERVICE_ACCOUNT_B64',
    );
    const app: App = initializeApp({ credential: cert(serviceAccount) }, 'legacy-push');
    this.messaging = getMessaging(app);
    this.logger.info({ projectId: serviceAccount.project_id }, 'Firebase initialized.');
  }

  /** Same data payload to many tokens (parent app, Android). */
  async sendMulticast(tokens: string[], data: Record<string, string>): Promise<DispatchOutcome> {
    const outcomes: DispatchOutcome[] = [];

    for (const batch of chunk(tokens, FCM_BATCH_LIMIT)) {
      const response = await this.withConnectRetry(() =>
        this.messaging.sendEachForMulticast({ tokens: batch, data }),
      );
      outcomes.push({
        successCount: response.successCount,
        failures: response.responses.flatMap((r, i) =>
          r.success ? [] : [{ deviceToken: batch[i], reason: r.error?.code ?? 'unknown' }],
        ),
      });
    }
    return mergeOutcomes(outcomes);
  }

  /** One distinct message per token (provider app - `Token`/`UserId` differ per recipient). */
  async sendEach(messages: TokenMessage[]): Promise<DispatchOutcome> {
    const outcomes: DispatchOutcome[] = [];

    for (const batch of chunk(messages, FCM_BATCH_LIMIT)) {
      const response = await this.withConnectRetry(() => this.messaging.sendEach(batch));
      outcomes.push({
        successCount: response.successCount,
        failures: response.responses.flatMap((r, i) =>
          r.success ? [] : [{ deviceToken: batch[i].token, reason: r.error?.code ?? 'unknown' }],
        ),
      });
    }
    return mergeOutcomes(outcomes);
  }

  /**
   * Retries one FCM call while its connection never opened (a DNS blip on the host). Only
   * that one batch is resent: other parents' batches and the APN send of the same job are
   * not repeated. Any other error, or the last failed attempt, is rethrown and dead-letters
   * the job as before.
   */
  private async withConnectRetry<T>(send: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await send();
      } catch (error: unknown) {
        const delayMs = FCM_CONNECT_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined || !isFcmConnectionNeverOpened(error)) throw error;
        this.logger.warn(
          { err: error, attempt: attempt + 1, retryInMs: delayMs },
          'FCM connection failed before sending; retrying the batch.',
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}
