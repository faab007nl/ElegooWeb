/**
 * TP-Link Tapo smart plug (P100 / P110 / P115) — local control over the KLAP protocol.
 *
 * Written from the open-source `tapo` crate (mihai-dinculescu/tapo, which ClementNerma's
 * tapo-rest wraps), so no sidecar is needed:
 *
 *   auth_hash  = SHA256(SHA1(email) ‖ SHA1(password))           — the TP-Link account
 *   handshake1 : POST /app/handshake1, body = local_seed(16)
 *                → TP_SESSIONID cookie, body = remote_seed(16) ‖ SHA256(local ‖ remote ‖ auth)
 *   handshake2 : POST /app/handshake2, body = SHA256(remote ‖ local ‖ auth)
 *   session    : key = SHA256("lsk" ‖ L)[0:16]; h = SHA256("iv" ‖ L), iv = h[0:12],
 *                seq = int32 BE of h[28:32]; sig = SHA256("ldk" ‖ L)[0:28];
 *                L = local ‖ remote ‖ auth
 *   request    : seq += 1; IV = iv ‖ seq(BE); AES-128-CBC/PKCS7 of the JSON;
 *                body = SHA256(sig ‖ seq(BE) ‖ cipher) ‖ cipher; POST /app/request?seq=<seq>
 *   response   : AES-128-CBC decrypt of body[32:] with the same IV.
 *
 * A 401/403 on a request means the session expired: handshake again once and retry.
 *
 * Plugs on the newer TPAP firmware do not speak KLAP; the handshake then fails and the
 * error says so. Credentials come from the environment (TAPO_EMAIL / TAPO_PASSWORD) and are
 * never logged or sent anywhere but the plug's own address.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { request as httpRequest } from 'http';

const sha256 = (...parts: Buffer[]) => createHash('sha256').update(Buffer.concat(parts)).digest();
const sha1 = (b: Buffer) => createHash('sha1').update(b).digest();

export function authHash(email: string, password: string): Buffer {
  return sha256(sha1(Buffer.from(email, 'utf8')), sha1(Buffer.from(password, 'utf8')));
}

export interface KlapSession {
  key: Buffer;
  iv: Buffer;
  sig: Buffer;
  seq: number;
}

/** Derive the session cipher from the two seeds and the auth hash. Exported for tests. */
export function deriveSession(local: Buffer, remote: Buffer, auth: Buffer): KlapSession {
  const l = Buffer.concat([local, remote, auth]);
  const key = sha256(Buffer.from('lsk'), l).subarray(0, 16);
  const ivh = sha256(Buffer.from('iv'), l);
  return {
    key,
    iv: ivh.subarray(0, 12),
    seq: ivh.readInt32BE(28),
    sig: sha256(Buffer.from('ldk'), l).subarray(0, 28),
  };
}

const ivFor = (s: KlapSession, seq: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(seq);
  return { full: Buffer.concat([s.iv, b]), seqBytes: b };
};

/** Encrypt a request body with the next sequence number. Exported for tests. */
export function encryptRequest(s: KlapSession, json: string): { seq: number; body: Buffer } {
  s.seq = s.seq === 0x7fffffff ? -0x80000000 : s.seq + 1;
  const seq = s.seq;
  const { full, seqBytes } = ivFor(s, seq);
  const c = createCipheriv('aes-128-cbc', s.key, full);
  const cipher = Buffer.concat([c.update(json, 'utf8'), c.final()]);
  const signature = sha256(s.sig, seqBytes, cipher);
  return { seq, body: Buffer.concat([signature, cipher]) };
}

export function decryptResponse(s: KlapSession, seq: number, body: Buffer): string {
  const { full } = ivFor(s, seq);
  const d = createDecipheriv('aes-128-cbc', s.key, full);
  return Buffer.concat([d.update(body.subarray(32)), d.final()]).toString('utf8');
}

interface RawResponse {
  status: number;
  body: Buffer;
  cookie: string | null;
}

function post(
  host: string,
  path: string,
  body: Buffer,
  cookie: string | null,
  timeoutMs: number,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host,
        port: 80,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': body.length,
          ...(cookie ? { Cookie: cookie } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const set = res.headers['set-cookie'] ?? [];
          const sid = set
            .map((c) => /TP_SESSIONID=([^;]+)/.exec(c)?.[1])
            .find((v): v is string => !!v);
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks),
            cookie: sid ? `TP_SESSIONID=${sid}` : null,
          });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('the plug did not answer (timeout)')));
    req.on('error', reject);
    req.end(body);
  });
}

export class TapoError extends Error {}

export interface PlugInfo {
  on: boolean;
  model: string;
  nickname: string;
}

export class TapoPlug {
  private session: (KlapSession & { cookie: string }) | null = null;
  private auth: Buffer;
  /** One request at a time — the sequence number must not interleave. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private host: string,
    email: string,
    password: string,
    private timeoutMs = 8000,
  ) {
    this.auth = authHash(email, password);
  }

  private async handshake(): Promise<KlapSession & { cookie: string }> {
    const local = randomBytes(16);
    const h1 = await post(this.host, '/app/handshake1', local, null, this.timeoutMs);
    if (h1.status !== 200 || h1.body.length < 48 || !h1.cookie) {
      throw new TapoError(
        h1.status === 200
          ? 'unexpected handshake answer — this plug may use the newer TPAP protocol, which is not supported'
          : `handshake refused (HTTP ${h1.status})`,
      );
    }
    const remote = h1.body.subarray(0, 16);
    const serverHash = h1.body.subarray(16, 48);
    if (!sha256(local, remote, this.auth).equals(serverHash)) {
      throw new TapoError(
        'the plug rejected the login — check TAPO_EMAIL / TAPO_PASSWORD (your TP-Link account)',
      );
    }
    const h2 = await post(
      this.host,
      '/app/handshake2',
      sha256(remote, local, this.auth),
      h1.cookie,
      this.timeoutMs,
    );
    if (h2.status !== 200) throw new TapoError(`handshake refused (HTTP ${h2.status})`);
    return { ...deriveSession(local, remote, this.auth), cookie: h1.cookie };
  }

  private async send(method: string, params: unknown, retry = true): Promise<unknown> {
    if (!this.session) this.session = await this.handshake();
    const s = this.session;
    const payload: Record<string, unknown> = { method, params: params ?? null };
    if (method.startsWith('set_')) {
      payload.requestTimeMils = Date.now();
      payload.terminalUUID = '00-00-00-00-00-00';
    }
    const { seq, body } = encryptRequest(s, JSON.stringify(payload));
    const res = await post(this.host, `/app/request?seq=${seq}`, body, s.cookie, this.timeoutMs);
    if (res.status === 401 || res.status === 403) {
      this.session = null;
      if (retry) return this.send(method, params, false);
      throw new TapoError(`session refused (HTTP ${res.status})`);
    }
    if (res.status !== 200) throw new TapoError(`request failed (HTTP ${res.status})`);
    let parsed: { error_code?: number; result?: unknown };
    try {
      parsed = JSON.parse(decryptResponse(s, seq, res.body)) as typeof parsed;
    } catch {
      this.session = null;
      throw new TapoError('could not read the plug’s answer');
    }
    if (parsed.error_code !== 0) {
      if (parsed.error_code === 9999 && retry) {
        this.session = null;
        return this.send(method, params, false);
      }
      throw new TapoError(`the plug answered error ${parsed.error_code}`);
    }
    return parsed.result;
  }

  private queued<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  info(): Promise<PlugInfo> {
    return this.queued(async () => {
      const r = (await this.send('get_device_info', null)) as Record<string, unknown>;
      const nick = typeof r.nickname === 'string' ? r.nickname : '';
      let nickname = nick;
      try {
        nickname = Buffer.from(nick, 'base64').toString('utf8') || nick;
      } catch {
        /* not base64 */
      }
      return { on: r.device_on === true, model: String(r.model ?? ''), nickname };
    });
  }

  setOn(on: boolean): Promise<void> {
    return this.queued(async () => {
      await this.send('set_device_info', { device_on: on });
    });
  }

  /** Live power draw in watts, or null when the plug has no energy meter (P100). */
  power(): Promise<number | null> {
    return this.queued(async () => {
      try {
        const r = (await this.send('get_current_power', null)) as Record<string, unknown>;
        return typeof r.current_power === 'number' ? r.current_power : null;
      } catch (err) {
        // -1 / 1003-style "unsupported method" from a plug without metering.
        if (err instanceof TapoError && /error -?\d+/.test(err.message)) return null;
        throw err;
      }
    });
  }
}
