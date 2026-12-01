import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const repositoryRoot = path.resolve(process.cwd(), '..');
const infraDirectory = path.join(repositoryRoot, 'infra');
const scriptPath = path.join(repositoryRoot, 'scripts', 'fetch-backups.ts');
const defaultConfigPath = path.join(
  repositoryRoot,
  'scripts',
  'config',
  'fortiget.json',
);

function runCli(args: string[], environment: NodeJS.ProcessEnv = {}) {
  return new Promise<{
    status: number | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', scriptPath, ...args],
      {
        cwd: infraDirectory,
        env: { ...process.env, ...environment },
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function createTempDirectory() {
  return mkdtemp(path.join(tmpdir(), 'fortiget-fetch-test-'));
}

async function writeConfig(
  filePath: string,
  config: Record<string, unknown>,
) {
  await writeFile(filePath, JSON.stringify(config), 'utf8');
}

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP address');
  }
  const { port } = address;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function loginHandler(
  request: IncomingMessage,
  response: ServerResponse,
  onLogin: (body: string) => void,
  onBackup: (cookie: string | undefined) => void,
) {
  if (request.url?.endsWith('/logincheck')) {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      onLogin(Buffer.concat(chunks).toString('utf8'));
      response.setHeader('Set-Cookie', 'session=local-token; Path=/; HttpOnly');
      response.end();
    });
    return;
  }

  if (request.url?.includes('/api/v2/monitor/system/config/backup')) {
    onBackup(request.headers.cookie);
    response.end('config-version: 1\n');
    return;
  }

  response.statusCode = 404;
  response.end('not found');
}

test('shows help with the supported flags', async () => {
  const result = await runCli(['--help']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--device/);
  assert.match(result.stdout, /--target/);
  assert.match(result.stdout, /--config-file/);
  assert.match(result.stdout, /TLS certificate verification is disabled/);
});

test('posts encoded credentials and forwards the login cookie', async (context) => {
  const receivedLogins: string[] = [];
  const receivedCookies: Array<string | undefined> = [];
  const server = await startServer((request, response) => {
    loginHandler(
      request,
      response,
      (body) => receivedLogins.push(body),
      (cookie) => receivedCookies.push(cookie),
    );
  });
  const temporaryDirectory = await createTempDirectory();
  context.after(async () => {
    await server.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  });
  const outputDirectory = path.join(temporaryDirectory, 'backups');

  const result = await runCli([
    '--device',
    server.baseUrl,
    '--user',
    'ops+test',
    '--password',
    'secret&value=1',
    '--output',
    outputDirectory,
    '--sequential',
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(receivedLogins, [
    'username=ops%2Btest&secretkey=secret%26value%3D1&ajax=1',
  ]);
  assert.deepEqual(receivedCookies, ['session=local-token']);
  const outputFile = path.join(
    outputDirectory,
    `127.0.0.1_${new URL(server.baseUrl).port}.yaml`,
  );
  assert.equal(await readFile(outputFile, 'utf8'), 'config-version: 1\n');
});

test('applies global and per-device credential precedence', async (context) => {
  const receivedLogins: string[] = [];
  const server = await startServer((request, response) => {
    loginHandler(
      request,
      response,
      (body) => receivedLogins.push(body),
      () => undefined,
    );
  });
  const temporaryDirectory = await createTempDirectory();
  context.after(async () => {
    await server.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  const perDeviceConfigPath = path.join(temporaryDirectory, 'per-device.json');
  await writeConfig(perDeviceConfigPath, {
    user: 'config-user',
    pass: 'config-password',
    outputDir: path.join(temporaryDirectory, 'per-device'),
    sequential: true,
    devices: [server.baseUrl],
    users: { [server.baseUrl]: 'device-user' },
    passwords: { [server.baseUrl]: 'device-password' },
  });
  const perDeviceResult = await runCli([
    '--config-file',
    perDeviceConfigPath,
    '--user',
    'cli-user',
    '--password',
    'cli-password',
  ]);

  const environmentConfigPath = path.join(
    temporaryDirectory,
    'environment.json',
  );
  await writeConfig(environmentConfigPath, {
    user: 'config-user',
    pass: '',
    outputDir: path.join(temporaryDirectory, 'environment'),
    sequential: true,
    devices: [server.baseUrl],
    users: {},
    passwords: {},
  });
  const environmentResult = await runCli(
    ['--config-file', environmentConfigPath, '--user', 'cli-user'],
    { FETCH_PASSWORD: 'environment-password' },
  );

  assert.equal(perDeviceResult.status, 0, perDeviceResult.stderr);
  assert.equal(environmentResult.status, 0, environmentResult.stderr);
  assert.deepEqual(receivedLogins, [
    'username=device-user&secretkey=device-password&ajax=1',
    'username=cli-user&secretkey=environment-password&ajax=1',
  ]);
});

test('continues after a target failure and exits nonzero', async (context) => {
  const requests: string[] = [];
  const server = await startServer((request, response) => {
    const requestUrl = request.url ?? '';
    requests.push(requestUrl);
    if (requestUrl.startsWith('/failed/logincheck')) {
      response.statusCode = 500;
      response.end('login failed');
      return;
    }
    loginHandler(
      request,
      response,
      () => undefined,
      () => undefined,
    );
  });
  const temporaryDirectory = await createTempDirectory();
  context.after(async () => {
    await server.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  });
  const outputDirectory = path.join(temporaryDirectory, 'backups');
  const configPath = path.join(temporaryDirectory, 'targets.json');
  const targetPath = path.join(temporaryDirectory, 'targets.txt');
  await writeFile(
    targetPath,
    `${server.baseUrl}/failed\n${server.baseUrl}/working\n`,
    'utf8',
  );
  await writeConfig(configPath, {
    user: 'test-user',
    pass: 'test-password',
    outputDir: outputDirectory,
    sequential: true,
    devices: [],
    users: {},
    passwords: {},
  });

  const result = await runCli([
    '--config-file',
    configPath,
    '--target',
    targetPath,
  ]);

  assert.equal(result.status, 1);
  assert.deepEqual(requests, [
    '/failed/logincheck',
    '/working/logincheck',
    '/working/api/v2/monitor/system/config/backup?destination=file&file_format=yaml&scope=global',
  ]);
  const outputFile = path.join(
    outputDirectory,
    `127.0.0.1_${new URL(server.baseUrl).port}_working.yaml`,
  );
  assert.equal(await readFile(outputFile, 'utf8'), 'config-version: 1\n');
});

test('default JSON config has the expected schema without exposing values', async () => {
  assert.equal(existsSync(defaultConfigPath), true);
  const config: unknown = JSON.parse(
    await readFile(defaultConfigPath, 'utf8'),
  );
  assert.ok(config && typeof config === 'object');
  const value = config as Record<string, unknown>;
  assert.deepEqual(Object.keys(value).sort(), [
    'devices',
    'outputDir',
    'pass',
    'passwords',
    'sequential',
    'user',
    'users',
  ]);
  assert.ok(typeof value.user === 'string');
  assert.ok(typeof value.pass === 'string');
  assert.ok(Array.isArray(value.devices) && value.devices.length > 0);
  assert.ok(value.users && typeof value.users === 'object');
  assert.ok(value.passwords && typeof value.passwords === 'object');
});
