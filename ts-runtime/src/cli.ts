import * as config from './config.ts';
import * as deploy from './deploy.ts';
import * as events from './events.ts';
import * as receiver from './receiver.ts';
import * as retention from './retention.ts';
import * as scheduler from './scheduler.ts';
import * as store from './store.ts';
import * as worker from './worker.ts';

function parsePrArgument(raw: string | undefined): number {
  const pr = Number(raw);
  if (!raw || !Number.isInteger(pr) || pr <= 0) {
    throw new Error(`usage: cli.ts finish-pr <PR number>, got ${raw ?? '(nothing)'}`);
  }
  return pr;
}

async function main(): Promise<void> {
  const command = process.argv[2];
  config.ensureStateDirs();
  if (command === 'receiver') {
    receiver.main();
    return;
  }
  if (command === 'worker') {
    await worker.runWorker();
    return;
  }
  if (command === 'notify') {
    await scheduler.mainNotify();
    return;
  }
  if (command === 'notify-catchup') {
    await scheduler.mainNotifyCatchup();
    return;
  }
  if (command === 'wander') {
    await scheduler.mainWander();
    return;
  }
  if (command === 'self-improve') {
    scheduler.mainSelfImprove();
    return;
  }
  if (command === 'finish-pr') {
    scheduler.mainSelfImproveFinish(parsePrArgument(process.argv[3]));
    return;
  }
  if (command === 'memory-organize') {
    scheduler.mainMemoryOrganize();
    return;
  }
  if (command === 'prune') {
    retention.mainPrune();
    return;
  }
  if (command === 'enqueue-event') {
    process.exitCode = await events.enqueueFromStdin();
    return;
  }
  if (command === 'deploy-verify') {
    // Runs in the transient unit spawned by the worker, and reads the pending
    // state the deploy step wrote. The job store lets a rollback mark the
    // finished job failed.
    const jobStore = new store.JobStore(config.DB_PATH);
    try {
      process.exitCode = await deploy.mainDeployVerify({
        jobStore,
        healthTimeoutSeconds: config.SELF_IMPROVE_HEALTH_TIMEOUT_SECONDS,
        healthUrl: config.HEALTH_URL,
        pendingFile: config.DEPLOY_PENDING_PATH,
      });
    } finally {
      jobStore.close();
    }
    return;
  }
  console.error('usage: cli.ts {receiver|worker|notify|notify-catchup|wander|self-improve|finish-pr <number>|memory-organize|prune|enqueue-event|deploy-verify}');
  process.exitCode = 2;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
