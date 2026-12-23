/* eslint-disable @typescript-eslint/explicit-function-return-type -- Node runs this .mjs file directly, without TypeScript syntax. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import ts from 'typescript'
import { encode } from 'cbor-x'

// Synthetic fixtures only. The opt-in Windows Chrome test intercepts the portal locally.
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cacheRoot = path.join(project, 'node_modules', '.cache')
await fs.mkdir(cacheRoot, { recursive: true })
const temporary = await fs.mkdtemp(path.join(cacheRoot, 'kiro-web-test-'))
const require = createRequire(import.meta.url)
for (const name of ['kiroWebCredentials', 'kiroWebBrowserLauncher', 'kiroWebBrowser']) {
  const source = await fs.readFile(path.join(project, 'src/main', `${name}.ts`), 'utf8')
  const output = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true
  } }).outputText
  await fs.writeFile(path.join(temporary, `${name}.js`), output)
}
const { KiroWebCredentialCoordinator, mergeCredentialSnapshots, tokenHash, WebLoginError } = require(path.join(temporary, 'kiroWebCredentials.js'))
const { KiroWebBrowser, csrfFromHtml } = require(path.join(temporary, 'kiroWebBrowser.js'))
const { chromeArguments, launchKiroChrome } = require(path.join(temporary, 'kiroWebBrowserLauncher.js'))
const key = randomBytes(32)
const protect = text => {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv)
  const bytes = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), bytes])
}
const unprotect = bytes => {
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  cipher.setAuthTag(bytes.subarray(12, 28))
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8')
}
let nextFixture = 0
const fixture = async (options = {}) => {
  const directory = path.join(temporary, `fixture-${++nextFixture}`)
  const provider = options.provider || 'Github'
  const account = { id: 'fixture-account', email: 'fixture@example.test', userId: 'fixture-user', idp: provider,
    credentials: { provider, authMethod: 'social', refreshToken: 'fixture-rt-0', accessToken: 'fixture-manager-at', expiresAt: Date.now() + 3_600_000 } }
  const state = { account, commits: [], failCommit: false }
  const dependencies = { directory: path.join(directory, 'credentials'), accounts: () => [state.account], encrypt: protect, decrypt: unprotect,
    beforeWebRefresh: options.guard || (async () => {}),
    commit: async (snapshot, head) => {
      if (state.failCommit) throw Error('fixture disk unavailable')
      assert.equal(snapshot.credentials.refreshToken, state.account.credentials.refreshToken)
      state.commits.push({ ...head })
      state.account = { ...state.account, credentials: { ...state.account.credentials,
        refreshToken: head.refreshToken, accessToken: head.accessToken, expiresAt: head.expiresAt, credentialRevision: head.revision } }
    } }
  return { directory, state, dependencies, coordinator: new KiroWebCredentialCoordinator(dependencies) }
}

for (const provider of ['Github', 'Google']) test(`${provider}: Web and manager serialize the same lineage and never reuse the pre-rotation RT`, async () => {
  const f = await fixture({ provider })
  let active = 0
  const web = f.coordinator.webRefresh('fixture-account', async token => {
    assert.equal(++active, 1); assert.equal(token, 'fixture-rt-0')
    await new Promise(resolve => setTimeout(resolve, 15)); active--
    return { success: true, accessToken: 'fixture-web-at', refreshToken: 'fixture-rt-1', expiresIn: 3600 }
  })
  const manager = f.coordinator.managerRefresh('fixture-rt-0', async token => {
    assert.equal(++active, 1); assert.equal(token, 'fixture-rt-1'); active--
    return { success: true, accessToken: 'fixture-manager-at-2', refreshToken: 'fixture-rt-2', expiresIn: 3600 }
  })
  await Promise.all([web, manager])
  assert.equal(f.state.commits[0].accessToken, 'fixture-manager-at', 'Web AT must not replace the manager/IDE AT')
  assert.equal(f.state.account.credentials.refreshToken, 'fixture-rt-2')
  assert.equal(f.state.account.credentials.accessToken, 'fixture-manager-at-2')
})

test('concurrent manager requests share one refresh task', async () => {
  const f = await fixture(); let calls = 0
  const run = async () => { calls++; await new Promise(resolve => setTimeout(resolve, 15)); return { success: true, accessToken: 'fixture-at-new' } }
  const values = await Promise.all([f.coordinator.managerRefresh('fixture-rt-0', run), f.coordinator.managerRefresh('fixture-rt-0', run)])
  assert.equal(calls, 1); assert.deepEqual(values[0], values[1])
})

test('durable rotated credentials recover after a store commit failure', async () => {
  const f = await fixture(); f.state.failCommit = true
  await assert.rejects(f.coordinator.webRefresh('fixture-account', async () => ({ success: true, accessToken: 'fixture-web-new', refreshToken: 'fixture-rt-1' })))
  const bytes = await fs.readFile(path.join(f.dependencies.directory, `${tokenHash('fixture-account')}.enc`))
  assert.equal(bytes.includes(Buffer.from('fixture-rt-1')), false)
  assert.equal(JSON.parse(unprotect(bytes)).refreshToken, 'fixture-rt-1')
  f.state.failCommit = false
  const restarted = new KiroWebCredentialCoordinator(f.dependencies)
  await restarted.webRefresh('fixture-account', async latest => {
    assert.equal(latest, 'fixture-rt-1')
    return { success: true, accessToken: 'fixture-web-newer' }
  })
  assert.equal(f.state.account.credentials.refreshToken, 'fixture-rt-1')
})

test('a manager timeout preserves credentials and the next refresh succeeds', async () => {
  const f = await fixture()
  const original = { ...f.state.account.credentials }
  const timedOut = { success: false, error: 'fixture timeout' }
  assert.deepEqual(await f.coordinator.managerRefresh(original.refreshToken, async () => timedOut), timedOut)
  assert.deepEqual(f.state.account.credentials, original)
  assert.equal(f.state.commits.length, 0)
  const refreshed = await f.coordinator.managerRefresh(original.refreshToken, async latest => {
    assert.equal(latest, original.refreshToken)
    return { success: true, accessToken: 'fixture-new-manager-at' }
  })
  assert.equal(refreshed.accessToken, 'fixture-new-manager-at')
  assert.equal(f.state.commits.length, 0, 'the ordinary manager caller owns persistence')
})

test('ordinary manager refresh does not read accounts or require Web storage', async () => {
  const f = await fixture()
  f.dependencies.accounts = () => { throw Error('Web storage unavailable') }
  const result = await f.coordinator.managerRefresh('fixture-rt-0', async rt => {
    assert.equal(rt, 'fixture-rt-0')
    return { success: true, accessToken: 'fixture-new-at', refreshToken: 'fixture-new-rt' }
  })
  assert.equal(result.refreshToken, 'fixture-new-rt')
})

test('opening a Web window during a manager refresh uses the confirmed rotation', async () => {
  const f = await fixture()
  let finish
  const manager = f.coordinator.managerRefresh('fixture-rt-0', () => new Promise(resolve => { finish = resolve }))
  const web = f.coordinator.webRefresh(f.state.account.id, async latest => {
    assert.equal(latest, 'fixture-rt-1')
    return { success: true, accessToken: 'fixture-web-at', refreshToken: 'fixture-rt-2' }
  })
  finish({ success: true, accessToken: 'fixture-new-manager-at', refreshToken: 'fixture-rt-1' })
  await Promise.all([manager, web])
  assert.equal(f.state.account.credentials.refreshToken, 'fixture-rt-2')
  assert.equal(f.state.account.credentials.accessToken, 'fixture-new-manager-at')
  f.coordinator.closeWebAccount(f.state.account.id)
  f.dependencies.accounts = () => { throw Error('closed profile should not be consulted') }
  await f.coordinator.managerRefresh('fixture-rt-2', async () => ({ success: false, error: 'HTTP 401' }))
})

test('a legacy pending journal permits retries and cannot roll back newer credentials', async () => {
  const f = await fixture()
  const original = { ...f.state.account.credentials, credentialRevision: 2 }
  f.state.account.credentials = original
  const file = path.join(f.dependencies.directory, `${tokenHash(f.state.account.id)}.enc`)
  await fs.mkdir(f.dependencies.directory, { recursive: true })
  await fs.writeFile(file, protect(JSON.stringify({
    accountId: f.state.account.id, provider: original.provider, revision: 1, pending: true,
    refreshToken: 'fixture-older-rt', accessToken: 'fixture-older-at', expiresAt: 1000,
    hashes: [tokenHash('fixture-older-rt'), tokenHash(original.refreshToken)]
  })))
  const restarted = new KiroWebCredentialCoordinator(f.dependencies)
  await assert.rejects(restarted.webRefresh(f.state.account.id, async latest => {
    assert.equal(latest, original.refreshToken)
    throw Error('fixture timeout')
  }), /fixture timeout/)
  assert.deepEqual(f.state.account.credentials, original)
  assert.equal(f.state.commits.length, 0)
  await restarted.managerRefresh(original.refreshToken, async latest => {
    assert.equal(latest, original.refreshToken)
    return { success: true, accessToken: 'fixture-new-at' }
  })
  assert.equal(f.state.account.credentials.credentialRevision, 3)
  assert.equal(JSON.parse(unprotect(await fs.readFile(file))).pending, undefined)
})

test('corrupt recovery and IDE guard fail before consuming a token', async () => {
  const f = await fixture({ guard: async () => { throw new WebLoginError('fixture IDE is active') } })
  let called = false
  await assert.rejects(f.coordinator.webRefresh('fixture-account', async () => { called = true; return { success: false } }))
  assert.equal(called, false)
  await fs.mkdir(f.dependencies.directory, { recursive: true })
  await fs.writeFile(path.join(f.dependencies.directory, `${tokenHash('fixture-account')}.enc`), 'corrupt fixture')
  const restarted = new KiroWebCredentialCoordinator(f.dependencies)
  await assert.rejects(restarted.webRefresh('fixture-account', async () => { called = true; return { success: false } }))
  assert.equal(called, false)
})

test('delayed renderer saves preserve newer credentials while retaining account edits', () => {
  const saved = { accounts: { a: { id: 'a', credentials: { accessToken: 'fixture-new-at', refreshToken: 'fixture-new-rt', credentialRevision: 4, expiresAt: 4000 } } } }
  const incoming = { accounts: { a: { id: 'a', nickname: 'new nickname', credentials: { accessToken: 'fixture-old-at', refreshToken: 'fixture-old-rt', credentialRevision: 3, expiresAt: 1000 } } } }
  const merged = mergeCredentialSnapshots(incoming, saved)
  assert.equal(merged.accounts.a.nickname, 'new nickname')
  assert.deepEqual(merged.accounts.a.credentials, saved.accounts.a.credentials)
})

test('CSRF extraction handles actual meta attribute variants; launch args isolate profiles', () => {
  assert.equal(csrfFromHtml('<meta content="fixture-content" name="csrf-token">'), 'fixture-content')
  assert.equal(csrfFromHtml("<meta name='csrf-token' value='fixture-value' content='other'>"), 'fixture-value')
  assert.equal(csrfFromHtml('<meta name="user-status" content="anonymous">'), undefined)
  const args = chromeArguments('C:\\fixture profiles\\account', 32345)
  assert.ok(args.includes('--user-data-dir=C:\\fixture profiles\\account'))
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'))
  assert.ok(chromeArguments('C:\\fixture', 32345, 'socks5://127.0.0.1:8123').includes('--proxy-server=socks5://127.0.0.1:8123'))
  assert.equal(args.some(arg => arg.includes('RefreshToken')), false)
  assert.throws(() => chromeArguments('C:\\fixture', 32345, 'http://user:secret@localhost:8123'))
  assert.throws(() => chromeArguments('C:\\fixture', 0))
})

function fakeBrowser(f, options = {}) {
  const profiles = options.profiles || new Map(), launches = [], routes = new Map(), pages = [], runs = []
  const server = { rt: 'fixture-rt-0', refreshCalls: 0, mismatch: false, closeCalls: 0 }
  const response = (status, data) => ({ status: () => status, ok: () => status >= 200 && status < 300,
    body: async () => Buffer.from(encode(data)), text: async () => String(data) })
  const launcher = async profile => {
    launches.push(profile)
    if (options.waitLaunch) await options.waitLaunch
    const jar = new Map(profiles.get(profile) || [])
    const browser = new EventEmitter()
    browser.isConnected = () => true
    browser.once('disconnected', () => { browser.isConnected = () => false })
    const tabs = new Set()
    const context = Object.assign(new EventEmitter(), {
      pages: () => [...tabs],
      newPage: async () => {
        const page = {
          urls: [], focuses: 0, isClosed: () => !tabs.has(page),
          close: async () => { if (tabs.delete(page)) context.emit('pageclose', page) },
          goto: async url => { page.urls.push(url) },
          bringToFront: async () => {
            if (page.isClosed() || !browser.isConnected()) throw Error('target closed')
            page.focuses++
          },
          evaluate: async (_fn, request) => {
            if (request.path.endsWith('/RefreshToken')) server.internalNonce = request.nonce
            const headers = { 'smithy-protocol': 'rpc-v2-cbor', 'X-CSRF-Token': request.csrf }
            const result = request.body ? await context.request.post(request.path, { headers }) : await context.request.get(request.path)
            return { status: result.status(), bytes: [...(request.body ? await result.body() : Buffer.from(await result.text()))] }
          }
        }
        pages.push(page)
        tabs.add(page)
        return page
      },
      addCookies: async cookies => { for (const c of cookies) jar.set(c.name, { domain: 'app.kiro.dev', path: '/', ...c }) },
      cookies: async () => [...jar.values()].map(c => ({ ...c })),
      clearCookies: async filter => { if (!filter) jar.clear(); else jar.delete(filter.name) },
      route: async (url, handler) => { routes.set(url, handler) },
      addInitScript: async () => {},
      newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }), request: {
        dispose: async () => {},
        get: async () => {
          const at = jar.get('AccessToken')?.value
          if (at?.startsWith('fixture-web-at-')) jar.set('UserId', { name: 'UserId', value: 'fixture-user', domain: 'app.kiro.dev', path: '/' })
          return response(200, at ? '<meta name="csrf-token" value="fixture-page-csrf">' : '<meta name="user-status" value="anonymous">')
        },
        post: async (url, request) => {
          assert.equal(request.headers['smithy-protocol'], 'rpc-v2-cbor')
          if (url.endsWith('/RefreshToken')) {
            server.refreshCalls++
            if (server.refreshError) throw server.refreshError
            if (server.refreshStatus) return response(server.refreshStatus, {})
            assert.equal(jar.get('RefreshToken')?.value, server.rt)
            assert.equal(jar.get('Idp')?.value, f.state.account.credentials.provider)
            assert.equal(request.headers['X-CSRF-Token'], 'fixture-page-csrf')
            assert.equal(request.headers.Authorization, undefined)
            server.rt = `fixture-rt-${server.refreshCalls}`
            jar.set('RefreshToken', { name: 'RefreshToken', value: server.rt, domain: 'app.kiro.dev', path: '/' })
            jar.set('AccessToken', { name: 'AccessToken', value: `fixture-web-at-${server.refreshCalls}`, domain: 'app.kiro.dev', path: '/' })
            return response(200, { accessToken: `fixture-web-at-${server.refreshCalls}`, csrfToken: 'fixture-new-csrf', expiresIn: 3600 })
          }
          return response(server.infoStatus || 200, { status: 'Active', idp: server.providerOverride || f.state.account.credentials.provider, email: 'fixture@example.test', userId: server.mismatch ? 'fixture-other-user' : 'fixture-user' })
        }
      } })
    const run = { context, page: await context.newPage(), browser, pid: 1, close: async () => {
      server.closeCalls++
      if (options.waitClose) await options.waitClose
      profiles.set(profile, [...jar.entries()])
      browser.emit('disconnected')
    } }
    runs.push(run)
    return run
  }
  const web = new KiroWebBrowser({ directory: path.join(f.directory, 'web'), account: id => id === f.state.account.id ? f.state.account : undefined,
    coordinator: f.coordinator, encrypt: protect, decrypt: unprotect, proxy: () => undefined, launcher })
  return { web, server, launches, routes, profiles, pages, runs }
}

for (const provider of ['Github', 'Google']) test(`${provider}: Web bootstrap rotates shared RT, preserves manager AT, reuses window and persists encrypted identity`, async () => {
  const f = await fixture({ provider }), mock = fakeBrowser(f)
  const result = await mock.web.open('fixture-account')
  assert.equal(result.success, true)
  assert.equal(f.state.account.credentials.refreshToken, 'fixture-rt-1')
  assert.equal(f.state.account.credentials.accessToken, 'fixture-manager-at')
  assert.equal((await mock.web.open('fixture-account')).reused, true)
  assert.equal(mock.launches.length, 1)
  const interceptor = mock.routes.get('https://app.kiro.dev/service/KiroWebPortalService/operation/RefreshToken')
  const returned = []
  const route = () => ({ request: () => ({ method: () => 'POST', headers: () => ({}), frame: () => ({ url: () => 'https://app.kiro.dev/home', page: () => mock.pages[0] }) }),
    fulfill: async value => returned.push(value) })
  await Promise.all([interceptor(route()), interceptor(route())])
  assert.equal(mock.server.refreshCalls, 2, 'automatic concurrent refreshes share a single task')
  assert.equal(returned.length, 2); assert.ok(returned.every(r => r.status === 200))
  assert.equal(f.state.account.credentials.refreshToken, 'fixture-rt-2')
  const bindingFile = path.join(f.directory, 'web/state', `${tokenHash('fixture-account')}.binding.enc`)
  const binding = await fs.readFile(bindingFile)
  assert.equal(binding.includes(Buffer.from('fixture-user')), false)
  assert.equal(JSON.parse(unprotect(binding)).userId, 'fixture-user')
  assert.equal(JSON.parse(unprotect(binding)).provider, provider)
  await mock.web.shutdown()
  assert.equal(mock.server.closeCalls, 1, 'synchronous disconnect must not reenter close')
})

test('Google identity cannot be accepted as Github and unsupported providers cannot launch', async () => {
  const f = await fixture({ provider: 'Google' }), mock = fakeBrowser(f)
  mock.server.providerOverride = 'Github'
  const result = await mock.web.open('fixture-account')
  assert.equal(result.success, false)
  assert.match(result.error, /身份校验失败/)
  assert.equal(f.state.account.credentials.refreshToken, 'fixture-rt-0')
  await mock.web.shutdown()
  const other = await fixture({ provider: 'BuilderId' }), blocked = fakeBrowser(other)
  assert.equal((await blocked.web.open('fixture-account')).success, false)
  assert.equal(blocked.launches.length, 0)
  await blocked.web.shutdown()
})

test('Web renewal propagates network errors, rate limits, and credential rejection distinctly', async () => {
  const f = await fixture(), mock = fakeBrowser(f)
  assert.equal((await mock.web.open(f.state.account.id)).success, true)
  const original = { ...f.state.account.credentials }
  const intercept = mock.routes.get('https://app.kiro.dev/service/KiroWebPortalService/operation/RefreshToken')
  const renew = async () => {
    let outcome
    await intercept({
      request: () => ({ method: () => 'POST', headers: () => ({}),
        frame: () => ({ url: () => 'https://app.kiro.dev/home', page: () => mock.pages[0] }) }),
      abort: async reason => { outcome = reason },
      fulfill: async result => { outcome = result.status }
    })
    return outcome
  }
  mock.server.refreshError = Error('fixture timeout')
  assert.equal(await renew(), 'failed')
  mock.server.refreshError = undefined
  for (const status of [429, 503, 401, 403]) {
    mock.server.refreshStatus = status
    assert.equal(await renew(), status)
    assert.deepEqual(f.state.account.credentials, original)
  }
  mock.server.refreshStatus = undefined
  assert.equal(await renew(), 200)
  assert.equal(f.state.account.credentials.accessToken, original.accessToken)
  await mock.web.shutdown()
})

test('a temporary user-info failure on reopen preserves the authenticated browser profile', async () => {
  const f = await fixture(), mock = fakeBrowser(f)
  assert.equal((await mock.web.open(f.state.account.id)).success, true)
  await mock.web.shutdown()
  const reopened = fakeBrowser(f, { profiles: mock.profiles })
  reopened.server.infoStatus = 503
  const failed = await reopened.web.open(f.state.account.id)
  assert.equal(failed.success, false)
  assert.match(failed.error, /503/)
  reopened.server.infoStatus = 200
  assert.deepEqual(await reopened.web.open(f.state.account.id), { success: true, reused: true })
  assert.equal(reopened.server.refreshCalls, 0)
  await reopened.web.shutdown()
})

test('double click shares startup; separate profile IDs remain path-safe', async () => {
  const f = await fixture(); let release
  const mock = fakeBrowser(f, { waitLaunch: new Promise(resolve => { release = resolve }) })
  const first = mock.web.open('fixture-account'), second = mock.web.open('fixture-account')
  release()
  assert.equal((await first).success, true); assert.equal((await second).reused, true)
  assert.equal(mock.launches.length, 1)
  assert.equal(path.basename(mock.launches[0]), tokenHash('fixture-account'))
  assert.notEqual(tokenHash('fixture-account'), tokenHash('another-account'))
  await mock.web.shutdown()
})

test('closing the last tab releases Chrome and concurrent opens wait for the Profile', async () => {
  const f = await fixture()
  let release
  const mock = fakeBrowser(f, { waitClose: new Promise(resolve => { release = resolve }) })
  const open = () => mock.web.open(f.state.account.id)
  assert.equal((await open()).success, true)
  await mock.pages[0].close()
  assert.equal(mock.server.closeCalls, 1, 'Chrome can remain connected without tabs')
  const reopening = Promise.all([open(), open()])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(mock.launches.length, 1)
  release()
  assert.ok((await reopening).every(result => result.success && result.reused))
  assert.deepEqual(mock.launches, [mock.launches[0], mock.launches[0]])
  assert.equal(mock.server.refreshCalls, 1)
  await mock.web.shutdown()
})

test('a lost Kiro tab is restored once without closing other tabs or refreshing a valid login', async () => {
  const f = await fixture(), mock = fakeBrowser(f)
  const open = () => mock.web.open(f.state.account.id)
  assert.equal((await open()).success, true)
  const other = await mock.runs[0].context.newPage()
  await mock.pages[0].close()
  assert.ok((await Promise.all([open(), open()])).every(result => result.success && result.reused))
  assert.equal(mock.pages.length, 3)
  assert.equal(mock.pages[2].urls.at(-1), 'https://app.kiro.dev/home')
  assert.equal(other.isClosed(), false)
  assert.equal(mock.launches.length, 1)
  assert.equal(mock.server.closeCalls, 0)
  assert.equal(mock.server.refreshCalls, 1)
  await mock.pages[2].close()
  await other.close()
  assert.equal(mock.server.closeCalls, 1, 'also watches tabs added after launch')
  await mock.web.shutdown()
})

for (const failure of ['disconnected', 'focus failed']) test(`stale browser recovers on the same click: ${failure}`, async () => {
  const f = await fixture(), mock = fakeBrowser(f)
  const open = () => mock.web.open(f.state.account.id)
  assert.equal((await open()).success, true)
  if (failure === 'disconnected') mock.runs[0].browser.isConnected = () => false
  else mock.pages[0].bringToFront = async () => { throw Error('target closed during focus') }
  assert.deepEqual(await open(), { success: true, reused: true })
  assert.equal(mock.server.closeCalls, 1)
  assert.equal(mock.launches.length, 2)
  assert.equal(mock.server.refreshCalls, 1)
  await mock.web.shutdown()
})

test('shutdown during disconnect cleanup prevents reopening', async () => {
  const f = await fixture(), mock = fakeBrowser(f)
  assert.equal((await mock.web.open(f.state.account.id)).success, true)
  mock.runs[0].browser.emit('disconnected')
  const pending = mock.web.open(f.state.account.id)
  await mock.web.shutdown()
  assert.deepEqual(await pending, { success: false, error: '应用正在退出' })
  assert.equal(mock.launches.length, 1)
  assert.equal(mock.server.closeCalls, 1)
})

test('a failed close keeps the Profile reserved and a later click can retry cleanup', async () => {
  const f = await fixture(), mock = fakeBrowser(f)
  const open = () => mock.web.open(f.state.account.id)
  assert.equal((await open()).success, true)
  const run = mock.runs[0]
  const close = run.close
  run.close = async () => { throw Error('still running') }
  run.browser.emit('disconnected')
  assert.equal((await open()).success, false)
  assert.equal(mock.launches.length, 1)
  run.close = close
  assert.deepEqual(await open(), { success: true, reused: true })
  assert.equal(mock.server.closeCalls, 1)
  assert.equal(mock.launches.length, 2)
  await mock.web.shutdown()
})

test('refresh interceptor rejects foreign frames and removes its private marker', async () => {
  const f = await fixture(), mock = fakeBrowser(f)
  assert.equal((await mock.web.open('fixture-account')).success, true)
  const intercept = mock.routes.get('https://app.kiro.dev/service/KiroWebPortalService/operation/RefreshToken')
  let aborted = 0, continued
  const base = { abort: async () => { aborted++ }, continue: async value => { continued = value },
    fulfill: async () => assert.fail('request must not be fulfilled') }
  await intercept({ ...base, request: () => ({ method: () => 'POST', headers: () => ({}),
    frame: () => ({ url: () => 'https://untrusted.example.test/' }) }) })
  assert.equal(aborted, 1)
  await intercept({ ...base, request: () => ({ method: () => 'POST',
    headers: () => ({ 'x-kiro-manager-internal': mock.server.internalNonce, accept: 'application/cbor' }),
    frame: () => ({ url: () => 'https://app.kiro.dev/home' }) }) })
  assert.deepEqual(continued.headers, { accept: 'application/cbor' })
  assert.equal(mock.server.refreshCalls, 1)
  await mock.web.shutdown()
})

test('identity mismatch never opens home and preserves rotated credentials for recovery', async () => {
  const f = await fixture(), mock = fakeBrowser(f)
  mock.server.mismatch = true
  const result = await mock.web.open('fixture-account')
  assert.equal(result.success, false); assert.match(result.error, /身份校验失败/)
  assert.equal(f.state.account.credentials.refreshToken, 'fixture-rt-0')
  const recovery = JSON.parse(unprotect(await fs.readFile(path.join(f.directory, 'web/state', `${tokenHash('fixture-account')}.recovery.enc`))))
  assert.equal(recovery.cookies.find(c => c.name === 'RefreshToken').value, 'fixture-rt-1')
  assert.equal((await mock.web.open('missing')).success, false)
  await mock.web.shutdown()
})

test('running-IDE guard is surfaced without sending a refresh or leaking raw errors', async () => {
  const f = await fixture({ guard: async () => { throw new WebLoginError('fixture IDE is active') } }), mock = fakeBrowser(f)
  const result = await mock.web.open('fixture-account')
  assert.equal(result.success, false); assert.match(result.error, /fixture IDE is active/)
  assert.equal(mock.server.refreshCalls, 0)
  await mock.web.shutdown()
})

if (process.env.KIRO_WEB_TEST_CHROME === '1' && process.platform === 'win32') {
  test('Windows Chrome: local control ignores HTTP_PROXY and reopens a closed window', async t => {
    const f = await fixture()
    const seed = fakeBrowser(f)
    assert.equal((await seed.web.open(f.state.account.id)).success, true)
    await seed.web.shutdown()
    f.dependencies.beforeWebRefresh = async () => assert.fail('valid binding should be reused')

    // A second HTTP lookup by Playwright would hit this unreachable proxy.
    const proxy = 'http://127.0.0.1:1'
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']) {
      const saved = process.env[key]
      process.env[key] = key === 'NO_PROXY' ? '' : proxy
      t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved })
    }
    const runs = []
    const web = new KiroWebBrowser({
      directory: path.join(f.directory, 'web'), account: () => f.state.account,
      coordinator: f.coordinator, encrypt: protect, decrypt: unprotect, proxy: () => proxy,
      launcher: async (...args) => {
        const run = await launchKiroChrome(...args)
        runs.push(run)
        await run.context.route('**/*', route => {
          const url = new URL(route.request().url())
          if (url.origin !== 'https://app.kiro.dev') return route.abort()
          if (url.pathname.endsWith('/GetUserInfo')) return route.fulfill({
            contentType: 'application/cbor', body: Buffer.from(encode({ status: 'Active', idp: 'Github', userId: 'fixture-user' }))
          })
          return route.fulfill({ contentType: 'text/html', body: '<meta name="csrf-token" value="fixture-csrf">' })
        })
        return run
      }
    })
    t.after(async () => { await web.shutdown(); await Promise.all(runs.map(run => run.close())) })
    const open = () => web.open(f.state.account.id)
    const expected = { success: true, reused: true }
    assert.deepEqual(await open(), expected)
    const other = await runs[0].context.newPage()
    await runs[0].page.close()
    assert.deepEqual(await open(), expected)
    assert.equal(other.isClosed(), false)
    assert.equal(runs.length, 1)
    await other.close()
    await runs[0].page.close()
    assert.deepEqual(await open(), expected)
    assert.equal(runs.length, 2)
    assert.equal(runs[0].browser.isConnected(), false)
    assert.equal(runs[1].page.url(), 'https://app.kiro.dev/home')
  })
}

test.after(async () => {
  const absolute = path.resolve(temporary)
  assert.ok(absolute.startsWith(path.resolve(cacheRoot) + path.sep))
  assert.ok(path.basename(absolute).startsWith('kiro-web-test-'))
  await fs.rm(absolute, { recursive: true, force: true })
})
