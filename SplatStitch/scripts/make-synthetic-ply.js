#!/usr/bin/env node
const path = require('path')
const { writeSyntheticPly } = require('../src/lib/plyBinary')

const outDir = path.join(__dirname, '..', 'samples')
const full = path.join(outDir, 'synthetic_full.ply')
const left = path.join(outDir, 'synthetic_half_left.ply')
const right = path.join(outDir, 'synthetic_half_right.ply')

writeSyntheticPly(full, { count: 4000, half: 'full' })
writeSyntheticPly(left, { count: 2000, half: 'left' })
writeSyntheticPly(right, { count: 2000, half: 'right' })

console.log('Wrote:')
console.log(' ', full)
console.log(' ', left)
console.log(' ', right)
