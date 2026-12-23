import type { ConfigService } from '@nestjs/config';
import type { PinoLogger } from 'nestjs-pino';
import type { Messaging } from 'firebase-admin/messaging';
import {
  FCM_CONNECT_RETRY_DELAYS_MS,
  FcmService,
  isFcmConnectionNeverOpened,
} from './fcm.service';

/** The message firebase-admin gives a session that never connected (seen in production). */
const sessionError = (code: string) =>
  new Error(
    `Session error while making requests: ${code} - getaddrinfo ${code} fcm.googleapis.com `,
  );

const batchResponse = (n: number) => ({
  successCount: n,
  failureCount: 0,
  responses: Array.from({ length: n }, () => ({ success: true })),
});

describe('isFcmConnectionNeverOpened', () => {
  it.each([
    'EAI_AGAIN',
    'ENOTFOUND',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
  ])('treats %s as a connection that never opened', (code) =>
    expect(isFcmConnectionNeverOpened(sessionError(code))).toBe(true),
  );

  it.each([
    sessionError('ECONNRESET'),
    new Error('Error while making requests: GOAWAY - , Error code: 0'),
    new Error('Requested entity was not found.'),
    'EAI_AGAIN',
  ])('does not treat %p as safe to resend', (error) => {
    expect(isFcmConnectionNeverOpened(error)).toBe(false);
  });
});

describe('FcmService connection retry', () => {
  let messaging: { sendEachForMulticast: jest.Mock; sendEach: jest.Mock };
  let logger: { setContext: jest.Mock; warn: jest.Mock };
  let service: FcmService;

  beforeEach(() => {
    jest.useFakeTimers();
    messaging = { sendEachForMulticast: jest.fn(), sendEach: jest.fn() };
    logger = { setContext: jest.fn(), warn: jest.fn() };
    service = new FcmService(
      {} as ConfigService,
      logger as unknown as PinoLogger,
    );
    (service as unknown as { messaging: Messaging }).messaging =
      messaging as unknown as Messaging;
  });

  afterEach(() => jest.useRealTimers());

  it('resends a multicast whose connection failed on DNS, then reports its result', async () => {
    messaging.sendEachForMulticast
      .mockRejectedValueOnce(sessionError('EAI_AGAIN'))
      .mockResolvedValueOnce(batchResponse(2));

    const sending = service.sendMulticast(['t1', 't2'], { message: 'Hi' });
    await jest.advanceTimersByTimeAsync(FCM_CONNECT_RETRY_DELAYS_MS[0]);

    await expect(sending).resolves.toEqual({ successCount: 2, failures: [] });
    expect(messaging.sendEachForMulticast).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('resends a provider batch the same way', async () => {
    messaging.sendEach
      .mockRejectedValueOnce(sessionError('ECONNREFUSED'))
      .mockResolvedValueOnce(batchResponse(1));

    const sending = service.sendEach([{ token: 't1', data: {} }]);
    await jest.advanceTimersByTimeAsync(FCM_CONNECT_RETRY_DELAYS_MS[0]);

    await expect(sending).resolves.toEqual({ successCount: 1, failures: [] });
    expect(messaging.sendEach).toHaveBeenCalledTimes(2);
  });

  it('gives up after the last retry so the job is still dead-lettered', async () => {
    const failure = sessionError('EAI_AGAIN');
    messaging.sendEachForMulticast.mockRejectedValue(failure);

    const sending = service.sendMulticast(['t1'], {});
    const settled = expect(sending).rejects.toBe(failure);
    await jest.advanceTimersByTimeAsync(
      FCM_CONNECT_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0),
    );
    await settled;

    expect(messaging.sendEachForMulticast).toHaveBeenCalledTimes(
      FCM_CONNECT_RETRY_DELAYS_MS.length + 1,
    );
  });

  it('does not resend after an error that may follow a partial delivery', async () => {
    const failure = sessionError('ECONNRESET');
    messaging.sendEachForMulticast.mockRejectedValue(failure);

    await expect(service.sendMulticast(['t1'], {})).rejects.toBe(failure);
    expect(messaging.sendEachForMulticast).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
