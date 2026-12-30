#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import manifest from '../assets/manifest.json' with { type: 'json' }

function existing(path) {
  try {
    return readFileSync(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function replace(path, bytes) {
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, bytes, { flag: 'wx' })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

async function download(file) {
  const response = await fetch('https://raw.githubusercontent.com/dkaraush/tinyasr/' + manifest.version + '/' + file.path)
  if (!response.ok) throw new Error(file.name + ': HTTP ' + response.status)
  return Buffer.from(await response.arrayBuffer())
}

async function prepare(output, source) {
  const folder = join(output, manifest.version)
  mkdirSync(folder, { recursive: true })
  for (const file of manifest.files) {
    const valid = bytes => bytes?.length === file.size && createHash('sha256').update(bytes).digest('hex') === file.sha256
    const destination = join(folder, file.name)
    if (valid(existing(destination))) continue
    const bytes = source === undefined
      ? await download(file)
      : readFileSync(join(source, manifest.version, file.name))
    if (!valid(bytes)) throw new Error('Invalid speech asset: ' + file.name)
    replace(destination, bytes)
  }
  const licenses = fileURLToPath(new URL('../assets/licenses/', import.meta.url))
  for (const name of readdirSync(licenses)) {
    const destination = join(folder, name)
    const bytes = readFileSync(join(licenses, name))
    if (!existing(destination)?.equals(bytes)) replace(destination, bytes)
  }
  console.log('Verified speech assets', manifest.version)
}

const args = process.argv.slice(2)
if (!args[0]?.trim() || args.length > 2 || (args.length === 2 && !args[1].trim())) {
  console.error('Usage: gratiflow-speech-prepare <output-root> [source-root]')
  process.exitCode = 1
} else {
  try {
    await prepare(...args)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
