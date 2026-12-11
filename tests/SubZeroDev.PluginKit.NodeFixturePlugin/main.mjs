// The Node twin of SubZeroDev.PluginKit.FixturePlugin: the same commands, built with @subzerodevelopment/plugin-kit.
// It ships the kit where npm installs it, node_modules/@subzerodevelopment/plugin-kit: package descriptor schema
// 1.1.0 admits "@" in a package path.
import { setTimeout as delay } from 'node:timers/promises';
import { CommandResult, PluginApp } from '@subzerodevelopment/plugin-kit';

const app = PluginApp.fromManifestFile()
  .command('echo', (context) => CommandResult.success('Echoed the input.', context.input))
  .command('fail', () => CommandResult.failure('fixture_failed', 'The fixture failed on purpose.'))
  .command('partial', () => CommandResult.partial('Half done.', [{ code: 'half_missing', message: 'One half is missing.' }]))
  .command('slow', async (context) => {
    await delay(2 ** 31 - 1, undefined, { signal: context.signal });
    return CommandResult.success('Unreachable.');
  })
  .command('crash', () => {
    throw new Error('the fixture crashed on purpose');
  })
  .command('noisy', () => {
    process.stdout.write('not json\n');
    return CommandResult.success('Noisy.');
  })
  .command('secret', (context) => CommandResult.success('Checked the secret.', { present: Boolean(context.getSecret('token')) }))
  .command('report', async (context) => {
    const title = context.input.title;
    if (!context.dryRun) {
      await context.artifacts.writeText('report', 'report.txt', `# ${title}\nok\n`);
    }

    context.log.info(`wrote report ${title}`);
    return CommandResult.success('Wrote the report.', { lines: context.dryRun ? 0 : 2 });
  });

process.exitCode = await app.run(process.argv.slice(2));
