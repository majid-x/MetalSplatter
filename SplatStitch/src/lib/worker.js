/** Worker thread: runs the heavy stitching jobs off the main process. */
const { parentPort, workerData } = require('worker_threads')
const stitch = require('./stitch')
const { writeDemoScans } = require('./demo')

let last = 0
function progress(p, info) {
  const now = Date.now()
  if (now - last < 100) return
  last = now
  parentPort.postMessage({ type: 'progress', progress: p, info: typeof info === 'string' ? { stage: info } : info })
}

try {
  const job = workerData
  let result
  const transfer = []
  if (job.kind === 'sample') {
    result = stitch.sampleScan(job.path, { onProgress: progress })
    transfer.push(result.samples.buffer, result.sampleIdx.buffer)
  } else if (job.kind === 'icp') {
    result = stitch.icp({ ...job.args, onProgress: progress })
  } else if (job.kind === 'export') {
    result = stitch.exportStitched({ ...job.args, onProgress: progress })
  } else if (job.kind === 'select') {
    result = stitch.selectSplats({ ...job.args, onProgress: progress })
    transfer.push(result.sel.buffer, result.highlight.buffer)
  } else if (job.kind === 'overlap') {
    result = stitch.overlapMasks({ ...job.args, onProgress: progress })
    for (const m of result.masks) transfer.push(m.buffer)
  } else if (job.kind === 'filter') {
    result = stitch.writeFiltered(job.args)
  } else if (job.kind === 'demo') {
    result = { paths: writeDemoScans(job.dir) }
  } else {
    throw new Error('Unknown job ' + job.kind)
  }
  parentPort.postMessage({ type: 'done', result }, transfer)
} catch (err) {
  parentPort.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) })
}
