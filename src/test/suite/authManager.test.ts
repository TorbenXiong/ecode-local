import * as assert from 'assert';
import * as crypto from 'crypto';
import * as http from 'http';
import { type AddressInfo } from 'net';
import type { ConnectionProfile } from '../../domain/types';
import { AuthManager } from '../../sync/auth/AuthManager';

suite('Auth manager', () => {
  let server: http.Server;
  let baseUrl: string;
  let publicKey: string;
  let allowTree: boolean;
  let loginCode: unknown;
  let loginForms: URLSearchParams[];
  let loginFormResponse: unknown;
  let loginFormStatus: number;
  let loginCookie: string | undefined;
  let requiredLoginId: string | undefined;
  let rsaRequests: number;
  let rotateSessionOnLogin: boolean;
  let treeRequests: number;
  let treeCookie: string | undefined;
  let homeCookies: string[];
  let formCookies: string[];
  let homeRedirect: boolean;
  let loginRedirect: boolean;
  let otherOrigin: string | undefined;
  let treeHtml: boolean;

  suiteSetup(() => {
    const generated = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    publicKey = generated.publicKey.export({
      type: 'spki',
      format: 'der',
    }).toString('base64');
  });

  setup(async () => {
    allowTree = true;
    loginCode = '0';
    loginForms = [];
    loginFormResponse = { loginSetting: { openRSA: '1' } };
    loginFormStatus = 200;
    loginCookie = undefined;
    requiredLoginId = undefined;
    rsaRequests = 0;
    rotateSessionOnLogin = false;
    treeRequests = 0;
    treeCookie = undefined;
    homeCookies = ['ecology_JSessionid=test-session; Path=/'];
    formCookies = ['ecology_JSessionid=form-session; Path=/'];
    homeRedirect = false;
    loginRedirect = false;
    otherOrigin = undefined;
    treeHtml = false;
    server = http.createServer(async (request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/') {
        response.setHeader('Set-Cookie', homeCookies);
        if (homeRedirect) {
          response.writeHead(302, { Location: '/landing' });
        }
        response.end('{}');
        return;
      }
      if (request.url === '/landing') {
        response.setHeader('Set-Cookie', 'route=node1; Path=/');
        response.end('{}');
        return;
      }
      if (request.url === '/api/hrm/login/getLoginForm' && request.method === 'POST') {
        response.statusCode = loginFormStatus;
        response.setHeader('Set-Cookie', formCookies);
        response.end(JSON.stringify(loginFormResponse));
        return;
      }
      if (request.url === '/rsa/weaver.rsa.GetRsaInfo') {
        rsaRequests++;
        response.end(JSON.stringify({
          rsa_pub: publicKey,
          rsa_code: 'test-salt',
          rsa_flag: '|',
        }));
        return;
      }
      if (request.url === '/api/hrm/login/checkLogin' && request.method === 'POST') {
        let body = '';
        for await (const chunk of request.setEncoding('utf8')) {
          body += chunk;
        }
        const form = new URLSearchParams(body);
        loginForms.push(form);
        loginCookie = request.headers.cookie;
        if (otherOrigin) {
          response.writeHead(307, { Location: otherOrigin });
          response.end();
          return;
        }
        if (loginRedirect) {
          response.writeHead(302, { Location: '/login-result', 'Set-Cookie': 'JSESSIONID=verified; Path=/' });
          response.end();
          return;
        }
        if (rotateSessionOnLogin) {
          response.setHeader('Set-Cookie', 'ecology_JSessionid=authenticated-session; Path=/');
        }
        const wrongFormat = requiredLoginId !== undefined && form.get('loginid') !== requiredLoginId;
        response.end(JSON.stringify({ msgcode: wrongFormat ? '99' : loginCode, user_token: 'fixture-token' }));
        return;
      }
      if (request.url === '/login-result' && request.method === 'GET') {
        response.end(JSON.stringify({ msgcode: '0' }));
        return;
      }
      if (request.url === '/api/ecode/type/tree') {
        treeRequests++;
        treeCookie = request.headers.cookie;
        if (treeHtml) {
          response.end('<html>Login</html>');
          return;
        }
        const hasValidSession = !rotateSessionOnLogin
          || treeCookie === 'ecology_JSessionid=authenticated-session';
        response.end(JSON.stringify(allowTree && hasValidSession
          ? {
              status: true,
              data: {
                typeList: [],
                childFolder: [],
                childFile: [],
              },
            }
          : { status: false }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ status: false, msg: 'not found' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  teardown(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve()),
    );
  });

  test('accepts a login only after the root file tree is readable', async () => {
    const secrets = new MemorySecrets();
    const auth = new AuthManager({ secrets } as never);

    const result = await auth.connect(createProfile(baseUrl), 'test-password');

    assert.strictEqual(result.success, true);
    assert.strictEqual(treeRequests, 1);
    assert.ok((await auth.getAuthenticatedClient(createProfile(baseUrl))));
  });

  test('uses the refreshed session cookie returned after login', async () => {
    rotateSessionOnLogin = true;
    const secrets = new MemorySecrets();
    const auth = new AuthManager({ secrets } as never);

    const result = await auth.connect(createProfile(baseUrl), 'test-password');

    assert.strictEqual(result.success, true);
    assert.strictEqual(treeCookie, 'ecology_JSessionid=authenticated-session');
    assert.strictEqual(treeRequests, 1);
  });

  test('keeps JSESSIONID and the routing cookie across redirects and restarts', async () => {
    homeCookies = ['JSESSIONID=initial; Path=/; HttpOnly', 'loginOnly=one; Path=/api/hrm'];
    formCookies = [];
    homeRedirect = true;
    loginRedirect = true;
    const secrets = new MemorySecrets();
    const profile = createProfile(baseUrl);
    const auth = new AuthManager({ secrets } as never);
    assert.ok((await auth.connect(profile, 'test-password')).success);
    assert.deepStrictEqual(loginCookie?.split('; ').sort(), ['JSESSIONID=initial', 'loginOnly=one', 'route=node1']);
    assert.deepStrictEqual(treeCookie?.split('; ').sort(), ['JSESSIONID=verified', 'route=node1']);
    assert.ok(await new AuthManager({ secrets } as never).getAuthenticatedClient(profile));
    assert.deepStrictEqual(treeCookie?.split('; ').sort(), ['JSESSIONID=verified', 'route=node1']);
    assert.strictEqual(loginForms.length, 1);
    assert.strictEqual(treeRequests, 2);
  });

  test('stops after a successful login with no applicable cookie, even with a user token', async () => {
    homeCookies = ['JSESSIONID=restricted; Secure; Path=/', 'portal=one; Path=/portal'];
    formCookies = [];
    const secrets = new MemorySecrets();
    const auth = new AuthManager({ secrets } as never);
    const result = await auth.connect(createProfile(baseUrl), 'test-password');
    assert.strictEqual(result.success, false);
    assert.match(result.message, /Cookie/);
    assert.ok(!result.message.includes('fixture-token'));
    assert.strictEqual(treeRequests, 0);
    assert.deepStrictEqual(secrets.keys(), []);
  });

  test('does not accept a login page as a successful file tree response', async () => {
    treeHtml = true;
    const secrets = new MemorySecrets();
    const result = await new AuthManager({ secrets } as never).connect(createProfile(baseUrl), 'test-password');
    assert.strictEqual(result.success, false);
    assert.match(result.message, /缺少文件树数据/);
    assert.deepStrictEqual(secrets.keys(), []);
  });

  test('does not forward a redirected login to another origin', async () => {
    let forwarded = 0;
    const other = http.createServer((_request, response) => {
      forwarded++;
      response.end('{}');
    });
    await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
    try {
      otherOrigin = `http://127.0.0.1:${(other.address() as AddressInfo).port}/login`;
      const auth = new AuthManager({ secrets: new MemorySecrets() } as never);
      const result = await auth.connect(createProfile(baseUrl), 'test-password');
      assert.strictEqual(result.success, false);
      assert.match(result.message, /307/);
      assert.strictEqual(forwarded, 0);
      assert.strictEqual(treeRequests, 0);
    } finally {
      await new Promise<void>(resolve => other.close(() => resolve()));
    }
  });

  test('reports a missing Set-Cookie response without using the returned user token', async () => {
    homeCookies = [];
    formCookies = [];
    const secrets = new MemorySecrets();
    const result = await new AuthManager({ secrets } as never).connect(createProfile(baseUrl), 'test-password');
    assert.strictEqual(result.success, false);
    assert.match(result.message, /未收到 Set-Cookie/);
    assert.strictEqual(treeRequests, 0);
    assert.deepStrictEqual(secrets.keys(), []);
  });

  test('restores a session saved by version 0.9.4', async () => {
    const secrets = new MemorySecrets();
    const profile = createProfile(baseUrl);
    await secrets.store(`ecode.v1.auth.${profile.environmentId}.cookie`, 'ecology_JSessionid=old');
    assert.ok(await new AuthManager({ secrets } as never).getAuthenticatedClient(profile));
    assert.strictEqual(treeCookie, 'ecology_JSessionid=old');
    assert.strictEqual(loginForms.length, 0);
  });

  test('verifies the root file tree when the login success code is numeric zero', async () => {
    loginCode = 0;
    const auth = new AuthManager({ secrets: new MemorySecrets() } as never);

    const result = await auth.connect(createProfile(baseUrl), 'test-password');

    assert.strictEqual(result.success, true);
    assert.strictEqual(treeRequests, 1);
  });

  test('uses encrypted credentials on the first attempt for modern servers', async () => {
    const auth = new AuthManager({ secrets: new MemorySecrets() } as never);
    assert.ok((await auth.connect(createProfile(baseUrl), 'test-password')).success);
    assert.strictEqual(loginForms.length, 1);
    assert.match(loginForms[0].get('loginid') ?? '', /^[A-Za-z0-9+/]{342}==\|$/);
    assert.match(loginForms[0].get('userpassword') ?? '', /^[A-Za-z0-9+/]{342}==\|$/);
  });

  for (const openRSA of ['0', 0, false, undefined]) {
    test(`uses the unchanged password once when openRSA is ${JSON.stringify(openRSA)}`, async () => {
      loginFormResponse = { loginSetting: { openRSA } };
      const profile = { ...createProfile(baseUrl), username: '测试+user&1' };
      const password = '  测试 +&=%#  ';
      const auth = new AuthManager({ secrets: new MemorySecrets() } as never);

      assert.ok((await auth.connect(profile, password)).success);
      assert.strictEqual(rsaRequests, 0);
      assert.strictEqual(treeRequests, 1);
      assert.strictEqual(loginForms.length, 1);
      assert.strictEqual(loginForms[0].get('loginid'), profile.username);
      assert.strictEqual(loginForms[0].get('userpassword'), password);
      assert.strictEqual(loginCookie, 'ecology_JSessionid=form-session');
    });
  }

  for (const code of ['16', '99']) {
    test(`stops after rejection ${code} with openRSA disabled`, async () => {
      loginFormResponse = { loginSetting: { openRSA: '0' } };
      loginCode = code;
      const secrets = new MemorySecrets();
      const auth = new AuthManager({ secrets } as never);
      assert.strictEqual((await auth.connect(createProfile(baseUrl), 'test')).success, false);
      assert.strictEqual(loginForms.length, 1);
      assert.strictEqual(treeRequests, 0);
      assert.deepStrictEqual(secrets.keys(), []);
    });
  }

  test('keeps RSA for servers without a login form endpoint', async () => {
    loginFormStatus = 404;
    const auth = new AuthManager({ secrets: new MemorySecrets() } as never);
    assert.ok((await auth.connect(createProfile(baseUrl), 'test')).success);
    assert.strictEqual(rsaRequests, 1);
    assert.strictEqual(loginForms.length, 1);
  });

  test('requires HTTPS before sending an unencrypted password to a remote host', async () => {
    loginFormResponse = { loginSetting: { openRSA: '0' } };
    const auth = new AuthManager({ secrets: new MemorySecrets() } as never);
    const fetch = globalThis.fetch;
    try {
      // Route the simulated remote origin to the local fixture.
      globalThis.fetch = (url, init) => fetch(baseUrl + new URL(String(url)).pathname, init);
      const result = await auth.connect(createProfile('http://oa.example.test'), 'test');
      assert.strictEqual(result.success, false);
      assert.match(result.message, /HTTPS/);
      assert.strictEqual(loginForms.length, 0);
    } finally {
      globalThis.fetch = fetch;
    }
  });

  test('does not submit credentials when the login settings cannot be read', async () => {
    const auth = new AuthManager({ secrets: new MemorySecrets() } as never);
    for (const form of [{}, { loginSetting: null }, { loginSetting: { openRSA: 'unknown' } }]) {
      loginFormResponse = form;
      assert.strictEqual((await auth.connect(createProfile(baseUrl), 'test')).success, false);
    }
    loginFormStatus = 503;
    assert.strictEqual((await auth.connect(createProfile(baseUrl), 'test')).success, false);
    assert.strictEqual(loginForms.length, 0);
  });

  test('retries with the original login ID and remembers the format across restarts', async () => {
    const profile = { ...createProfile(baseUrl), username: '测试+user&1' };
    requiredLoginId = profile.username;
    const secrets = new MemorySecrets();
    const auth = new AuthManager({ secrets } as never);
    assert.ok((await auth.connect(profile, 'test-password')).success);
    assert.strictEqual(treeRequests, 1);
    assert.ok(await new AuthManager({ secrets } as never).reconnect(profile));
    assert.strictEqual(rsaRequests, 3);
    assert.strictEqual(loginForms.length, 3);
    const rsaBlock = /^[A-Za-z0-9+/]{342}==\|$/;
    assert.match(loginForms[0].get('loginid') ?? '', rsaBlock);
    assert.strictEqual(loginForms[1].get('loginid'), profile.username);
    assert.strictEqual(loginForms[2].get('loginid'), profile.username);
    for (const form of loginForms) {
      assert.match(form.get('userpassword') ?? '', rsaBlock);
    }
  });

  for (const code of [1, '1', '16', 99, '99', '', false, null, undefined]) {
    test(`rejects login code ${JSON.stringify(code)} before requesting the tree`, async () => {
      loginCode = code;
      const secrets = new MemorySecrets();
      const auth = new AuthManager({ secrets } as never);

      const result = await auth.connect(createProfile(baseUrl), 'test-password');

      assert.strictEqual(result.success, false);
      assert.strictEqual(loginForms.length, code === 99 || code === '99' ? 2 : 1);
      assert.strictEqual(treeRequests, 0);
      assert.deepStrictEqual(secrets.keys(), []);
    });
  }

  test('rejects a successful login when the root file tree is unavailable', async () => {
    allowTree = false;
    const secrets = new MemorySecrets();
    const auth = new AuthManager({ secrets } as never);

    const result = await auth.connect(createProfile(baseUrl), 'test-password');

    assert.strictEqual(result.success, false);
    assert.match(result.message, /登录成功，但无法读取远端文件树/);
    assert.match(result.message, /status=false/);
    assert.strictEqual(treeRequests, 1);
    assert.deepStrictEqual(secrets.keys(), []);
  });
});

function createProfile(serverUrl: string): ConnectionProfile {
  return {
    version: 4,
    environmentId: 'test-environment',
    environmentDirectory: 'test_env',
    workspaceFolder: process.cwd(),
    serverUrl,
    username: 'test-user',
  };
}

class MemorySecrets {
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }

  async store(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }

  keys(): readonly string[] {
    return [...this.values.keys()];
  }
}
