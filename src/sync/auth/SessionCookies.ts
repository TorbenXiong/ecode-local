import { CookieJar, type SerializedCookieJar } from 'tough-cookie';

/** One OA origin, including any session and routing cookies it issues. */
export class SessionCookies {
  private readonly origin: string;
  private jar = new CookieJar();
  private receivedCookies = false;

  constructor(baseUrl: string) {
    this.origin = new URL(baseUrl).origin;
  }

  static restore(baseUrl: string, saved: string): SessionCookies {
    const session = new SessionCookies(baseUrl);
    if (saved.startsWith('{')) {
      try {
        const data = JSON.parse(saved) as { origin?: string; jar?: SerializedCookieJar };
        if (data.origin === session.origin && data.jar) {
          session.jar = CookieJar.deserializeSync(data.jar);
        }
      } catch {
        // An unreadable cached session will be replaced by a fresh login.
      }
    } else if (/^ecology_JSessionid=[^;\s]+$/i.test(saved)) {
      // Versions through 0.9.4 stored a single name=value pair.
      session.jar.setCookieSync(`${saved}; Path=/`, baseUrl);
    }
    return session;
  }

  serialize(): string {
    return JSON.stringify({ origin: this.origin, jar: this.jar.serializeSync() });
  }

  headerFor(url: string): string {
    return new URL(url).origin === this.origin ? this.jar.getCookieStringSync(url) : '';
  }

  missingCookieMessage(): string {
    return this.receivedCookies
      ? 'OA 登录成功，但没有可用于文件树的 Cookie，请核对 Cookie 的域、Path、Secure 和有效期'
      : 'OA 登录成功，但登录过程未收到 Set-Cookie 响应头';
  }

  async fetch(url: string, init: RequestInit): Promise<Response> {
    let target = new URL(url);
    if (target.origin !== this.origin) {
      throw new Error('会话请求与 OA 地址不同源');
    }
    let { method = 'GET', body } = init;
    const headers = new Headers(init.headers);
    for (let redirects = 0; ; redirects++) {
      const cookie = this.headerFor(target.href);
      headers.delete('Cookie');
      if (cookie) {
        headers.set('Cookie', cookie);
      }
      const response = await fetch(target.href, { ...init, method, body, headers, redirect: 'manual' });
      const cookieHeaders = response.headers.getSetCookie?.()
        ?? response.headers.get('set-cookie')?.split(/,(?=\s*[^\s;,=]+=)/) ?? [];
      for (const field of cookieHeaders) {
        this.receivedCookies = true;
        this.jar.setCookieSync(field, target.href, { ignoreError: true });
      }
      const location = response.headers.get('location');
      if (init.redirect === 'manual' || !location || ![301, 302, 303, 307, 308].includes(response.status)) {
        return response;
      }
      const next = new URL(location, target);
      if (next.origin !== this.origin) {
        return response;
      }
      await response.body?.cancel();
      if (redirects >= 20) {
        throw new Error('OA 登录跳转次数过多');
      }
      if (response.status === 303 || (method === 'POST' && [301, 302].includes(response.status))) {
        method = 'GET';
        body = undefined;
        headers.delete('Content-Type');
        headers.delete('Content-Length');
      }
      target = next;
    }
  }
}
