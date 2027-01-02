jest.mock('../kubernetes');
jest.mock('http-proxy');

const { EventEmitter } = require('node:events');
const { advanceBy, advanceTo, clear } = require('jest-date-mock');
const request = require('supertest');
const { __mockProxy } = require('http-proxy');

const app = require('../app');
const { get } = require('../config');
const {
  attachUpgradeHandler,
  evictConnectionCache,
  clearConnectionCache,
  pruneConnectionCache,
  connectionCache,
} = require('./proxy');
const {
  getJuiceShopInstanceForTeamname,
  updateLastRequestTimestampForTeam,
  recordSolvedChallengeForTeam,
  deleteNamespaceForTeam,
  deletePodForTeam,
  deleteChallenge74SecretForTeam,
} = require('../kubernetes');

afterAll(async () => {
  await new Promise((resolve) => setTimeout(() => resolve(), 500)); // avoid jest open handle error
});

beforeEach(() => {
  clear();
  getJuiceShopInstanceForTeamname.mockClear();
  updateLastRequestTimestampForTeam.mockClear();
  recordSolvedChallengeForTeam.mockClear();
  __mockProxy.web.mockClear();
  __mockProxy.ws.mockClear();
});

test('/balancer/ should return the balancer ui', async () => {
  await request(app)
    .get('/balancer/')
    // if this returns a 302 locally this is likely caused by not having the frontend compiled. run `npm run build` in `wrongsecrets-balancer/ui`
    .expect(200)
    .expect('Content-Type', /text\/html/);
});

test('should proxy requests going to JuiceShop when they got a team cookie', async () => {
  await request(app)
    .get('/rest/admin/application-version')
    .set('Cookie', ['balancer=t-team42'])
    .send()
    .expect(200)
    .expect('proxied');
});

test('records a challenge when its submission response contains the correct-answer marker', async () => {
  await request(app)
    .post('/challenge/challenge-7?action=submit')
    .set('Cookie', ['balancer=t-team-score-test'])
    .type('form')
    .send({ solution: 'answer' })
    .expect(200)
    .expect('proxied');

  const proxiedReq = __mockProxy.web.mock.calls[0][0];
  const upstreamRequest = {
    setHeader: jest.fn(),
    getHeader: jest.fn().mockReturnValue('application/x-www-form-urlencoded'),
    write: jest.fn(),
  };
  __mockProxy.emit('proxyReq', upstreamRequest, proxiedReq);
  expect(upstreamRequest.setHeader).toHaveBeenCalledWith('accept-encoding', 'identity');

  const proxyResponse = new EventEmitter();
  proxyResponse.statusCode = 200;
  proxyResponse.headers = {};
  __mockProxy.emit('proxyRes', proxyResponse, proxiedReq);
  proxyResponse.emit('data', Buffer.from('<div>Your answer is cor'));
  proxyResponse.emit('data', Buffer.from('rect!</div>'));

  expect(recordSolvedChallengeForTeam).toHaveBeenCalledWith('team-score-test', 'challenge7', 4);
});

test('extracts challenge difficulty stars from response body and passes to recordSolvedChallengeForTeam', async () => {
  await request(app)
    .post('/challenge/challenge-18?action=submit')
    .set('Cookie', ['balancer=t-team-stars-test'])
    .type('form')
    .send({ solution: 'secret-answer' })
    .expect(200);

  const proxiedReq = __mockProxy.web.mock.calls[0][0];
  const proxyResponse = new EventEmitter();
  proxyResponse.statusCode = 200;
  proxyResponse.headers = {};
  __mockProxy.emit('proxyRes', proxyResponse, proxiedReq);
  proxyResponse.emit(
    'data',
    Buffer.from(
      '<p class="h1"><span data-cy="challenge-title">Challenge 18</span> <span>☆☆☆☆☆</span></p>'
    )
  );
  proxyResponse.emit('data', Buffer.from('<div>Your answer is correct!</div>'));

  expect(recordSolvedChallengeForTeam).toHaveBeenCalledWith('team-stars-test', 'challenge18', 5);
});

test('extractDifficultyFromBody extracts star counts and JSON correctly', () => {
  const { extractDifficultyFromBody } = require('./proxy');
  expect(extractDifficultyFromBody('<span>☆☆☆☆</span>', 'challenge7')).toBe(4);
  expect(
    extractDifficultyFromBody(
      '<span data-cy="challenge-title">Challenge 0</span> <span>☆</span>',
      'challenge0'
    )
  ).toBe(1);
  expect(extractDifficultyFromBody('<p class="h1"><span>★★★</span></p>', 'challenge3')).toBe(3);
  expect(extractDifficultyFromBody('{"difficulty": 5}', 'challenge18')).toBe(5);
  expect(extractDifficultyFromBody('<div>no stars</div>', 'challenge7')).toBe(4);
  expect(extractDifficultyFromBody('<div>no stars</div>', 'unknown')).toBe(1);
});

test('does not record a challenge for an incorrect submission response', async () => {
  await request(app)
    .post('/challenge/challenge-7?action=submit')
    .set('Cookie', ['balancer=t-team-score-incorrect'])
    .type('form')
    .send({ solution: 'wrong' })
    .expect(200);

  const proxiedReq = __mockProxy.web.mock.calls[0][0];
  const proxyResponse = new EventEmitter();
  proxyResponse.statusCode = 200;
  proxyResponse.headers = {};
  __mockProxy.emit('proxyRes', proxyResponse, proxiedReq);
  proxyResponse.emit('data', Buffer.from('Your answer is incorrect, try harder ;-)'));

  expect(recordSolvedChallengeForTeam).not.toHaveBeenCalled();
});

test("should redirect to /balancer/ when requests don't have a team cookie", async () => {
  await request(app)
    .get('/rest/admin/application-version')
    .send()
    .expect(302)
    .then((res) => {
      expect(res.header.location).toBe('/balancer/');
    });
});

test('should set the last-connect timestamp when a new team gets proxied the first time', async () => {
  advanceTo(new Date(1555555555555));

  await request(app)
    .get('/rest/admin/application-version')
    .set('Cookie', ['balancer=t-team-last-connect-test'])
    .send()
    .expect(200)
    .expect('proxied');

  expect(updateLastRequestTimestampForTeam).toHaveBeenCalledWith('team-last-connect-test');
});

test('should update the last-connect timestamp on requests at most every 10sec', async () => {
  advanceTo(new Date(1000000000000));

  await request(app)
    .get('/rest/admin/application-version')
    .set('Cookie', ['balancer=t-team-update-last-connect-test'])
    .send()
    .expect(200)
    .expect('proxied');

  expect(updateLastRequestTimestampForTeam).toHaveBeenCalledWith('team-update-last-connect-test');

  updateLastRequestTimestampForTeam.mockClear();

  await request(app)
    .get('/rest/admin/application-version')
    .set('Cookie', ['balancer=t-team-update-last-connect-test'])
    .send()
    .expect(200)
    .expect('proxied');

  expect(updateLastRequestTimestampForTeam).not.toHaveBeenCalled();

  // Wait for >10s
  advanceBy(10 * 1000 + 1);

  await request(app)
    .get('/rest/admin/application-version')
    .set('Cookie', ['balancer=t-team-update-last-connect-test'])
    .send()
    .expect(200)
    .expect('proxied');

  expect(updateLastRequestTimestampForTeam).toHaveBeenCalledWith('team-update-last-connect-test');
});

test('should only call getJuiceShopInstanceForTeamname on requests at most every 10sec', async () => {
  advanceTo(new Date(1000000000000));

  await request(app)
    .get('/rest/admin/application-version')
    .set('Cookie', ['balancer=t-team-get-instance-test'])
    .send()
    .expect(200);

  expect(getJuiceShopInstanceForTeamname).toHaveBeenCalled();

  getJuiceShopInstanceForTeamname.mockClear();

  await request(app)
    .get('/rest/admin/application-version')
    .set('Cookie', ['balancer=t-team-get-instance-test'])
    .send()
    .expect(200)
    .expect('proxied');

  expect(getJuiceShopInstanceForTeamname).not.toHaveBeenCalled();

  // Wait for >10s
  advanceBy(10 * 1000 + 1);

  await request(app)
    .get('/rest/admin/application-version')
    .set('Cookie', ['balancer=t-team-get-instance-test'])
    .send()
    .expect(200)
    .expect('proxied');

  expect(getJuiceShopInstanceForTeamname).toHaveBeenCalled();
});

test('should redirect to /balancer/ when the instance is currently restarting', async () => {
  getJuiceShopInstanceForTeamname.mockReturnValue({ readyReplicas: 0 });

  await request(app)
    .get('/rest/admin/application-version')
    .set('Cookie', ['balancer=t-restarting-instance'])
    .send()
    .expect(302)
    .then((res) => {
      expect(res.header.location).toBe(
        '/balancer/?msg=instance-restarting&teamname=restarting-instance'
      );
    });
});

test('should redirect to /balancer/ when the instance is not existing', async () => {
  getJuiceShopInstanceForTeamname.mockImplementation(() => {
    throw new Error();
  });

  await request(app)
    .get('/rest/admin/application-version')
    .set('Cookie', ['balancer=t-missing-instance'])
    .send()
    .expect(302)
    .then((res) => {
      expect(res.header.location).toBe(
        '/balancer/?msg=instance-not-found&teamname=missing-instance'
      );
    });
});

test('should reject admin actions for malformed team names', async () => {
  await request(app)
    .post('/balancer/admin/teams/TEAM/restart')
    .set('Cookie', [`${get('cookieParser.cookieName')}=t-${get('admin.username')}`])
    .expect(400);
});

test('should rewrite /balancer/mcp to /mcp before proxying', async () => {
  __mockProxy.web.mockClear();

  await request(app).post('/balancer/mcp').set('Cookie', ['balancer=t-team42']).send().expect(200);

  expect(__mockProxy.web).toHaveBeenCalledTimes(1);
  const proxiedReq = __mockProxy.web.mock.calls[0][0];
  const target = __mockProxy.web.mock.calls[0][2];

  expect(proxiedReq.url).toBe('/mcp');
  expect(target.target).toBe('http://t-team42-wrongsecrets.t-team42.svc:8090');
});

test('should forward json body for /balancer/mcp requests', async () => {
  __mockProxy.web.mockClear();

  const payload = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

  await request(app)
    .post('/balancer/mcp')
    .set('Cookie', ['balancer=t-team42'])
    .send(payload)
    .expect(200);

  const proxiedReq = __mockProxy.web.mock.calls[0][0];
  expect(proxiedReq.body).toEqual(payload);
});

test('should attach websocket upgrade handler only once', () => {
  const listeners = {};
  const server = {
    on: jest.fn((event, handler) => {
      listeners[event] = handler;
    }),
  };

  attachUpgradeHandler(server);
  attachUpgradeHandler(server);

  expect(server.on).toHaveBeenCalledTimes(1);
  expect(listeners.upgrade).toBeDefined();
});

test('should proxy /websockets upgrades to virtualdesktop with valid team cookie', () => {
  const listeners = {};
  const server = {
    on: jest.fn((event, handler) => {
      listeners[event] = handler;
    }),
  };

  attachUpgradeHandler(server);

  const socket = { destroy: jest.fn() };
  const req = {
    url: '/websockets',
    headers: {
      cookie: 'balancer=t-team42',
    },
  };
  const head = Buffer.from('');

  listeners.upgrade(req, socket, head);

  expect(socket.destroy).not.toHaveBeenCalled();
  expect(__mockProxy.ws).toHaveBeenCalledTimes(1);
  expect(__mockProxy.ws).toHaveBeenCalledWith(req, socket, head, {
    target: 'ws://t-team42-virtualdesktop.t-team42.svc:8080',
    ws: true,
  });
});

test('should proxy /socket.io upgrades to virtualdesktop with valid team cookie', () => {
  const listeners = {};
  const server = {
    on: jest.fn((event, handler) => {
      listeners[event] = handler;
    }),
  };

  attachUpgradeHandler(server);

  const socket = { destroy: jest.fn() };
  const req = {
    url: '/socket.io/?EIO=4&transport=websocket',
    headers: {
      cookie: 'balancer=t-team42',
    },
  };
  const head = Buffer.from('');

  listeners.upgrade(req, socket, head);

  expect(socket.destroy).not.toHaveBeenCalled();
  expect(__mockProxy.ws).toHaveBeenCalledTimes(1);
  expect(__mockProxy.ws).toHaveBeenCalledWith(req, socket, head, {
    target: 'ws://t-team42-virtualdesktop.t-team42.svc:8080',
    ws: true,
  });
});

test('should proxy websocket upgrade when desktop referer is present', () => {
  const listeners = {};
  const server = {
    on: jest.fn((event, handler) => {
      listeners[event] = handler;
    }),
  };

  attachUpgradeHandler(server);

  const socket = { destroy: jest.fn() };
  const req = {
    url: '/unlisted-websocket-route',
    headers: {
      cookie: 'balancer=t-team42',
      referer: 'http://localhost:3000/?desktop',
    },
  };

  listeners.upgrade(req, socket, Buffer.from(''));

  expect(socket.destroy).not.toHaveBeenCalled();
  expect(__mockProxy.ws).toHaveBeenCalledTimes(1);
});

test('should destroy socket for unsupported websocket upgrade paths', () => {
  const listeners = {};
  const server = {
    on: jest.fn((event, handler) => {
      listeners[event] = handler;
    }),
  };

  attachUpgradeHandler(server);

  const socket = { destroy: jest.fn() };
  const req = {
    url: '/unsupported-path',
    headers: {
      cookie: 'balancer=t-team42',
    },
  };

  listeners.upgrade(req, socket, Buffer.from(''));

  expect(socket.destroy).toHaveBeenCalledTimes(1);
  expect(__mockProxy.ws).not.toHaveBeenCalled();
});

describe('connectionCache eviction and bounded lifecycle', () => {
  beforeEach(() => {
    clearConnectionCache();
  });

  test('evictConnectionCache deletes specific team entry', () => {
    connectionCache.set('team-alpha', Date.now());
    connectionCache.set('team-beta', Date.now());

    evictConnectionCache('team-alpha');

    expect(connectionCache.has('team-alpha')).toBe(false);
    expect(connectionCache.has('team-beta')).toBe(true);
  });

  test('clearConnectionCache empties the entire cache', () => {
    connectionCache.set('team-alpha', Date.now());
    connectionCache.set('team-beta', Date.now());

    clearConnectionCache();

    expect(connectionCache.size).toBe(0);
  });

  test('pruneConnectionCache removes entries older than TTL', () => {
    const now = 1000000;
    connectionCache.set('team-stale', now - 70000);
    connectionCache.set('team-fresh', now - 10000);

    pruneConnectionCache(now);

    expect(connectionCache.has('team-stale')).toBe(false);
    expect(connectionCache.has('team-fresh')).toBe(true);
  });

  test('evicts cache entry when instance readiness check fails', async () => {
    connectionCache.set('team-failing', Date.now() - 20000);
    getJuiceShopInstanceForTeamname.mockRejectedValue(new Error('Instance not found'));

    await request(app)
      .get('/rest/admin/application-version')
      .set('Cookie', ['balancer=t-team-failing'])
      .send()
      .expect(302);

    expect(connectionCache.has('team-failing')).toBe(false);
  });

  test('admin instance deletion evicts team from connection cache', async () => {
    connectionCache.set('team-to-delete', Date.now());
    deleteNamespaceForTeam.mockResolvedValue();

    await request(app)
      .delete('/balancer/admin/teams/team-to-delete/delete')
      .set('Cookie', [`balancer=t-${get('admin.username')}`])
      .send()
      .expect(200);

    expect(connectionCache.has('team-to-delete')).toBe(false);
  });

  test('admin challenge 74 restart evicts team from connection cache', async () => {
    connectionCache.set('team-c74', Date.now());
    deletePodForTeam.mockResolvedValue();

    await request(app)
      .post('/balancer/admin/teams/team-c74/restartchallenge74')
      .set('Cookie', [`balancer=t-${get('admin.username')}`])
      .send()
      .expect(200);

    expect(connectionCache.has('team-c74')).toBe(false);
    expect(deletePodForTeam).toHaveBeenCalledWith('team-c74');
  });

  test('admin challenge 74 container restart endpoint evicts team from connection cache', async () => {
    connectionCache.set('team-c74-c', Date.now());
    deletePodForTeam.mockResolvedValue();

    await request(app)
      .post('/balancer/admin/teams/team-c74-c/restartchallenge74container')
      .set('Cookie', [`balancer=t-${get('admin.username')}`])
      .send()
      .expect(200);

    expect(connectionCache.has('team-c74-c')).toBe(false);
    expect(deletePodForTeam).toHaveBeenCalledWith('team-c74-c');
  });

  test('admin challenge 74 secret deletion evicts team from connection cache', async () => {
    connectionCache.set('team-c74-secret', Date.now());
    deleteChallenge74SecretForTeam.mockResolvedValue();

    await request(app)
      .delete('/balancer/admin/teams/team-c74-secret/deletechallenge74')
      .set('Cookie', [`balancer=t-${get('admin.username')}`])
      .send()
      .expect(200);

    expect(connectionCache.has('team-c74-secret')).toBe(false);
    expect(deleteChallenge74SecretForTeam).toHaveBeenCalledWith('team-c74-secret');
  });
});

describe('proxy error handling', () => {
  test.each([
    ['ECONNREFUSED', 503, 'Service Unavailable'],
    ['ENOTFOUND', 503, 'Service Unavailable'],
    ['EHOSTUNREACH', 503, 'Service Unavailable'],
    ['ETIMEDOUT', 504, 'Gateway Timeout'],
    ['ESOCKETTIMEDOUT', 504, 'Gateway Timeout'],
    ['ECONNRESET', 502, 'Bad Gateway'],
    ['EPIPE', 502, 'Bad Gateway'],
    ['UNKNOWN_ERR', 500, 'Internal Server Error'],
  ])('proxy.on("error") maps %s to HTTP %i (%s)', (code, expectedStatus, expectedMessage) => {
    const res = {
      headersSent: false,
      writableEnded: false,
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      end: jest.fn(),
    };
    const err = Object.assign(new Error(`proxy error ${code}`), { code });

    __mockProxy.emit('error', err, { method: 'GET', path: '/api/challenges' }, res);

    expect(res.status).toHaveBeenCalledWith(expectedStatus);
    expect(res.json).toHaveBeenCalledWith({ message: expectedMessage });
  });

  test('proxy.on("error") destroys raw socket on WebSocket upgrade failure', () => {
    const server = new EventEmitter();
    attachUpgradeHandler(server);

    const socket = { destroy: jest.fn() };
    const req = {
      method: 'GET',
      url: '/websockets',
      headers: { cookie: 'balancer=t-team42', upgrade: 'websocket' },
    };

    server.emit('upgrade', req, socket, Buffer.alloc(0));
    expect(__mockProxy.ws).toHaveBeenCalledTimes(1);

    const err = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    __mockProxy.emit('error', err, req, socket);

    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });

  test('proxy.web error callback returns mapped HTTP error instead of hanging', async () => {
    clearConnectionCache();
    getJuiceShopInstanceForTeamname.mockResolvedValueOnce({ readyReplicas: 1 });
    __mockProxy.web.mockImplementationOnce((req, res, target, cb) => {
      cb(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    });

    await request(app)
      .get('/rest/admin/application-version')
      .set('Cookie', ['balancer=t-team42'])
      .send()
      .expect(503, { message: 'Service Unavailable' });
  });

  test('handleUpgradeRequest destroys socket and does not throw when proxy.ws throws synchronously', () => {
    const server = new EventEmitter();
    attachUpgradeHandler(server);
    const socket = { destroy: jest.fn() };
    const req = {
      method: 'GET',
      url: '/websockets',
      headers: { cookie: 'balancer=t-team42', upgrade: 'websocket' },
    };

    __mockProxy.ws.mockImplementationOnce(() => {
      throw new Error('synchronous ws upgrade failure');
    });

    expect(() => server.emit('upgrade', req, socket, Buffer.alloc(0))).not.toThrow();
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });

  test('handleUpgradeRequest safely rejects malformed upgrade URLs', () => {
    const server = new EventEmitter();
    attachUpgradeHandler(server);
    const socket = { destroy: jest.fn() };
    const req = {
      method: 'GET',
      url: 'http://[::1',
      headers: { cookie: 'balancer=t-team42', upgrade: 'websocket' },
    };

    expect(() => server.emit('upgrade', req, socket, Buffer.alloc(0))).not.toThrow();
    expect(__mockProxy.ws).not.toHaveBeenCalled();
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });

  test('proxy.on("error") safely logs AggregateError and ENOTFOUND errors without message', () => {
    const { logger } = require('../logger');
    const errorSpy = jest.spyOn(logger, 'error');
    const debugSpy = jest.spyOn(logger, 'debug');

    const res = {
      headersSent: false,
      writableEnded: false,
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      end: jest.fn(),
    };

    const aggregateErr = {
      message: '',
      errors: [new Error('IPv4 refused'), new Error('IPv6 refused')],
    };
    __mockProxy.emit('error', aggregateErr, { method: 'GET', path: '/api/test' }, res);
    expect(errorSpy).toHaveBeenCalledWith('IPv4 refused; IPv6 refused');
    expect(res.status).toHaveBeenCalledWith(500);

    __mockProxy.emit('error', { code: 'ENOTFOUND' }, { method: 'GET', path: '/api/test' }, null);
    expect(debugSpy).toHaveBeenCalledWith('ENOTFOUND');

    errorSpy.mockRestore();
    debugSpy.mockRestore();
  });
});
