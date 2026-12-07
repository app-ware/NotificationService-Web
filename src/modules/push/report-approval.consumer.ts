import { Controller, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Ctx, EventPattern, Payload, RmqContext } from '@nestjs/microservices';
import { PinoLogger } from 'nestjs-pino';
import * as sql from 'mssql';
import { runRmqJob } from '../../common/rmq-job.util';
import { PushJob, PushNotificationType } from '../../config/rabbitmq/contracts/push-job';
import { PushService } from './push.service';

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

  async claim(id: string): Promise<string | undefined> {
    const r = await (await this.connect()).request().input('id',sql.UniqueIdentifier,id)
      .query("UPDATE dbo.Report_Approval_Dispatch SET state='sending', attempted_at=SYSUTCDATETIME() OUTPUT inserted.payload WHERE job_id=@id AND state IN ('pending','queued')");
    return r.recordset[0]?.payload;
  }

  async settle(id: string, state: string, delivered: number, rejected: number) {
    await (await this.connect()).request().input('id',sql.UniqueIdentifier,id)
      .input('state',sql.VarChar(20),state).input('delivered',sql.Int,delivered).input('rejected',sql.Int,rejected)
      .query("UPDATE dbo.Report_Approval_Dispatch SET state=@state, settled_at=SYSUTCDATETIME(), delivered=@delivered,rejected=@rejected,payload=CASE WHEN @state='dispatched' THEN NULL ELSE payload END WHERE job_id=@id AND state='sending'");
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

  async deliver(id: string) {
    if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)) throw new Error('Invalid report approval identifier');
    const payload = await this.ledger.claim(id);
    if (payload === undefined) return;
    let state = 'uncertain', delivered = 0, rejected = 0;
    try {
      const job: PushJob = JSON.parse(payload);
      if (job.jobId.toLowerCase() !== id.toLowerCase() || job.notificationType !== PushNotificationType.DailyReport || job.audience !== 'parent')
        throw new Error('Invalid stored report job');
      const result = await this.push.dispatch(job);
      delivered = (result.fcm?.successCount ?? 0) + (result.apn?.successCount ?? 0);
      rejected = (result.fcm?.failures.length ?? 0) + (result.apn?.failures.length ?? 0);
      state = rejected || result.warnings.length || delivered !== job.recipients.length ? 'failed' : 'dispatched';
    } finally {
      await this.ledger.settle(id,state,delivered,rejected);
    }
    if (state !== 'dispatched') throw new Error('Report approval delivery requires reconciliation');
  }
}
