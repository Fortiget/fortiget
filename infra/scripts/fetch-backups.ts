import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

interface BackupConfig {
  user: string;
  pass: string;
  outputDir: string;
  sequential: boolean;
  devices: string[];
  users: Record<string, string>;
  passwords: Record<string, string>;
}

interface CliOptions {
  user?: string;
  password?: string;
  device?: string;
  target?: string;
  configFile?: string;
  output?: string;
  sequential: boolean;
  help: boolean;
}

interface PartialBackupConfig {
  user?: string;
  pass?: string;
  outputDir?: string;
  sequential?: boolean;
  devices?: string[];
  users?: Record<string, string>;
  passwords?: Record<string, string>;
}

const scriptDirectory = dirname(resolve(process.argv[1] ?? process.cwd()));
const scriptFilename = fileURLToPath(import.meta.url);
const defaultConfigPath = join(
  scriptDirectory,
  'config',
  'fortiget.json',
);
const backupEndpoint =
  '/api/v2/monitor/system/config/backup?destination=file&file_format=yaml&scope=global';

const helpText = `Usage:
  fetch-backups.ts [OPTIONS]

Targets (choose one):
  -d, --device URL        Fetch from a single device URL
  -t, --target PATH       Read target URLs from a newline-delimited file

Credentials & Output:
  -u, --user USER         Login username (default: from config)
  -p, --password PASS     Login secret key (or pass via FETCH_PASSWORD)
  -c, --config-file PATH  Read a JSON configuration file
  -o, --output PATH       Output directory (default: from config)

Execution Options:
      --sequential        Preserve target order instead of shuffling
  -h, --help              Show this help message and exit

Examples:
  npx tsx scripts/fetch-backups.ts -d https://192.168.1.1 -p 'MySecret'
  npx tsx scripts/fetch-backups.ts -t ./hosts.txt -u ops -p 'MySecret'
  FETCH_PASSWORD='MySecret' npx tsx scripts/fetch-backups.ts

Warning: TLS certificate verification is disabled to support self-signed
FortiGate certificates. Use only on trusted networks.
`;

function parseArguments(args: string[]): CliOptions {
  const options: CliOptions = { sequential: false, help: false };

  for (let index = 0; index < args.length; ) {
    const argument = args[index];
    if (argument === '--') break;
    if (argument === '-h' || argument === '--help') {
      options.help = true;
      return options;
    }

    const value = args[index + 1];
    if (
      argument === '-u' ||
      argument === '--user' ||
      argument === '-p' ||
      argument === '--password' ||
      argument === '-d' ||
      argument === '--device' ||
      argument === '-t' ||
      argument === '--target' ||
      argument === '-c' ||
      argument === '--config-file' ||
      argument === '-o' ||
      argument === '--output'
    ) {
      if (value === undefined) {
        throw new Error(`${argument} requires a value`);
      }
      switch (argument) {
        case '-u':
        case '--user':
          options.user = value;
          break;
        case '-p':
        case '--password':
          options.password = value;
          break;
        case '-d':
        case '--device':
          options.device = value;
          break;
        case '-t':
        case '--target':
          options.target = value;
          break;
        case '-c':
        case '--config-file':
          options.configFile = value;
          break;
        case '-o':
        case '--output':
          options.output = value;
          break;
      }
      index += 2;
      continue;
    }
    if (argument === '--sequential') {
      options.sequential = true;
      index += 1;
      continue;
    }
    if (argument.startsWith('-')) {
      throw new Error(`Unknown option: ${argument} (run with --help for usage)`);
    }
    throw new Error(
      `Unexpected positional argument: ${argument} (use -d for a single device or -t for a file)`,
    );
  }

  return options;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStringMap(
  value: unknown,
  field: string,
  configPath: string,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error(`Invalid "${field}" map in config file: ${configPath}`);
  }

  const parsed: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      throw new Error(`Invalid "${field}" map in config file: ${configPath}`);
    }
    parsed[key] = entry;
  }
  return parsed;
}

function parseConfig(
  value: unknown,
  configPath: string,
): PartialBackupConfig {
  if (!isRecord(value)) {
    throw new Error(`Invalid config file: ${configPath}`);
  }

  const config: PartialBackupConfig = {};
  for (const field of ['user', 'pass', 'outputDir'] as const) {
    const entry = value[field];
    if (entry !== undefined) {
      if (typeof entry !== 'string') {
        throw new Error(`Invalid "${field}" in config file: ${configPath}`);
      }
      config[field] = entry;
    }
  }
  if (value.sequential !== undefined) {
    if (typeof value.sequential !== 'boolean') {
      throw new Error(`Invalid "sequential" in config file: ${configPath}`);
    }
    config.sequential = value.sequential;
  }
  if (value.devices !== undefined) {
    if (
      !Array.isArray(value.devices) ||
      value.devices.some((device) => typeof device !== 'string')
    ) {
      throw new Error(`Invalid "devices" in config file: ${configPath}`);
    }
    config.devices = value.devices;
  }
  config.users = parseStringMap(value.users, 'users', configPath);
  config.passwords = parseStringMap(value.passwords, 'passwords', configPath);
  return config;
}

async function readConfigFile(
  configPath: string,
): Promise<PartialBackupConfig> {
  let contents: string;
  try {
    contents = await readFile(configPath, 'utf8');
  } catch (error) {
    const detail = errorMessage(error);
    throw new Error(`Failed to read config file ${configPath}: ${detail}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new Error(`Invalid JSON in config file: ${configPath}`);
  }
  return parseConfig(parsed, configPath);
}

export function mergeConfig(
  defaults: PartialBackupConfig,
  custom: PartialBackupConfig,
): BackupConfig {
  const merged: PartialBackupConfig = {
    ...defaults,
    ...custom,
    users: { ...defaults.users, ...custom.users },
    passwords: { ...defaults.passwords, ...custom.passwords },
  };
  if (
    typeof merged.user !== 'string' ||
    typeof merged.pass !== 'string' ||
    typeof merged.outputDir !== 'string' ||
    typeof merged.sequential !== 'boolean' ||
    !Array.isArray(merged.devices) ||
    !merged.users ||
    !merged.passwords
  ) {
    throw new Error('Default JSON config is missing required settings');
  }
  return {
    user: merged.user,
    pass: merged.pass,
    outputDir: merged.outputDir,
    sequential: merged.sequential,
    devices: merged.devices,
    users: merged.users,
    passwords: merged.passwords,
  };
}

function shuffle<T>(values: T[]): T[] {
  const shuffled = [...values];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [
      shuffled[swapIndex],
      shuffled[index],
    ];
  }
  return shuffled;
}

function outputName(device: string): string {
  return `${device
    .replace(/^[a-zA-Z]+:\/\//, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')}.yaml`;
}

function sendRequest(
  target: string,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body?: string,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(target);
    } catch (error) {
      reject(error);
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(new Error(`Unsupported URL protocol: ${url.protocol}`));
      return;
    }

    const onResponse = (response: IncomingMessage) => resolve(response);
    const request =
      url.protocol === 'https:'
        ? httpsRequest(
            url,
            { method, headers, rejectUnauthorized: false },
            onResponse,
          )
        : httpRequest(url, { method, headers }, onResponse);
    request.once('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

function consumeResponse(response: IncomingMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    response.once('error', reject);
    response.once('end', resolve);
    response.resume();
  });
}

export async function assertRequestSucceeded(
  response: IncomingMessage,
  operation: string,
): Promise<void> {
  if ((response.statusCode ?? 500) >= 400) {
    const statusCode = response.statusCode ?? 'unknown';
    await consumeResponse(response);
    throw new Error(
      `${operation} returned HTTP ${statusCode}`,
    );
  }
}

async function fetchDevice(
  device: string,
  user: string,
  password: string,
  outputFile: string,
): Promise<void> {
  const loginBody = new URLSearchParams({
    username: user,
    secretkey: password,
    ajax: '1',
  }).toString();
  const loginResponse = await sendRequest(
    `${device}/logincheck`,
    'POST',
    {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(Buffer.byteLength(loginBody)),
    },
    loginBody,
  );
  await assertRequestSucceeded(loginResponse, 'Login request');
  const cookies = (loginResponse.headers['set-cookie'] ?? [])
    .map((cookie) => cookie.split(';', 1)[0])
    .filter(Boolean)
    .join('; ');
  await consumeResponse(loginResponse);

  const backupResponse = await sendRequest(
    `${device}${backupEndpoint}`,
    'GET',
    cookies ? { cookie: cookies } : {},
  );
  await assertRequestSucceeded(backupResponse, 'Backup request');
  try {
    await pipeline(backupResponse, createWriteStream(outputFile));
  } catch (error) {
    try {
      await rm(outputFile, { force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Failed to clean up incomplete backup: ${outputFile}`,
      );
    }
    throw error;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(args: string[]): Promise<void> {
  const options = parseArguments(args);
  if (options.help) {
    process.stdout.write(helpText);
    return;
  }

  const defaults = await readConfigFile(defaultConfigPath);
  const custom = options.configFile
    ? await readConfigFile(options.configFile)
    : {};
  const config = mergeConfig(defaults, custom);
  const user = options.user || config.user;
  let password = options.password || config.pass;
  if (!password && process.env.FETCH_PASSWORD) {
    password = process.env.FETCH_PASSWORD;
  }

  let devices: string[];
  if (options.device) {
    devices = [options.device];
  } else if (options.target) {
    let targets: string;
    try {
      targets = await readFile(options.target, 'utf8');
    } catch (error) {
      const detail = errorMessage(error);
      throw new Error(`Failed to read target file ${options.target}: ${detail}`);
    }
    devices = targets
      .split('\n')
      .map((target) => target.replace(/\r$/, ''));
  } else {
    devices = config.devices;
  }

  if (devices.length === 0) {
    throw new Error('Nothing to do: no devices configured');
  }
  await mkdir(options.output || config.outputDir, { recursive: true });
  if (!options.sequential && !config.sequential) {
    devices = shuffle(devices);
  }

  let failCount = 0;
  for (const device of devices) {
    if (!device) continue;
    const deviceUser = config.users[device] || user;
    const devicePassword = config.passwords[device] || password;
    const outputFile = join(
      options.output || config.outputDir,
      outputName(device),
    );

    console.log(`Fetching: ${device}`);
    try {
      await fetchDevice(device, deviceUser, devicePassword, outputFile);
      console.log(`Saved: ${outputFile}`);
    } catch (error) {
      console.error(
        `Error: failed to fetch backup from ${device}: ${errorMessage(error)}`,
      );
      failCount += 1;
    }
    console.log();
  }

  console.log('All finished.');
  if (failCount > 0) process.exitCode = 1;
}

export function runCliIfInvoked(
  argvPath: string | undefined,
  filename: string,
  args: string[],
): Promise<void> {
  if (!argvPath || resolve(argvPath) !== filename) return Promise.resolve();

  return main(args).catch((error: unknown) => {
    console.error(`Error: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}

runCliIfInvoked(process.argv[1], scriptFilename, process.argv.slice(2));
