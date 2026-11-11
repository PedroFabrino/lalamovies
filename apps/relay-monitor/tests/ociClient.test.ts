import { createHash, createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { OciInstanceClient, parseOciIniConfig } from '../src/ociClient';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const baseConfig = {
  tenancyOcid: 'ocid1.tenancy.oc1..tenancytest',
  userOcid: 'ocid1.user.oc1..usertest',
  fingerprint: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
  region: 'sa-saopaulo-1',
  instanceOcid: 'ocid1.instance.oc1.sa-saopaulo-1.instancetest',
  privateKeyPem: privateKey,
};

describe('OciInstanceClient', () => {
  it('signs and sends SOFTRESET POST request with valid OCI Signature v1', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const fixedDate = new Date('2026-11-11T19:00:00.000Z');
    const client = new OciInstanceClient({
      ...baseConfig,
      fetchFn,
      now: () => fixedDate,
    });

    await client.performAction('SOFTRESET');

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://iaas.sa-saopaulo-1.oraclecloud.com/20160918/instances/ocid1.instance.oc1.sa-saopaulo-1.instancetest?action=SOFTRESET'
    );
    expect(init.method).toBe('POST');

    const headers = init.headers as Record<string, string>;
    const expectedSha256 = createHash('sha256').update('').digest('base64');
    expect(headers['x-content-sha256']).toBe(expectedSha256);
    expect(headers['date']).toBe('Wed, 11 Nov 2026 19:00:00 GMT');
    expect(headers['host']).toBe('iaas.sa-saopaulo-1.oraclecloud.com');

    const auth = headers['authorization'];
    expect(auth).toContain('Signature version="1"');
    expect(auth).toContain(
      'keyId="ocid1.tenancy.oc1..tenancytest/ocid1.user.oc1..usertest/aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99"'
    );
    expect(auth).toContain('algorithm="rsa-sha256"');

    const sigMatch = auth.match(/signature="([^"]+)"/);
    expect(sigMatch).not.toBeNull();
    const signingString = [
      '(request-target): post /20160918/instances/ocid1.instance.oc1.sa-saopaulo-1.instancetest?action=SOFTRESET',
      'date: Wed, 11 Nov 2026 19:00:00 GMT',
      'host: iaas.sa-saopaulo-1.oraclecloud.com',
      `x-content-sha256: ${expectedSha256}`,
      'content-type: application/json',
      'content-length: 0',
    ].join('\n');

    const verifier = createVerify('RSA-SHA256');
    verifier.update(signingString);
    expect(verifier.verify(publicKey, sigMatch![1], 'base64')).toBe(true);
  });

  it('signs GET instance state requests and returns lifecycleState', async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ lifecycleState: 'RUNNING' }), { status: 200 })
    );
    const client = new OciInstanceClient({
      ...baseConfig,
      fetchFn,
      now: () => new Date('2026-11-11T19:00:00.000Z'),
    });

    const state = await client.getInstanceState();
    expect(state).toBe('RUNNING');
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://iaas.sa-saopaulo-1.oraclecloud.com/20160918/instances/ocid1.instance.oc1.sa-saopaulo-1.instancetest'
    );
    expect(init.method).toBe('GET');
  });

  it('throws descriptive error when OCI API returns non-2xx', async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ code: 'NotAuthorizedOrNotFound', message: 'Denied' }), { status: 404 })
    );
    const client = new OciInstanceClient({ ...baseConfig, fetchFn });

    await expect(client.performAction('RESET')).rejects.toThrow(/404/);
  });

  it('parses standard OCI INI config format', () => {
    const ini = [
      '[DEFAULT]',
      'user=ocid1.user.oc1..abc',
      'fingerprint=11:22:33',
      'tenancy=ocid1.tenancy.oc1..xyz',
      'region=sa-saopaulo-1',
      'key_file=/oci/oci_api_key.pem',
    ].join('\n');

    const parsed = parseOciIniConfig(ini);
    expect(parsed).toEqual({
      userOcid: 'ocid1.user.oc1..abc',
      fingerprint: '11:22:33',
      tenancyOcid: 'ocid1.tenancy.oc1..xyz',
      region: 'sa-saopaulo-1',
      keyFile: '/oci/oci_api_key.pem',
    });
  });
});
