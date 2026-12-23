import { Controller } from '@nestjs/common';
import { Ctx, EventPattern, Payload, RmqContext } from '@nestjs/microservices';
import { PinoLogger } from 'nestjs-pino';
import { PATTERNS } from '../../config/rabbitmq/rabbitmq.constants';
import type { EmailJob } from '../../config/rabbitmq/contracts/email-job';
import { runRmqJob } from '../../common/rmq-job.util';
import { MailService } from './mail.service';
import { MailResultPublisher } from './mail-result.publisher';

@Controller()
export class MailController {
  constructor(
    private readonly mailService: MailService,
    private readonly resultPublisher: MailResultPublisher,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(MailController.name);
  }

  @EventPattern(PATTERNS.EMAIL_SEND)
  async handleEmailSend(@Payload() job: EmailJob, @Ctx() ctx: RmqContext): Promise<void> {
    const logFields = { jobId: job?.jobId, correlationId: job?.correlationId };

    await runRmqJob(ctx, this.logger, logFields, async () => {
      const { design, template, ...result } = await this.mailService.send(job);

      // Never log `to`/variables - they carry personal data, credentials and one-time links.
      const summary = {
        jobId: job.jobId,
        correlationId: job.correlationId,
        template,
        layout: template === 'user-invite' ? null : design.layoutKey,
        theme: design.theme,
        language: design.language,
        providerId: result.providerId,
        meta: job.meta,
      };
      if (result.success) {
        this.logger.info(summary, 'Email sent.');
      } else {
        this.logger.warn({ ...summary, error: result.error }, 'Email rejected by the provider.');
      }

      await this.resultPublisher.publish(result);
    });
  }
}
