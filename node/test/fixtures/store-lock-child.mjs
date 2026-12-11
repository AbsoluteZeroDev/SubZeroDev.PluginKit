// A Node host process for the store-lock tests, mirroring the .NET store driver's commands:
//   hold <root>                          takes the lock, prints "held <pid> <token>", releases on a "release" line or EOF
//   contend <root> <iterations> <probe>  takes the lock that many times, creating <probe> exclusively while it
//                                        holds it; prints "done <violations>"
//   die-before-link <root>               dies after writing its temporary owner file, before linking it
import { open, unlink } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireStoreLock } from '../../dist/host/store-lock.js';

const [command, root, ...rest] = process.argv.slice(2);

if (command === 'hold') {
  const lock = await acquireStoreLock(root);
  console.log(`held ${lock.owner.pid} ${lock.owner.token}`);
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim() === 'release') break;
  }
  await lock.release();
  console.log('released');
  process.exit(0);
} else if (command === 'contend') {
  const [iterations, probe] = rest;
  let violations = 0;
  for (let i = 0; i < Number(iterations); i++) {
    const lock = await acquireStoreLock(root);
    try {
      const handle = await open(probe, 'wx');
      await handle.close();
      await delay(Math.floor(Math.random() * 4));
      await unlink(probe);
    } catch {
      violations++;
    } finally {
      await lock.release();
    }
  }
  console.log(`done ${violations}`);
} else if (command === 'die-before-link') {
  await acquireStoreLock(root, {
    beforeLink: () => {
      console.log('linking');
      process.kill(process.pid, 'SIGKILL');
      return new Promise(() => {});
    },
  });
  process.exit(1);
} else {
  console.error('usage: store-lock-child hold|contend|die-before-link <root> ...');
  process.exit(2);
}
