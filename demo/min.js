'use strict'

const Topbit = require('../src/topbit.js')

const app = new Topbit({
  debug: true,
  loadInfoFile:'--mem'
})

let {args} = Topbit.npargv({
  '--port': {
    name: 'port',
    default: 0,
    min: 0,
    max: 65535
  },

  '--worker': {
    alias: '-w',
    name: 'worker',
    default: 2,
    min: 0,
    max: 100
  }
})

app.autoWorker(32)

app.daemon({port: args.port}, args.worker)
   .printServInfo()

