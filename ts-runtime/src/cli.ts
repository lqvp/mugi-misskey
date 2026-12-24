import * as config from './config.ts';
import * as events from './events.ts';
import * as receiver from './receiver.ts';
import * as retention from './retention.ts';
import * as scheduler from './scheduler.ts';
import * as worker from './worker.ts';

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
  console.error('usage: cli.ts {receiver|worker|notify|notify-catchup|wander|self-improve|memory-organize|prune|enqueue-event}');
  process.exitCode = 2;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
