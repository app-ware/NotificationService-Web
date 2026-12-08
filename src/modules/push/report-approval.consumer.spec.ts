import * as apn from '@parse/node-apn';
jest.mock('@parse/node-apn', () => ({
  ...jest.requireActual<typeof apn>('@parse/node-apn'),
  Provider: jest.fn(),
}));
import { ApnService } from './apn.service';
import { FcmService } from './fcm.service';
import { RmqContext } from '@nestjs/microservices';
import { DeviceType } from '../../config/rabbitmq/contracts/push-job';
import {
  ApprovalLedger,
  ReportApprovalConsumer,
  classifyDispatch,
  safeCause,
  storedJobProblem,
} from './report-approval.consumer';

const id = '2abe1ee2-ba4e-41ff-8a41-f2bb809bc725';
const android = (n: number) => ({ deviceToken: `token-${n}`, deviceType: DeviceType.Android, parentId: n });
const ios = (n: number) => ({ deviceToken: `ios-${n}`, deviceType: DeviceType.Ios, parentId: n });
const job = (recipients: object[], extra: object = {}) =>
  ({ jobId: id, audience: 'parent', notificationType: 3, message: 'Report ready', recipients, ...extra });

function setup(stored: object | string = job([android(1)])) {
  const ledger = { claim: jest.fn().mockResolvedValueOnce(typeof stored === 'string' ? stored : JSON.stringify(stored)), settle: jest.fn() };
  const push = { dispatch: jest.fn() };
  const logger = { warn: jest.fn(), error: jest.fn() };
  const consumer = new ReportApprovalConsumer(ledger as never, push as never, logger as never);
  return { ledger, push, logger, consumer };
}
const settled = (ledger: { settle: jest.Mock }) => ledger.settle.mock.calls[0][1];

describe('report approval consumer', () => {
  test('a duplicate or late delivery of a claimed job never reaches the provider', async () => {
    const { ledger, push, consumer } = setup();
    push.dispatch.mockResolvedValue({ fcm: { successCount: 1, failures: [] }, warnings: [] });
    await Promise.all([consumer.deliver(id), consumer.deliver(id)]);
    expect(push.dispatch).toHaveBeenCalledTimes(1);
    expect(ledger.settle).toHaveBeenCalledTimes(1);
    expect(settled(ledger)).toMatchObject({ state: 'dispatched', delivered: 1, rejected: 0, code: null });
  });

  test('an unknown provider outcome is parked as uncertain with a sanitized cause and dead-lettered', async () => {
    const { ledger, push, consumer } = setup();
    push.dispatch.mockRejectedValue(Object.assign(new Error('socket hang up sending token-1 to parent 1'), { code: 'ECONNRESET' }));
    await expect(consumer.deliver(id)).rejects.toThrow('provider_outcome_unknown');
    const outcome = settled(ledger);
    expect(outcome).toMatchObject({ state: 'uncertain', code: 'provider_outcome_unknown' });
    expect(outcome.reason).toContain('cause ECONNRESET');
    expect(outcome.reason).not.toMatch(/token-1|parent 1|socket/);
  });

  test.each([0, 1])(
    'parks ambiguous per-token results alongside %i accepted tokens',
    (delivered) => {
      const outcome = classifyDispatch(
        job([ios(1), ios(2)], { apnBundleId: 'test' }) as never,
        {
          apn: {
            successCount: delivered,
            failures: [
              {
                deviceToken: 'fixture',
                reason: 'lost acknowledgment',
                uncertain: true,
              },
            ],
          },
          warnings: [],
        },
      );
      expect(outcome).toMatchObject({
        state: 'uncertain',
        delivered,
        rejected: 0,
        deadLetter: true,
      });
    },
  );

  test('refuses to send a redriven batch that the ledger parks for known deliveries', async () => {
    const ledger = new ApprovalLedger();
    const request = {
      input: jest.fn().mockReturnThis(),
      query: jest.fn().mockResolvedValue({
        recordset: [
          { state: 'uncertain', payload: JSON.stringify(job([ios(1)])) },
        ],
      }),
    };
    Object.assign(ledger, {
      connecting: Promise.resolve({ request: () => request }),
    });
    const push = { dispatch: jest.fn() };
    const consumer = new ReportApprovalConsumer(
      ledger,
      push as never,
      {} as never,
    );
    await expect(consumer.deliver(id)).rejects.toThrow('confirmed deliveries');
    expect(push.dispatch).not.toHaveBeenCalled();
  });

  test('a job that reached nobody fails and is dead-lettered; redriving it cannot duplicate', async () => {
    const { ledger, push, consumer } = setup(job([android(1), android(2)]));
    push.dispatch.mockResolvedValue({ fcm: { successCount: 0, failures: [{}, {}] }, warnings: [] });
    await expect(consumer.deliver(id)).rejects.toThrow('provider_rejected_all');
    expect(settled(ledger)).toMatchObject({ state: 'failed', delivered: 0, rejected: 2, code: 'provider_rejected_all' });
  });

  test('partial rejection is recorded on a dispatched job and acknowledged, never failed', async () => {
    const { ledger, push, consumer } = setup(job([android(1), android(2), android(3)]));
    push.dispatch.mockResolvedValue({ fcm: { successCount: 2, failures: [{}] }, warnings: [] });
    await expect(consumer.deliver(id)).resolves.toBeUndefined();
    const outcome = settled(ledger);
    expect(outcome).toMatchObject({ state: 'dispatched', delivered: 2, rejected: 1, code: 'provider_partial_rejection' });
    expect(outcome.reason).toBe('2 of 3 device tokens delivered; 1 rejected by the provider. ' +
      'Not redrivable: delivered recipients would receive the report twice.');
  });

  test('recipients without a device token do not fail a job that reached every reachable device', async () => {
    const { ledger, push, consumer } = setup(job([android(1), { parentId: 2 }]));
    push.dispatch.mockResolvedValue({ fcm: { successCount: 1, failures: [] }, warnings: [] });
    await consumer.deliver(id);
    expect(settled(ledger)).toMatchObject({ state: 'dispatched', delivered: 1, rejected: 0, code: null });
  });

  test('a job with no device tokens completes with an informational code', async () => {
    const { ledger, push, consumer } = setup(job([{ parentId: 1 }]));
    push.dispatch.mockResolvedValue({ warnings: ['Job has no recipients with a device token.'] });
    await consumer.deliver(id);
    expect(settled(ledger)).toMatchObject({ state: 'dispatched', code: 'no_deliverable_tokens' });
  });

  test('iOS recipients skipped for a missing APNs bundle are counted', () => {
    const outcome = classifyDispatch(job([android(1), ios(2)]) as never, { fcm: { successCount: 1, failures: [] } as never, warnings: ['x'] });
    expect(outcome).toMatchObject({ state: 'dispatched', code: 'provider_partial_rejection', deadLetter: false });
    expect(outcome.reason).toContain('1 iOS tokens skipped because the job has no APNs bundle');
    expect(classifyDispatch(job([ios(2)]) as never, { warnings: ['x'] })).toMatchObject({ state: 'failed', deadLetter: true });
  });

  test('an invalid stored job fails without any provider call', async () => {
    for (const [stored, problem] of [['{not json', 'unreadable payload'],
      [job([android(1)], { jobId: 'f36f3189-9ed1-426b-b564-e630e7797c09' }), 'identity mismatch'],
      [job([android(1)], { audience: 'provider' }), 'unexpected audience'],
      [job([android(1)], { notificationType: 1 }), 'unexpected notification type']] as const) {
      const { ledger, push, consumer } = setup(stored);
      await expect(consumer.deliver(id)).rejects.toThrow('invalid_stored_job');
      expect(push.dispatch).not.toHaveBeenCalled();
      expect(settled(ledger)).toMatchObject({ state: 'failed', code: 'invalid_stored_job',
        reason: `The stored job failed validation (${problem}). Nothing was sent.` });
    }
  });

  test('the broker message is acknowledged or dead-lettered according to the outcome', async () => {
    const context = () => {
      const channel = { ack: jest.fn(), nack: jest.fn() };
      const message = { fields: {} };
      return { channel, message, ctx: { getChannelRef: () => channel, getMessage: () => message, getPattern: () => 'push.reportApproval' } as unknown as RmqContext };
    };
    const partial = setup(job([android(1), android(2)]));
    partial.push.dispatch.mockResolvedValue({ fcm: { successCount: 1, failures: [{}] }, warnings: [] });
    const acked = context();
    await partial.consumer.handle({ jobId: id }, acked.ctx);
    expect(acked.channel.ack).toHaveBeenCalledWith(acked.message);
    expect(acked.channel.nack).not.toHaveBeenCalled();

    const unknown = setup();
    unknown.push.dispatch.mockRejectedValue(new Error('timeout'));
    const dead = context();
    await unknown.consumer.handle({ jobId: id }, dead.ctx);
    expect(dead.channel.nack).toHaveBeenCalledWith(dead.message, false, false);
    expect(dead.channel.ack).not.toHaveBeenCalled();
  });
});

describe('sanitization helpers', () => {
  test('safeCause keeps only a well-formed error code', () => {
    expect(safeCause(Object.assign(new Error('x'), { code: 'messaging/registration-token-not-registered' })))
      .toBe('messaging/registration-token-not-registered');
    expect(safeCause(Object.assign(new Error('x'), { code: 'bad code with spaces' }))).toBe('unclassified');
    expect(safeCause('plain string')).toBe('unclassified');
    expect(safeCause(null)).toBe('unclassified');
  });

  test('storedJobProblem accepts a well-formed daily report job', () => {
    expect(storedJobProblem(id, JSON.stringify(job([android(1)])))).toBeNull();
    expect(storedJobProblem(id.toUpperCase(), JSON.stringify(job([android(1)])))).toBeNull();
  });
});

describe('provider adapter evidence', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [{ error: new Error('socket timeout') }, 'uncertain'],
    [{ error: new Error('connection lost after write') }, 'uncertain'],
    [{ response: { reason: 'BadDeviceToken' } }, 'failed'],
  ] as const)('preserves Apple provider evidence', async (failure, state) => {
    const shutdown = jest.fn();
    jest.mocked(apn.Provider).mockImplementation(
      () =>
        ({
          send: () => Promise.resolve({ sent: [], failed: [failure] }),
          shutdown,
        }) as never,
    );
    const adapter = new ApnService(
      {} as never,
      { setContext: jest.fn() } as never,
    );
    Object.assign(adapter, {
      config: { bundles: {}, default: {}, production: false },
    });
    const result = await adapter.send(
      'fixture',
      ['fixture'],
      'message',
      () => ({}),
    );
    expect(
      classifyDispatch(job([ios(1)], { apnBundleId: 'fixture' }) as never, {
        apn: result,
        warnings: [],
      }).state,
    ).toBe(state);
    expect(shutdown).toHaveBeenCalled();
  });

  it.each([
    ['app/network-error', 'uncertain'],
    ['messaging/registration-token-not-registered', 'failed'],
  ])('preserves Firebase failure %s', async (code, state) => {
    const adapter = new FcmService(
      {} as never,
      { setContext: jest.fn() } as never,
    );
    Object.assign(adapter, {
      messaging: {
        sendEachForMulticast: () =>
          Promise.resolve({
            successCount: 0,
            responses: [{ success: false, error: { code } }],
          }),
      },
    });
    const result = await adapter.sendMulticast(['fixture'], {});
    expect(
      classifyDispatch(job([android(1)]) as never, {
        fcm: result,
        warnings: [],
      }).state,
    ).toBe(state);
  });
});
