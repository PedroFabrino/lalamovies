import { createHash, createSign } from 'node:crypto';
import fs from 'node:fs';
import { IOciInstanceClient, OciResetAction } from './types.js';

export interface OciInstanceClientOptions {
  tenancyOcid: string;
  userOcid: string;
  fingerprint: string;
  region: string;
  instanceOcid: string;
  privateKeyPem: string;
  fetchFn?: typeof fetch;
  now?: () => Date;
}

export interface ParsedOciIniConfig {
  tenancyOcid?: string;
  userOcid?: string;
  fingerprint?: string;
  region?: string;
  keyFile?: string;
}

/**
 * Parses a standard OCI CLI `[DEFAULT]` INI configuration block.
 */
export function parseOciIniConfig(content: string): ParsedOciIniConfig {
  const result: ParsedOciIniConfig = {};
  let inDefault = true;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      inDefault = line.toUpperCase() === '[DEFAULT]';
      continue;
    }
    if (!inDefault) continue;

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();

    if (key === 'tenancy') result.tenancyOcid = val;
    else if (key === 'user') result.userOcid = val;
    else if (key === 'fingerprint') result.fingerprint = val;
    else if (key === 'region') result.region = val;
    else if (key === 'key_file') result.keyFile = val;
  }

  return result;
}

/**
 * Minimal OCI Compute REST client signed with RSA-SHA256 HTTP Signature v1.
 */
export class OciInstanceClient implements IOciInstanceClient {
  private readonly tenancyOcid: string;
  private readonly userOcid: string;
  private readonly fingerprint: string;
  private readonly region: string;
  private readonly instanceOcid: string;
  private readonly privateKeyPem: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;

  constructor(options: OciInstanceClientOptions) {
    this.tenancyOcid = options.tenancyOcid;
    this.userOcid = options.userOcid;
    this.fingerprint = options.fingerprint;
    this.region = options.region;
    this.instanceOcid = options.instanceOcid;
    this.privateKeyPem = options.privateKeyPem;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  async performAction(action: OciResetAction): Promise<void> {
    const path = `/20160918/instances/${encodeURIComponent(this.instanceOcid)}?action=${action}`;
    await this.signedRequest('POST', path, '');
  }

  async getInstanceState(): Promise<string> {
    const path = `/20160918/instances/${encodeURIComponent(this.instanceOcid)}`;
    const body = (await this.signedRequest('GET', path)) as { lifecycleState?: string };
    return body.lifecycleState ?? 'UNKNOWN';
  }

  private async signedRequest(method: 'GET' | 'POST', path: string, body?: string): Promise<unknown> {
    const host = `iaas.${this.region}.oraclecloud.com`;
    const url = `https://${host}${path}`;
    const date = this.now().toUTCString();
    const requestTarget = `${method.toLowerCase()} ${path}`;

    const headers: Record<string, string> = {
      date,
      host,
    };

    const signingParts = [`(request-target): ${requestTarget}`, `date: ${date}`, `host: ${host}`];
    const headerNames = ['(request-target)', 'date', 'host'];

    if (method === 'POST') {
      const payload = body ?? '';
      const contentSha256 = createHash('sha256').update(payload).digest('base64');
      const contentLength = String(Buffer.byteLength(payload, 'utf8'));
      headers['x-content-sha256'] = contentSha256;
      headers['content-type'] = 'application/json';
      headers['content-length'] = contentLength;

      signingParts.push(
        `x-content-sha256: ${contentSha256}`,
        'content-type: application/json',
        `content-length: ${contentLength}`
      );
      headerNames.push('x-content-sha256', 'content-type', 'content-length');
    }

    const signingString = signingParts.join('\n');
    const signer = createSign('RSA-SHA256');
    signer.update(signingString);
    const signature = signer.sign(this.privateKeyPem, 'base64');

    const keyId = `${this.tenancyOcid}/${this.userOcid}/${this.fingerprint}`;
    headers['authorization'] =
      `Signature version="1",keyId="${keyId}",algorithm="rsa-sha256",headers="${headerNames.join(' ')}",signature="${signature}"`;

    const response = await this.fetchFn(url, {
      method,
      headers,
      ...(method === 'POST' ? { body: body ?? '' } : {}),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`OCI API ${method} ${path} failed with HTTP ${response.status}: ${errText}`);
    }

    const text = await response.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  }
}

/**
 * Loads an OciInstanceClient from INI config + env overrides, or returns null
 * if credentials are not provisioned yet.
 */
export function loadOciClientFromEnv(env: NodeJS.ProcessEnv = process.env): OciInstanceClient | null {
  let parsed: ParsedOciIniConfig = {};
  const configFile = env.OCI_CONFIG_FILE?.trim();
  if (configFile && fs.existsSync(configFile)) {
    parsed = parseOciIniConfig(fs.readFileSync(configFile, 'utf8'));
  }

  const tenancyOcid = env.OCI_TENANCY_OCID?.trim() || parsed.tenancyOcid;
  const userOcid = env.OCI_USER_OCID?.trim() || parsed.userOcid;
  const fingerprint = env.OCI_FINGERPRINT?.trim() || parsed.fingerprint;
  const region = env.OCI_REGION?.trim() || parsed.region;
  const instanceOcid = env.OCI_INSTANCE_OCID?.trim();
  const keyPath = env.OCI_PRIVATE_KEY_PATH?.trim() || parsed.keyFile;

  if (!tenancyOcid || !userOcid || !fingerprint || !region || !instanceOcid || !keyPath) {
    return null;
  }

  if (!fs.existsSync(keyPath)) {
    return null;
  }

  const privateKeyPem = fs.readFileSync(keyPath, 'utf8');
  return new OciInstanceClient({
    tenancyOcid,
    userOcid,
    fingerprint,
    region,
    instanceOcid,
    privateKeyPem,
  });
}
