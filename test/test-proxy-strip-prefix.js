'use strict';

// stripPrefix：Proxy 与 ProxyNoAgent 转发时去掉后端 path 前缀，保留查询串与末尾 /；
// rewrite 拿到的是去掉前缀之后的路径；参数路由不支持，启动告警并原样转发。
// 下游 h1 与 h2 两条取路径的分支都覆盖。
// 用法: node test/test-proxy-strip-prefix.js

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const http2 = require('node:http2');
const Topbit = require('../src/topbit.js');
const { Proxy, ProxyNoAgent } = Topbit.extensions;

const KEY = path.join(__dirname, '../demo/cert/localhost-privkey.pem');
const CERT = path.join(__dirname, '../demo/cert/localhost-cert.pem');

// 端口固定在 28980–28989：位于系统临时端口范围（32768+）之外，且不与其他测试文件重叠
const PORT = { Proxy: 28980, ProxyNoAgent: 28981, H2: 28982 };
const BK = { STRIP: 28984, KEEP: 28985, RW: 28986, ARGS: 28987, ROOT: 28988 };

const servers = [];
for (const [name, port] of Object.entries(BK)) {
  servers.push(http.createServer((q, r) => r.end(`${name}:${q.url}`)).listen(port, '127.0.0.1'));
}

// 捕获构造期告警
const warnings = [];
const origError = console.error;
console.error = (...a) => { warnings.push(a.join(' ')); };

// 每个代理实例各自记录 rewrite 收到的路径
function makeConfig(seen) {
  const u = p => `http://127.0.0.1:${p}`;
  return {
    'a.com': [
      { path: '/local', url: u(BK.STRIP), stripPrefix: true },
      { path: '/keep', url: u(BK.KEEP) },
      { path: '/rw', url: u(BK.RW), stripPrefix: true, rewrite: (c, p) => { seen.push(p); return '/v1' + p; } },
      { path: '/u/:id', url: u(BK.ARGS), stripPrefix: true }
    ],
    'b.com': [{ path: '/', url: u(BK.ROOT), stripPrefix: true }]
  };
}

const seen = { Proxy: [], ProxyNoAgent: [], H2: [] };
const apps = [];

for (const [name, Cls] of [['Proxy', Proxy], ['ProxyNoAgent', ProxyNoAgent]]) {
  const app = new Topbit({ debug: false, parseBody: false });
  new Cls({ port: PORT[name], config: makeConfig(seen[name]) }).init(app);
  apps.push(app.run(PORT[name], '127.0.0.1').server);
}

const hasCert = fs.existsSync(KEY) && fs.existsSync(CERT);
if (hasCert) {
  const app = new Topbit({ debug: false, parseBody: false, http2: true, key: KEY, cert: CERT });
  new Proxy({ port: PORT.H2, config: makeConfig(seen.H2) }).init(app);
  apps.push(app.run(PORT.H2, '127.0.0.1').server);
}

console.error = origError;

// [请求路径, host, 期望后端收到的内容]
const CASES = [
  ['/local/x/y?a=1&b=2', 'a.com', 'STRIP:/x/y?a=1&b=2'],
  ['/local', 'a.com', 'STRIP:/'],
  ['/local/', 'a.com', 'STRIP:/'],
  ['/local?q=1', 'a.com', 'STRIP:/?q=1'],
  ['/local/x/', 'a.com', 'STRIP:/x/'],
  ['/local/x/?q=1', 'a.com', 'STRIP:/x/?q=1'],
  ['/keep/x?a=1', 'a.com', 'KEEP:/keep/x?a=1'],
  ['/rw/z?k=1', 'a.com', 'RW:/v1/z?k=1'],
  ['/u/5?t=1', 'a.com', 'ARGS:/u/5?t=1'],
  ['/x?a=1', 'b.com', 'ROOT:/x?a=1'],
];

function h1get(port, host, p) {
  return new Promise((rv, rj) => {
    http.get({ host: '127.0.0.1', port, path: p, headers: { host: `${host}:${port}` }, agent: false }, res => {
      let d = ''; res.on('data', x => d += x); res.on('end', () => rv(d));
    }).on('error', rj);
  });
}

function h2get(port, host, p) {
  return new Promise((rv, rj) => {
    const client = http2.connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
    client.on('error', rj);
    const st = client.request({ ':path': p, ':authority': `${host}:${port}` });
    let d = ''; st.on('data', x => d += x);
    st.on('end', () => { client.close(); rv(d); });
    st.on('error', rj);
  });
}

(async () => {
  let failed = 0;

  // 参数路由告警：两个 h1 实例 + 可选的 h2 实例各一次
  const argWarn = warnings.filter(w => w.includes('stripPrefix 不支持参数路由')).length;
  try {
    assert.strictEqual(argWarn, hasCert ? 3 : 2);
    console.log(`PASS 参数路由配置 stripPrefix 时告警（${argWarn} 次）`);
  } catch (e) { failed++; console.log('FAIL 参数路由告警', e.message, warnings); }

  const runs = [['Proxy', h1get], ['ProxyNoAgent', h1get]];
  if (hasCert) runs.push(['H2', h2get]);
  else console.log('SKIP 下游 h2：缺少 demo/cert 证书');

  for (const [name, get] of runs) {
    for (const [p, host, want] of CASES) {
      try {
        const got = await get(PORT[name], host, p);
        assert.strictEqual(got, want);
        console.log(`PASS [${name}] ${host}${p} → ${want}`);
      } catch (e) { failed++; console.log(`FAIL [${name}] ${host}${p}`, e.message); }
    }

    try {
      assert.deepStrictEqual(seen[name], ['/z?k=1']);
      console.log(`PASS [${name}] rewrite 收到去掉前缀之后的路径`);
    } catch (e) { failed++; console.log(`FAIL [${name}] rewrite 入参`, e.message); }
  }

  for (const s of [...servers, ...apps]) s.close();
  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
})();
