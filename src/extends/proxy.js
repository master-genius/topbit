'use strict';

const urlparse = require('node:url');
const http = require('node:http');
const https = require('node:https');

const HTTP2_PSEUDO_HEADERS = Object.create(null)
HTTP2_PSEUDO_HEADERS[':method'] = true
HTTP2_PSEUDO_HEADERS[':path'] = true
HTTP2_PSEUDO_HEADERS[':scheme'] = true
HTTP2_PSEUDO_HEADERS[':authority'] = true

// RFC 7230 §6.1 定义的逐跳（hop-by-hop）头：只对单次连接有意义，
// 代理必须剥离，不得透传（Transfer-Encoding 等由当前连接层自行决定）
const HOP_BY_HOP_HEADERS = {
  'connection': true,
  'keep-alive': true,
  'proxy-authenticate': true,
  'proxy-authorization': true,
  'te': true,
  'trailer': true,
  'transfer-encoding': true,
  'upgrade': true,
  'proxy-connection': true // 非标准但广泛存在的事实逐跳头
}

// 解析 Connection 头列出的额外逐跳头。
// RFC 7230 §6.1：Connection 值中的每个 token 所指的头同样属于逐跳头。
// 值可能为字符串或数组（多同名头合并），统一处理。
function connectionTokens(value) {
  const tokens = Object.create(null)
  if (!value) return tokens

  const list = Array.isArray(value) ? value : [value]

  for (const item of list) {
    if (typeof item !== 'string') continue
    for (const name of item.split(',')) {
      const t = name.trim().toLowerCase()
      if (t) tokens[t] = true
    }
  }

  return tokens
}

// 配置里的头名统一转小写：h2 要求小写，h1 不区分大小写；否则 'X-Foo' 与客户端的
// 'x-foo' 在 h2 发送时会被当成同名头合并（"client, cfg"），而不是覆盖。
// h1 后端没有 :authority 伪头，写成 :authority 的配置等价于 host
function normalizeConfigHeaders(src, isReq) {
  const out = {}

  for (const h in src) {
    let k = h.toLowerCase()
    if (isReq && k === ':authority') k = 'host'
    out[k] = src[h]
  }

  return out
}

function cleanHeadersForHttp1(headers) {
  const h1Headers = Object.create(null)
  const extraHop = connectionTokens(headers.connection)

  for (const k in headers) {
    if (HTTP2_PSEUDO_HEADERS[k]) continue
    if (HOP_BY_HOP_HEADERS[k] || extraHop[k]) continue

    // Host 是「客户端 → 代理」这一跳的目标，不属于后端，默认不转发：
    // 缺省时 Node 按后端地址生成（与 nginx 的 $proxy_host 一致）。
    // 需要自定义时用后端配置 headers 的 host（或 :authority）覆盖。
    if (k === 'host') continue

    h1Headers[k] = headers[k]
  }

  return h1Headers
}

/**
 * stripPrefix：转发路径取路由给出的 * 部分，并保留原请求的查询串。
 * 路由匹配前会剥掉末尾的 /，starPath 因此不带它，按 c.path 补回。
 * @param {object} c 请求上下文
 * @param {string} url 原始请求路径（含查询串）
 */
function stripPrefixPath(c, url) {
  const star = (c.param && c.param.starPath) || ''
  let p = '/' + star

  if (star.length > 0 && c.path[c.path.length - 1] === '/') p += '/'

  const qi = url.indexOf('?')
  return qi < 0 ? p : p + url.substring(qi)
}

/**
 * {
 *    host : {}
 * }
 * {
 *    host : ''
 * }
 *
 * {
 *    host : [
 *      {}
 *    ]
 * }
 *
 */


// 后端错误码 → 网关状态码映射
// 超时（含自造的 ETIMEOUT）语义上是上游超时 → 504；
// 连接层面不可达（拒绝/复位/DNS/网络不可达）→ 502；
// 其余不确定错误保持 503。
const GATEWAY_TIMEOUT_CODES = {
  ETIMEOUT: true, ETIMEDOUT: true, ESOCKETTIMEDOUT: true
}

const BAD_GATEWAY_CODES = {
  ECONNREFUSED: true, ECONNRESET: true, EHOSTUNREACH: true, ENETUNREACH: true,
  ENOTFOUND: true, EAI_AGAIN: true, EPIPE: true, EPROTO: true,
  ERR_TLS_CERT_ALTNAME_INVALID: true, ERR_HTTP2_ERROR: true,
  ERR_HTTP2_SESSION_ERROR: true, ERR_HTTP2_GOAWAY_SESSION: true
}

function mapErrorStatus(err) {
  const code = err && err.code
  if (!code) return 503
  if (code === 'EMAXBODY') return 413
  if (GATEWAY_TIMEOUT_CODES[code]) return 504
  if (BAD_GATEWAY_CODES[code]) return 502
  return 503
}

/**
 * 生成 routepath 的降级候选序列，按最长前缀优先。
 * 路由表是所有 host 的 path 并集，路由匹配发生在中间件之前且不感知 Host，
 * 因此 c.routepath 是"全局最具体"，未必是"该 host 范围内最具体"——
 * 例如 a.com 声明 /api、b.com 只声明 /，请求 b.com/api/x 会命中 /api/*，
 * 而 hostProxy['b.com'] 里没有这一条。降级序列用于把它退回该 host 自己声明过的前缀。
 *
 * '/v1/api/*' -> ['/v1/*', '/*']
 * '/*'        -> []
 * 参数路由（不以 /* 结尾）不参与降级。
 */
function fallbackPaths(routepath) {
  if (!routepath.endsWith('/*')) return []

  let base = routepath.slice(0, -2)

  const out = []

  while (base.length > 0) {
    base = base.slice(0, base.lastIndexOf('/'))
    out.push(`${base}/*`)
  }

  return out
}

class Proxy {

  constructor(options = {}) {

    this.methods = ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD', 'PATCH', 'TRACE']

    // addIP 为 true 时，客户端 IP 写入这个请求头
    this.realIPHeader = 'x-real-ip'

    // 查表 key 直接来自 Host 头（外部可控），用无原型对象避免取到 constructor 等原型属性。
    // 内层以 routepath 为 key，必然以 / 开头，本无此风险，一并统一形态。
    this.hostProxy = Object.create(null)

    this.proxyBalance = Object.create(null)

    this.pathTable = Object.create(null)

    // host -> { 全局path: 降级后的path }，init() 中预计算
    this.pathFallback = Object.create(null)

    this.config = {}

    this.urlpreg = /(?:unix:\/\/\/[a-zA-Z0-9\-\_\/\.]+|unix:\/\/[a-zA-Z0-9\-\_]+|(?:http|https):\/\/[\[a-zA-Z0-9\-\_]+)/

    this.maxBody = 50000000

    // 初始化时告知的服务端口，用于自动拼接 hostProxy 的 key；'' 或 0 表示不拼接
    this.port = ''

    // default_server：host 未命中时的回退目标。
    // defaultServer 保存用户原始配置值，defaultHost 是归一化并校验后的 hostProxy key。
    this.defaultServer = ''

    this.defaultHost = null

    // 是否启用全代理模式
    this.full = false

    this.timeout = 35000

    // 代理传输总时长上限（毫秒），0 表示不限制；响应头到达后开始计时
    this.requestTimeout = 600000

    // 是否由代理向后端写入真实请求 IP（头名见 realIPHeader）。默认 false：不写入，
    // 并且丢弃客户端带来的同名头（它不可信，也不应传给后端）；true：写入，客户端的值不能覆盖。
    this.setRealIP = false

    // 多级代理用：setRealIP 为 true 时，把本级看到的客户端 IP 追加到已有值后面形成逗号链，
    // 否则直接用本级看到的 IP 覆盖。仅在 setRealIP 为 true 时生效。
    this.addIP = false

    this.debug = false

    this.autoClearListeners = false

    // 存活检测：唯一的定时器句柄（没有需要检测的后端时为 null），与被检测的后端对象数组
    this.aliveTimer = null
    this.aliveTargets = []

    //存活检测是否已停止；停止后 timerRequest 的补测不再自我续接
    this.aliveCheckStopped = false

    //timerRequest 连接失败后的 500ms 补测句柄，stopAliveCheck() 时一并清理
    this.retryTimers = new Set()

    this.connectOptions = {
      family: 4
    }

    this.maxFreeSockets = 100
    this.maxSockets = 1000
    this.agentKeepAlive = true

    this.error = {
      '502': `<!DOCTYPE html><html>
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Error 502</title>
          </head>
          <body>
            <div style="width:100%;font-size:105%;color:#737373;padding:0.8rem;">
              <h2>502 Bad Gateway</h2><br>
              <p>代理请求不可达。</p>
            </div>
          </body>
      </html>`,

      '503': `<!DOCTYPE html><html>
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Error 503</title>
          </head>
          <body>
            <div style="width:100%;font-size:105%;color:#737373;padding:0.8rem;">
              <h2>503 Service Unavailable</h2><br>
              <p>此服务暂时不可用。</p>
            </div>
          </body>
      </html>`,

      '504': `<!DOCTYPE html><html>
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Error 504</title>
          </head>
          <body>
            <div style="width:100%;font-size:105%;color:#737373;padding:0.8rem;">
              <h2>504 Gateway Timeout</h2><br>
              <p>代理请求超时。</p>
            </div>
          </body>
      </html>`,

      '413' :`<!DOCTYPE html><html>
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Error 413</title>
          </head>
          <body>
            <div style="width:100%;font-size:105%;color:#737373;padding:0.8rem;">
              <h2>413 Payload Too Large</h2><br>
              <p>请求数据超过允许的大小。</p>
            </div>
          </body>
      </html>`
    }

    if (typeof options !== 'object') {
      options = {}
    }

    this.balancer = (options.balancer
      && options.balancer.select
      && typeof options.balancer.select === 'function')
      ? options.balancer
      : null

    for (let k in options) {
      switch (k) {
        case 'realIPHeader':
          // 请求头名统一小写：入站头的 key 都是小写，大小写不一致会导致丢弃/追加匹配不上
          if (typeof options[k] === 'string' && options[k].length > 0) {
            this.realIPHeader = options[k].toLowerCase()
          } else {
            console.error(`realIPHeader 必须是非空字符串: ${options[k]}`)
          }
          break

        case 'setRealIP':
          this.setRealIP = !!options[k]
          break

        case 'config':
          this.config = options[k]
          break

        case 'methods':
          Array.isArray(options[k]) && (this.methods = options[k]);
          break

        case 'maxBody':
          if (typeof options[k] == 'number' && parseInt(options[k]) >= 0) {
            this.maxBody = parseInt(options[k])
          }
          break

        case 'full':
        case 'debug':
        case 'autoClearListeners':
          this[k] = !!options[k]
          break

        case 'timeout':
          if (typeof options[k] === 'number' && options[k] >= 0) {
            this.timeout = options[k]
          }
          break

        case 'requestTimeout':
          if (typeof options[k] === 'number' && options[k] >= 0) {
            this.requestTimeout = options[k]
          }
          break

        case 'defaultServer':
          if (typeof options[k] === 'string') {
            this.defaultServer = options[k]
          } else {
            console.error(`defaultServer 必须是字符串: ${options[k]}`)
          }
          break

        case 'port':
          // '' 和 0 表示不拼接；其他必须为 1~65535
          if (options[k] === '' || options[k] === 0 || options[k] === '0') {
            this.port = ''
          } else if (typeof options[k] === 'number'
                      || (typeof options[k] === 'string' && /^\d+$/.test(options[k]))) {
            let p = parseInt(options[k])
            if (p > 0 && p <= 65535) {
              this.port = p
            } else {
              console.error(`proxy port 超出范围: ${options[k]}`)
              this.port = ''
            }
          } else {
            console.error(`proxy port 必须是数字或数字字符串: ${options[k]}`)
            this.port = ''
          }
          break

        case 'addIP':
          this.addIP = options[k]
          break

        case 'connectOptions':
          if (options[k] && typeof options[k] === 'object') {
            for (let o in options[k]) this.connectOptions[o] = options[k][o]
          }
          break

        case 'maxSockets':
        case 'maxFreeSockets':
          if (typeof options[k] === 'number' && options[k] && options[k] > 0) {
            this[k] = options[k]
          }
          break
        case 'agentKeepAlive':
          this.agentKeepAlive = !!options[k]
          break

        default:
          //未知选项静默忽略会让拼错的 key 表现为"配置没生效"，且全程无提示。
          //延迟输出：构造期可能还在刷其他启动信息，晚一点更容易被看到。
          setTimeout(() => {
            console.error(`\x1b[7m!!proxy 未知选项: ${k}\n!!请查看文档使用正确的选项。\n\x1b[0m`)
          }, 500)
      }
    }

    // addIP 只是 setRealIP 的追加模式；单独设置不会写入任何头，提示以免静默失效
    if (this.addIP && !this.setRealIP) console.error(`addIP 仅在 setRealIP 为 true 时生效，当前 setRealIP 为 false，addIP 被忽略。`)

    this.setHostProxy(this.config)

    // defaultServer 归一化：c.host 与 hostProxy 的 key 都是纯 host[:port]，不含协议前缀
    // （Host 头 / :authority 按 RFC 无 scheme），因此容错用户写成 URL 的情况，
    // 削掉 scheme 与 path 后再校验是否真的存在于配置中。必须放在 setHostProxy 之后。
    if (this.defaultServer) {
      let d = this.defaultServer.replace(/^https?:\/\//, '')
                                .replace(/\/.*$/, '')
                                .trim()

      // setHostProxy 会按 this.port 改写配置 key（非 80/443 时裸 key 变为 host:port），
      // defaultServer 允许用户按 config 里的写法给裸 host，故先查原样、再查补端口的形式。
      if (d.length === 0) {
        console.error(`defaultServer: ${this.defaultServer} 格式错误，已忽略`)
      } else if (this.hostProxy[d] !== undefined) {
        this.defaultHost = d
      } else if (this.port !== '' && this.hostProxy[`${d}:${this.port}`] !== undefined) {
        this.defaultHost = `${d}:${this.port}`
      } else {
        console.error(`defaultServer: ${this.defaultServer} 不在 host 配置中，已忽略`)
      }
    }
  }

  fmtpath(path) {
    //必须与 router.addPath() 的归一化保持一致：连续斜杠先合并，
    //否则 pathTable 的 key 与路由注册后的 key 不一致，运行期恒查不到。
    path = path.trim().replace(/\/{2,}/g, '/')

    if (path.length == 0) {
      return '/*'
    }

    if (path[0] !== '/') {
      path = `/${path}`
    }

    if (path.length > 1 && path[path.length - 1] !== '/') {
      path = `${path}/`
    }

    if (path.indexOf('/:') >= 0) {
      return path.substring(0, path.length - 1)
    }

    return `${path}*`
  }

  setHostProxy(cfg) {
    if (typeof cfg !== 'object') {
      return
    }

    let pt = ''
    let tmp = ''
    let backend_obj = null

    for (let k in cfg) {

      // 80/443 场景确保裸 + 带端口双 key 共享（key 裸则补带端口，key 带端口则补裸）；
      // port 为空但 key 带 :80/:443 后缀也补裸；其他端口裸 key 替换为带端口
      let keys = [k]
      if (this.port === 80 || this.port === 443) {
        let bareKey, portKey
        if (k.endsWith(':80')) { bareKey = k.slice(0, -3); portKey = k }
        else if (k.endsWith(':443')) { bareKey = k.slice(0, -4); portKey = k }
        else { bareKey = k; portKey = `${k}:${this.port}` }
        keys = [bareKey, portKey]
      } else if (this.port !== '' && !k.endsWith(`:${this.port}`)) {
        keys = [`${k}:${this.port}`]
      } else if (this.port === '' && (k.endsWith(':80') || k.endsWith(':443'))) {
        let bareKey = k.endsWith(':80') ? k.slice(0, -3) : k.slice(0, -4)
        keys = [bareKey, k]
      }

      if (typeof cfg[k] === 'string') {
        cfg[k] = [{ path: '/', url: cfg[k] }]
      } else if (!Array.isArray(cfg[k]) && typeof cfg[k] === 'object') {
        cfg[k] = [cfg[k]]
      } else if (!Array.isArray(cfg[k])) {
        continue
      }

      /**
       * {
       *    path : '',
       *    url : '',
       *    aliveCheckPath : '',
       *    headers : {}
       * }
       */
      for (let i = 0; i < cfg[k].length; i++) {
        tmp = cfg[k][i]

        if (typeof tmp !== 'object' || Array.isArray(tmp)) {
          console.error(`${k} ${JSON.stringify(tmp)} 错误的配置格式`)
          continue
        }

        if (tmp.path === undefined) {
          tmp.path = '/'
        }

        if (tmp.url === undefined) {
          console.error(`${k} ${tmp.path}：没有指定要代理转发的url。`)
          continue
        }

        if (this.urlpreg.test(tmp.url) === false) {
          console.error(`${tmp.url} : 错误的url，请检查。`)
          continue
        }

        pt = this.fmtpath(tmp.path)

        if (tmp.url[tmp.url.length - 1] == '/') {
          tmp.url = tmp.url.substring(0, tmp.url.length - 1)
        }

        if (tmp.headers !== undefined) {
          if (typeof tmp.headers !== 'object') {
            console.error(
              `${k} ${tmp.url} ${tmp.path}：headers属性要求是object类型，使用key-value形式提供。`
            );
            continue
          }
        }

        for (let hk of keys) {
          if (this.hostProxy[hk] === undefined) {
            this.hostProxy[hk] = Object.create(null)
            this.proxyBalance[hk] = Object.create(null)
          }
        }

        tmp.urlobj = this.parseUrl(tmp.url)
        tmp.urlobj.timeout = tmp.timeout || this.timeout

        // 每个后端独立连接池，keepAlive 复用连接
        const agentOptions = {
          keepAlive: this.agentKeepAlive,
          maxSockets: this.maxSockets,
          maxFreeSockets: this.maxFreeSockets,
          timeout: (tmp.timeout || this.timeout) + 5000
        }

        backend_obj = {
          url: tmp.url,
          urlobj: tmp.urlobj,
          // 透传配置项的总时长上限；运行时判定：undefined 未设置，0 不限制
          requestTimeout: tmp.requestTimeout,
          // 透传后端级请求体上限；undefined 表示未设置，回退到代理实例配置
          maxBody: tmp.maxBody,
          headers: {},
          resHeaders: null,
          resHeadersCallback: null,
          path: tmp.path,
          weight: 1,
          weightCount: 0,
          alive: true,
          // 默认不检测：显式设置大于 0 的 aliveCheckInterval 才会启动该后端的存活检测
          aliveCheckInterval: 0,
          aliveCheckPath: '/',
          aliveCheckMethod: (tmp.aliveCheckMethod
                              && (['GET', 'TRACE', 'HEAD'].includes(tmp.aliveCheckMethod)) )
                            ? tmp.aliveCheckMethod : 'GET',
          intervalCount: 0,
          rewrite: (tmp.rewrite && typeof tmp.rewrite === 'function') ? tmp.rewrite : null,
          // 转发时去掉 path 前缀；参数路由没有 * 部分，不支持
          stripPrefix: false,
          connectOptions: { ...this.connectOptions },
          // 每个后端独立 Agent，见下方 connectOptions 合并之后的创建
          agent: null
        }

        if (tmp.stripPrefix === true) {
          if (pt.indexOf('/:') >= 0) {
            console.error(`${k} ${tmp.path}：stripPrefix 不支持参数路由，已忽略。`)
          } else {
            backend_obj.stripPrefix = true
          }
        }

        // FIX: 原来是 typeof tmp.connectOptions（永远 truthy），修正为严格类型判断
        if (tmp.connectOptions && typeof tmp.connectOptions === 'object') {
          for (let o in tmp.connectOptions) {
            backend_obj.connectOptions[o] = tmp.connectOptions[o]
          }
        }

        // 每个后端独立 Agent，https/http 分别创建。
        // Agent 自身的选项优先于单次请求的选项，所以后端证书校验开关必须在创建 Agent 时
        // 按 connectOptions 确定，只写在请求选项里是覆盖不了的。
        // 默认仍不校验后端证书；connectOptions 里显式给出 rejectUnauthorized 才按其值，
        // 此时可配合 ca 等选项（它们不在 Agent 里，随请求选项生效）。
        if (tmp.urlobj.protocol === 'https:') {
          const verify = backend_obj.connectOptions.rejectUnauthorized
          backend_obj.agent = new https.Agent({
            ...agentOptions,
            rejectUnauthorized: verify === undefined ? false : !!verify,
            requestCert: false
          })
        } else {
          backend_obj.agent = new http.Agent(agentOptions)
        }

        if (tmp.headers !== undefined) {
          backend_obj.headers = normalizeConfigHeaders(tmp.headers, true)
        }

        if (tmp.resHeaders !== undefined) {
          if (typeof tmp.resHeaders === 'object' && !Array.isArray(tmp.resHeaders)) {
            backend_obj.resHeaders = normalizeConfigHeaders(tmp.resHeaders, false)
          } else {
            console.error(
              `${k} ${tmp.url} ${tmp.path}：resHeaders属性要求是object类型，使用key-value形式提供。`
            )
          }
        }

        // 解析时判定类型，非函数置 null，运行时直接条件判断
        backend_obj.resHeadersCallback =
          (typeof tmp.resHeadersCallback === 'function') ? tmp.resHeadersCallback : null

        if (typeof tmp.aliveCheckPath === 'string' && tmp.aliveCheckPath.length > 0) {
          if (tmp.aliveCheckPath[0] !== '/') {
            tmp.aliveCheckPath = `/${tmp.aliveCheckPath}`
          }
          backend_obj.aliveCheckPath = tmp.aliveCheckPath
        }

        if (tmp.weight && typeof tmp.weight === 'number' && tmp.weight > 1) {
          backend_obj.weight = parseInt(tmp.weight)
        }

        if (tmp.aliveCheckInterval !== undefined && typeof tmp.aliveCheckInterval === 'number') {
          if (tmp.aliveCheckInterval >= 0 && tmp.aliveCheckInterval <= 7200) {
            backend_obj.aliveCheckInterval = tmp.aliveCheckInterval
          }
        }

        if (this.hostProxy[keys[0]][pt] === undefined) {
          this.hostProxy[keys[0]][pt] = [backend_obj]
          this.proxyBalance[keys[0]][pt] = {
            stepIndex: 0,
            useWeight: false
          }
        } else if (Array.isArray(this.hostProxy[keys[0]][pt])) {
          this.hostProxy[keys[0]][pt].push(backend_obj)
        }

        // 双 key 共享同一数组与 balance（同引用），保证 alive 状态与权重步进一致
        if (keys.length > 1) {
          for (let hk of keys) {
            if (hk === keys[0]) continue
            this.hostProxy[hk][pt] = this.hostProxy[keys[0]][pt]
            this.proxyBalance[hk][pt] = this.proxyBalance[keys[0]][pt]
          }
        }

        if (backend_obj.weight > 1) {
          this.proxyBalance[keys[0]][pt].useWeight = true
        }

        this.pathTable[pt] = 1
      } // end sub for
    } // end for
  }

  parseUrl(url) {
    let u = new urlparse.URL(url)

    let urlobj = {
      hash: u.hash,
      hostname: u.hostname,
      protocol: u.protocol,
      path: u.pathname,
      method: 'GET',
      headers: {},
    }

    if (u.search.length > 0) {
      urlobj.path += u.search
    }

    if (u.protocol === 'unix:') {
      urlobj.protocol = 'http:'
      let sockarr = u.pathname.split('.sock')
      urlobj.socketPath = `${sockarr[0]}.sock`
      urlobj.path = sockarr[1]
    } else {
      urlobj.host = u.host
      urlobj.port = u.port
    }

    if (u.protocol === 'https:') {
      urlobj.requestCert = false
      urlobj.rejectUnauthorized = false
    }

    return urlobj
  }

  copyUrlobj(uobj) {
    let u = {
      hash: uobj.hash,
      hostname: uobj.hostname,
      protocol: uobj.protocol,
      path: uobj.path,
      method: 'GET',
      headers: {},
      timeout: uobj.timeout
    }

    if (uobj.host) {
      u.host = uobj.host
      u.port = uobj.port
    } else {
      u.socketPath = uobj.socketPath
    }

    if (uobj.protocol === 'https:') {
      u.requestCert = false
      u.rejectUnauthorized = false
    }

    return u
  }

  getBackend(c, host) {
    let prlist = this.hostProxy[host][c.routepath]
    let pb = this.proxyBalance[host][c.routepath]

    if (this.balancer) {
      // 第三方 balancer 的返回值不受本模块控制：非对象一律归一化为 null，
      // 交由上层走"重试 → 503"路径，避免 undefined 直接被解引用抛 TypeError
      const picked = this.balancer.select(c, prlist, pb)
      return (picked && typeof picked === 'object') ? picked : null
    }

    let pr

    if (prlist.length === 1) {
      pr = prlist[0]
    } else {
      if (pb.stepIndex >= prlist.length) {
        pb.stepIndex = 0
      }

      pr = prlist[pb.stepIndex]

      if (pb.useWeight) {
        if (pr.weightCount >= pr.weight) {
          pr.weightCount = 0
          pb.stepIndex++
        } else {
          pr.weightCount++
        }
      } else {
        pb.stepIndex++
      }
    }

    if (pr.alive === false) {
      for (let i = 0; i < prlist.length; i++) {
        pr = prlist[i]
        if (pr.alive === true) {
          return pr
        }
      }
      return null
    }

    return pr
  }

  mid() {
    let self = this
    let timeoutError = new Error('request timeout')
    timeoutError.code = 'ETIMEOUT'

    let maxBodyError = new Error('request body too large')
    maxBodyError.code = 'EMAXBODY'

    return async (c, next) => {
      let host = c.host

      // host 未命中时回退到 default_server。路由未命中不回退——那是"该 server 块里
      // 没有这条 location"，与 nginx 的 server → location 两级匹配一致。
      // 注意未命中后走 next()，会落到 init() 注册的空 handler（空响应），不是 404。
      if (self.hostProxy[host] === undefined && self.defaultHost !== null) {
        host = self.defaultHost
      }

      let t = self.hostProxy[host]

      // 该 host 没声明这条全局 path，退回它自己声明过的最长前缀（见 buildPathFallback）。
      // 直接改写 c.routepath——这就是本次代理实际执行的 routepath。降级成功必然命中，
      // 不会走到下面的 next()，因此不存在改写后泄漏给下游中间件的情况。
      if (t !== undefined && t[c.routepath] === undefined) {
        const fb = self.pathFallback[host]
        if (fb !== undefined && fb[c.routepath] !== undefined) c.routepath = fb[c.routepath]
      }

      if (t === undefined || t[c.routepath] === undefined) {
        if (self.full) {
          return c.status(502).to(self.error['502'])
        }
        return await next(c)
      }

      let pr = self.getBackend(c, host)

      if (pr === null) {
        for (let i = 0; i < 50; i++) {
          await new Promise((rv) => { setTimeout(rv, 60) })
          pr = self.getBackend(c, host)
          if (pr) break
        }

        if (!pr) {
          return c.status(503).to(self.error['503'])
        }
      }

      let urlobj = self.copyUrlobj(pr.urlobj)

      // 纯 h2：ctx.req 是 ServerHttp2Stream（无 .url），用 :path 伪头；
      // ALPN h2：compat API 保证的 req.url 兜底；h1：req.url
      // 转发路径：先按 stripPrefix 去掉前缀，rewrite 拿到的是去掉前缀之后的路径
      let reqPath = c.major === 2 ? (c.headers[':path'] || c.req.url) : c.req.url
      if (pr.stripPrefix) reqPath = stripPrefixPath(c, reqPath)

      urlobj.path = reqPath
      urlobj.headers = cleanHeadersForHttp1(c.headers)
      urlobj.method = c.method

      // 真实请求 IP。setRealIP 关闭时丢弃客户端带来的同名头，不传给后端；
      // 开启时由代理写入，客户端的值不能覆盖（addIP 为 true 的多级代理则追加到已有值后面）。
      // 放在配置头之前，配置里的同名头随后可以覆盖
      if (self.setRealIP) {
        if (self.addIP && urlobj.headers[self.realIPHeader]) urlobj.headers[self.realIPHeader] += `,${c.ip}`
        else urlobj.headers[self.realIPHeader] = c.ip
      } else {
        delete urlobj.headers[self.realIPHeader]
      }

      // 合并配置的自定义请求头（配置覆盖客户端同名头）
      for (let k in pr.headers) {
        urlobj.headers[k] = pr.headers[k]
      }

      // 挂载后端独立 Agent，复用连接池
      urlobj.agent = pr.agent

      let hci = urlobj.protocol == 'https:' ? https : http

      for (let k in pr.connectOptions) {
        urlobj[k] = pr.connectOptions[k]
      }

      if (pr.rewrite) {
        let rw = pr.rewrite(c, reqPath)

        if (rw) {
          let path_typ = typeof rw
          if (path_typ === 'string') {
            urlobj.path = rw
          } else if (path_typ === 'object' && rw.redirect) {
            // 重定向必须携带 3xx 状态码，否则客户端收到 200 + location 不会跳转
            return c.status(302).setHeader('location', rw.redirect)
          }
        }
      }

      // ---- 代理请求体上限（字节）----
      // 优先级：ctx.box.proxyMaxBody > 后端配置 maxBody > 代理实例 maxBody
      // 之所以不直接用 ctx.maxBody：框架必定会给它赋上 config.maxBody，
      // 无法区分"前置中间件显式设置"与"框架默认值"，故另立 box 字段。
      // 语义与框架 maxBody 一致：按累计字节数直接比较，0 即不允许请求体。
      let maxBodyLimit = self.maxBody
      if (c.box && typeof c.box.proxyMaxBody === 'number' && !isNaN(c.box.proxyMaxBody)) {
        maxBodyLimit = c.box.proxyMaxBody
      } else if (pr && typeof pr.maxBody === 'number' && !isNaN(pr.maxBody)) {
        maxBodyLimit = pr.maxBody
      }

      // 预检：声明了 content-length 且已超限，直接拒绝，不必与后端建立连接
      let declaredLength = parseInt(c.headers['content-length'])
      if (!isNaN(declaredLength) && declaredLength > maxBodyLimit) {
        return c.status(413).to(self.error['413'])
      }

      let bodyLength = 0
      let bodyOversize = false

      let h = hci.request(urlobj)

      // 用业务标志位显式跟踪后端响应是否完整接收
      // 不依赖任何私有/非文档属性（如 h.res）
      let responseComplete = false

      // 是否已收到后端响应头：close 兜底时用于区分"无响应关闭"
      let gotResponse = false

      return await new Promise((rv, rj) => {
        let resolved = false
        let rejected = false

        c.req.on('timeout', () => {
          !h.destroyed && h.destroy(timeoutError)
        })

        c.res.on('timeout', () => {
          !h.destroyed && h.destroy(timeoutError)
        })

        h.on('timeout', () => {
          !h.destroyed && h.destroy(timeoutError)
        })

        // h.on('close') 作为兜底：
        // 后端无 response（如后端 crash）时，防止 Promise 永久挂起
        h.on('close', () => {
          if (!resolved && !rejected) {
            resolved = true

            // 后端未返回任何响应即关闭：补 502，
            // 框架会在中间件链结束后发送，避免客户端悬挂到超时
            if (!gotResponse) {
              c.status(502).to(self.error['502'])
            }

            rv()
          }
        })

        h.on('response', res => {
          gotResponse = true
          // ---- 代理传输总时长上限（毫秒）----
          // 优先级：ctx.box > 代理配置项 > 全局默认
          // undefined = 未设置，继续向下一级查找；0 = 显式不限制
          let rt = 0
          if (c.box && typeof c.box.requestTimeout === 'number') {
            rt = c.box.requestTimeout
          } else if (pr && typeof pr.requestTimeout === 'number') {
            rt = pr.requestTimeout
          } else if (typeof self.requestTimeout === 'number') {
            rt = self.requestTimeout
          }

          if (rt > 0) {
            let rtTimer = setTimeout(() => {
              !res.destroyed && res.destroy()       // 断开后端响应流
              !c.res.destroyed && c.res.destroy()   // 断开客户端连接
            }, rt)
            // 三条结束路径均清理，防 timer 泄漏
            res.on('end',   () => clearTimeout(rtTimer))
            res.on('error', () => clearTimeout(rtTimer))
            h.on('close',   () => clearTimeout(rtTimer))
          }

          c.status(res.statusCode)

          // 响应方向同样剥离逐跳头（含 Connection 头列出的额外头）。
          // 后端的 Transfer-Encoding 只描述后端那一段连接，当前连接的实际
          // 编码由 Node 按 Content-Length 有无自动决定，透传会导致冲突
          const extraHopRes = connectionTokens(res.headers.connection)

          for (const k in res.headers) {
            if (HOP_BY_HOP_HEADERS[k] || extraHopRes[k]) continue
            c.setHeader(k, res.headers[k])
          }

          // 配置的响应消息头：resHeadersCallback 优先，返回对象则设置；否则设置静态 resHeaders
          if (pr.resHeadersCallback) {
            let rh = pr.resHeadersCallback(c)
            if (rh && typeof rh === 'object') {
              for (let k in rh) {
                c.setHeader(k, rh[k])
              }
            }
          } else if (pr.resHeaders) {
            for (let k in pr.resHeaders) {
              c.setHeader(k, pr.resHeaders[k])
            }
          }

          if (c.res.flushHeaders) {
            c.res.flushHeaders()
          } else if (typeof c.sendHeader === 'function') {
            // 纯 h2：c.res 是 ServerHttp2Stream（无 flushHeaders），
            // 必须显式 respond(dataHeaders)，否则 Node 隐式响应会丢失
            // 已设置的全部响应头与后端状态码
            c.sendHeader()
          }

          res.on('data', chunk => {
            // 客户端已断开：停止从后端抽数据，尽早释放后端连接
            if (!c.res.writable) {
              res.destroy()
              return
            }
            // 背压：write 返回 false 时暂停后端流，等 drain 后恢复，与请求方向一致
            if (!c.res.write(chunk)) {
              res.pause()
              c.res.once('drain', () => res.resume())
            }
          })

          res.on('end', () => {
            // 标记后端响应已完整接收，finally 中据此决定是否归还连接给 Agent
            responseComplete = true

            // 客户端已断开则不再 end
            c.res.writable && c.res.end()

            if (!resolved && !rejected) {
              resolved = true
              rv()
            }
          })

          res.on('error', err => {
            if (!resolved && !rejected) {
              rejected = true
              rj(err)
            }
          })
        })

        h.on('error', (err) => {
          if (!resolved && !rejected) {
            rejected = true
            rj(err)
          }
        })

        c.req.on('data', chunk => {
          // h 已被提前 destroy 时（超时/客户端断开），不再写入
          // 避免抛出 ERR_STREAM_DESTROYED 未捕获异常
          if (h.destroyed) return

          // chunked 等无 content-length 的场景：边转发边累计，超限即终止后端请求
          bodyLength += chunk.length
          if (bodyLength > maxBodyLimit) {
            if (!bodyOversize) {
              bodyOversize = true
              h.destroy(maxBodyError)
            }
            return
          }

          // 背压控制：write 返回 false 时暂停上游，等 drain 后恢复
          let ok = h.write(chunk)
          if (!ok) {
            c.req.pause()
            h.once('drain', () => {
              c.req.resume()
            })
          }
        })

        c.req.on('end', () => {
          // h 未销毁才 end，否则忽略
          !h.destroyed && h.end()
        })
      }).catch(err => {
        self.debug && console.error(err)
        // 按错误类型区分网关语义：超时 504 / 不可达 502 / 其他 503
        let st = mapErrorStatus(err)
        c.status(st).to(self.error[`${st}`])
      })
      .finally(() => {
        if (self.autoClearListeners && h.removeAllListeners) {
          h.removeAllListeners()
        }

        // 兜底销毁：仅用于异常/超时/客户端提前断开的路径。
        // 注意 Node 在响应正常结束时已把 ClientRequest 置为 destroyed，
        // 因此正常路径下本分支不会进入，keep-alive socket 的归还不受影响；
        // responseComplete 只是一层显式的双保险，并非归还连接的必要条件。
        if (!h.destroyed && !responseComplete) {
          h.destroy()
        }
      })

    }

  }

  timerRequest(pxy, timeout = false) {
    let h = http

    let opts = {
      timeout: this.timeout + 30_000,
      method: pxy.aliveCheckMethod || 'GET',
      headers: {
        'user-agent': 'Node.js/Topbit,Topbit-Toolkit: Proxy,AliveCheck'
      },
      // 存活检测复用后端的 Agent
      agent: pxy.agent
    }

    if (pxy.urlobj.protocol === 'https:') {
      h = https
      opts.rejectUnauthorized = false
      opts.requestCert = false
    }

    for (let o in pxy.connectOptions) {
      opts[o] = pxy.connectOptions[o]
    }

    if (pxy.urlobj.socketPath) {
      opts.socketPath = pxy.urlobj.socketPath
    }

    let aliveUrl = pxy.urlobj.socketPath
      ? `${pxy.urlobj.protocol}//unix${pxy.aliveCheckPath}`
      : `${pxy.urlobj.protocol}//${pxy.urlobj.host}${pxy.aliveCheckPath}`

    let req = h.request(aliveUrl, opts)

    req.on('error', err => {
      pxy.alive = false
      // 出现连接错误时，短暂延迟后重试一次，排除服务重启等瞬时抖动
      if (!timeout && !this.aliveCheckStopped) {
        let rt = setTimeout(() => {
          this.retryTimers.delete(rt)
          if (this.aliveCheckStopped) return
          this.timerRequest(pxy, true)
        }, 500)

        this.retryTimers.add(rt)
      }
    })

    req.on('response', res => {
      pxy.alive = true

      res.on('error', err => { })

      res.on('data', chunk => {
        pxy.alive = true
      })

      res.on('end', () => {
        pxy.alive = true
      })
    })

    req.end()
  }

  /**
   * 收集全部后端，并标出哪些需要定时检测（aliveCheckInterval > 0）。
   *
   * 同一个后端对象可能被多个 host key 共享（:80 / :443 别名），按对象去重，
   * 每个后端只出现一次——不依赖 key 的写法，也不会因此被重复计时。
   */
  collectAliveEntries() {
    const seen = new Set()
    const entries = []

    for (const host in this.hostProxy) {
      for (const path in this.hostProxy[host]) {
        for (const pr of this.hostProxy[host][path]) {
          if (seen.has(pr)) continue

          seen.add(pr)
          entries.push({ host, path, pr, check: pr.aliveCheckInterval > 0 })
        }
      }
    }

    return entries
  }

  /**
   * debug 时输出存活检测的启动情况：是否启动定时器，检测与跳过了哪些后端。
   */
  printAliveCheck(entries) {
    const name = this.constructor.name
    const n = this.aliveTargets.length

    console.log(n > 0
      ? `[${name}] 存活检测：已启动，1 个定时器，检测 ${n} 个后端`
      : `[${name}] 存活检测：未启动（没有 aliveCheckInterval > 0 的后端）`)

    for (const e of entries) {
      const where = `${e.host}  ${e.path}  ${e.pr.url}`

      if (e.check) {
        console.log(`  检测  ${where}  每 ${e.pr.aliveCheckInterval}s  ${e.pr.aliveCheckMethod} ${e.pr.aliveCheckPath}`)
      } else {
        console.log(`  跳过  ${where}  aliveCheckInterval=0`)
      }
    }
  }

  /**
   * 启动存活检测。
   *
   * init() 末尾调用；stopAliveCheck() 之后可再次调用恢复。
   * 重复调用无副作用——先停再起，不会遗留旧定时器。
   *
   * 只检测 aliveCheckInterval > 0 的后端，全部为 0（默认值）时不创建定时器；
   * 否则全局只有一个 1 秒节拍的定时器，每个后端按自己的间隔计数。
   */
  startAliveCheck() {
    this.stopAliveCheck()

    this.aliveCheckStopped = false

    const entries = this.collectAliveEntries()

    this.aliveTargets = entries.filter(e => e.check).map(e => e.pr)

    if (this.aliveTargets.length > 0) {
      const targets = this.aliveTargets

      this.aliveTimer = setInterval(() => {
        for (let i = 0; i < targets.length; i++) {
          if (targets[i].aliveCheckInterval <= 0) continue

          targets[i].intervalCount++

          if (targets[i].intervalCount >= targets[i].aliveCheckInterval) {
            targets[i].intervalCount = 0
            this.timerRequest(targets[i])
          }
        }
      }, 1000)
    }

    this.debug && this.printAliveCheck(entries)

    return this
  }

  /**
   * 停止存活检测定时器。
   *
   * 优雅重载时必须调用：server.close() 只停止 accept 新连接，存活检测的
   * setInterval 仍在跑，会让老实例无法被回收，并持续向后端发探测请求。
   *
   * 连接失败后的那次 500ms 补测（timerRequest 的 error 分支）也一并清掉，
   * 否则它会在停止之后继续发出一次请求，并把事件循环多拖住 500ms。
   */
  stopAliveCheck() {
    this.aliveCheckStopped = true

    if (this.aliveTimer) clearInterval(this.aliveTimer)

    this.aliveTimer = null
    this.aliveTargets = []

    for (let t of this.retryTimers) clearTimeout(t)
    this.retryTimers.clear()

    return this
  }

  /**
   * 预计算每个 host 的 routepath 降级映射，运行时 O(1) 查表。
   * 键只取自 pathTable（代理自己注册的 path），所以应用自有的业务路由
   * 不会出现在映射里，也就不会被代理吞掉；值只取自该 host 已声明的 path，
   * 不会凭空产生后端。降不下去就是未命中，与 nginx"没有匹配的 location"一致。
   */
  buildPathFallback() {
    this.pathFallback = Object.create(null)

    for (const h in this.hostProxy) {
      const t = this.hostProxy[h]

      let map = null

      for (const gp in this.pathTable) {
        if (t[gp] !== undefined) continue

        for (const fp of fallbackPaths(gp)) {
          if (t[fp] === undefined) continue

          if (map === null) map = Object.create(null)
          map[gp] = fp
          break
        }
      }

      if (map !== null) this.pathFallback[h] = map
    }
  }

  init(app) {
    app.config.timeout = this.timeout

    this.buildPathFallback()

    for (let p in this.pathTable) {
      app.router.map(this.methods, p, async c => { }, '@topbit_proxy')
    }

    app.use(this.mid(), { pre: true, group: `topbit_proxy` })

    this.startAliveCheck()
  }

}

module.exports = Proxy
