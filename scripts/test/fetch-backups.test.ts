import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  IncomingMessage,
  createServer,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  assertRequestSucceeded,
  errorMessage,
  mergeConfig,
  runCliIfInvoked,
} from '../fetch-backups.ts';

const repositoryRoot = path.resolve(process.cwd(), '..');
const infraDirectory = path.join(repositoryRoot, 'infra');
const scriptPath = path.join(repositoryRoot, 'scripts', 'fetch-backups.ts');
const defaultConfigPath = path.join(
  repositoryRoot,
  'scripts',
  'config',
  'fortiget.json',
);

function runNode(args: string[], environment: NodeJS.ProcessEnv = {}) {
  return new Promise<{
    status: number | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      args,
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

function runCli(args: string[], environment: NodeJS.ProcessEnv = {}) {
  return runNode(['--import', 'tsx', scriptPath, ...args], environment);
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

async function startSecureServer(
  directory: string,
  handler: (request: IncomingMessage, response: ServerResponse) => void,
) {
  const keyPath = path.join(directory, 'localhost-key.pem');
  const certificatePath = path.join(directory, 'localhost-cert.pem');
  const result = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certificatePath,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
    ],
    { encoding: 'utf8' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Failed to generate HTTPS test certificate: ${result.stderr}`);
  }

  const server = createHttpsServer(
    {
      key: await readFile(keyPath),
      cert: await readFile(certificatePath),
    },
    handler,
  );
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
    baseUrl: `https://127.0.0.1:${port}`,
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
  const shortHelpResult = await runCli(['-h']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(shortHelpResult.status, 0, shortHelpResult.stderr);
  assert.match(result.stdout, /--device/);
  assert.match(shortHelpResult.stdout, /--device/);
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

test('supports short device, credential, and output options', async (context) => {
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

  const result = await runCli([
    '-d',
    server.baseUrl,
    '-u',
    'short-user',
    '-p',
    'short-password',
    '-o',
    temporaryDirectory,
    '--sequential',
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(receivedLogins, [
    'username=short-user&secretkey=short-password&ajax=1',
  ]);
});

test('supports short config and target options', async (context) => {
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
  const configPath = path.join(temporaryDirectory, 'config.json');
  const targetPath = path.join(temporaryDirectory, 'targets.txt');
  await writeConfig(configPath, {
    user: 'short-config-user',
    pass: 'short-config-password',
    outputDir: path.join(temporaryDirectory, 'backups'),
    sequential: true,
    devices: [],
    users: {},
    passwords: {},
  });
  await writeFile(targetPath, `${server.baseUrl}\n`, 'utf8');
  context.after(async () => {
    await server.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  const result = await runCli(['-c', configPath, '-t', targetPath]);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(receivedLogins, [
    'username=short-config-user&secretkey=short-config-password&ajax=1',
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
    `${server.baseUrl}/failed\r\n${server.baseUrl}/working\r\n\r\n`,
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
    '--',
    '--ignored-after-delimiter',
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

test('rejects an option that is missing its value', async () => {
  const result = await runCli(['--device']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /--device requires a value/);
});

test('rejects an unknown option', async () => {
  const result = await runCli(['--unknown']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown option: --unknown/);
});

test('rejects an unexpected positional argument', async () => {
  const result = await runCli(['unexpected']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unexpected positional argument: unexpected/);
});

test('rejects invalid JSON configuration', async () => {
  const temporaryDirectory = await createTempDirectory();
  const configPath = path.join(temporaryDirectory, 'invalid.json');
  await writeFile(configPath, '{', 'utf8');

  try {
    const result = await runCli(['--config-file', configPath]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid JSON in config file/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('rejects invalid device values in configuration', async () => {
  const temporaryDirectory = await createTempDirectory();
  const configPath = path.join(temporaryDirectory, 'invalid-devices.json');
  await writeConfig(configPath, { devices: [42] });

  try {
    const result = await runCli(['--config-file', configPath]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid "devices" in config file/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('rejects configuration that is not an object', async () => {
  const temporaryDirectory = await createTempDirectory();
  const configPath = path.join(temporaryDirectory, 'invalid.json');
  await writeFile(configPath, '[]', 'utf8');

  try {
    const result = await runCli(['--config-file', configPath]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid config file/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('rejects non-string credentials in configuration', async () => {
  const temporaryDirectory = await createTempDirectory();
  const configPath = path.join(temporaryDirectory, 'invalid-user.json');
  await writeConfig(configPath, { user: 42 });

  try {
    const result = await runCli(['--config-file', configPath]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid "user" in config file/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('rejects a non-boolean sequential setting', async () => {
  const temporaryDirectory = await createTempDirectory();
  const configPath = path.join(temporaryDirectory, 'invalid-sequential.json');
  await writeConfig(configPath, { sequential: 'yes' });

  try {
    const result = await runCli(['--config-file', configPath]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid "sequential" in config file/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('rejects an invalid per-device credential map', async () => {
  const temporaryDirectory = await createTempDirectory();
  const configPath = path.join(temporaryDirectory, 'invalid-users.json');
  await writeConfig(configPath, { users: { device: 42 } });

  try {
    const result = await runCli(['--config-file', configPath]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid "users" map in config file/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('rejects a credential map that is not an object', async () => {
  const temporaryDirectory = await createTempDirectory();
  const configPath = path.join(temporaryDirectory, 'invalid-users.json');
  await writeFile(configPath, JSON.stringify({ users: [] }), 'utf8');

  try {
    const result = await runCli(['--config-file', configPath]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid "users" map in config file/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('reports a missing custom config file', async () => {
  const temporaryDirectory = await createTempDirectory();
  const configPath = path.join(temporaryDirectory, 'missing.json');

  try {
    const result = await runCli(['--config-file', configPath]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Failed to read config file/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('reports a missing target file', async () => {
  const temporaryDirectory = await createTempDirectory();
  const targetPath = path.join(temporaryDirectory, 'missing.txt');

  try {
    const result = await runCli(['--target', targetPath]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Failed to read target file/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('rejects a configuration with no devices', async () => {
  const temporaryDirectory = await createTempDirectory();
  const configPath = path.join(temporaryDirectory, 'empty.json');
  await writeConfig(configPath, { devices: [] });

  try {
    const result = await runCli(['--config-file', configPath]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Nothing to do: no devices configured/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('rejects unsupported device URL protocols', async () => {
  const temporaryDirectory = await createTempDirectory();

  try {
    const result = await runCli([
      '--device',
      'ftp://example.com',
      '--user',
      'test-user',
      '--password',
      'test-password',
      '--output',
      temporaryDirectory,
      '--sequential',
    ]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unsupported URL protocol: ftp:/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('rejects an invalid device URL', async () => {
  const temporaryDirectory = await createTempDirectory();

  try {
    const result = await runCli([
      '--device',
      'not a URL',
      '--user',
      'test-user',
      '--password',
      'test-password',
      '--output',
      temporaryDirectory,
      '--sequential',
    ]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid URL/);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('reports an unsuccessful backup response', async (context) => {
  const server = await startServer((request, response) => {
    if (request.url?.endsWith('/logincheck')) {
      response.setHeader('Set-Cookie', 'session=local-token; Path=/');
      response.end();
      return;
    }
    if (request.url?.includes('/api/v2/monitor/system/config/backup')) {
      response.statusCode = 503;
      response.end('unavailable');
      return;
    }
    response.statusCode = 404;
    response.end('not found');
  });
  const temporaryDirectory = await createTempDirectory();
  context.after(async () => {
    await server.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  const result = await runCli([
    '--device',
    server.baseUrl,
    '--user',
    'test-user',
    '--password',
    'test-password',
    '--output',
    temporaryDirectory,
    '--sequential',
  ]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Backup request returned HTTP 503/);
});

test('downloads a backup from an HTTPS device with a self-signed certificate', async (context) => {
  const temporaryDirectory = await createTempDirectory();
  const server = await startSecureServer(temporaryDirectory, (request, response) => {
    if (request.url?.endsWith('/logincheck')) {
      response.setHeader('Set-Cookie', 'session=local-token; Path=/');
      response.end();
      return;
    }
    if (request.url?.includes('/api/v2/monitor/system/config/backup')) {
      response.end('secure-config-version: 1\n');
      return;
    }
    response.statusCode = 404;
    response.end('not found');
  });
  context.after(async () => {
    await server.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  const result = await runCli([
    '--device',
    server.baseUrl,
    '--user',
    'test-user',
    '--password',
    'test-password',
    '--output',
    temporaryDirectory,
    '--sequential',
  ]);

  assert.equal(result.status, 0, result.stderr);
  const outputFile = path.join(
    temporaryDirectory,
    `127.0.0.1_${new URL(server.baseUrl).port}.yaml`,
  );
  assert.equal(await readFile(outputFile, 'utf8'), 'secure-config-version: 1\n');
});

test('downloads a backup when login does not set a cookie', async (context) => {
  const receivedCookies: Array<string | undefined> = [];
  const server = await startServer((request, response) => {
    if (request.url?.endsWith('/logincheck')) {
      response.end();
      return;
    }
    if (request.url?.includes('/api/v2/monitor/system/config/backup')) {
      receivedCookies.push(request.headers.cookie);
      response.end('config-version: 2\n');
      return;
    }
    response.statusCode = 404;
    response.end('not found');
  });
  const temporaryDirectory = await createTempDirectory();
  context.after(async () => {
    await server.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  const result = await runCli([
    '--device',
    server.baseUrl,
    '--user',
    'test-user',
    '--password',
    'test-password',
    '--output',
    temporaryDirectory,
    '--sequential',
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(receivedCookies, [undefined]);
  const outputFile = path.join(
    temporaryDirectory,
    `127.0.0.1_${new URL(server.baseUrl).port}.yaml`,
  );
  assert.equal(await readFile(outputFile, 'utf8'), 'config-version: 2\n');
});

test('shuffles configured devices when sequential mode is disabled', async (context) => {
  const receivedLogins: string[] = [];
  const server = await startServer((request, response) => {
    if (request.url?.endsWith('/logincheck')) {
      receivedLogins.push(request.url);
      response.end();
      return;
    }
    if (request.url?.includes('/api/v2/monitor/system/config/backup')) {
      response.end('config-version: 3\n');
      return;
    }
    response.statusCode = 404;
    response.end('not found');
  });
  const temporaryDirectory = await createTempDirectory();
  const configPath = path.join(temporaryDirectory, 'devices.json');
  await writeConfig(configPath, {
    user: 'test-user',
    pass: 'test-password',
    outputDir: path.join(temporaryDirectory, 'backups'),
    sequential: false,
    devices: [`${server.baseUrl}/one`, `${server.baseUrl}/two`],
    users: {},
    passwords: {},
  });
  context.after(async () => {
    await server.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  const result = await runCli(['--config-file', configPath]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(receivedLogins.length, 2);
});

test('removes incomplete backup output after a failed download', async (context) => {
  const server = await startServer((request, response) => {
    if (request.url?.endsWith('/logincheck')) {
      response.setHeader('Set-Cookie', 'session=local-token; Path=/');
      response.end();
      return;
    }
    if (request.url?.includes('/api/v2/monitor/system/config/backup')) {
      response.writeHead(200);
      response.flushHeaders();
      response.write('partial', () => response.destroy());
      return;
    }
    response.statusCode = 404;
    response.end('not found');
  });
  const temporaryDirectory = await createTempDirectory();
  context.after(async () => {
    await server.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  const result = await runCli([
    '--device',
    server.baseUrl,
    '--user',
    'test-user',
    '--password',
    'test-password',
    '--output',
    temporaryDirectory,
    '--sequential',
  ]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /failed to fetch backup/);
  const outputFile = path.join(
    temporaryDirectory,
    `127.0.0.1_${new URL(server.baseUrl).port}.yaml`,
  );
  assert.equal(existsSync(outputFile), false);
});

test('reports failure when incomplete output cannot be removed', async (context) => {
  const server = await startServer((request, response) => {
    if (request.url?.endsWith('/logincheck')) {
      response.setHeader('Set-Cookie', 'session=local-token; Path=/');
      response.end();
      return;
    }
    if (request.url?.includes('/api/v2/monitor/system/config/backup')) {
      response.end('complete');
      return;
    }
    response.statusCode = 404;
    response.end('not found');
  });
  const temporaryDirectory = await createTempDirectory();
  const outputFile = path.join(
    temporaryDirectory,
    `127.0.0.1_${new URL(server.baseUrl).port}.yaml`,
  );
  await mkdir(outputFile);
  context.after(async () => {
    await server.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  const result = await runCli([
    '--device',
    server.baseUrl,
    '--user',
    'test-user',
    '--password',
    'test-password',
    '--output',
    temporaryDirectory,
    '--sequential',
  ]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Failed to clean up incomplete backup/);
});

test('rejects merged configuration with missing required defaults', () => {
  assert.throws(
    () => mergeConfig({}, {}),
    /Default JSON config is missing required settings/,
  );
});

test('formats non-Error values as strings', () => {
  assert.equal(errorMessage('network failure'), 'network failure');
});

test('reports an unknown status when a response has no status code', async () => {
  const response = new IncomingMessage(new Socket());
  response.statusCode = undefined;
  response.push(null);

  await assert.rejects(
    assertRequestSucceeded(response, 'Backup request'),
    /Backup request returned HTTP unknown/,
  );
});

test('can be imported without running the CLI when argv has no script path', async () => {
  const result = await runNode([
    '--import',
    'tsx',
    '--eval',
    `import(${JSON.stringify(pathToFileURL(scriptPath).href)})`,
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('does not run the CLI when argv points to a different file', async () => {
  const result = await runNode([
    '--import',
    'tsx',
    '--eval',
    `import(${JSON.stringify(pathToFileURL(scriptPath).href)})`,
    'not-the-script',
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('does not run the CLI when argv has no script path', async () => {
  await runCliIfInvoked(undefined, scriptPath, ['--help']);
});

test('runs the CLI when argv points to this file', async () => {
  const originalWrite = process.stdout.write;
  let output = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    output += chunk.toString();
    return true;
  }) as typeof process.stdout.write;

  try {
    await runCliIfInvoked(scriptPath, scriptPath, ['--help']);
  } finally {
    process.stdout.write = originalWrite;
  }

  assert.match(output, /Usage:/);
});
