import { ReportApprovalConsumer } from './report-approval.consumer';

const id = '2abe1ee2-ba4e-41ff-8a41-f2bb809bc725';
const payload = JSON.stringify({jobId:id,audience:'parent',notificationType:3,recipients:[{}]});

function setup() {
  const ledger = { claim: jest.fn().mockResolvedValueOnce(payload), settle: jest.fn() };
  const push = { dispatch: jest.fn() };
  const consumer = new ReportApprovalConsumer(ledger as never,push as never,{} as never);
  return { ledger,push,consumer };
}

test('redelivery during a claimed job calls the provider once', async () => {
  const { ledger,push,consumer } = setup();
  push.dispatch.mockResolvedValue({fcm:{successCount:1,failures:[]},warnings:[]});
  await Promise.all([consumer.deliver(id),consumer.deliver(id)]);
  expect(push.dispatch).toHaveBeenCalledTimes(1);
  expect(ledger.settle).toHaveBeenCalledWith(id,'dispatched',1,0);
});

test('unknown provider result is retained for reconciliation', async () => {
  const { ledger,push,consumer } = setup();
  push.dispatch.mockRejectedValue(new Error('Connection lost'));
  await expect(consumer.deliver(id)).rejects.toThrow();
  expect(ledger.settle).toHaveBeenCalledWith(id,'uncertain',0,0);
});

test('permanent rejection is recorded before dead lettering', async () => {
  const { ledger,push,consumer } = setup();
  push.dispatch.mockResolvedValue({fcm:{successCount:0,failures:[{}]},warnings:[]});
  await expect(consumer.deliver(id)).rejects.toThrow();
  expect(ledger.settle).toHaveBeenCalledWith(id,'failed',0,1);
});
