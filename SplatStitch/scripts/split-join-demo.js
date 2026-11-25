#!/usr/bin/env node
const path = require('path')
const { prepareDummyWorkspace, readPlyInfo } = require('../src/lib/plyBinary')

const outDir = path.join(__dirname, '..', 'samples', 'demo-out')
const ws = prepareDummyWorkspace(outDir)
console.log(ws.counts)
console.log('OK', ws.joined, readPlyInfo(ws.joined).vertexCount)
