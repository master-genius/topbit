'use strict'

const http2 = require('node:http2')
const fs = require('node:fs')
const cluster = require('node:cluster')
const process = require('node:process');
const checkHeaderLimit = require('./headerLimit.js')
const sendmsg = require('./sendmsg.js');

function Httpc() {
  if ( !(this instanceof Httpc) ) {
    return new Httpc()
  }

  this.logger = null
  this.config = null
  this.fpurl = null
  this.host = ''
  this.server = null
}

/**
 * 
 * @param {object} app titbit实例
 */

Httpc.prototype.init = function (app) {
  app.config.server.allowHTTP1 = true

  app.httpServ.run = this.run

  app.httpServ.onRequest = this.onRequest
}

Httpc.prototype.onRequest = function () {
  let self = this

  let callback = (req, res) => {
    req.on('error', (err) => {
      self.requestError(err, req, req.headers)
    })

    res.on('error', (err) => {
      self.requestError(err, res, req.headers)
    })

    req.on('aborted', err => {
      err && self.requestError(err, req, req.headers)
      !err && req.destroy()
    })

    let remote_ip = req.socket.remoteAddress || ''

    if (req.url.length > self.config.maxUrlLength) {
      req.url = req.url.substring(0, self.config.maxUrlLength)
    }

    if (self.config.globalLog) {
      
      let real_ip = '-'
      if (self.config.realIP) {
        real_ip = req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '-'
      }

      res.on('finish', () => {
        if (!req || !res) return;
        
        checkHeaderLimit(req.headers, 'user-agent', 111)

        if (req.httpVersion[0] === '1') {
          checkHeaderLimit(req.headers, 'host', 300)

          self.logger({
            method : req.method,
            status : res.statusCode,
            ip : remote_ip,
            link: `https://${req.headers.host || self.host}${req.url}`,
            agent : req.headers['user-agent'] || '-',
            real_ip : real_ip,
          })

        } else {

          if (res.stream.rstCode == http2.constants.NGHTTP2_NO_ERROR) {
            checkHeaderLimit(req.headers, ':authority', 300)

            self.logger({
              method : req.method,
              status : res.statusCode,
              ip : remote_ip,
              link : `https://${req.authority}${req.url}`,
              agent : req.headers['user-agent'] || '-',
              real_ip : real_ip,
            })

          }

        }

      })

    }

    let urlobj = self.fpurl(req.url, self.config.autoDecodeQuery,
                    self.config.fastParseQuery,
                    self.config.maxQuery)

    let rt = self.router.findRealPath(urlobj.path, req.method)

    if (rt === null) {
      res.statusCode = 404

      /**
       * 404 不进入中间件链，maxBody 无从生效。此时若请求体尚未被消费完，Node 会把
       * 它整个排空——实测声明 20MB 的 POST 会被完整收下——攻击者用不存在的路径即可
       * 让服务端白吞任意流量，故必须断开。
       *
       * 反之（无请求体的 GET/HEAD/DELETE 等）保持 Node 的 keep-alive 语义，不要打断
       * 合法客户端的连接复用：原先无条件销毁会让一次 404 之后的同连接请求全部失败。
       *
       * req.complete 表示报文是否已完整接收并解析，与请求方法无关，带 body 的 GET
       * 同样为 false，因此不需要按方法列表判断。但它必须在 end 回调里读：Node 在
       * on_headers_complete 就派发 request 事件，on_message_complete 在其后，
       * handler 入口处恒为 false，在那里判会退化成无条件销毁。
       */
      return res.end(self.config.notFound, () => {
        if (!req.complete && !req.destroyed) req.destroy()
      })
    }

    let ctx = new self.Context()

    ctx.version = req.httpVersion
    ctx.major = req.httpVersion[0] - 0
    ctx.host = ctx.major > 1 ? req.authority : (req.headers.host || self.host)

    ctx.bodyLength = 0
    ctx.maxBody = self.config.maxBody
    ctx.service = self.service

    ctx.method = req.method
    ctx.protocol = 'https'
    ctx.ip = remote_ip

    ctx.port = req.socket.remotePort
    ctx.req = req
    ctx.res = res
    ctx.stream = res

    ctx.headers = req.headers

    ctx.path = urlobj.path
    ctx.query = urlobj.query
    ctx.routepath = rt.key
    ctx.requestCall = rt.reqcall.reqCall
    ctx.name = rt.reqcall.name
    ctx.group = rt.reqcall.group
    ctx.param = rt.args
    rt = null

    return self.midware.run(ctx)
  }

  return callback
}

/** 
   * 运行HTTP/1.1服务
   * @param {number|string|object} port 端口号
   * @param {string} host IP地址，可以是IPv4或IPv6
   * 0.0.0.0 对应使用IPv6则是::
  */
Httpc.prototype.run = function (port, host) {
  let self = this
  let serv = null

  if (this.config.key && this.config.cert) {
    try {
        this.config.server.key  = fs.readFileSync(this.config.key)
        this.config.server.cert = fs.readFileSync(this.config.cert)
    } catch (err) {
        !this.isWorker && console.error(err)
        sendmsg('_server-error', err.message, {autoExit: true, exitCode: 1})
    }
  } else if (!this.config.server.SNICallback || typeof this.config.server.SNICallback !== 'function') {
      !this.isWorker && console.error('APLN协议需要启用HTTPS，请设置cert和key 或 server.SNICallback。')
      sendmsg('_server-error', '请设置cert和key或server.SNICallback。', {autoExit: true, exitCode: 1})
  }

  this.config.server.allowHTTP1 = true
  
  serv = http2.createSecureServer(this.config.server, this.onRequest())

  serv.on('tlsClientError', (err, tls) => {
    self.config.errorHandle(err, '--ERR-TLS-CLIENT--');
    !tls.destroyed && tls.destroy();
  })

  serv.on('secureConnection', (sock) => {
    sock.on('error', err => {
      self.config.errorHandle(err, '--ERR-CONNECTION--')
    })
  })

  serv.on('clientError', (err, sock) => {
    !sock.destroyed && sock.destroy()
  })

  serv.on('unknownProtocol', tls_sock => {
    !tls_sock.destroyed && tls_sock.destroy()
  })

  serv.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      if (process.send !== undefined && typeof process.send === 'function') {
        process.send({type: '_eaddr'}, (err) => {})
      } else {
        console.error('该端口已被使用，请先停止进程')
        process.exit(1)
      }
    } else {
      self.config.errorHandle(e, '--ERR--')
    }
  })
  
  serv.setTimeout(this.config.timeout, (sock) => {
    !sock.destroyed && sock.destroy()
  })
  
  for (let k in this.events) {
    for (let ecall of this.events[k]) { 
      if (typeof ecall !== 'function') {
        continue
      }

      serv.on(k, ecall)
    }
  }

  this.events = {}

  let once_listening = () => {
    let addr = serv.address();
    if (addr && addr.port) {
      this.host += `:${addr.port}`
      this.rundata.port = addr.port
      if (cluster.isWorker) {
        sendmsg('_report-port', addr.port)
      }
    }
  }
 
  //说明是使用unix socket模式监听服务
  if (typeof port === 'string' && port.indexOf('.sock') > 0) {
    serv.listen(port)
  } else if (typeof port === 'object') {
    this.host = port.host || host || ''
    if (port.port !== undefined && port.port !== 0) {
      (port.port != 443 && port.port != 80) && (this.host += `:${port.port}`)
    }

    if (port.port === 0) {
      serv.once('listening', once_listening)
    }

    serv.listen(port)
  } else {
    this.host = host
    if (port !== 443 && port !== 80 && port !== 0) {
      this.host += `:${port}`
    }

    if (port === 0) {
      serv.once('listening', once_listening);
    }

    serv.listen(port, host)
  }

  this.server = serv

  return serv
}

module.exports = Httpc
