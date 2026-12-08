import { Controller, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Ctx, EventPattern, Payload, RmqContext } from '@nestjs/microservices';
import { PinoLogger } from 'nestjs-pino';
import * as sql from 'mssql';
import { runRmqJob } from '../../common/rmq-job.util';
import { DeviceType, PushJob, PushNotificationType } from '../../config/rabbitmq/contracts/push-job';
import { PushDispatchResult } from './dto/dispatch-outcome';
import { PushService } from './push.service';

/** What the consumer records for one dispatch job. Codes are lower-case identifiers (CHECK in 202612071800). */
export interface ApprovalOutcome {
  state: 'dispatched' | 'failed' | 'uncertain';
  delivered: number;
  rejected: number;
  code: string | null;
  reason: string | null;
  /** true: dead-letter the message (an operator must look); false: acknowledge it. */
  deadLetter: boolean;
}

/**
 * A safe description of a provider failure: the SDK or network error code (for example
 * messaging/internal-error or ETIMEDOUT), never the message, which can contain tokens or payload.
 */
export function safeCause(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_./-]{1,60}$/.test(code) ? code : 'unclassified';
}

/** Validates the frozen job before any provider call; returns a fixed problem name, or null. */
export function storedJobProblem(id: string, payload: string): string | null {
  let job: PushJob;
  try { job = JSON.parse(payload) as PushJob; } catch { return 'unreadable payload'; }
  if (!job || typeof job.jobId !== 'string' || job.jobId.toLowerCase() !== id.toLowerCase()) return 'identity mismatch';
  if (job.notificationType !== PushNotificationType.DailyReport) return 'unexpected notification type';
  if (job.audience !== 'parent') return 'unexpected audience';
  if (typeof job.message !== 'string' || !Array.isArray(job.recipients)) return 'malformed recipients';
  return null;
}

/**
 * Classifies a completed provider call. A job that reached at least one device is never failed:
 * redriving it would send the same report again to every parent who already received it. Partial
 * rejection is therefore recorded on a dispatched job and acknowledged. Only a job that reached
 * nobody (all rejected, or iOS-only without an APNs bundle) fails and is dead-lettered; redriving it
 * cannot duplicate a delivery.
 */
export function classifyDispatch(job: PushJob, result: PushDispatchResult): ApprovalOutcome {
  const withToken = job.recipients.filter(r => r?.deviceToken);
  const delivered = (result.fcm?.successCount ?? 0) + (result.apn?.successCount ?? 0);
  const rejected = (result.fcm?.failures.length ?? 0) + (result.apn?.failures.length ?? 0);
  const unknown = [
    ...(result.apn?.failures ?? []),
    ...(result.fcm?.failures ?? []),
  ].filter((f) => f.uncertain).length;
  if (unknown) {
    return {
      state: 'uncertain',
      delivered,
      rejected: rejected - unknown,
      code: 'provider_outcome_unknown',
      reason: `${unknown} unconfirmed deliveries; ${delivered} accepted. Reconcile every recipient before redrive.`,
      deadLetter: true,
    };
  }
  const iosSkipped = job.apnBundleId ? 0 : withToken.filter(r => r.deviceType === DeviceType.Ios).length;
  const unsupported = withToken.filter(r => r.deviceType !== DeviceType.Ios && r.deviceType !== DeviceType.Android).length;
  const missed = rejected + iosSkipped + unsupported;
  const detail = `${delivered} of ${withToken.length} device tokens delivered; ${rejected} rejected by the provider` +
    (iosSkipped ? `; ${iosSkipped} iOS tokens skipped because the job has no APNs bundle` : '') +
    (unsupported ? `; ${unsupported} tokens with an unsupported device type` : '') +
    (withToken.length < job.recipients.length ? `; ${job.recipients.length - withToken.length} recipients without a device token` : '') + '.';

  if (withToken.length === 0)
    return { state: 'dispatched', delivered: 0, rejected: 0, code: 'no_deliverable_tokens',
      reason: 'No recipient in this job has a device token. Nothing was sent.', deadLetter: false };
  if (missed === 0)
    return { state: 'dispatched', delivered, rejected, code: null, reason: null, deadLetter: false };
  if (delivered > 0)
    return { state: 'dispatched', delivered, rejected, code: 'provider_partial_rejection',
      reason: `${detail} Not redrivable: delivered recipients would receive the report twice.`, deadLetter: false };
  return { state: 'failed', delivered, rejected, code: 'provider_rejected_all',
    reason: `${detail} Nothing was delivered; fix the cause (credentials, tokens, APNs bundle), then redrive.`, deadLetter: true };
}

@Injectable()
export class ApprovalLedger implements OnApplicationShutdown {
  private connecting?: Promise<sql.ConnectionPool>;

  private connect(): Promise<sql.ConnectionPool> {
    if (!this.connecting) {
      const env = process.env;
      if (!env.REPORT_PUSH_DB_HOST || !env.REPORT_PUSH_DB_NAME || !env.REPORT_PUSH_DB_USER || !env.REPORT_PUSH_DB_PASS)
        throw new Error('Report approval database configuration missing');
      const pool = new sql.ConnectionPool({
        server: env.REPORT_PUSH_DB_HOST, database: env.REPORT_PUSH_DB_NAME,
        port: Number(env.REPORT_PUSH_DB_PORT || 1433), user: env.REPORT_PUSH_DB_USER,
        password: env.REPORT_PUSH_DB_PASS, options: { encrypt: true },
        pool: { min: 0, max: 2, acquireTimeoutMillis: 5000 }, connectionTimeout: 5000, requestTimeout: 10000,
      });
      this.connecting = pool.connect().catch(error => { this.connecting = undefined; throw error; });
    }
    return this.connecting!;
  }

  /** Moves a job to 'sending' exactly once; a duplicate or late delivery of the same job_id gets nothing. */
  async claim(id: string): Promise<string | undefined> {
    const r = await (await this.connect()).request().input('id',sql.UniqueIdentifier,id)
      .query(`UPDATE dbo.Report_Approval_Dispatch
        SET state=CASE WHEN delivered > 0 THEN 'uncertain' ELSE 'sending' END,
            attempted_at=CASE WHEN delivered > 0 THEN attempted_at ELSE SYSUTCDATETIME() END,
            failed_at=CASE WHEN delivered > 0 THEN SYSUTCDATETIME() ELSE failed_at END,
            updated_at=SYSUTCDATETIME()
        OUTPUT inserted.state, inserted.payload WHERE job_id=@id AND state IN ('pending','queued')`);
    const row = r.recordset[0] as
      | { state: string; payload: string }
      | undefined;
    // A manually redriven batch retains the previous accepted count. Even an
    // operator confirmation cannot make a whole-batch replay safe in this case.
    if (row?.state === 'uncertain')
      throw new Error(
        'Report approval batch has confirmed deliveries; reconcile recipients individually.',
      );
    return row?.payload;
  }

  /**
   * Records the outcome of a claimed job. A dispatched job drops its frozen payload (recipient data);
   * failed and uncertain jobs keep it for a redrive. The last error code is kept after a clean
   * outcome, as history; the state says whether it still applies.
   */
  async settle(id: string, outcome: Pick<ApprovalOutcome, 'state' | 'delivered' | 'rejected' | 'code' | 'reason'>) {
    await (await this.connect()).request().input('id',sql.UniqueIdentifier,id)
      .input('state',sql.VarChar(20),outcome.state).input('delivered',sql.Int,outcome.delivered)
      .input('rejected',sql.Int,outcome.rejected).input('code',sql.VarChar(64),outcome.code)
      .input('reason',sql.NVarChar(400),outcome.reason)
      .query(`UPDATE dbo.Report_Approval_Dispatch SET state=@state, settled_at=SYSUTCDATETIME(),
          delivered=@delivered, rejected=@rejected,
          payload=CASE WHEN @state='dispatched' THEN NULL ELSE payload END,
          last_error_code=COALESCE(@code,last_error_code), last_error_reason=COALESCE(@reason,last_error_reason),
          failed_at=CASE WHEN @state IN ('failed','uncertain') THEN SYSUTCDATETIME() ELSE failed_at END,
          updated_at=SYSUTCDATETIME()
        WHERE job_id=@id AND state='sending'`);
  }

  async onApplicationShutdown() { await (await this.connecting)?.close(); }
}

@Controller()
export class ReportApprovalConsumer {
  constructor(private readonly ledger: ApprovalLedger, private readonly push: PushService, private readonly logger: PinoLogger) {}

  @EventPattern('push.reportApproval')
  async handle(@Payload() data: { jobId: string }, @Ctx() ctx: RmqContext) {
    await runRmqJob(ctx, this.logger, data?.jobId, () => this.deliver(data?.jobId));
  }

  /**
   * Claims, sends and settles one frozen job. Throws (so runRmqJob dead-letters the message) when an
   * operator must act: an invalid stored job, a job that reached nobody, or an unknown provider outcome.
   */
  async deliver(id: string) {
    if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)) throw new Error('Invalid report approval identifier');
    const payload = await this.ledger.claim(id);
    if (payload === undefined) return; // already claimed or settled: duplicates never reach the provider
    const problem = storedJobProblem(id, payload);
    let outcome: ApprovalOutcome;
    if (problem) {
      outcome = { state: 'failed', delivered: 0, rejected: 0, code: 'invalid_stored_job',
        reason: `The stored job failed validation (${problem}). Nothing was sent.`, deadLetter: true };
    } else {
      try {
        const job = JSON.parse(payload) as PushJob;
        outcome = classifyDispatch(job, await this.push.dispatch(job));
      } catch (error) {
        // A provider call may have started: the outcome is unknown and must not be retried blindly.
        outcome = { state: 'uncertain', delivered: 0, rejected: 0, code: 'provider_outcome_unknown',
          reason: `The provider call did not complete (cause ${safeCause(error)}). Delivery outcome unknown: ` +
            'check provider evidence before a confirmed redrive.', deadLetter: true };
      }
    }
    // If recording fails the job stays 'sending'; the backend sweep parks it as uncertain after 15 minutes.
    await this.ledger.settle(id, outcome);
    if (outcome.code) this.logger.warn({ jobId: id, state: outcome.state, code: outcome.code, delivered: outcome.delivered,
      rejected: outcome.rejected }, 'Report approval dispatch needs attention');
    if (outcome.deadLetter) throw new Error(`Report approval job ${outcome.state}: ${outcome.code}`);
  }
}
