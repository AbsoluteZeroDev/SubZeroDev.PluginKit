// Checks, before anything is published, that npm will take this release: the version is not on npm yet,
// and npm accepts this workflow run as the package's trusted publisher. The release job runs it before the
// NuGet push, so a gap in the npm setup fails the run before NuGet is ahead of npm.
// It exchanges the run's GitHub OIDC token for an npm token, as `npm publish` does, and discards the token.
import { readFileSync } from 'node:fs';

const registry = 'https://registry.npmjs.org';
const { name, version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const escapedName = name.replace('/', '%2f');

const fail = (message) => {
  console.log(`::error::${message}`);
  process.exit(1);
};
process.on('uncaughtException', (error) => fail(`The npm check could not finish: ${error.message}`));
const timeout = () => AbortSignal.timeout(30_000);

const metadata = await fetch(`${registry}/${escapedName}`, {
  headers: { accept: 'application/vnd.npm.install-v1+json' },
  signal: timeout(),
});
if (metadata.status === 404) {
  fail(`${name} is not on npm. A trusted publisher is set on an existing package: publish its first version by hand.`);
}
if (!metadata.ok) fail(`npm did not return the metadata of ${name} (HTTP ${metadata.status}).`);
// The registry's cache can lag a publish by minutes; npm publish still refuses a duplicate then.
if (version in ((await metadata.json()).versions ?? {})) {
  fail(`${name}@${version} is already on npm, and npm never publishes a version twice. Release a new version.`);
}

const { ACTIONS_ID_TOKEN_REQUEST_URL: requestUrl, ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken } = process.env;
if (!requestUrl || !requestToken) fail('The job cannot request a GitHub OIDC token: it needs the permission id-token: write.');
const tokenUrl = new URL(requestUrl);
tokenUrl.searchParams.append('audience', `npm:${new URL(registry).hostname}`);
const idResponse = await fetch(tokenUrl, {
  headers: { accept: 'application/json', authorization: `Bearer ${requestToken}` },
  signal: timeout(),
});
const idToken = idResponse.ok ? (await idResponse.json()).value : undefined;
if (!idToken) fail(`GitHub did not issue an OIDC token (HTTP ${idResponse.status}).`);

const exchange = await fetch(`${registry}/-/npm/v1/oidc/token/exchange/package/${escapedName}`, {
  method: 'POST',
  headers: { accept: 'application/json', authorization: `Bearer ${idToken}` },
  signal: timeout(),
});
const body = await exchange.json().catch(() => ({}));
if (!exchange.ok || !body.token) {
  const reason = body.message ?? body.error;
  const workflow = (process.env.GITHUB_WORKFLOW_REF ?? '').split('@')[0].split('/').pop();
  fail(
    `npm did not accept this run as a trusted publisher of ${name} (HTTP ${exchange.status}${reason ? `: ${reason}` : ''}). ` +
      `On npmjs.com, the package's trusted publisher must name ${process.env.GITHUB_REPOSITORY} and ${workflow}.`,
  );
}
console.log(`npm accepts this run as a trusted publisher of ${name}, and ${version} is not on npm yet.`);
