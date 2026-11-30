import type { Request } from 'express';
import { getRequestIp } from './cookies';

const SECRET = 's'.repeat(40);

function req(headers: Record<string, string>, ip = '172.18.0.1'): Request {
  return { headers, ip, socket: { remoteAddress: ip } } as unknown as Request;
}

describe('getRequestIp (edge-secret gated client IP)', () => {
  it('trusts x-giapha-client-ip when the edge secret matches', () => {
    const r = req({ 'x-giapha-edge-secret': SECRET, 'x-giapha-client-ip': '203.0.113.7' });
    expect(getRequestIp(r, SECRET)).toBe('203.0.113.7');
  });

  it('uses only the first entry of a list-valued x-giapha-client-ip', () => {
    const r = req({ 'x-giapha-edge-secret': SECRET, 'x-giapha-client-ip': '203.0.113.7, 10.0.0.1' });
    expect(getRequestIp(r, SECRET)).toBe('203.0.113.7');
  });

  it('falls back to the remote address on a wrong secret', () => {
    const r = req({ 'x-giapha-edge-secret': 'x'.repeat(40), 'x-giapha-client-ip': '203.0.113.7' });
    expect(getRequestIp(r, SECRET)).toBe('172.18.0.1');
  });

  it('falls back to the remote address on a missing secret header', () => {
    expect(getRequestIp(req({ 'x-giapha-client-ip': '203.0.113.7' }), SECRET)).toBe('172.18.0.1');
  });

  it('ignores x-giapha-client-ip when no EDGE_SHARED_SECRET is configured', () => {
    const r = req({ 'x-giapha-edge-secret': '', 'x-giapha-client-ip': '203.0.113.7' });
    expect(getRequestIp(r, undefined)).toBe('172.18.0.1');
  });

  it('ignores spoofed cf-connecting-ip / x-vercel-forwarded-for / fly-client-ip / x-real-ip', () => {
    const r = req({
      'cf-connecting-ip': '198.51.100.1',
      'x-vercel-forwarded-for': '198.51.100.2',
      'fly-client-ip': '198.51.100.3',
      'x-real-ip': '198.51.100.4',
      'x-forwarded-for': '198.51.100.5',
    });
    expect(getRequestIp(r, SECRET)).toBe('172.18.0.1');
  });

  it('normalises IPv4-mapped IPv6 remote addresses', () => {
    expect(getRequestIp(req({}, '::ffff:127.0.0.1'), SECRET)).toBe('127.0.0.1');
  });

  it("returns 'unknown' without any address", () => {
    const r = { headers: {}, socket: {} } as unknown as Request;
    expect(getRequestIp(r, SECRET)).toBe('unknown');
  });
});
